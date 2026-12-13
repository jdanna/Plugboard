/** The board cache: a copy of a big board's rows in the files bucket (R2, or S3 on a self-hosted server), so that a
 *  whole-board load costs the TenantDO only the rows that changed since the copy.
 *
 *  - A copy is one object: one JSON line per live row (boardCache/lines.ts), in board order, each but the first with a
 *    comma in front (`copyText`). Its key is new for each
 *    build (`board-cache/<board id>/<uuid>.ndjson`), so an object never changes.
 *  - `board_cache` names a board's copy. Triggers (migration 9) log in `board_change` each row of such a board whose
 *    answer can change: its own columns, its kept values, its comment count, its subitem count.
 *  - `serveWholeBoard` answers `rows/query {}` for a member with full access. With a usable copy it answers the copy's key
 *    in the header CACHE_HEADER and only the changed rows; the app Worker reads the copy and merges (boardCache/merge.ts).
 *    Else it answers every row from stored and kept values, and queues a build for a big board.
 *  - The job `board_cache` builds a copy; `board_cache_cleanup` deletes a replaced copy 10 minutes later (a Worker can
 *    still read it); the pass `board_cache_sweep` deletes copies that no row names (a purged board, a failed build).
 *
 *  A board is served from a copy only while its values are all stored or kept and current (`wholeBoardPlan`), its
 *  `computed_version` and columns are the copy's, and it has at most limits.maxChanges changed rows.
 *  A new part of a row's answer that reads outside the row must write `board_change`, or keep the board out of here.
 *
 *  The version of a public page (services/publicLinks.ts `contentVersion`) also reads the copy's key and `seq` and the
 *  highest `seq` of `board_change` in place of the rows of a board with a copy. So while a copy is the board's, its
 *  change number must only grow: a clean-up may delete entries only up to the copy's `seq` and only when it names a new
 *  key in the same step, as `finishBuild` does. Any other delete of entries must delete the cache row too.
 *
 *  On for every server, unless the platform turned it off for one customer (`Entitlements.flags.board_cache` = false). */
import type { Ctx } from "../ctx";
import { type Db, nowIso, uuid } from "../db/sql";
import { edition } from "../edition";
import { registerJob, registerPass } from "../jobs";
import type { Board } from "../models";
import { enqueue } from "../services/events";
import { entitlements } from "../services/entitlements";
import { DataGraph } from "../services/graph";
import { r2Key } from "../storage";
import { rowsOf, selectRows, shapeOf, wholeBoardPlan } from "./lines";

/** The header of a TenantDO answer that names a copy. The app Worker reads it and never passes it on. */
export const CACHE_HEADER = "x-tsaas-board-cache";
/** The header of the app Worker's merged answer (for the load test and for debugging). Its value is `cache`. */
export const SOURCE_HEADER = "x-plugboard-rows";
/** The format of a copy, in its `customMetadata.format`. */
export const FORMAT = "2";

/** The content of a copy: one JSON line per row, with a comma in front of every line but the first, so that any run of
 *  lines is a JSON array's content as it is (boardCache/merge.ts passes runs on unchanged). Format 1 had no commas. */
export function copyText(lines: string[]): string {
  return lines.length ? lines.join("\n,") + "\n" : "";
}

/** The thresholds. Tests lower them; nothing else changes them.
 *  - `minRows`: a board with fewer live rows gets no copy (the TenantDO builds its answer fast enough);
 *  - `rebuildAt`: a delta answer with more changed rows queues a new build;
 *  - `maxChanges`: a board with more changed rows is answered in full (and a build is queued);
 *  - `rebuildGapMs`: the least time between two queued builds of a board. */
export const limits = { minRows: 1000, rebuildAt: 300, maxChanges: 1000, rebuildGapMs: 30_000 };
/** A replaced copy stays this long, for a Worker that still reads it. */
export const CLEANUP_DELAY_S = 600;
/** The sweep deletes an object that no row names when it is older than this. */
export const SWEEP_AGE_MS = 86_400_000;

export const BUILD_JOB = "board_cache";
export const CLEANUP_JOB = "board_cache_cleanup";
export const SWEEP_PASS = "board_cache_sweep";
/** `_meta`: set while copies may exist, so the daily sweep wakes only then. */
export const SWEEP_KEY = "board_cache:sweep";

export interface BoardCacheRow {
  board_id: string;
  object_key: string | null;
  seq: number;
  computed_version: number | null;
  shape: string | null;
  row_count: number;
  built_at: string | null;
  build_id: string | null;
  queued_at: string | null;
}

/** Whether this server makes and serves copies: always, unless the platform turned them off for this customer (the
 *  override `flag.board_cache` = false). */
export function cacheOn(ctx: Pick<Ctx, "db">): boolean {
  return entitlements(ctx.db)?.flags?.board_cache !== false;
}

export function objectPrefix(ctx: Pick<Ctx, "tenant">): string {
  return r2Key(ctx, "board-cache/");
}

function cacheRow(ctx: Pick<Ctx, "db">, boardId: string): BoardCacheRow | undefined {
  return ctx.db.raw<BoardCacheRow>("SELECT * FROM board_cache WHERE board_id = ?", boardId)[0];
}

/** The board's change number now: every later change gets a higher one. */
export function currentSeq(ctx: Pick<Ctx, "db">, boardId: string): number {
  return ctx.db.value<number>(`SELECT max(coalesce((SELECT seq FROM board_cache WHERE board_id = ?1), 0),
    coalesce((SELECT max(seq) FROM board_change WHERE board_id = ?1), 0))`, boardId) ?? 0;
}

/** Forget every copy and change, without a clean-up job (the daily sweep deletes the objects): after the whole
 *  database came from elsewhere (a point-in-time restore, a move in, a server restore). Its rows can name objects that
 *  another past of the data made or deleted. */
export function forgetAllCopies(db: Db): void {
  db.tx(() => {
    db.run("DELETE FROM board_cache");
    db.run("DELETE FROM board_change");
  });
}

/** Forget the copies of these boards (all boards: none given). Their objects go after CLEANUP_DELAY_S. */
export function dropBoardCache(ctx: Ctx, boardIds?: string[]): void {
  const where = boardIds ? " WHERE board_id IN (SELECT value FROM json_each(?))" : "";
  const params = boardIds ? [JSON.stringify(boardIds)] : [];
  ctx.db.tx(() => {
    const keys = ctx.db.raw<{ object_key: string | null }>(`SELECT object_key FROM board_cache${where}`, ...params);
    ctx.db.run(`DELETE FROM board_cache${where}`, ...params);
    ctx.db.run(`DELETE FROM board_change${where}`, ...params);
    for (const k of keys) if (k.object_key) enqueue(ctx, CLEANUP_JOB, { key: k.object_key }, { delay: CLEANUP_DELAY_S, maxAttempts: 3 });
  });
}

/** Queue a build of the board, unless one waits or runs, or one was queued in the last limits.rebuildGapMs. The row
 *  goes in now (no copy yet), so the triggers log every change from here on. */
export function queueBuild(ctx: Ctx, boardId: string, now = Date.now()): boolean {
  const row = cacheRow(ctx, boardId);
  if (row?.queued_at && now - Date.parse(row.queued_at) < limits.rebuildGapMs) return false;
  if (ctx.db.value("SELECT 1 FROM job WHERE kind = ? AND ref = ? AND status IN ('pending', 'running')", BUILD_JOB, boardId) !== undefined) return false;
  ctx.db.tx(() => {
    const at = new Date(now).toISOString();
    if (row) ctx.db.run("UPDATE board_cache SET queued_at = ? WHERE board_id = ?", at, boardId);
    else ctx.db.run("INSERT INTO board_cache (board_id, queued_at) VALUES (?, ?)", boardId, at);
    enqueue(ctx, BUILD_JOB, { board_id: boardId }, { maxAttempts: 2 });
  });
  return true;
}

/** The answer to a whole-board query (`isWholeBoardQuery`) of a member with full access:
 *  - `cached`: the copy's key and the rows that changed since it (`skip`: every changed id, live or not);
 *  - `rows`: every live row, from stored and kept values;
 *  - null: the board needs every value computed (`rowsPayload`).
 *  `refuse`: the app Worker could not read the copy (it retries with `x-tsaas-no-board-cache`). */
export type WholeBoardAnswer =
  | { kind: "cached"; key: string; skip: string[]; rows: Record<string, unknown>[]; total: number }
  | { kind: "rows"; rows: Record<string, unknown>[] };

export function serveWholeBoard(ctx: Ctx, board: Board, opts: { refuse?: boolean } = {}): WholeBoardAnswer | null {
  const g = new DataGraph(ctx);
  const cols = wholeBoardPlan(g, board);
  const on = cacheOn(ctx) && board.kind === "board" && !board.deleted_at;
  const row = cacheRow(ctx, board.id);
  if (!cols || !on) {
    if (row) dropBoardCache(ctx, [board.id]);
    if (!cols) return null;
    return { kind: "rows", rows: rowsOf(ctx, g, board, cols, selectRows(ctx, board)) };
  }
  const shape = shapeOf(g, board, cols);
  // `wholeBoardPlan` settled the kept values, which can move the version on: read it again.
  const cv = ctx.db.value<number>("SELECT computed_version FROM board WHERE id = ?", board.id);
  if (row?.object_key && !opts.refuse && row.computed_version === cv && row.shape === shape) {
    const changed = ctx.db.raw<{ row_id: string }>("SELECT row_id FROM board_change WHERE board_id = ? AND seq > ? LIMIT ?",
      board.id, row.seq, limits.maxChanges + 1).map((r) => r.row_id);
    if (changed.length <= limits.maxChanges) {
      const rows = changed.length
        ? rowsOf(ctx, g, board, cols, selectRows(ctx, board, changed))
        : [];
      if (changed.length > limits.rebuildAt) queueBuild(ctx, board.id);
      // The merged answer's rows: the Worker then needs not count the copy's lines.
      const total = Number(ctx.db.value('SELECT count(*) FROM "row" WHERE board_id = ? AND deleted_at IS NULL', board.id) ?? 0);
      return { kind: "cached", key: row.object_key, skip: changed, rows, total };
    }
  }
  const rows = rowsOf(ctx, g, board, cols, selectRows(ctx, board));
  if (rows.length >= limits.minRows) queueBuild(ctx, board.id);
  else if (row) dropBoardCache(ctx, [board.id]);
  return { kind: "rows", rows };
}

/** What a build read, before it stores the copy. */
export interface Prepared {
  board_id: string;
  build_id: string;
  seq: number;
  computed_version: number;
  shape: string;
  lines: string[];
}

/** The synchronous part of a build: mark the row as this build's, note the change number, and make the lines. Null:
 *  the board gets no copy (its row is gone then). */
export function prepareBuild(ctx: Ctx, boardId: string): Prepared | null {
  const board = ctx.db.get<Board>("board", boardId);
  if (!board || board.deleted_at || board.kind !== "board" || !cacheOn(ctx)) {
    dropBoardCache(ctx, [boardId]);
    return null;
  }
  const g = new DataGraph(ctx);
  const cols = wholeBoardPlan(g, board);
  if (!cols) {
    dropBoardCache(ctx, [boardId]);
    return null;
  }
  const buildId = uuid();
  ctx.db.run(`INSERT INTO board_cache (board_id, build_id) VALUES (?1, ?2)
    ON CONFLICT (board_id) DO UPDATE SET build_id = ?2`, boardId, buildId);
  const seq = currentSeq(ctx, boardId);
  const cv = ctx.db.value<number>("SELECT computed_version FROM board WHERE id = ?", boardId) ?? 0;
  const rows = rowsOf(ctx, g, board, cols, selectRows(ctx, board));
  if (rows.length < limits.minRows) {
    dropBoardCache(ctx, [boardId]);
    return null;
  }
  return { board_id: boardId, build_id: buildId, seq, computed_version: cv, shape: shapeOf(g, board, cols), lines: rows.map((r) => JSON.stringify(r)) };
}

/** The last part of a build, after the object is stored: name it, unless the board changed under the build (its row
 *  gone or taken by another build, or a new `computed_version`). Returns whether the copy is now the board's. */
export function finishBuild(ctx: Ctx, p: Prepared, key: string): boolean {
  return ctx.db.tx(() => {
    const row = cacheRow(ctx, p.board_id);
    const cv = ctx.db.value<number>("SELECT computed_version FROM board WHERE id = ?", p.board_id);
    if (!row || row.build_id !== p.build_id || cv !== p.computed_version) {
      if (row?.build_id === p.build_id) ctx.db.run("UPDATE board_cache SET build_id = NULL WHERE board_id = ?", p.board_id);
      enqueue(ctx, CLEANUP_JOB, { key }, { maxAttempts: 3 });
      return false;
    }
    ctx.db.run(`UPDATE board_cache SET object_key = ?, seq = ?, computed_version = ?, shape = ?, row_count = ?, built_at = ?,
      build_id = NULL WHERE board_id = ?`, key, p.seq, p.computed_version, p.shape, p.lines.length, nowIso(), p.board_id);
    ctx.db.run("DELETE FROM board_change WHERE board_id = ? AND seq <= ?", p.board_id, p.seq);
    if (row.object_key && row.object_key !== key) enqueue(ctx, CLEANUP_JOB, { key: row.object_key }, { delay: CLEANUP_DELAY_S, maxAttempts: 3 });
    if (!ctx.db.meta(SWEEP_KEY)) ctx.db.setMeta(SWEEP_KEY, nowIso());
    return true;
  });
}

/** Build and store a copy of the board. */
export async function buildBoardCache(ctx: Ctx, boardId: string): Promise<boolean> {
  const p = prepareBuild(ctx, boardId);
  if (!p) return false;
  const key = r2Key(ctx, `board-cache/${boardId}/${uuid()}.ndjson`);
  await ctx.env.FILES.put(key, copyText(p.lines), {
    httpMetadata: { contentType: "application/x-ndjson" },
    customMetadata: { format: FORMAT, board: boardId, seq: String(p.seq), cv: String(p.computed_version), rows: String(p.lines.length) },
  });
  return finishBuild(ctx, p, key);
}

registerJob(BUILD_JOB, async (ctx, payload) => {
  await buildBoardCache(ctx, String(payload.board_id));
});

registerJob(CLEANUP_JOB, async (ctx, payload) => {
  const key = String(payload.key);
  if (!key.startsWith(objectPrefix(ctx))) return;
  if (ctx.db.value("SELECT 1 FROM board_cache WHERE object_key = ?", key) !== undefined) return;
  await ctx.env.FILES.delete(key);
});

/** Delete the objects older than SWEEP_AGE_MS that no row names, and rows that never got a copy. Returns the objects
 *  deleted. */
export async function sweep(ctx: Ctx, now = Date.now()): Promise<number> {
  const stale = new Date(now - SWEEP_AGE_MS).toISOString();
  ctx.db.run("DELETE FROM board_cache WHERE object_key IS NULL AND build_id IS NULL AND (queued_at IS NULL OR queued_at < ?)", stale);
  // Changes of a board without a copy row (a board that was deleted, or whose row went) are read by no answer.
  ctx.db.run("DELETE FROM board_change WHERE board_id NOT IN (SELECT board_id FROM board_cache)");
  const named = new Set(ctx.db.raw<{ k: string }>("SELECT object_key AS k FROM board_cache WHERE object_key IS NOT NULL").map((r) => r.k));
  const old: string[] = [];
  let left = 0;
  let cursor: string | undefined;
  // Other databases write copies under the same prefix (src/edition.ts `sharedBucket`): then only the copies of this
  // database's boards are this sweep's. A copy of a board that no database knows stays until the customer is deleted.
  const prefix = objectPrefix(ctx);
  const mine = edition.sharedBucket?.(ctx.db) ? new Set(ctx.db.raw<{ id: string }>("SELECT id FROM board").map((b) => b.id)) : null;
  do {
    const page = await ctx.env.FILES.list({ prefix, cursor });
    for (const o of page.objects) {
      if (mine && !mine.has(o.key.slice(prefix.length).split("/")[0])) continue;
      if (named.has(o.key)) left++;
      else if (now - o.uploaded.getTime() > SWEEP_AGE_MS) old.push(o.key);
      else left++;
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  for (let i = 0; i < old.length; i += 1000) await ctx.env.FILES.delete(old.slice(i, i + 1000));
  if (!left && ctx.db.value("SELECT 1 FROM board_cache LIMIT 1") === undefined) ctx.db.run("DELETE FROM _meta WHERE key = ?", SWEEP_KEY);
  return old.length;
}

registerPass({
  name: SWEEP_PASS,
  everySeconds: 86_400,
  due: (ctx, lastRun) => {
    if (!ctx.db.meta(SWEEP_KEY)) return null;
    return lastRun ? Date.parse(lastRun) + 86_400_000 : Date.now() + 86_400_000;
  },
  run: async (ctx) => void (await sweep(ctx)),
});
