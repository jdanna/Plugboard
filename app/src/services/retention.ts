/** Retention (services/retention.py): an hourly pass prunes history and logs by the limits in the customer's settings
 *  (`instance.retention`), and empties the trash.
 *
 *  Nothing a pending job still needs is pruned: automation runs for events whose `run_automations` job hasn't finished
 *  (the run is how a retry knows to skip) or of a scheduled firing still going (`run_schedule`), and deliveries that are
 *  pending or have a delivery job queued.
 *
 *  The original deleted in batches, one transaction each, so a first run over a big table held no long locks, and took
 *  an advisory lock so one worker pruned at a time. A TenantDO has one writer and small tables: each limit is one
 *  statement, and the pass runs from the one alarm. */
import type { Ctx } from "../ctx";
import { ids, nowIso } from "../db/sql";
import { registerPass } from "../jobs";
import type { Dashboard, Pane } from "../models";
import { r2Key } from "../storage";
import { markForCheck, previewKeys } from "./files";
import { retention } from "./instance";
import { forgetPages } from "./layouts";
import * as nav from "./nav";
import { prune as pruneResets } from "./passwordResets";

/** kind → [table, age column, partition for `count` (null: newest overall), which rows are this kind, which may go now] */
export const TARGETS: Record<string, [string, string, string | null, string, string]> = {
  row_activity: ["row_activity", "created_at", "t.row_id", "1", "1"],
  notifications: ["notification", "created_at", "t.user_id", "1", "1"],
  // A scheduled firing's runs (its job's ref is the automation) are how its next slice or retry skips items that ran.
  automation_runs: ["automation_run", "started_at", "t.automation_id", "1", `
    t.status <> 'running' AND NOT EXISTS (
      SELECT 1 FROM job j WHERE j.ref IS NOT NULL AND j.status IN ('pending', 'running')
      AND ((j.kind = 'run_automations' AND j.ref = t.event_id) OR (j.kind = 'run_schedule' AND j.ref = t.automation_id)))`],
  webhook_deliveries: ["webhook_delivery", "created_at", "COALESCE(t.subscription_id, t.automation_id)", "1", `
    t.status <> 'pending' AND NOT EXISTS (
      SELECT 1 FROM job j WHERE j.kind = 'deliver_webhook' AND j.ref = CAST(t.id AS TEXT)
      AND j.ref IS NOT NULL AND j.status IN ('pending', 'running'))`],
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

/** Mark files no row or notebook holds (`unreferenced_since`), unmark ones that are back, and delete those unreferenced
 *  for `days`. Only files that may have changed are looked at: new ones and those a row or notebook dropped
 *  (`needs_check`, see `files.markForCheck`), and those already marked. Database rows go first; R2 deletes are best
 *  effort, since a stray object is harmless and a dangling row isn't. */
export async function sweepFiles(ctx: Ctx, days: number | null | undefined): Promise<number> {
  ctx.db.tx(() => {
    ctx.db.run(`UPDATE stored_file AS sf SET unreferenced_since = NULL, needs_check = 0
                WHERE (needs_check = 1 OR unreferenced_since IS NOT NULL) AND ${REFERENCED}`);
    ctx.db.run(`UPDATE stored_file AS sf SET unreferenced_since = COALESCE(unreferenced_since, ?), needs_check = 0
                WHERE needs_check = 1 AND NOT ${REFERENCED}`, nowIso());
  });
  if (days === null || days === undefined) return 0;
  const cutoff = new Date(Date.now() - days * DAY_MS).toISOString();
  const gone = ctx.db.raw<{ storage_key: string }>(`DELETE FROM stored_file WHERE id IN (
      SELECT sf.id FROM stored_file sf WHERE sf.unreferenced_since < ? AND sf.remote IS NULL AND NOT ${REFERENCED})
    RETURNING storage_key`, cutoff).map((r) => r.storage_key);
  await deleteObjects(ctx, gone.flatMap((k) => [k, ...previewKeys(k)]));
  return gone.length + await sweepRemote(ctx, cutoff);
}

/** Files a Files column kept in a service that no item holds any more: their rows go, and the files themselves go to the
 *  service's trash (restorable there for a while) only when their column says so (`deletes_removed`); otherwise they stay
 *  in the service. One the service can't take now (no working connection, the service down) stays as it is until a later
 *  sweep. */
async function sweepRemote(ctx: Ctx, cutoff: string): Promise<number> {
  const { deletesRemoved, trash, isUnavailable } = remoteStorage;
  if (!deletesRemoved || !trash) return 0;
  const todo = ctx.db.all<{ id: string; workspace_id: string; storage_key: string; remote: Record<string, any> | null }>("stored_file",
    `SELECT sf.id, sf.workspace_id, sf.storage_key, sf.remote FROM stored_file sf
     WHERE sf.unreferenced_since < ? AND sf.remote IS NOT NULL AND NOT ${REFERENCED} LIMIT ${REMOTE_BATCH}`, cutoff);
  let done = 0;
  for (const f of todo) {
    const remote = f.remote ?? {};
    try {
      // The service first: the record stays if it can't take the file now. Awaiting lets requests in, so the record is
      // checked again before it goes.
      if (deletesRemoved(ctx, remote)) await trash(ctx, f.workspace_id, remote);
    } catch (e) {
      // No connection to the account (removed, not made again) is a state, not a failure: quiet until there's one.
      (isUnavailable?.(e) ? console.info : console.warn)(`couldn't move file ${f.id} to the ${remote.provider} trash:`, e);
      continue;
    }
    const gone = del(ctx, `DELETE FROM stored_file AS sf WHERE sf.id = ? AND sf.unreferenced_since < ? AND NOT ${REFERENCED}`, f.id, cutoff);
    if (!gone) continue; // held again meanwhile
    await deleteObjects(ctx, previewKeys(f.storage_key));
    done += 1;
  }
  return done;
}

/** Purges rows (`where` on `r`), flagging the files they held for the orphan sweep. */
function purgeRows(ctx: Ctx, where: string, param: string): number {
  ctx.db.run(`UPDATE stored_file SET needs_check = 1 WHERE id IN (
    SELECT ${ITEM_ID} FROM "row" r JOIN field f ON f.board_id = r.board_id AND f.type = 'file', ${FILE_ITEMS} WHERE ${where})`, param);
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
/** More to prune each pass, by name (integrations/sync.ts adds `integration_records`). */
const EXTRA = new Map<string, Prune>([["password_resets", pruneResets]]);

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
    const { days, count } = limits[kind] ?? {};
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

registerPass({ name: "retention", everySeconds: 3600, run: async (ctx) => void (await run(ctx)) });
