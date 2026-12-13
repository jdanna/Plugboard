/** Retention (services/retention.py): an hourly pass prunes history and logs by the limits in the customer's settings
 *  (`instance.retention`), and empties the trash. Item history keeps the last edits of each item, whole; near a full
 *  database it keeps fewer (`historyEdits`).
 *
 *  Nothing a pending job still needs is pruned: automation runs for events whose `run_automations` job hasn't finished
 *  (the run is how a retry knows to skip) or of a scheduled firing still going (`run_schedule`), and deliveries that are
 *  pending or have a delivery job queued.
 *
 *  The original deleted in batches, one transaction each, so a first run over a big table held no long locks, and took
 *  an advisory lock so one worker pruned at a time. A TenantDO has one writer and small tables: each limit is one
 *  statement, and the pass runs from the one alarm. */
import { dropBoardCache } from "../boardCache/index";
import type { Ctx } from "../ctx";
import { ids, nowIso } from "../db/sql";
import { Defer, registerJob, registerPass } from "../jobs";
import type { Dashboard, Pane, WorkspaceMember } from "../models";
import { Visibility } from "./access";
import { r2Key } from "../storage";
import { enqueue } from "./events";
import { markForCheck, previewKeys } from "./files";
import { DB_LIMIT_BYTES } from "./entitlements";
import { retention } from "./instance";
import { forgetPages } from "./layouts";
import * as nav from "./nav";
import { prune as pruneResets } from "./passwordResets";
import { handOverLeft } from "./handOver";

/** kind → [table, age column, partition for `count` (null: newest overall), which rows are this kind, which may go now] */
export const TARGETS: Record<string, [string, string, string | null, string, string]> = {
  row_activity: ["row_activity", "created_at", "t.row_id", "1", "1"],
  notifications: ["notification", "created_at", "t.user_id", "1", "1"],
  // A scheduled firing's runs (its job's ref is the automation) are how its next slice or retry skips items that ran.
  // A run left `running` for a day has no job that still runs it (a Worker stop before housekeeping marked it).
  automation_runs: ["automation_run", "started_at", "t.automation_id", "1", `
    (t.status <> 'running' OR t.started_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 day')) AND NOT EXISTS (
      SELECT 1 FROM job j WHERE j.ref IS NOT NULL AND j.status IN ('pending', 'running')
      AND ((j.kind = 'run_automations' AND j.ref = t.event_id) OR (j.kind = 'run_schedule' AND j.ref = t.automation_id)))`],
  webhook_deliveries: ["webhook_delivery", "created_at", "COALESCE(t.subscription_id, t.automation_id)", "1", `
    t.status <> 'pending' AND NOT EXISTS (
      SELECT 1 FROM job j WHERE j.kind = 'deliver_webhook' AND j.ref = CAST(t.id AS TEXT)
      AND j.ref IS NOT NULL AND j.status IN ('pending', 'running'))`],
  audit_events: ["audit_event", "at", null, "1", "1"],
  failed_jobs: ["job", "finished_at", null, "t.status = 'failed'", "1"],
  finished_jobs: ["job", "finished_at", null, "t.status = 'done'", "1"],
};
/** Partitions (rows, automations, webhooks) trimmed per statement. */
const CHUNK = 200;
/** Instance setting: when row history was last trimmed per row, and to what count. */
export const STATE_KEY = "retention_state";
/** Rows with history since the last pass, less this, are checked again. */
const OVERLAP_MS = 3_600_000;
/** Files kept in a service, per sweep: each is a request there. */
const REMOTE_BATCH = 100;
/** Files the orphan sweep looks at per pass (flagged files, and files whose deletion is due). The sweep reads the rows
 *  that can hold a file once per pass, whatever this number is, so the number bounds only the list of ids (2,000 ids
 *  are about 80 kB) and the writes of one pass. More files wait for the next pass, an hour later: 48,000 a day. */
export const SWEEP_FILES = 2000;
/** Instance setting: the id of the last service file the sweep tried, so that files it cannot move now (no connection)
 *  do not keep the next ones from their turn. */
const REMOTE_CURSOR_KEY = "retention_remote_cursor";
/** The shape of a file id that the one-scan check can find in a text. Any other id is checked with REFERENCED. */
const CANONICAL_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Every place in a text where an id of that shape starts (a lookahead, so ids that overlap are all found). */
const IDS_IN_TEXT = /(?=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}))/g;
const DAY_MS = 86_400_000;

/** Run a DELETE and count the rows it removed (`rowsWritten` counts index entries too). */
function del(ctx: Ctx, sql: string, ...params: (string | number | null)[]): number {
  return ctx.db.raw(`${sql} RETURNING 1`, ...params).length;
}

/** `since`: only partitions with an entry newer than this can be over `count` (the rest were trimmed already). */
export function prune(ctx: Ctx, kind: string, days: number | null | undefined, count: number | null | undefined, opts: { since?: string | null } = {}): number {
  const [table, age, partition, scope, prunable] = TARGETS[kind];
  let n = 0;
  if (days !== null && days !== undefined) {
    n += del(ctx, `DELETE FROM ${table} WHERE id IN (SELECT t.id FROM ${table} t WHERE ${scope} AND t.${age} < ? AND ${prunable})`,
      new Date(Date.now() - days * DAY_MS).toISOString());
  }
  if (count === null || count === undefined) return n;
  const newestFirst = `ORDER BY t.${age} DESC NULLS FIRST, t.id DESC`;
  if (partition === null) {
    return n + del(ctx, `DELETE FROM ${table} WHERE id IN (
      SELECT k.id FROM (SELECT t.id, (${prunable}) AS prunable, row_number() OVER (${newestFirst}) AS rn FROM ${table} t WHERE ${scope}) k
      WHERE k.rn > ? AND k.prunable)`, count);
  }
  // Find the partitions over the limit first (an index scan), then trim them a chunk at a time, so a big table isn't
  // re-ranked in full.
  const since = opts.since ?? null;
  const recent = since === null ? "" : ` AND ${partition} IN (SELECT ${partition} FROM ${table} t WHERE t.${age} > ?)`;
  const keys = ctx.db.raw<{ k: string | number | null }>(
    `SELECT ${partition} AS k FROM ${table} t WHERE ${scope}${recent} GROUP BY 1 HAVING count(*) > ?`, ...(since === null ? [count] : [since, count]),
  ).map((r) => r.k).filter((k): k is string | number => k !== null);
  for (let i = 0; i < keys.length; i += CHUNK) {
    n += del(ctx, `DELETE FROM ${table} WHERE id IN (
      SELECT k.id FROM (SELECT t.id, (${prunable}) AS prunable, row_number() OVER (PARTITION BY ${partition} ${newestFirst}) AS rn
                        FROM ${table} t WHERE ${scope} AND ${partition} IN (SELECT value FROM json_each(?))) k
      WHERE k.rn > ? AND k.prunable)`, ids(keys.slice(i, i + CHUNK)), count);
  }
  return n;
}

/** A row's value under a column's id, as JSON. */
const CELL = `'$."' || f.id || '"'`;
/** The ids of the files a Files column's value lists (`[{"id": …}, …]`), one per row of `e`. */
const FILE_ITEMS = `json_each(CASE WHEN json_type(r.data, ${CELL}) = 'array' THEN json_extract(r.data, ${CELL}) ELSE '[]' END) e`;
const ITEM_ID = "CASE WHEN e.type = 'object' THEN json_extract(e.value, '$.id') END";

// A Files column value is [{"id": …}, …] under the field id; it's matched like file downloads do, across every board of
// the file's workspace (trashed rows and boards included: restoring them brings their files back). Notebooks list the
// files they show in `file_ids` (trashed notebooks count too). Long texts name the files they show by id.
const REFERENCED = `(EXISTS (
    SELECT 1 FROM field f JOIN board b ON b.id = f.board_id JOIN "row" r ON r.board_id = f.board_id, ${FILE_ITEMS}
    WHERE f.type = 'file' AND b.workspace_id = sf.workspace_id AND ${ITEM_ID} = sf.id)
  OR EXISTS (SELECT 1 FROM notebook n, json_each(n.file_ids) e WHERE n.workspace_id = sf.workspace_id AND e.value = sf.id)
  OR EXISTS (
    SELECT 1 FROM field f JOIN board b ON b.id = f.board_id JOIN "row" r ON r.board_id = f.board_id
    WHERE f.type = 'long_text' AND b.workspace_id = sf.workspace_id
    AND json_type(r.data, ${CELL}) = 'text' AND instr(json_extract(r.data, ${CELL}), sf.id) > 0))`;

/** Files a Files column keeps in a service (services/fileStorage.ts sets these when it loads). Until it does, such files
 *  stay as they are. */
export const remoteStorage: {
  /** Whether the file's column wants files no item holds any more deleted from the service. */
  deletesRemoved?: (ctx: Ctx, remote: Record<string, any>) => boolean;
  /** Move the file to the service's trash; throws when the service can't take it now. */
  trash?: (ctx: Ctx, workspaceId: string, remote: Record<string, any>) => Promise<void>;
  /** The error that means "no working connection" (a state, not a failure). */
  isUnavailable?: (e: unknown) => boolean;
} = {};

async function deleteObjects(ctx: Ctx, storageKeys: string[]): Promise<void> {
  // Every customer shares the bucket: objects live under this customer's prefix (src/storage.ts).
  const keys = storageKeys.map((k) => r2Key(ctx, k));
  for (let i = 0; i < keys.length; i += 1000) {
    try {
      await ctx.env.FILES.delete(keys.slice(i, i + 1000));
    } catch (e) {
      console.warn("couldn't delete stored objects:", e);
    }
  }
}

/** Which of these files a row or a notebook of the file's workspace still holds, by the rules of REFERENCED, as a set
 *  of file ids.
 *
 *  REFERENCED answers for one file with a scan of every row that can hold a file. This function answers for all the
 *  files with one scan: it reads each Files value, each notebook's list and each long text once, and looks each id up
 *  in the set of candidates. Only ids are kept in memory; the texts pass one at a time. It reads only the boards and
 *  notebooks of the files' workspaces: a file of workspace A never costs a read of workspace B.
 *
 *  Call it in the same synchronous stretch as the write that uses its answer: no request runs in between, so the
 *  answer is still true at the write. */
export function referencedFiles(ctx: Ctx, files: { id: string; workspace_id: string }[]): Set<string> {
  const held = new Set<string>();
  if (!files.length) return held;
  const workspaceOf = new Map(files.map((f) => [f.id, f.workspace_id]));
  const spaces = ids(new Set(workspaceOf.values()));
  heldInRows(ctx, workspaceOf, { workspaces: spaces }, held);
  heldInNotebooks(ctx, workspaceOf, spaces, held);
  // An id of another shape (none is made here; an import could bring one) is not found by the text scan: ask REFERENCED.
  for (const f of files) {
    if (!CANONICAL_ID.test(f.id) && !held.has(f.id) && ctx.db.value(`SELECT 1 FROM stored_file sf WHERE sf.id = ? AND ${REFERENCED}`, f.id)) held.add(f.id);
  }
  return held;
}

/** Add to `held` the candidates (file id → workspace) that a Files value or a long text of a row holds. `scope`: the
 *  boards of these workspaces (a JSON list), or one board. */
function heldInRows(ctx: Ctx, workspaceOf: Map<string, string>, scope: { workspaces: string } | { board: string }, held: Set<string>): void {
  const take = (workspaceId: unknown, id: unknown) => {
    if (typeof id === "string" && workspaceOf.get(id) === workspaceId) held.add(id);
  };
  const [where, param] = "board" in scope ? ["b.id = ?", scope.board] : ["b.workspace_id IN (SELECT value FROM json_each(?))", scope.workspaces];
  const list = ids(workspaceOf.keys());
  // Files columns. The join order is fixed (CROSS JOIN): the boards, their columns, their rows, each row's items.
  for (const r of ctx.db.raw<{ w: string; id: string }>(`
      SELECT DISTINCT b.workspace_id AS w, ${ITEM_ID} AS id
      FROM board b CROSS JOIN field f ON f.board_id = b.id CROSS JOIN "row" r ON r.board_id = f.board_id, ${FILE_ITEMS}
      WHERE ${where} AND f.type = 'file' AND ${ITEM_ID} IN (SELECT value FROM json_each(?))`, param, list)) take(r.w, r.id);
  // A Durable Object refuses a LIKE or GLOB pattern longer than 50 bytes: keep this one short.
  // Long texts name files by id anywhere in the text. A text is read only when it can hold an id (the GLOB), and one
  // at a time (the cursor), so a board of long texts is never in memory as a whole.
  const texts = ctx.db.sql.exec(`
      SELECT b.workspace_id AS w, json_extract(r.data, ${CELL}) AS t
      FROM board b CROSS JOIN field f ON f.board_id = b.id CROSS JOIN "row" r ON r.board_id = f.board_id
      WHERE ${where} AND f.type = 'long_text' AND json_type(r.data, ${CELL}) = 'text'
        AND json_extract(r.data, ${CELL}) GLOB '*-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-*'`, param);
  for (const r of texts) {
    for (const m of String(r.t).matchAll(IDS_IN_TEXT)) take(r.w, m[1]);
  }
}

/** Add to `held` the candidates that a notebook of these workspaces (a JSON list) lists. */
function heldInNotebooks(ctx: Ctx, workspaceOf: Map<string, string>, workspaces: string, held: Set<string>): void {
  for (const r of ctx.db.raw<{ w: string; id: string }>(`
      SELECT DISTINCT n.workspace_id AS w, e.value AS id FROM notebook n, json_each(n.file_ids) e
      WHERE n.workspace_id IN (SELECT value FROM json_each(?)) AND e.value IN (SELECT value FROM json_each(?))`, workspaces, ids(workspaceOf.keys()))) {
    if (workspaceOf.get(r.id) === r.w) held.add(r.id);
  }
}

interface Candidate {
  id: string;
  workspace_id: string;
  storage_key: string;
  unreferenced_since: string | null;
  needs_check: number;
  remote: string | null;
}

/** Mark files no row or notebook holds (`unreferenced_since`), unmark ones that are back, and delete those unreferenced
 *  for `days`. Database rows go first; R2 deletes are best effort, since a stray object is harmless and a dangling row
 *  isn't.
 *
 *  A pass looks at no more than SWEEP_FILES files, and reads the rows that can hold a file once (`referencedFiles`):
 *  - files that may have changed: new ones and those a row or notebook dropped (`needs_check`, see
 *    `files.markForCheck`). The check clears the flag, so each pass takes the next ones;
 *  - files whose deletion is due (unreferenced for `days`), oldest first. This is the one more check that a marked
 *    file gets, immediately before it goes: a file that is held again is unmarked and stays.
 *  A marked file that is not due and not flagged is not checked again: nothing about it can have changed that matters
 *  before its deletion is due.
 *
 *  The check and the delete are one transaction with no await between them, so no file that is still held is deleted.
 *
 *  The scan reads only the boards of the files' workspaces. When they hold more than `sweepLimits.syncRows` rows, the pass does
 *  not read them in one stretch: it queues the job SWEEP_JOB, which reads one board in each slice (see `sweepSlice`). */
export async function sweepFiles(ctx: Ctx, days: number | null | undefined): Promise<number> {
  const cutoff = days === null || days === undefined ? null : new Date(Date.now() - days * DAY_MS).toISOString();
  const columns = "id, workspace_id, storage_key, unreferenced_since, needs_check, remote";
  const sliced = sweepRunning(ctx);
  // Its own transaction: a sweep that fails does not take the walk's cursor back.
  if (!sliced) ctx.db.tx(() => recheckSome(ctx));
  const gone = sliced ? [] : ctx.db.tx(() => {
    // A sliced sweep that stopped for good leaves its files "in check": flag them again.
    ctx.db.run(`UPDATE stored_file SET needs_check = 1 WHERE needs_check = ${IN_CHECK}`);
    ctx.db.run("DELETE FROM _meta WHERE key = ?", SWEEP_STATE);
    const found = new Map<string, Candidate>();
    // The partial index ix_stored_file_to_check holds only flagged and marked files.
    for (const f of ctx.db.raw<Candidate>(`SELECT ${columns} FROM stored_file WHERE needs_check = 1 ORDER BY id LIMIT ?`, SWEEP_FILES)) found.set(f.id, f);
    if (cutoff !== null && found.size < SWEEP_FILES) {
      for (const f of ctx.db.raw<Candidate>(`SELECT ${columns} FROM stored_file
          WHERE unreferenced_since < ? AND needs_check = 0 AND remote IS NULL ORDER BY unreferenced_since, id LIMIT ?`, cutoff, SWEEP_FILES - found.size)) found.set(f.id, f);
    }
    if (!found.size) return [];
    const files = [...found.values()];
    const spaces = [...new Set(files.map((f) => f.workspace_id))];
    const boards = holdingBoards(ctx, spaces);
    if (rowsAtLeast(ctx, boards, sweepLimits.syncRows + 1) > sweepLimits.syncRows) {
      // Too many rows for one stretch: the job reads them a board at a time.
      ctx.db.run(`UPDATE stored_file SET needs_check = ${IN_CHECK} WHERE id IN (SELECT value FROM json_each(?))`, ids(files.map((f) => f.id)));
      ctx.db.setMeta(SWEEP_STATE, { boards, next: 0, workspaces: spaces, cutoff } satisfies SweepState);
      enqueue(ctx, SWEEP_JOB, {}, { maxAttempts: 3 });
      return [];
    }
    return settleFiles(ctx, files, referencedFiles(ctx, files), cutoff);
  });
  if (cutoff === null) return 0;
  await deleteObjects(ctx, gone.flatMap((k) => [k, ...previewKeys(k)]));
  return gone.length + await sweepRemote(ctx, cutoff);
}

/** Unmark the held files, mark the others, and delete those whose deletion is due. Returns the storage keys of the
 *  deleted files. Call it in the transaction of the check that gave `held`. */
function settleFiles(ctx: Ctx, files: Candidate[], held: Set<string>, cutoff: string | null): string[] {
  const back: string[] = [], lost: string[] = [], due: Candidate[] = [];
  for (const f of files) {
    if (held.has(f.id)) back.push(f.id);
    else if (cutoff !== null && f.remote === null && f.unreferenced_since !== null && f.unreferenced_since < cutoff) due.push(f);
    else lost.push(f.id);
  }
  if (back.length) ctx.db.run("UPDATE stored_file SET unreferenced_since = NULL, needs_check = 0 WHERE id IN (SELECT value FROM json_each(?))", ids(back));
  if (lost.length) {
    ctx.db.run("UPDATE stored_file SET unreferenced_since = COALESCE(unreferenced_since, ?), needs_check = 0 WHERE id IN (SELECT value FROM json_each(?))",
      nowIso(), ids(lost));
  }
  if (due.length) ctx.db.run("DELETE FROM stored_file WHERE id IN (SELECT value FROM json_each(?))", ids(due.map((f) => f.id)));
  return due.map((f) => f.storage_key);
}

// ── the sliced sweep (PERF-5) ──
/** `syncRows`: a sweep whose files' workspaces hold more rows than this reads them in slices. An object, so a test can
 *  lower it. */
export const sweepLimits = { syncRows: 20_000 };
/** The job of a sliced sweep. */
export const SWEEP_JOB = "file_sweep";
/** `_meta`: the state of the sliced sweep that runs. */
const SWEEP_STATE = "file_sweep";
/** `stored_file.needs_check` of a file that a sliced sweep checks now. A write that names the file sets 0
 *  (`files.markHeld`), a drop sets 1 (`files.markForCheck`): the last slice decides only for the files still at 2. */
export const IN_CHECK = 2;
/** The rows that one slice reads before it stops for the next (at least one board). A count and not a time: on a
 *  deployed Worker `Date.now()` does not move during synchronous work. */
export const SLICE_ROWS = 5000;

interface SweepState {
  boards: string[];
  next: number;
  workspaces: string[];
  cutoff: string | null;
}

function sweepRunning(ctx: Ctx): boolean {
  return ctx.db.value("SELECT 1 FROM job WHERE kind = ? AND status IN ('pending', 'running') LIMIT 1", SWEEP_JOB) !== undefined;
}

/** The boards (live or in the trash) of these workspaces that have a Files or a long-text column. */
function holdingBoards(ctx: Ctx, workspaces: string[]): string[] {
  return ctx.db.raw<{ id: string }>(`SELECT DISTINCT b.id FROM board b JOIN field f ON f.board_id = b.id
    WHERE b.workspace_id IN (SELECT value FROM json_each(?)) AND f.type IN ('file', 'long_text') ORDER BY b.id`, ids(workspaces)).map((r) => r.id);
}

/** The rows of these boards, counted up to `most`, so a count never reads more than that. */
function rowsAtLeast(ctx: Ctx, boards: string[], most: number): number {
  if (!boards.length) return 0;
  return Number(ctx.db.value(`SELECT count(*) FROM (SELECT 1 FROM "row" WHERE board_id IN (SELECT value FROM json_each(?)) LIMIT ?)`, ids(boards), most) ?? 0);
}

/** One slice of a sliced sweep: read boards for the files in check until `maxRows` rows (SLICE_ROWS) are read. A held file leaves the check
 *  at once (in the same stretch as its read). The last slice reads the notebooks and settles the files that are still in
 *  check: one that is due gets a new check of its workspace first, in the transaction that deletes it, because a write
 *  between two slices (a copy of a row, for example) can have put it on a board that a slice read already. Returns
 *  true when there is more to do. */
export function sweepSlice(ctx: Ctx, maxRows = SLICE_ROWS): { more: boolean; gone: string[] } {
  return ctx.db.tx(() => {
    const s = ctx.db.meta<SweepState>(SWEEP_STATE);
    if (!s) return { more: false, gone: [] };
    let read = 0;
    const left = () => new Map(ctx.db.raw<{ id: string; workspace_id: string }>(
      `SELECT id, workspace_id FROM stored_file WHERE needs_check = ${IN_CHECK} AND workspace_id IN (SELECT value FROM json_each(?))`, ids(s.workspaces))
      .map((f) => [f.id, f.workspace_id]));
    let candidates = left();
    while (s.next < s.boards.length && candidates.size) {
      const held = new Set<string>();
      read += Number(ctx.db.value('SELECT count(*) FROM "row" WHERE board_id = ?', s.boards[s.next]) ?? 0);
      heldInRows(ctx, candidates, { board: s.boards[s.next] }, held);
      if (held.size) {
        ctx.db.run(`UPDATE stored_file SET needs_check = 0, unreferenced_since = NULL WHERE needs_check = ${IN_CHECK} AND id IN (SELECT value FROM json_each(?))`, ids(held));
        for (const id of held) candidates.delete(id);
      }
      s.next++;
      if (read >= maxRows && s.next < s.boards.length) {
        ctx.db.setMeta(SWEEP_STATE, s);
        return { more: true, gone: [] };
      }
    }
    // The last slice.
    candidates = left();
    const held = new Set<string>();
    heldInNotebooks(ctx, candidates, ids(s.workspaces), held);
    const files = ctx.db.raw<Candidate>(`SELECT id, workspace_id, storage_key, unreferenced_since, needs_check, remote FROM stored_file
      WHERE needs_check = ${IN_CHECK} AND workspace_id IN (SELECT value FROM json_each(?))`, ids(s.workspaces));
    const due = files.filter((f) => !held.has(f.id) && s.cutoff !== null && f.remote === null && f.unreferenced_since !== null && f.unreferenced_since < s.cutoff);
    for (const id of referencedFiles(ctx, due)) held.add(id);
    // A file of another shape than CANONICAL_ID is checked one at a time.
    for (const f of files) {
      if (!CANONICAL_ID.test(f.id) && !held.has(f.id) && ctx.db.value(`SELECT 1 FROM stored_file sf WHERE sf.id = ? AND ${REFERENCED}`, f.id)) held.add(f.id);
    }
    const gone = settleFiles(ctx, files, held, s.cutoff);
    ctx.db.run("DELETE FROM _meta WHERE key = ?", SWEEP_STATE);
    return { more: false, gone };
  });
}

registerJob(SWEEP_JOB, async (ctx) => {
  const { more, gone } = sweepSlice(ctx);
  if (gone.length) await deleteObjects(ctx, gone.flatMap((k) => [k, ...previewKeys(k)]));
  if (more) throw new Defer(0, { reason: "the next slice of the file sweep" });
});

// ── files that no check will see again (DATA-1) ──
/** `_meta`: where the one-time check of old files goes on (`{ w, r }`: the workspace and the rowid of the last file), or
 *  `"done"`. */
const RECHECK_KEY = "file_sweep:recheck";
/** Files that the one-time check flags in one pass. */
export const RECHECK_BATCH = 500;

/** Before the purge flagged the files of long texts, a file that only a purged item's long text named kept no flag and
 *  no mark, and no sweep looked at it again. This one-time walk flags every file without a flag, a mark or a service,
 *  RECHECK_BATCH in a pass, in the order of the workspaces (the index `ix_stored_file_workspace_id`), so the check of
 *  one pass reads few workspaces. It ends with `"done"`. */
export function recheckSome(ctx: Ctx): number {
  const at = ctx.db.meta<{ w: string; r: number } | "done">(RECHECK_KEY);
  if (at === "done") return 0;
  // The sweep checks SWEEP_FILES flagged files in a pass: the walk waits while the files it flagged are still there.
  if (Number(ctx.db.value("SELECT count(*) FROM (SELECT 1 FROM stored_file WHERE needs_check = 1 LIMIT ?)", RECHECK_BATCH)) >= RECHECK_BATCH) return 0;
  const from = at ?? { w: "", r: 0 };
  const batch = ctx.db.raw<{ w: string; r: number }>(`SELECT workspace_id AS w, rowid AS r FROM stored_file INDEXED BY ix_stored_file_workspace_id
    WHERE (workspace_id, rowid) > (?, ?) ORDER BY workspace_id, rowid LIMIT ?`, from.w, from.r, RECHECK_BATCH);
  if (!batch.length) {
    ctx.db.setMeta(RECHECK_KEY, "done");
    return 0;
  }
  const last = batch[batch.length - 1];
  const n = ctx.db.run(`UPDATE stored_file SET needs_check = 1 WHERE rowid IN (SELECT value FROM json_each(?))
    AND needs_check = 0 AND unreferenced_since IS NULL AND remote IS NULL`, JSON.stringify(batch.map((b) => b.r)));
  ctx.db.setMeta(RECHECK_KEY, batch.length < RECHECK_BATCH ? "done" : { w: last.w, r: last.r });
  return n;
}

/** Files a Files column kept in a service that no item holds any more: their rows go, and the files themselves go to the
 *  service's trash (restorable there for a while) only when their column says so (`deletes_removed`); otherwise they stay
 *  in the service. One the service can't take now (no working connection, the service down) stays as it is until a later
 *  sweep.
 *
 *  A sweep takes REMOTE_BATCH files, in the order of their ids, from where the last sweep stopped (a cursor), so files
 *  that cannot go now do not hold the others back. It reads the rows once before the requests to the service (a file
 *  that is held again is unmarked), and once after them, in the transaction that deletes the records. */
async function sweepRemote(ctx: Ctx, cutoff: string): Promise<number> {
  const { deletesRemoved, trash, isUnavailable } = remoteStorage;
  if (!deletesRemoved || !trash) return 0;
  type Remote = { id: string; workspace_id: string; storage_key: string; remote: Record<string, any> | null };
  const after = ctx.db.one<{ value: string }>("instance_setting", "SELECT value FROM instance_setting WHERE key = ?", REMOTE_CURSOR_KEY)?.value ?? "";
  const pick = (from: string) => ctx.db.all<Remote>("stored_file",
    `SELECT sf.id, sf.workspace_id, sf.storage_key, sf.remote FROM stored_file sf
     WHERE sf.unreferenced_since < ? AND sf.remote IS NOT NULL AND sf.id > ? ORDER BY sf.id LIMIT ${REMOTE_BATCH}`, cutoff, from);
  let found = pick(typeof after === "string" ? after : "");
  if (!found.length && after) found = pick("");
  if (!found.length) return 0;
  const todo = ctx.db.tx(() => {
    const held = referencedFiles(ctx, found);
    const back = found.filter((f) => held.has(f.id)).map((f) => f.id);
    if (back.length) ctx.db.run("UPDATE stored_file SET unreferenced_since = NULL, needs_check = 0 WHERE id IN (SELECT value FROM json_each(?))", ids(back));
    // A full batch: the next sweep goes on after it. A short one was the end of the list: the next starts over.
    ctx.db.run("INSERT INTO instance_setting (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
      REMOTE_CURSOR_KEY, JSON.stringify(found.length < REMOTE_BATCH ? "" : found[found.length - 1].id), nowIso());
    return found.filter((f) => !held.has(f.id));
  });
  const sent: Remote[] = [];
  for (const f of todo) {
    const remote = f.remote ?? {};
    try {
      // The service first: the record stays if it can't take the file now.
      if (deletesRemoved(ctx, remote)) await trash(ctx, f.workspace_id, remote);
      sent.push(f);
    } catch (e) {
      // No connection to the account (removed, not made again) is a state, not a failure: quiet until there's one.
      (isUnavailable?.(e) ? console.info : console.warn)(`couldn't move file ${f.id} to the ${remote.provider} trash:`, e);
    }
  }
  if (!sent.length) return 0;
  // Awaiting let requests in, so the records are checked again before they go, in the transaction that deletes them.
  const gone = ctx.db.tx(() => {
    const held = referencedFiles(ctx, sent);
    const free = sent.filter((f) => !held.has(f.id)).map((f) => f.id);
    if (!free.length) return [];
    return ctx.db.raw<{ storage_key: string }>(
      "DELETE FROM stored_file WHERE id IN (SELECT value FROM json_each(?)) AND unreferenced_since < ? RETURNING storage_key", ids(free), cutoff).map((r) => r.storage_key);
  });
  await deleteObjects(ctx, gone.flatMap((k) => previewKeys(k)));
  return gone.length;
}

/** Sessions and verification values of the sign-in library (Better Auth) that have expired. The library removes an
 *  expired session only when someone presents it again, so the tables otherwise only grow. */
export function pruneAuth(ctx: Ctx): number {
  const now = nowIso();
  return ctx.db.tx(() => del(ctx, "DELETE FROM session WHERE expiresAt < ?", now) + del(ctx, "DELETE FROM verification WHERE expiresAt < ?", now));
}

/** Purges rows (`where` on `r`), flagging the files they held for the orphan sweep: those of their Files values and
 *  those that their long texts name (DATA-1). The texts pass one at a time (a cursor), so a board of long texts is
 *  never in memory as a whole. */
function purgeRows(ctx: Ctx, where: string, param: string): number {
  ctx.db.run(`UPDATE stored_file SET needs_check = 1 WHERE id IN (
    SELECT ${ITEM_ID} FROM "row" r JOIN field f ON f.board_id = r.board_id AND f.type = 'file', ${FILE_ITEMS} WHERE ${where})`, param);
  const named = new Set<string>();
  const texts = ctx.db.sql.exec(`SELECT json_extract(r.data, ${CELL}) AS t FROM "row" r JOIN field f ON f.board_id = r.board_id AND f.type = 'long_text'
    WHERE ${where} AND json_type(r.data, ${CELL}) = 'text' AND json_extract(r.data, ${CELL}) GLOB '*-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-*'`, param);
  for (const r of texts) for (const m of String(r.t).matchAll(IDS_IN_TEXT)) named.add(m[1]);
  if (named.size) markForCheck(ctx, named);
  return del(ctx, `DELETE FROM "row" AS r WHERE ${where}`, param);
}

/** Delete boards, rows, notebooks and panes trashed more than `days` ago, for good, and every reference to the pages:
 *  member grants and home and pane widgets. A board's rows (and its subitems board's) go first; fields, groups, views,
 *  automations and links go with the board. Files the purged rows held are left to the orphan sweep. */
export function pruneTrash(ctx: Ctx, days: number | null | undefined): number {
  if (days === null || days === undefined) return 0;
  const cutoff = new Date(Date.now() - days * DAY_MS).toISOString();
  return ctx.db.tx(() => {
    let n = 0;
    const boards = ctx.db.raw<{ id: string; workspace_id: string; kind: string }>("SELECT id, workspace_id, kind FROM board WHERE deleted_at < ?", cutoff);
    const subs = new Map(boards.length
      ? ctx.db.raw<{ parent_board_id: string; id: string }>("SELECT parent_board_id, id FROM board WHERE parent_board_id IN (SELECT value FROM json_each(?))",
        ids(boards.map((b) => b.id))).map((s) => [s.parent_board_id, s.id] as const)
      : []);
    const purged = new Map<string, { boards: Set<string>; notebooks: Set<string>; panes: Set<string> }>();
    const pages = (ws: string) => {
      if (!purged.has(ws)) purged.set(ws, { boards: new Set(), notebooks: new Set(), panes: new Set() });
      return purged.get(ws)!;
    };
    // Their copies (src/boardCache/) go too. A board trashed before the trash dropped its copy still has one.
    if (boards.length) dropBoardCache(ctx, [...boards.map((b) => b.id), ...subs.values()]);
    for (const b of boards) {
      // Subitems before their parents.
      for (const target of [subs.get(b.id), b.id]) if (target) n += purgeRows(ctx, "r.board_id = ?", target);
      ctx.db.run("DELETE FROM board WHERE id = ?", b.id);
      if (b.kind === "board") pages(b.workspace_id).boards.add(b.id);
    }
    // Rows trashed on their own; subitems trashed with their parent share its `deleted_at` and go with it.
    n += purgeRows(ctx, "r.deleted_at < ?", cutoff);
    for (const nb of ctx.db.all<{ id: string; workspace_id: string; file_ids: string[] }>("notebook",
      "DELETE FROM notebook WHERE deleted_at < ? RETURNING id, workspace_id, file_ids", cutoff)) {
      markForCheck(ctx, nb.file_ids ?? []);
      pages(nb.workspace_id).notebooks.add(nb.id);
    }
    for (const p of ctx.db.raw<{ id: string; workspace_id: string }>("DELETE FROM pane WHERE deleted_at < ? RETURNING id, workspace_id", cutoff)) {
      pages(p.workspace_id).panes.add(p.id);
    }
    for (const [ws, found] of purged) {
      forgetPurged(ctx, ws, found);
      n += found.boards.size + found.notebooks.size + found.panes.size;
    }
    return n;
  });
}

/** Drop purged boards, notebooks and panes from member grants, sidebar orders and home and pane layouts. */
function forgetPurged(ctx: Ctx, workspaceId: string, pages: { boards: Set<string>; notebooks: Set<string>; panes: Set<string> }): void {
  const { boards, notebooks, panes } = pages;
  nav.forget(ctx, [...boards, ...notebooks, ...panes]);
  for (const [pageType, found] of [["board", boards], ["notebook", notebooks], ["pane", panes]] as const) {
    if (found.size) ctx.db.run("DELETE FROM member_access WHERE page_type = ? AND page_id IN (SELECT value FROM json_each(?))", pageType, ids(found));
  }
  for (const table of ["user_dashboard", "pane"] as const) {
    for (const d of ctx.db.all<Dashboard | Pane>(table, `SELECT * FROM ${table} WHERE workspace_id = ?`, workspaceId)) {
      const widgets = forgetPages(d.widgets ?? [], boards, notebooks);
      if (JSON.stringify(widgets) !== JSON.stringify(d.widgets ?? [])) ctx.db.update(table, { widgets }, "id = ?", d.id);
    }
  }
}

type Prune = (ctx: Ctx) => number | Promise<number>;
/** From this part of the database limit, item history keeps fewer edits (HISTORY_FULL_COUNT) and the pass runs every
 *  NEAR_FULL_EVERY_MS: whole older edits go, never part of one. The owners' email of the 90 % milestone says so
 *  (services/dbSize.ts), and `GET /rows/{id}/history-limit` gives the number to the History tab. */
export const HISTORY_FULL_FRACTION = 0.9;
export const HISTORY_FULL_COUNT = 5;
const NEAR_FULL_EVERY_MS = 15 * 60_000;
const EVERY_MS = 3_600_000;

/** Whether the database is near full (HISTORY_FULL_FRACTION). Reading the size costs nothing. */
export function nearFull(ctx: Pick<Ctx, "db">): boolean {
  const size = Number(ctx.db.sql.databaseSize);
  return Number.isFinite(size) && size >= DB_LIMIT_BYTES * HISTORY_FULL_FRACTION;
}

/** The edits each item keeps now: the setting, or fewer while the database is near full. */
export function historyEdits(ctx: Ctx): number | null {
  const count = retention(ctx).row_activity?.count ?? null;
  if (!nearFull(ctx)) return count;
  return count === null ? HISTORY_FULL_COUNT : Math.min(count, HISTORY_FULL_COUNT);
}

/** More to prune each pass, by name (integrations/sync.ts adds `integration_records`). */
/** `hand_over`: what deactivated people still hold passes to an owner (services/handOver.ts), the safety net for what
 *  no first use has handed over yet. */
const EXTRA = new Map<string, Prune>([["password_resets", pruneResets], ["auth_sessions", pruneAuth], ["hand_over", (ctx) => handOverLeft(ctx)]]);

export function registerPrune(name: string, fn: Prune): void {
  EXTRA.set(name, fn);
}

interface State {
  row_activity?: { at?: string; count?: number | null };
}

/** Rows whose history can be over `count`: those with entries since the last pass (less an overlap), unless there was
 *  none or the limit was lowered since, which calls for a full pass. */
function historySince(state: State | undefined, count: number | null | undefined): string | null {
  const last = state?.row_activity ?? {};
  if (!last.at || last.count === null || last.count === undefined || count === null || count === undefined || count < last.count) return null;
  return new Date(Date.parse(last.at) - OVERLAP_MS).toISOString();
}

/** One retention pass. */
export async function run(ctx: Ctx): Promise<Record<string, number>> {
  const limits = retention(ctx);
  const out: Record<string, number> = {};
  const started = nowIso();
  const state = ctx.db.one<{ value: State }>("instance_setting", "SELECT value FROM instance_setting WHERE key = ?", STATE_KEY)?.value;
  for (const kind of Object.keys(TARGETS)) {
    const { days } = limits[kind] ?? {};
    const count = kind === "row_activity" ? historyEdits(ctx) : limits[kind]?.count;
    try {
      out[kind] = ctx.db.tx(() => prune(ctx, kind, days, count, { since: kind === "row_activity" ? historySince(state, count) : null }));
    } catch (e) {
      // One failing kind shouldn't stop the others.
      console.warn(`retention for ${kind} failed:`, e);
      continue;
    }
    if (kind === "row_activity") {
      ctx.db.run("INSERT INTO instance_setting (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        STATE_KEY, JSON.stringify({ row_activity: { at: started, count: count ?? null } }), nowIso());
    }
  }
  try {
    out.trash = pruneTrash(ctx, limits.trash?.days);
  } catch (e) {
    console.warn("emptying the trash failed:", e);
  }
  for (const [name, fn] of EXTRA) {
    try {
      out[name] = await fn(ctx);
    } catch (e) {
      console.warn(`pruning ${name} failed:`, e);
    }
  }
  try {
    // After the trash, so files only purged rows held are marked in the same pass.
    out.orphaned_files = await sweepFiles(ctx, limits.orphaned_files?.days);
  } catch (e) {
    console.warn("orphaned file sweep failed:", e);
  }
  const pruned = Object.fromEntries(Object.entries(out).filter(([, v]) => v));
  if (Object.keys(pruned).length) console.log("retention pruned", JSON.stringify(pruned));
  return out;
}

// Hourly; every 15 minutes while the database is near full, so history makes room before writes fail.
registerPass({
  name: "retention", everySeconds: 3600,
  due: (ctx, lastRun) => (lastRun ? Date.parse(lastRun) + (nearFull(ctx) ? NEAR_FULL_EVERY_MS : EVERY_MS) : Date.now()),
  run: async (ctx) => void (await run(ctx)),
});

// ── "Empty the trash" (DELETE /workspaces/{id}/trash) ──

/** What one call of `emptyTrash` deletes at most, so one request stays bounded: boards (with their subitems boards),
 *  items (those of the boards count too; a first board always goes, whatever its size), and notebooks and panes. The
 *  id list of the items stays far under a Durable Object's 2 MB value limit, and the cascades of one transaction stay
 *  small. The answer says `more` when the trash holds more, and the caller calls again. */
export const EMPTY_LIMITS = { boards: 50, rows: 10_000, pages: 200 };

export interface EmptiedTrash {
  boards: number;
  notebooks: number;
  panes: number;
  /** Items trashed on their own, with the subitems trashed with them (those of a purged board are not counted here). */
  items: number;
  /** True when the trash still holds more after this call: call again. */
  more: boolean;
}

/** Delete for good, now, what the trash of one workspace shows this member (services/trash.ts `trashPage`): the trashed
 *  boards, notebooks and panes they can see, and the items trashed on the live boards they can see. Private pages of
 *  other members stay. The purge is the retention pass's own (`pruneTrash`): rows first, then the pages, then every
 *  reference to them. Files that the purged rows held are left to the orphan sweep. One transaction, at most
 *  EMPTY_LIMITS: the oldest deleted go first. */
export function emptyTrash(ctx: Ctx, workspaceId: string, m: WorkspaceMember | null): EmptiedTrash {
  return ctx.db.tx(() => {
    const vis = Visibility.load(ctx, workspaceId, m);
    const seen = [...vis.boards.values()].filter((b) => vis.seesBoard(b));
    const older = (a: { deleted_at: string | null; id: string }, b: { deleted_at: string | null; id: string }) =>
      (a.deleted_at ?? "").localeCompare(b.deleted_at ?? "") || a.id.localeCompare(b.id);
    const trashedAll = seen.filter((b) => b.kind === "board" && b.deleted_at !== null).sort(older);
    const trashedAllIds = new Set(trashedAll.map((b) => b.id));
    const subs = new Map([...vis.boards.values()].filter((b) => b.parent_board_id && trashedAllIds.has(b.parent_board_id)).map((b) => [b.parent_board_id!, b.id]));
    const live = seen.filter((b) => b.deleted_at === null && !(b.parent_board_id && trashedAllIds.has(b.parent_board_id))).map((b) => b.id);
    const notebooksAll = [...vis.notebooks.values()].filter((n) => n.deleted_at !== null && vis.seesNotebook(n)).sort(older).map((n) => n.id);
    const panesAll = [...vis.panes.values()].filter((p) => p.deleted_at !== null && vis.seesPane(p)).sort(older).map((p) => p.id);
    let more = false;

    // Boards, the oldest first, while the limits leave room.
    const trashed: typeof trashedAll = [];
    let used = 0;
    for (const b of trashedAll) {
      const targets = [subs.get(b.id), b.id].filter((x): x is string => !!x);
      const rows = Number(ctx.db.value(`SELECT count(*) FROM "row" WHERE board_id IN (SELECT value FROM json_each(?))`, ids(targets)));
      if (trashed.length && (trashed.length >= EMPTY_LIMITS.boards || used + rows > EMPTY_LIMITS.rows)) {
        more = true;
        break;
      }
      trashed.push(b);
      used += rows;
    }
    const trashedIds = new Set(trashed.map((b) => b.id));
    if (trashed.length) dropBoardCache(ctx, trashed.flatMap((b) => [b.id, subs.get(b.id)].filter((x): x is string => !!x)));
    for (const b of trashed) {
      // Subitems before their parents.
      for (const target of [subs.get(b.id), b.id]) {
        if (!target) continue;
        purgeRows(ctx, "r.board_id = ?", target);
        ctx.db.run("DELETE FROM board WHERE id = ?", target);
      }
    }

    // Items trashed on their own, in the room that is left; subitems before their parents. Subitems trashed with their
    // parent share its `deleted_at` and go with it.
    let items = 0;
    if (live.length) {
      const room = Math.max(0, EMPTY_LIMITS.rows - used);
      const picked = room ? ctx.db.raw<{ id: string }>(`SELECT r.id FROM "row" r WHERE r.deleted_at IS NOT NULL
          AND r.board_id IN (SELECT value FROM json_each(?)) ORDER BY r.parent_row_id IS NULL, r.deleted_at, r.id LIMIT ?`, ids(live), room + 1).map((r) => r.id)
        : [];
      if (picked.length > room) {
        more = true;
        picked.length = room;
      } else if (!room && ctx.db.value(`SELECT 1 FROM "row" r WHERE r.deleted_at IS NOT NULL AND r.board_id IN (SELECT value FROM json_each(?)) LIMIT 1`, ids(live))) {
        more = true;
      }
      if (picked.length) items = purgeRows(ctx, "r.deleted_at IS NOT NULL AND r.id IN (SELECT value FROM json_each(?))", ids(picked));
    }

    const notebooks = notebooksAll.slice(0, EMPTY_LIMITS.pages);
    const panes = panesAll.slice(0, EMPTY_LIMITS.pages);
    if (notebooksAll.length > notebooks.length || panesAll.length > panes.length) more = true;
    if (notebooks.length) {
      for (const nb of ctx.db.all<{ id: string; file_ids: string[] }>("notebook",
        "DELETE FROM notebook WHERE deleted_at IS NOT NULL AND id IN (SELECT value FROM json_each(?)) RETURNING id, file_ids", ids(notebooks))) {
        markForCheck(ctx, nb.file_ids ?? []);
      }
    }
    if (panes.length) ctx.db.run("DELETE FROM pane WHERE deleted_at IS NOT NULL AND id IN (SELECT value FROM json_each(?))", ids(panes));
    forgetPurged(ctx, workspaceId, { boards: trashedIds, notebooks: new Set(notebooks), panes: new Set(panes) });
    return { boards: trashed.length, notebooks: notebooks.length, panes: panes.length, items, more };
  });
}
