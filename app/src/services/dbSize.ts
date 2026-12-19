/** The size of the organization's database, for its owners (Settings → Organization → Database size).
 *
 *  All data of an organization is one SQLite database in one Durable Object. Cloudflare limits that database to 10 GB.
 *  At the limit, every write fails: new items and edits stop. Files are not in the database (R2 or S3 holds them;
 *  `stored_file` holds only their names and sizes).
 *
 *  - `dbSizeNow`: the size now. `SqlStorage.databaseSize` costs nothing to read.
 *  - The report: an estimate per board and per part of the organization. A scan reads every row, so it runs as the job
 *    `db_size_scan` in slices (`scanSlice`: keyset pages by `rowid`, a row and a time budget, then `Defer`). Its progress
 *    is in `_meta` `db_size:scan` and its result in `_meta` `db_size:report`. One scan runs at a time. An owner starts it:
 *    the page starts one when the report is missing or older than a day, and the Refresh button at most once in
 *    REFRESH_GAP_MS. No pass scans by itself: a scan costs billed row reads.
 *  - The estimate of a row is the sum of `length(CAST(column AS BLOB))` over its columns: the bytes of a text or a blob,
 *    the digits of a number. The rest of the real size (indexes, the record headers, free pages) is the part
 *    "Indexes and reusable space". When the estimate is over the real size, every part is scaled down, so the parts always
 *    add up to the real size.
 *  - Milestones: the hourly retention pass (`registerPrune`, no alarm of its own) checks the size. At each upward
 *    crossing of a milestone it emails every active owner, once, for the highest milestone reached
 *    (`_meta` `db_size:notified`). A drop of REARM_POINTS below a milestone lowers the mark, so a later rise warns again.
 *
 *  A new table that holds a board's data must get a rule in TABLE_RULES, or its bytes count as "Other".
 *  Never name a table that starts with `_cf_`, and never use `dbstat` or a page PRAGMA: a Durable Object refuses them. */
import { dataTables, tableColumns } from "../backups/tables";
import type { Ctx } from "../ctx";
import { nowIso, uuid } from "../db/sql";
import { Defer, registerJob } from "../jobs";
import type { User } from "../models";
import { DB_FULL_FRACTION, DB_LIMIT_BYTES } from "./entitlements";
import { enqueue } from "./events";
import { RateLimited } from "./errors";
import { requireSuperadmin, superadminIds } from "./instance";
import * as mail from "./mail";
import { HISTORY_FULL_COUNT, HISTORY_FULL_FRACTION, registerPrune } from "./retention";

/** Cloudflare's limit of one SQLite Durable Object: 10 GB, read as decimal (the smaller reading). */
export { DB_LIMIT_BYTES };
/** The fractions of DB_LIMIT_BYTES that send an email to the owners. */
export const MILESTONES = [0.5, 0.75, 0.9, 0.95] as const;
/** From this milestone on, the email says what happens when the database is full (the page's bar turns red at the same
 *  point: `usageBar` in web/src/settings/server/databaseSize.ts). */
export const URGENT_MILESTONE = 0.9;
/** A notified milestone arms again when the size falls this far below it (5 percentage points). */
export const REARM_POINTS = 0.05;
/** A report older than this is stale: opening the page starts a new scan. */
export const STALE_MS = 24 * 3_600_000;
/** The least time between the starts of two scans. */
export const REFRESH_GAP_MS = 10 * 60_000;

export const SCAN_KEY = "db_size:scan";
export const REPORT_KEY = "db_size:report";
export const NOTIFIED_KEY = "db_size:notified";
export const SCAN_JOB = "db_size_scan";

/** One slice of the scan reads at most this many rows, and stops after SLICE_MS (where the clock moves: on a deployed
 *  Worker `Date.now()` moves only at I/O, so the row count is the limit that always works). */
export const SLICE_ROWS = 5_000;
export const SLICE_MS = 25;

/** The size now, from the database itself. */
export interface DbSizeNow {
  size_bytes: number;
  limit_bytes: number;
  free_bytes: number;
  used_fraction: number;
}

export function databaseSize(ctx: Pick<Ctx, "db">): number {
  const n = Number(ctx.db.sql.databaseSize);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

export function dbSizeNow(ctx: Pick<Ctx, "db">): DbSizeNow {
  const size = databaseSize(ctx);
  return { size_bytes: size, limit_bytes: DB_LIMIT_BYTES, free_bytes: Math.max(0, DB_LIMIT_BYTES - size), used_fraction: size / DB_LIMIT_BYTES };
}

// ── what belongs where ──

/** The parts of a board. */
export type BoardPart = "items" | "history" | "comments" | "other";

/** The parts of the organization outside its boards, in the order the page shows them. */
export const CATEGORIES = {
  notebooks: "Notebooks",
  workspaces: "Workspaces, panes and dashboards",
  automation_runs: "Automation runs",
  webhooks: "Webhooks and their deliveries",
  integrations: "Record cache of integrations",
  files: "File details (the files themselves are kept separately)",
  notifications: "Notifications",
  audit_log: "Audit log",
  accounts: "Sign-in sessions and accounts",
  jobs: "Background jobs",
  other: "Other",
} as const;
export type Category = keyof typeof CATEGORIES;
/** The last part of the report: the real size less every estimate. */
export const REMAINDER_LABEL = "Indexes and reusable space";

/** How the scan reads a table. `board`: an SQL expression (on `t`, and on what `join` adds) that gives the id of the
 *  board a row belongs to, or NULL; such a row goes to `part` of that board, and a NULL to `category`. A table with no
 *  `board` goes to `category`. `where`: rows to leave out. */
interface TableRule {
  board?: string;
  part?: BoardPart;
  join?: string;
  category: Category;
  where?: string;
}

const ROW_JOIN = 'LEFT JOIN "row" r ON r.id = t.row_id';
const FIELD_JOIN = "LEFT JOIN field f ON f.id = t.field_id";

/** Every table of the schema (app/src/db/schema.ts), and where its bytes go. A table that is not here (one added later)
 *  counts as "Other". */
export const TABLE_RULES: Record<string, TableRule> = {
  // A board's items: values (`data`), kept values (`computed`), search text, title. Subitems are the rows of its
  // subitems board, which the report adds to its board.
  row: { board: "t.board_id", part: "items", category: "other" },
  // An item's history goes with the board the item is on now (a moved item keeps the old `board_id` there).
  row_activity: { board: "COALESCE(r.board_id, t.board_id)", part: "history", join: ROW_JOIN, category: "other" },
  row_comment: { board: "r.board_id", part: "comments", join: ROW_JOIN, category: "other" },
  // A link belongs to the board of its column (the board of its source item).
  row_link: { board: "f.board_id", part: "other", join: FIELD_JOIN, category: "other" },
  row_dirty: { board: "r.board_id", part: "other", join: ROW_JOIN, category: "other" },
  // The board cache (src/boardCache/): the row naming a board's copy, and its changed rows. The copies are in R2 or S3.
  board_cache: { board: "t.board_id", part: "other", category: "other" },
  board_change: { board: "t.board_id", part: "other", category: "other" },
  board: { board: "t.id", part: "other", category: "other" },
  board_dirty: { board: "t.board_id", part: "other", category: "other" },
  field: { board: "t.board_id", part: "other", category: "other" },
  field_width: { board: "f.board_id", part: "other", join: FIELD_JOIN, category: "other" },
  board_group: { board: "t.board_id", part: "other", category: "other" },
  board_view: { board: "t.board_id", part: "other", category: "other" },
  board_preset: { board: "t.board_id", part: "other", category: "other" },
  automation: { board: "t.board_id", part: "other", category: "other" },
  inbound_hook: { board: "t.board_id", part: "other", category: "other" },
  webhook_subscription: { board: "t.board_id", part: "other", category: "webhooks" },
  public_link: { board: "t.board_id", part: "other", category: "workspaces" },
  member_access: { board: "CASE WHEN t.page_type = 'board' THEN t.page_id END", part: "other", category: "workspaces" },
  // The organization.
  notebook: { category: "notebooks" },
  workspace: { category: "workspaces" },
  workspace_member: { category: "workspaces" },
  invite: { category: "workspaces" },
  user_dashboard: { category: "workspaces" },
  nav_position: { category: "workspaces" },
  board_folder: { category: "workspaces" },
  pane: { category: "workspaces" },
  automation_run: { category: "automation_runs" },
  webhook_delivery: { category: "webhooks" },
  integration_connection: { category: "integrations" },
  external_record: { category: "integrations" },
  integration_usage: { category: "integrations" },
  stored_file: { category: "files" },
  notification: { category: "notifications" },
  audit_event: { category: "audit_log" },
  user: { category: "accounts" },
  session: { category: "accounts" },
  account: { category: "accounts" },
  verification: { category: "accounts" },
  user_setting: { category: "accounts" },
  api_key: { category: "accounts" },
  password_reset: { category: "accounts" },
  twoFactor: { category: "accounts" },
  passkey: { category: "accounts" },
  integration_identity: { category: "accounts" },
  job: { category: "jobs" },
  instance_setting: { category: "other" },
  seq: { category: "other" },
  _schema: { category: "other" },
  // This feature's own keys change while the scan runs: leaving them out keeps a report the same however it is sliced.
  _meta: { category: "other", where: "substr(t.key, 1, 8) <> 'db_size:'" },
};

/** The tables a scan reads, in order: every data table, then `_schema` and `_meta` (normal tables, measured too). */
function scanTables(ctx: Pick<Ctx, "db">): string[] {
  return [...dataTables(ctx.db), "_schema", "_meta"];
}

const quoteName = (name: string) => `"${name.replaceAll('"', '""')}"`;

// ── the scan ──

interface BoardTally {
  items: number;
  history: number;
  comments: number;
  other: number;
  /** Live items (not in the trash). */
  live: number;
}

/** The progress of a scan (`_meta` SCAN_KEY). */
export interface ScanState {
  id: string;
  started_at: string;
  tables: string[];
  /** The table the scan reads now (an index in `tables`), and the last `rowid` read there. */
  at: number;
  last: number;
  rows: number;
  boards: Record<string, BoardTally>;
  categories: Partial<Record<Category, number>>;
}

export interface BoardSize {
  id: string;
  name: string;
  workspace_id: string;
  workspace_name: string | null;
  /** In the trash: its data stays until the trash is emptied. */
  trashed: boolean;
  /** Live items, and live subitems. */
  rows: number;
  subitems: number;
  items: number;
  history: number;
  comments: number;
  other: number;
  total: number;
}

/** A finished scan (`_meta` REPORT_KEY). `boards` largest first. The parts add up to `size_bytes`:
 *  sum(boards.total) + sum(categories.bytes) + remainder_bytes. */
export interface DbSizeReport {
  started_at: string;
  computed_at: string;
  size_bytes: number;
  limit_bytes: number;
  rows_scanned: number;
  boards: BoardSize[];
  categories: { key: Category; label: string; bytes: number }[];
  /** "Indexes and reusable space": the real size less every estimate, never below 0. */
  remainder_bytes: number;
  remainder_label: string;
}

/** The SQL that reads one slice of a table: its rows after `last`, summed by board. */
function sliceQuery(ctx: Pick<Ctx, "db">, table: string, rule: TableRule): string {
  const cols = tableColumns(ctx.db, table).map((c) => c.name);
  const size = cols.length ? cols.map((c) => `IFNULL(length(CAST(t.${quoteName(c)} AS BLOB)), 0)`).join(" + ") : "0";
  const live = table === "row" ? "(t.deleted_at IS NULL)" : "0";
  return `SELECT b, SUM(n) AS bytes, SUM(live) AS live, MAX(k) AS last, COUNT(*) AS cnt FROM (
    SELECT t.rowid AS k, ${rule.board ?? "NULL"} AS b, ${size} AS n, ${live} AS live
      FROM ${quoteName(table)} t ${rule.join ?? ""}
     WHERE t.rowid > ?${rule.where ? ` AND ${rule.where}` : ""} ORDER BY t.rowid LIMIT ?
  ) GROUP BY b`;
}

function tally(state: ScanState, board: string): BoardTally {
  return (state.boards[board] ??= { items: 0, history: 0, comments: 0, other: 0, live: 0 });
}

/** Read one slice: from where the scan is, until `rows` rows were read or `ms` passed. Saves the progress, or the report
 *  when the last table is done. Returns whether more is left. Synchronous: no other work runs during a slice. */
export function scanSlice(ctx: Pick<Ctx, "db">, budget: { rows?: number; ms?: number } = {}): boolean {
  const state = ctx.db.meta<ScanState>(SCAN_KEY);
  if (!state) return false;
  const maxRows = Math.max(1, budget.rows ?? SLICE_ROWS);
  const maxMs = budget.ms ?? SLICE_MS;
  const started = Date.now();
  let read = 0;
  while (state.at < state.tables.length && read < maxRows && Date.now() - started <= maxMs) {
    const table = state.tables[state.at];
    const rule = TABLE_RULES[table] ?? { category: "other" };
    const limit = maxRows - read;
    let groups: { b: string | null; bytes: number; live: number; last: number; cnt: number }[];
    try {
      groups = ctx.db.raw(sliceQuery(ctx, table, rule), state.last, limit);
    } catch (e) {
      // A table dropped since the scan started, or one without a rowid: nothing to read there.
      console.warn(`database size: table ${table} skipped:`, e);
      groups = [];
    }
    let count = 0;
    for (const g of groups) {
      count += Number(g.cnt);
      state.last = Math.max(state.last, Number(g.last));
      const bytes = Number(g.bytes) || 0;
      if (g.b !== null && g.b !== undefined && rule.board) {
        const t = tally(state, String(g.b));
        t[rule.part ?? "other"] += bytes;
        t.live += Number(g.live) || 0;
      } else state.categories[rule.category] = (state.categories[rule.category] ?? 0) + bytes;
    }
    read += count;
    state.rows += count;
    if (count < limit) {
      state.at++;
      state.last = Number.MIN_SAFE_INTEGER;
    }
  }
  if (state.at < state.tables.length) {
    ctx.db.setMeta(SCAN_KEY, state);
    return true;
  }
  ctx.db.tx(() => {
    ctx.db.run("DELETE FROM _meta WHERE key = ?", SCAN_KEY);
    ctx.db.setMeta(REPORT_KEY, buildReport(ctx, state));
  });
  return false;
}

/** The report from a finished scan: subitems boards added to their boards, boards that are gone to "Other", and every
 *  part scaled to the real size when the estimate is over it. */
export function buildReport(ctx: Pick<Ctx, "db">, state: ScanState, size = databaseSize(ctx)): DbSizeReport {
  const rows = ctx.db.raw<{ id: string; name: string; kind: string; parent_board_id: string | null; deleted_at: string | null;
    workspace_id: string; workspace_name: string | null }>(
    `SELECT b.id, b.name, b.kind, b.parent_board_id, b.deleted_at, b.workspace_id, w.name AS workspace_name
       FROM board b LEFT JOIN workspace w ON w.id = b.workspace_id`);
  const byId = new Map(rows.map((b) => [b.id, b]));
  const rootOf = (id: string) => {
    const b = byId.get(id);
    return b && b.kind === "subitems" && b.parent_board_id && byId.has(b.parent_board_id) ? b.parent_board_id : id;
  };
  const boards = new Map<string, BoardSize>();
  for (const b of rows) {
    if (rootOf(b.id) !== b.id) continue;
    boards.set(b.id, { id: b.id, name: b.name, workspace_id: b.workspace_id, workspace_name: b.workspace_name ?? null,
      trashed: b.deleted_at !== null, rows: 0, subitems: 0, items: 0, history: 0, comments: 0, other: 0, total: 0 });
  }
  const categories = new Map<Category, number>(Object.keys(CATEGORIES).map((k) => [k as Category, state.categories[k as Category] ?? 0]));
  for (const [id, t] of Object.entries(state.boards)) {
    const root = rootOf(id);
    const out = boards.get(root);
    if (!out) {
      // Deleted while the scan ran.
      categories.set("other", (categories.get("other") ?? 0) + t.items + t.history + t.comments + t.other);
      continue;
    }
    out.items += t.items;
    out.history += t.history;
    out.comments += t.comments;
    out.other += t.other;
    if (root === id) out.rows += t.live;
    else out.subitems += t.live;
  }
  const parts: BoardPart[] = ["items", "history", "comments", "other"];
  let estimate = [...categories.values()].reduce((a, n) => a + n, 0);
  for (const b of boards.values()) for (const p of parts) estimate += b[p];
  const scale = estimate > size ? (estimate ? size / estimate : 0) : 1;
  const fit = (n: number) => (scale === 1 ? n : Math.floor(n * scale));
  let used = 0;
  for (const b of boards.values()) {
    for (const p of parts) b[p] = fit(b[p]);
    b.total = b.items + b.history + b.comments + b.other;
    used += b.total;
  }
  const cats = [...categories].map(([key, bytes]) => ({ key, label: CATEGORIES[key], bytes: fit(bytes) }));
  used += cats.reduce((a, c) => a + c.bytes, 0);
  return {
    started_at: state.started_at,
    computed_at: nowIso(),
    size_bytes: size,
    limit_bytes: DB_LIMIT_BYTES,
    rows_scanned: state.rows,
    boards: [...boards.values()].sort((a, b) => b.total - a.total || a.name.localeCompare(b.name) || a.id.localeCompare(b.id)),
    categories: cats.sort((a, b) => b.bytes - a.bytes),
    remainder_bytes: Math.max(0, size - used),
    remainder_label: REMAINDER_LABEL,
  };
}

/** Whether a scan runs: its progress is there and its job waits or runs. Progress without a job is a scan that failed. */
export function scanning(ctx: Pick<Ctx, "db">): boolean {
  if (!ctx.db.meta<ScanState>(SCAN_KEY)) return false;
  return ctx.db.value("SELECT 1 FROM job WHERE kind = ? AND status IN ('pending', 'running') LIMIT 1", SCAN_JOB) !== undefined;
}

/** When the last scan started (ms), finished or not; null if never. */
function lastStart(ctx: Pick<Ctx, "db">): number | null {
  const times = [ctx.db.meta<ScanState>(SCAN_KEY)?.started_at, ctx.db.meta<DbSizeReport>(REPORT_KEY)?.started_at]
    .map((t) => (t ? Date.parse(t) : Number.NaN)).filter((t) => !Number.isNaN(t));
  return times.length ? Math.max(...times) : null;
}

/** When a scan may start again (ms), or null when it may now. */
export function nextScanAt(ctx: Pick<Ctx, "db">, now = Date.now()): number | null {
  const last = lastStart(ctx);
  return last !== null && now - last < REFRESH_GAP_MS ? last + REFRESH_GAP_MS : null;
}

/** The report is missing or older than STALE_MS. */
export function reportStale(ctx: Pick<Ctx, "db">, now = Date.now()): boolean {
  const at = ctx.db.meta<DbSizeReport>(REPORT_KEY)?.computed_at;
  return !at || now - Date.parse(at) > STALE_MS;
}

/** Start a scan: a no-op while one runs. Refused (RateLimited) when the last one started less than REFRESH_GAP_MS ago,
 *  unless `quiet`, which then does nothing. Returns whether a scan was started. Queues a job: the caller is a request
 *  (`ctx.jobsQueued` moves the alarm) or must call `schedule()`. */
export function startScan(ctx: Ctx, opts: { quiet?: boolean } = {}): boolean {
  if (scanning(ctx)) return false;
  const next = nextScanAt(ctx);
  if (next !== null) {
    if (opts.quiet) return false;
    throw new RateLimited("The database was measured a few minutes ago. Try again later.", (next - Date.now()) / 1000);
  }
  const state: ScanState = {
    id: uuid(), started_at: nowIso(), tables: scanTables(ctx), at: 0, last: Number.MIN_SAFE_INTEGER, rows: 0, boards: {}, categories: {},
  };
  ctx.db.tx(() => {
    ctx.db.setMeta(SCAN_KEY, state);
    enqueue(ctx, SCAN_JOB, { scan: state.id }, { maxAttempts: 3 });
  });
  return true;
}

/** What `GET /instance/database` answers. */
export interface DbSizeStatus extends DbSizeNow {
  milestones: number[];
  report: DbSizeReport | null;
  scanning: boolean;
  /** While a scan runs: the tables read and all tables, the rows read. */
  progress: { started_at: string; tables_done: number; tables_total: number; rows_scanned: number } | null;
  /** When Refresh works again (ISO), or null when it works now. */
  next_scan_at: string | null;
}

export function status(ctx: Pick<Ctx, "db">): DbSizeStatus {
  const running = scanning(ctx);
  const state = running ? ctx.db.meta<ScanState>(SCAN_KEY) : undefined;
  const next = running ? null : nextScanAt(ctx);
  return {
    ...dbSizeNow(ctx),
    milestones: [...MILESTONES],
    report: ctx.db.meta<DbSizeReport>(REPORT_KEY) ?? null,
    scanning: running,
    progress: state ? { started_at: state.started_at, tables_done: Math.min(state.at, state.tables.length), tables_total: state.tables.length, rows_scanned: state.rows } : null,
    next_scan_at: next === null ? null : new Date(next).toISOString(),
  };
}

/** The page's read, for an owner: the size now and the report. Starts a scan when the report is missing or stale and
 *  none ran in the last REFRESH_GAP_MS. */
export function ownerStatus(ctx: Ctx, userId: string | null | undefined): DbSizeStatus {
  requireSuperadmin(ctx, userId);
  if (reportStale(ctx)) startScan(ctx, { quiet: true });
  return status(ctx);
}

/** The Refresh button, for an owner. */
export function ownerRefresh(ctx: Ctx, userId: string | null | undefined): DbSizeStatus {
  requireSuperadmin(ctx, userId);
  startScan(ctx);
  return status(ctx);
}

registerJob(SCAN_JOB, (ctx, payload) => {
  const state = ctx.db.meta<ScanState>(SCAN_KEY);
  // A job of a scan that another one replaced.
  if (!state || state.id !== payload.scan) return;
  if (scanSlice(ctx)) throw new Defer(0, { reason: "the next slice of the database size scan" });
}, { restartable: true });

// ── milestones ──

/** The milestone notified last (a fraction of DB_LIMIT_BYTES), or 0. */
export function notifiedMilestone(ctx: Pick<Ctx, "db">): number {
  return Number(ctx.db.meta<{ milestone: number }>(NOTIFIED_KEY)?.milestone) || 0;
}

/** The highest milestone at or under `fraction`, or 0. */
export function milestoneOf(fraction: number): number {
  let out = 0;
  for (const m of MILESTONES) if (fraction >= m) out = m;
  return out;
}

const gb = (n: number) => `${(n / 1e9).toFixed(1)} GB`;
const percent = (m: number) => `${Math.round(m * 100)}%`;

/** Check the size against the milestones (the hourly retention pass). Sends at most one email per owner, for the
 *  highest milestone reached, and only when the size rose past it since the last email. Returns the milestone it sent
 *  for, or null.
 *
 *  The mark: a drop of REARM_POINTS below the notified milestone lowers it to the highest milestone that the size has
 *  not fallen that far below. With no email set up, or no active owner, nothing is sent and the mark does not move: the
 *  first check after email works sends one email for the highest milestone reached then (one, never a burst). */
export function checkMilestones(ctx: Ctx, size = databaseSize(ctx)): number | null {
  const fraction = size / DB_LIMIT_BYTES;
  let mark = notifiedMilestone(ctx);
  if (mark && fraction < mark - REARM_POINTS) {
    let lowered = 0;
    for (const m of MILESTONES) if (m < mark && fraction >= m - REARM_POINTS) lowered = m;
    mark = lowered;
    ctx.db.setMeta(NOTIFIED_KEY, { milestone: mark, at: nowIso() });
  }
  const reached = milestoneOf(fraction);
  if (reached <= mark) return null;
  if (!mail.configured(ctx)) return null;
  const owners = ctx.db.whereIn<User>("user", "id", superadminIds(ctx, { active: true }));
  if (!owners.length) return null;
  const heading = `Your organization uses ${percent(reached)} of its database space`;
  const url = `${ctx.tenant.origin.replace(/\/+$/, "")}/settings/server/database`;
  const room = "empty the trash of a workspace (a deleted board keeps its space until then), or keep trashed items for a shorter time under Settings → Organization → Retention.";
  const [text, page] = mail.render(ctx, {
    eyebrow: "Database size",
    heading,
    lines: [
      `Your organization uses ${gb(size)} of ${gb(DB_LIMIT_BYTES)}. ${gb(Math.max(0, DB_LIMIT_BYTES - size))} is still available.`,
      "The database holds your boards, items, history, comments and settings. Files that people upload are kept separately and do not use this space.",
      // The warning of what happens when it is full waits until it is near: earlier, the email is only a note.
      reached >= URGENT_MILESTONE
        ? `When the database is full, Plugboard cannot save new items or edits. Make room soon: ${room}`
        : `You do not need to do anything now. To make room at any time, ${room}`,
      ...(reached >= HISTORY_FULL_FRACTION ? [`From ${percent(HISTORY_FULL_FRACTION)}, each item keeps only its last ${HISTORY_FULL_COUNT} edits in its history, until the database is below that again. Older edits are deleted whole.`] : []),
      ...(reached >= DB_FULL_FRACTION ? ["From 95 %, Plugboard refuses new items and imports. Edits and deletes still work."] : []),
    ],
    button: ["See what uses the space", url],
    footer: "You get this email because you're an owner of this organization.",
  });
  ctx.db.tx(() => {
    for (const u of owners) mail.queue(ctx, u.email, heading, text, page);
    ctx.db.setMeta(NOTIFIED_KEY, { milestone: reached, at: nowIso() });
  });
  return reached;
}

// Rides on the hourly retention pass: reading the size costs nothing, and a pass of its own would cost an alarm.
registerPrune("db_size_milestones", (ctx) => {
  checkMilestones(ctx);
  return 0;
});
