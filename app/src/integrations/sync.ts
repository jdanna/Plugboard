/** Keeping the record cache current, and telling rows (integrations/sync.py). Each connected connection syncs every
 *  `poll_minutes` (sooner when its provider's webhook says something changed): the provider's changes since the cursor are
 *  stored, every row linking to a changed record hears `record.changed` (automations, outgoing webhooks, live updates),
 *  and automations in "create items" mode add a row for a new record no row links yet. Records rows link that the cache
 *  lacks (a column taken over by a new connection, a link made through the API) are fetched, a batch per sync. Once a
 *  day, statuses that depend on the date (overdue) are recomputed from the cache.
 *
 *  Port notes: values compute on read, so there are no boards to invalidate. What the database gives is read first
 *  (synchronously), then the service is asked (awaits), then everything is stored and told in one `ctx.db.tx`. Related
 *  records a new item's "add the item" step links are fetched before that transaction (`relatedMissing`), since nothing
 *  may await inside it. */
import type { Ctx } from "../ctx";
import { checkConditions } from "../automations/conditions";
import { automationZone } from "../automations/schedule";
import { type Db, ids, nowIso, uuid } from "../db/sql";
import { typesWith } from "../fields/base";
import type { Automation, Board, ExternalRecord, Field, IntegrationConnection, Row } from "../models";
import { integrationOn } from "../services/entitlements";
import { type Actor, actor as makeActor } from "../services/actor";
import { ServiceError } from "../services/errors";
import { RECORD_CHANGED, RECORD_NAMED, ROWS_BULK, type DomainEvent, domainEvent, enqueue, publish, queueAutomations } from "../services/events";
import { DataGraph } from "../services/graph";
import { RowService } from "../services/rows";
import { RecordNamedTrigger, createsWith, firstRecordItem, hasMentions, itemFor, relatedWanted, wantsItem, whereOf } from "./automations";
import { type CursorHints, IntegrationError, type Provider, type RecordData, type RemoteChange, type Snapshot, type SyncHints, pollMinutes,
  recordData } from "./base";
import { SYNC_CURSOR_KEYS, canonical, providerCursor } from "./connections";
import { Api, WaitLater } from "./http";
import * as records from "./records";
import { PROVIDERS, getProvider } from "./registry";
import * as counts from "./usage";

/** Rows on one board told about changes in one sync before live updates fold into one `rows.bulk`. */
export const BULK_ROWS = 200;
export const DUE_BATCH = 50;
/** Linked records missing from the cache fetched per sync. */
export const FILL_BATCH = 500;
/** Records one hourly prune deletes at most. */
const PRUNE_BATCH = 5000;
/** A provider that says it has more changes gets the next sync at once (after the runner's MIN_GAP_MS), for at most
 *  this many syncs in a row. Then the syncs go on at the poll interval. */
export const MAX_MORE_ROUNDS = 20;
/** After failed syncs, the wait before the next sync doubles for each failure in a row, up to this many minutes (never
 *  less than the poll interval). */
export const MAX_BACKOFF_MINUTES = 240;
/** What the sync keeps in the connection's cursor for itself (`SYNC_CURSOR_KEYS`; the provider never sees it):
 *  `failures`, the failed syncs in a row; `more_rounds`, the syncs in a row that had more to read. `restatus` and `at` (a
 *  provider's time of the sync) are no position in the feed. */
const NO_POSITION = new Set([...SYNC_CURSOR_KEYS, "restatus", "at"]);

/** The cursor's position in the provider's feed, as text: two cursors at the same place give the same text. */
function position(cursor: Record<string, any>): string {
  return canonical(Object.fromEntries(Object.entries(cursor).filter(([k]) => !NO_POSITION.has(k))));
}

export { pollMinutes };

/** A verified webhook of the connection arrived (its own address, or the platform's app): its time makes polls rarer
 *  (`Provider.webhooksLive`), and the connection's counts show it. Call it in the webhook's transaction. */
export function noteHook(ctx: Ctx, conn: IntegrationConnection): void {
  conn.last_hook_at = nowIso();
  ctx.db.run("UPDATE integration_connection SET last_hook_at = ? WHERE id = ?", conn.last_hook_at, conn.id);
  counts.note(ctx, conn.id, "hooks");
  counts.flush(ctx);
}

/** The minutes before the next sync after `failures` failed syncs in a row. */
export function backoffMinutes(poll: number, failures: number): number {
  return Math.max(poll, Math.min(poll * 2 ** Math.max(0, Math.min(failures - 1, 20)), MAX_BACKOFF_MINUTES));
}

export interface Changed {
  entity: string;
  rec: ExternalRecord;
  op: string;
  events: string[];
  changes: Record<string, unknown>[];
  /** A new record that the cache held already, unchanged: only the automations that add an item for each new record
   *  hear of it. The rows that link it learn nothing, because nothing changed. */
  quiet?: boolean;
  /** Its name is not the cached one's: the cached records that carry the name are out of date (`naming`). */
  renamed?: boolean;
  /** Only for a provider with `mentions` (F7): the record's fields before this change (null: new to the cache), for
   *  the items it named then. Absent (a status that moved with the date): it named the same items. */
  beforeFields?: Record<string, any> | null;
}

/** What uses a connection: record columns per entity, and automations adding items for new records (with their column). */
export class Usage {
  readonly columns = new Map<string, Field[]>();
  readonly creators = new Map<string, [Automation, Field][]>();
  get entities(): Set<string> {
    return new Set(this.columns.keys());
  }
}

function path(fieldId: string): string {
  return `$."${fieldId}"`;
}

/** Seconds a webhook's sync waits before it runs (`requestSync` `delay`): the webhooks of a burst then share one sync,
 *  because their hints merge in the cursor (`addHints`) while the job waits. */
export const WEBHOOK_SYNC_DELAY = 5;

/** Queue a sync unless one is waiting already (a running one may have read before the latest change, so it doesn't count).
 *  `delay`: seconds before the sync runs (a webhook: `WEBHOOK_SYNC_DELAY`). */
export function requestSync(ctx: Ctx, conn: IntegrationConnection, opts: { delay?: number } = {}): boolean {
  if (!integrationOn(ctx, conn.provider)) return false; // the plan does not include the provider: the connection is paused
  const waiting = ctx.db.value("SELECT id FROM job WHERE kind = 'integration_sync' AND ref = ? AND status = 'pending' LIMIT 1", conn.id);
  if (waiting !== undefined) return false;
  enqueue(ctx, "integration_sync", { connection_id: conn.id }, { maxAttempts: 2, delay: opts.delay });
  return true;
}

/** At most this many of each kind of hint a connection keeps (`CursorHints`): a set that is full drops what comes
 *  next (and says `overflow`). */
export const HINT_LIMITS = { nodes: 500, refs: 100, events: 50 } as const;
/** The longest hint kept. */
const HINT_TEXT = 300;

function hintList(v: unknown, max: number): string[] {
  if (!Array.isArray(v)) return [];
  const out = new Set<string>();
  for (const x of v) {
    if (out.size >= max) break;
    if (typeof x === "string" && x && x.length <= HINT_TEXT) out.add(x);
  }
  return [...out];
}

/** Hints as a caller sent them (`SyncHints`), checked: texts only, without repeats, at most `HINT_LIMITS` each. null
 *  when nothing is left. */
export function cleanHints(raw: unknown): SyncHints | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const out = { nodes: hintList(r.nodes, HINT_LIMITS.nodes), events: hintList(r.events, HINT_LIMITS.events), refs: hintList(r.refs, HINT_LIMITS.refs) };
  return out.nodes.length || out.events.length || out.refs.length ? out : null;
}

/** `kept` with `more` added: each a set in the order the hints came, at most `HINT_LIMITS`. */
export function mergeHints(kept: CursorHints | null | undefined, more: SyncHints | CursorHints | null | undefined): CursorHints {
  const out: CursorHints = { nodes: [], events: [], refs: [] };
  let overflow = Boolean(kept?.overflow) || Boolean((more as CursorHints | null | undefined)?.overflow);
  for (const k of ["nodes", "events", "refs"] as const) {
    const set = new Set(hintList(kept?.[k], HINT_LIMITS[k]));
    for (const x of hintList(more?.[k], Infinity)) {
      if (set.has(x)) continue;
      if (set.size >= HINT_LIMITS[k]) overflow = true;
      else set.add(x);
    }
    out[k] = [...set];
  }
  if (overflow) out.overflow = true;
  return out;
}

/** The hints left after a good sync: those that came while it ran (`stored` less what it was given), and those that the
 *  provider did not read (`left`, its cursor's `hints`). `again`: hints that came again while the sync ran (`addHints`
 *  during the awaits). The sync may have read such a record before the new change, so these stay too. Undefined when
 *  none is left. */
export function hintsAfter(stored: CursorHints | null | undefined, given: CursorHints | null | undefined, left: CursorHints | null | undefined,
  again: CursorHints | null = null): CursorHints | undefined {
  const rest: CursorHints = { nodes: [], events: [], refs: [] };
  for (const k of ["nodes", "events", "refs"] as const) {
    const repeated = new Set(hintList(again?.[k], Infinity));
    const read = new Set(hintList(given?.[k], Infinity).filter((x) => !repeated.has(x)));
    rest[k] = hintList(stored?.[k], Infinity).filter((x) => !read.has(x));
  }
  if (stored?.overflow && !given?.overflow) rest.overflow = true;
  const out = mergeHints(rest, left ?? null);
  return out.nodes.length || out.events.length || out.refs.length || out.overflow ? out : undefined;
}

/** Hints that came while a sync of the connection ran, one set per running sync (memory only: a sync and the object
 *  that runs it end together). A hint that is in the cursor already changes nothing there, so without this list the
 *  end of the sync would drop it, although the sync may have read the record before the change that the hint tells. */
const RESENT = new Map<string, Set<CursorHints>>();

function watchResent(connectionId: string): { hints: CursorHints; close: () => void } {
  const hints: CursorHints = { nodes: [], events: [], refs: [] };
  const open = RESENT.get(connectionId) ?? new Set<CursorHints>();
  open.add(hints);
  RESENT.set(connectionId, open);
  return {
    hints,
    close: () => {
      open.delete(hints);
      if (!open.size && RESENT.get(connectionId) === open) RESENT.delete(connectionId);
    },
  };
}

function noteResent(connectionId: string, hints: SyncHints): void {
  for (const kept of RESENT.get(connectionId) ?? []) Object.assign(kept, mergeHints(kept, hints));
}

/** Keep what a webhook says changed (`SyncHints`) in the connection's cursor (`cursor.hints`), for the next sync to read
 *  first. Kept as sets, so the same hints again change nothing. Nothing is kept for a provider without `readsHints`, a
 *  connection that is not connected, or a provider that the plan does not include. Synchronous: call it in
 *  `ctx.db.tx`. Returns whether the cursor changed. */
export function addHints(ctx: Ctx, conn: IntegrationConnection, raw: unknown): boolean {
  const provider = PROVIDERS.get(conn.provider);
  if (!provider?.readsHints || !integrationOn(ctx, conn.provider)) return false;
  const hints = cleanHints(raw);
  if (!hints) return false;
  const now = ctx.db.get<IntegrationConnection>("integration_connection", conn.id);
  if (!now || now.status !== "connected") return false;
  noteResent(conn.id, hints);
  const before = ((now.cursor ?? {}) as Record<string, any>).hints as CursorHints | undefined;
  const next = mergeHints(before, hints);
  if (canonical(next) === canonical(before ?? null)) return false;
  ctx.db.run("UPDATE integration_connection SET cursor = json_set(COALESCE(NULLIF(cursor, ''), '{}'), '$.hints', json(?)) WHERE id = ?",
    JSON.stringify(next), conn.id);
  return true;
}

/** The providers that keep records, so have something to sync. */
function syncing(ctx: Ctx): string[] {
  return [...PROVIDERS].filter(([name, p]) => Object.keys(p.entities).length && integrationOn(ctx, name)).map(([name]) => name);
}

/** When the integrations pass next has work (ms since the epoch), or null: the earliest `next_sync_at` of a connected
 *  connection whose provider keeps records; now for one without a time yet (new, or reconnected). */
export function nextDue(ctx: Ctx): number | null {
  const providers = ids(syncing(ctx));
  if (ctx.db.value(`SELECT 1 FROM integration_connection WHERE status = 'connected' AND next_sync_at IS NULL
      AND provider IN (SELECT value FROM json_each(?)) LIMIT 1`, providers) !== undefined) return Date.now();
  const at = ctx.db.value<string | null>(`SELECT MIN(next_sync_at) FROM integration_connection WHERE status = 'connected'
      AND provider IN (SELECT value FROM json_each(?))`, providers);
  return at ? Date.parse(at) : null;
}

/** Queue syncs for connections whose time has come (the integrations pass: when `nextDue` says, src/jobs.ts). */
export function duePass(ctx: Ctx): number {
  const now = new Date();
  return ctx.db.tx(() => {
    const due = ctx.db.all<IntegrationConnection>("integration_connection",
      `SELECT * FROM integration_connection WHERE status = 'connected' AND (next_sync_at IS NULL OR next_sync_at <= ?)
        ORDER BY next_sync_at LIMIT ?`, now.toISOString(), DUE_BATCH);
    for (const conn of due) {
      const provider = PROVIDERS.get(conn.provider);
      let minutes = pollMinutes(conn);
      if (provider && Object.keys(provider.entities).length) { // a provider without records has nothing to sync
        // Nothing uses the connection: no job, and the next look in a day. A new use brings it to now (`wakeNamed`).
        if (unused(ctx, conn)) minutes = Math.max(minutes, UNUSED_MINUTES);
        else requestSync(ctx, conn);
      }
      ctx.db.run("UPDATE integration_connection SET next_sync_at = ? WHERE id = ?", new Date(now.getTime() + minutes * 60_000).toISOString(), conn.id);
    }
    return due.length;
  });
}

/** Minutes to the next look at a connection that nothing uses (`duePass`). */
export const UNUSED_MINUTES = 1440;

/** No column links the connection's records, and no enabled automation of a live board names it (a trigger such as
 *  "a pull request names the item", or a step). A webhook still queues its sync (`requestSync`). */
function unused(ctx: Ctx, conn: IntegrationConnection): boolean {
  if (ctx.db.value(`SELECT 1 FROM field JOIN board ON board.id = field.board_id WHERE field.type IN (SELECT value FROM json_each(?))
      AND json_extract(field.config, '$.connection_id') = ? AND board.deleted_at IS NULL LIMIT 1`, ids(typesWith("linksRecords")), conn.id) !== undefined) return false;
  return ctx.db.value(`SELECT 1 FROM automation JOIN board ON board.id = automation.board_id WHERE automation.enabled = 1
      AND board.deleted_at IS NULL AND board.workspace_id = ? AND (instr(automation.trigger, ?) > 0 OR instr(automation.actions, ?) > 0) LIMIT 1`,
    conn.workspace_id, conn.id, conn.id) === undefined;
}

export function usage(ctx: Ctx, conn: IntegrationConnection): Usage {
  const out = new Usage();
  const cols = ctx.db.all<Field>("field",
    `SELECT field.* FROM field JOIN board ON board.id = field.board_id
      WHERE field.type IN (SELECT value FROM json_each(?)) AND json_extract(field.config, '$.connection_id') = ? AND board.deleted_at IS NULL`,
    ids(typesWith("linksRecords")), conn.id);
  const byId = new Map<string, Field>();
  for (const f of cols) {
    const entity = String((f.config ?? {}).entity);
    if (!out.columns.has(entity)) out.columns.set(entity, []);
    out.columns.get(entity)!.push(f);
    byId.set(f.id, f);
  }
  if (byId.size) {
    const autos = ctx.db.all<Automation>("automation",
      "SELECT * FROM automation WHERE enabled = 1 AND board_id IN (SELECT value FROM json_each(?))", ids(new Set(cols.map((f) => f.board_id))));
    for (const a of autos) {
      const f = byId.get(createsWith(a.trigger ?? {}) ?? "");
      if (f && f.board_id === a.board_id) {
        const entity = String((f.config ?? {}).entity);
        if (!out.creators.has(entity)) out.creators.set(entity, []);
        out.creators.get(entity)!.push([a, f]);
      }
    }
  }
  return out;
}

/** The ids that each record column links, kept in memory while the database has no new write (`Db.writes`): a sync
 *  then reads a board's rows only after a write. Key: the column id. */
const LINKED = new WeakMap<Db, Map<string, { writes: number; board: string; ids: string[] }>>();

function linkedIds(ctx: Ctx, use: Usage): Map<string, Set<string>> {
  let kept = LINKED.get(ctx.db);
  if (!kept) LINKED.set(ctx.db, (kept = new Map()));
  const out = new Map<string, Set<string>>();
  for (const [entity, cols] of use.columns) {
    const set = out.get(entity) ?? new Set<string>();
    out.set(entity, set);
    for (const f of cols) {
      const hit = kept.get(f.id);
      if (hit && hit.writes === ctx.db.writes && hit.board === f.board_id) {
        for (const v of hit.ids) set.add(v);
        continue;
      }
      const list: string[] = [];
      for (const r of ctx.db.raw<{ v: unknown }>(
        `SELECT DISTINCT json_extract(data, ?) AS v FROM "row" WHERE board_id = ? AND json_type(data, ?) IS NOT NULL`, path(f.id), f.board_id, path(f.id))) {
        if (r.v !== null && r.v !== undefined && r.v !== "") list.push(String(r.v));
      }
      kept.set(f.id, { writes: ctx.db.writes, board: f.board_id, ids: list });
      for (const v of list) set.add(v);
    }
  }
  return out;
}

/** After a sync's own writes, which change no row (records, the connection, jobs), the kept ids of `stamp` stay valid. */
function keepLinked(ctx: Ctx, stamp: number): void {
  const kept = LINKED.get(ctx.db);
  if (!kept) return;
  for (const [id, hit] of kept) {
    if (hit.writes === stamp) kept.set(id, { ...hit, writes: ctx.db.writes });
    else kept.delete(id);
  }
}

/** The newest rowid of "row": a sync that added an item changes it. */
function lastRow(ctx: Ctx): number {
  return Number(ctx.db.value('SELECT MAX(rowid) FROM "row"') ?? 0);
}

/** Field changes in the shape automations' `$change.*` tokens read. */
function diff(specFields: Map<string, string>, old: Required<Snapshot> | null, nw: Required<Snapshot>): Record<string, unknown>[] {
  if (!old) return [];
  const out: Record<string, unknown>[] = [];
  const before = old.fields ?? {};
  const after = nw.fields ?? {};
  for (const [key, label] of specFields) {
    if (canonical(before[key]) !== canonical(after[key])) {
      out.push({ field_id: key, field_name: label, old: before[key] ?? null, new: after[key] ?? null,
        old_text: before[key] === null || before[key] === undefined ? "" : pyStr(before[key]),
        new_text: after[key] === null || after[key] === undefined ? "" : pyStr(after[key]) });
    }
  }
  return out;
}

function pyStr(v: unknown): string {
  if (typeof v === "boolean") return v ? "True" : "False";
  return typeof v === "object" ? JSON.stringify(v) : String(v);
}

/** The `integration_sync` job. Provider failures are kept on the connection, not retried. The next sync waits longer
 *  after each failure in a row (`backoffMinutes`), so a connection that fails for days does not poll at full rate. A
 *  refused sign-in stops the polls (`Api.refused` sets `needs_reauth`). */
/** The network time of one sync: after it the sync waits no more (`Api.deadline`). */
export const SYNC_BUDGET_MS = 90_000;
/** The longest wait between two attempts in a sync (`Api.maxWait`, seconds). A longer `Retry-After` ends the sync with
 *  `WaitLater`, and the job comes back later (`Defer`), so the object's other jobs run meanwhile. */
export const SYNC_MAX_WAIT = 5;
/** Attempts of each request in a sync: the next sync asks again. */
export const SYNC_ATTEMPTS = 2;

/** Give an Api the limits of a job (`SYNC_BUDGET_MS`, `SYNC_MAX_WAIT`, `SYNC_ATTEMPTS`). */
export function jobLimits(api: Api): Api {
  api.deadline = Date.now() + SYNC_BUDGET_MS;
  api.maxWait = SYNC_MAX_WAIT;
  api.attempts = SYNC_ATTEMPTS;
  return api;
}

/** `opts.wait`: a `WaitLater` is thrown again, for the job to defer, and not stored as a failure. */
export async function run(ctx: Ctx, connectionId: string, opts: { wait?: boolean } = {}): Promise<void> {
  const conn = ctx.db.get<IntegrationConnection>("integration_connection", connectionId);
  if (!conn || conn.status !== "connected") return;
  // A job queued before the plan paused the connection: it reads nothing (`requestSync` and the due pass check it too).
  if (!integrationOn(ctx, conn.provider)) return;
  const provider = PROVIDERS.get(conn.provider);
  if (!provider) return;
  try {
    await sync(ctx, conn, provider);
  } catch (e) {
    if (opts.wait && e instanceof WaitLater) throw e;
    // A provider's bug shows on the connection too, not only in the logs.
    const known = e instanceof IntegrationError;
    const message = known ? e.message : `Sync failed (${e instanceof Error ? e.name : "Error"}); see the server log`;
    if (!known) console.error(`sync of ${connectionId} (${provider.key}) failed`, e);
    // A lost sign-in keeps the provider's own reason. Read again: the row can have changed during the sync's awaits.
    const now = ctx.db.get<IntegrationConnection>("integration_connection", connectionId);
    if (now && now.status === "connected") {
      const failures = (Math.trunc(Number((now.cursor ?? {}).failures)) || 0) + 1;
      // At least until the service allows requests again, when it said when (a rate limit's reset).
      const retryAt = e instanceof IntegrationError && e.retryAt ? e.retryAt : 0;
      const next = new Date(Math.max(Date.now() + backoffMinutes(pollMinutes(now, provider), failures) * 60_000, retryAt)).toISOString();
      ctx.db.run(`UPDATE integration_connection SET last_error = ?, cursor = json_set(cursor, '$.failures', ?), next_sync_at = ?, updated_at = ?
                  WHERE id = ? AND status = 'connected'`, message, failures, next, nowIso(), connectionId);
    }
    counts.note(ctx, connectionId, "failed");
    counts.flush(ctx);
    console.warn(`sync of ${connectionId} (${conn.provider}) failed: ${message}`);
  }
}

/** No transaction stays open while the service answers (with retries, that can take minutes): what's needed from the
 *  database is read first, then the service is asked, then everything is stored and told at once. */
export async function sync(ctx: Ctx, conn: IntegrationConnection, provider: Provider): Promise<Changed[]> {
  // Opened before the first await, together with the read of the cursor's hints (`given`).
  const resent = provider.readsHints ? watchResent(conn.id) : null;
  try {
    return await syncOnce(ctx, conn, provider, resent?.hints ?? null);
  } finally {
    resent?.close();
  }
}

async function syncOnce(ctx: Ctx, conn: IntegrationConnection, provider: Provider, resent: CursorHints | null): Promise<Changed[]> {
  const now = new Date();
  const use = usage(ctx, conn);
  const rounds = Math.trunc(Number((conn.cursor ?? {}).more_rounds)) || 0;
  let cursor: Record<string, any> = providerCursor(conn.cursor);
  // A webhook's hints (`addHints`): only a provider that reads them gets them. They leave the cursor only once a sync
  // that read them succeeds (`hintsAfter`), so a failed sync keeps them.
  const given = provider.readsHints ? (cursor.hints as CursorHints | undefined) : undefined;
  if (!provider.readsHints) delete cursor.hints;
  const linked = use.entities.size ? linkedIds(ctx, use) : new Map<string, Set<string>>();
  const stamp = ctx.db.writes;
  const missing = missingRecords(ctx, conn, provider, linked);
  const api = jobLimits(await Api.open(ctx, conn, provider));
  if (!Object.keys(cursor).filter((k) => k !== "hints").length) cursor = { ...(await provider.startCursor(api)), ...(given ? { hints: given } : {}) };
  const from = position(cursor);
  // Also the kinds linked records name (an invoice's customer): their renames show in the records rows link (`naming`).
  const wanted = new Set(use.entities);
  for (const e of use.entities) if (e in provider.entities) for (const link of provider.links(e)) wanted.add(link.entity);
  api.unlinkedWanted = new Set([...use.creators].filter(([, c]) => c.length).map(([e]) => e));
  // Names that a step or a picker changed in the cache before the feed said so (`observed`): read before the awaits,
  // so a mark set during them stays for the next sync.
  const marked = records.renamed(ctx, conn.id);
  const cs = await provider.changes(api, wanted, cursor, linked);
  cs.changes = relevant(provider, use, linked, provider.settle(ctx, conn.id, cs.changes));
  // What the feed gives now needs no second read, and a second copy must not replace it: the feed's is the one whose
  // news the rows and the automations hear.
  const carried = new Set(cs.changes.map((c) => `${c.entity}|${c.record.id}`));
  const found = new Map<string, Map<string, RecordData>>();
  for (const [e, list] of [...missing]) {
    const lacking = list.filter((i) => !carried.has(`${e}|${i}`));
    if (lacking.length) missing.set(e, lacking);
    else missing.delete(e);
    if (lacking.length) found.set(e, new Map((await provider.fetch(api, e, lacking)).map((r) => [r.id, r])));
  }
  const renamed: RemoteChange[] = [];
  for (const [e, list] of naming(ctx, conn, provider, use, cs.changes, marked)) {
    for (const rec of await provider.fetch(api, e, list)) renamed.push({ entity: e, record: rec, op: "updated" });
  }
  const related = await relatedMissing(ctx, conn, provider, api, use, cs.changes, carried);

  // Nothing wrote during the awaits: the sync's own writes below keep the linked ids valid, unless it adds an item.
  const quiet = ctx.db.writes === stamp;
  const rowsBefore = quiet ? lastRow(ctx) : 0;
  const out = ctx.db.tx(() => {
    const stored = ctx.db.get<IntegrationConnection>("integration_connection", conn.id);
    if (!stored) return []; // removed while the service answered
    for (const [entity, recs] of related) records.store(ctx, conn.id, entity, recs);
    const changed = storeChanges(ctx, conn, provider, [...cs.changes, ...renamed], { fed: true });
    records.clearRenamed(ctx, conn.id, marked);
    // One the service doesn't return is kept as missing, so it isn't asked for every sync.
    for (const [entity, list] of missing) {
      records.store(ctx, conn.id, entity, list.map((i) => found.get(entity)?.get(i) ?? recordData(i, `#${i}`, { deleted: true })));
    }
    // The day in the connection's time zone (`Provider.today`): a due date is a day where the company is.
    const today = provider.today(stored, now);
    if (cursor.restatus !== today) changed.push(...restatus(ctx, conn, provider, use, today));
    const refresh = new Set<string>();
    for (const e of missing.keys()) for (const f of use.columns.get(e) ?? []) refresh.add(f.board_id);
    dispatch(ctx, conn, provider, use, changed, { refresh, ...(quiet ? { linked } : {}) });
    const poll = pollMinutes(conn, provider);
    const next = providerCursor(cs.cursor);
    // More to read: the next sync at once, but only when the cursor moved and not for ever. A provider that says
    // "more" and gives the same cursor again would otherwise sync every few seconds.
    const stuck = cs.more && position(next) === from;
    const tooMany = cs.more && rounds + 1 >= MAX_MORE_ROUNDS;
    const fast = cs.more && !stuck && !tooMany;
    // Hints: those that came during the awaits, and those that the provider did not read, stay.
    const { hints: left, ...feed } = next;
    const hints = provider.readsHints ? hintsAfter(((stored.cursor ?? {}) as Record<string, any>).hints, given, left, resent) : undefined;
    conn.cursor = { ...(provider.readsHints ? feed : next), ...(hints ? { hints } : {}), restatus: today, ...(fast ? { more_rounds: rounds + 1 } : {}) };
    conn.last_sync_at = now.toISOString();
    conn.last_error = stuck ? `${provider.label} said it had more changes but did not move on: the next sync is at the usual time`
      : tooMany ? `${provider.label} has many changes to send: they are read in parts, with a wait of the usual interval after each ${MAX_MORE_ROUNDS} syncs in a row` : null;
    conn.next_sync_at = fast ? now.toISOString() : new Date(now.getTime() + provider.syncMinutes(api, next, poll, now) * 60_000).toISOString();
    // Only what a sync owns: the tokens may have been refreshed, and an admin may have saved settings, meanwhile. One
    // statement; the error only while the connection is connected (a refusal during the awaits keeps its reason).
    ctx.db.run(`UPDATE integration_connection SET cursor = ?, last_sync_at = ?, next_sync_at = ?, updated_at = ?,
        last_error = CASE WHEN status = 'connected' THEN ? ELSE last_error END WHERE id = ?`,
      JSON.stringify(conn.cursor), conn.last_sync_at, conn.next_sync_at, nowIso(), conn.last_error, conn.id);
    counts.note(ctx, conn.id, "syncs");
    counts.flush(ctx);
    return changed;
  });
  if (quiet && lastRow(ctx) === rowsBefore) keepLinked(ctx, stamp);
  return out;
}

/** A record an automation step wrote (`RemoteAction.remember`), told like a change the sync found: rows linking it hear
 *  `record.changed` (live updates, their triggers) from the step's actor, so its own automation doesn't run again and
 *  the depth limit holds. Stored now, the sync's later sight of it is no news. A new record adds no items (the step links
 *  it where it ran). */
export function written(ctx: Ctx, conn: IntegrationConnection, entity: string, rec: RecordData, actor: Actor): void {
  observed(ctx, conn, entity, [rec], { actor });
}

/** Records read or written outside the sync (the picker's search, an import, a step), stored and told like the sync's
 *  changes: what differs from the cache reaches the rows linking it (from the provider, or `actor`). Storing them quietly
 *  would make the sync's later sight of them no news, so a change would never be told. Adds no items: a record that is
 *  new here stays new to the feed (records.ts `NEW_TO_FEED`), unless `fed` (an import, which makes the items itself).
 *  Returns them stored. */
export function observed(ctx: Ctx, conn: IntegrationConnection, entity: string, recs: RecordData[], opts: { actor?: Actor | null; fed?: boolean } = {}): ExternalRecord[] {
  const provider = getProvider(conn.provider);
  // As the sync does, the cache explains them first (`Provider.settle`: QuickBooks keeps a voided invoice voided).
  const settled = provider.settle(ctx, conn.id, recs.map((r): RemoteChange => ({ entity, record: r, op: "updated" })));
  const changed = storeChanges(ctx, conn, provider, settled, { fed: opts.fed ?? false });
  if (changed.length) dispatch(ctx, conn, provider, usage(ctx, conn), changed, { actor: opts.actor, addItems: false });
  // A new name: other cached records carry the old one (an invoice shows its customer's), and the feed's later report
  // of this record is no news any more. Only a sync can read them again (it awaits): mark the record and ask for one.
  const names = changed.filter((c) => c.renamed).map((c) => c.rec.external_id);
  if (names.length && Object.keys(provider.entities).some((e) => provider.links(e).some((l) => l.entity === entity))) {
    records.markRenamed(ctx, conn.id, entity, names);
    requestSync(ctx, conn);
  }
  const stored = records.getMany(ctx, conn.id, entity, recs.map((r) => r.id));
  return recs.map((r) => stored.get(r.id)).filter((r): r is ExternalRecord => Boolean(r));
}

/** `fed`: these are the change feed's (or an import's), so the records are no longer new to the feed. */
function storeChanges(ctx: Ctx, conn: IntegrationConnection, provider: Provider, changes: RemoteChange[], opts: { fed: boolean }): Changed[] {
  const byEntity = new Map<string, RemoteChange[]>();
  for (const c of changes) {
    if (!(c.entity in provider.entities)) continue;
    if (!byEntity.has(c.entity)) byEntity.set(c.entity, []);
    byEntity.get(c.entity)!.push(c);
  }
  const out: Changed[] = [];
  const mentioning = hasMentions(provider);
  for (const [entity, items] of byEntity) {
    const spec = provider.entities[entity];
    const labels = new Map(spec.fields.map((f) => [f.key, f.label]));
    // A deletion arrives as an id only: keep what the record was.
    const cached = records.getMany(ctx, conn.id, entity, items.filter((c) => c.op === "deleted").map((c) => c.record.id));
    for (const c of items) {
      const old = c.op === "deleted" ? cached.get(c.record.id) : undefined;
      if (old) c.record = { ...records.asData(old), deleted: true };
    }
    const ops = new Map(items.map((c) => [c.record.id, c.op]));
    for (const [before, rec, unfed] of records.store(ctx, conn.id, entity, items.map((c) => c.record), opts)) {
      const after = records.snapshot(rec)!;
      let op = ops.get(rec.external_id) ?? "updated";
      // A copy that a picker, a step or an upload cached first says nothing about the record's age: without that copy
      // the cache would lack the record, and it would be new.
      if (op === "seen") op = before === null || unfed ? "created" : "updated";
      if (before !== null && canonical(before) === canonical(after)) {
        // Seen as it is already (an overlap with the last sync, or a step that wrote it). A record that the service says
        // is new can still lack its item: the sync may have cached it first (a new order's new customer, read to link
        // it). dispatch adds the item only where no item links the record yet.
        if (op === "created") out.push({ entity, rec, op, events: ["created"], changes: [], quiet: true });
        continue;
      }
      const events = [op, ...(op === "deleted" ? [] : provider.transitions(entity, before, after))];
      out.push({ entity, rec, op, events, changes: diff(labels, before, after),
        ...(before !== null && !after.deleted && before.display !== after.display ? { renamed: true } : {}),
        ...(mentioning ? { beforeFields: before?.fields ?? null } : {}) });
    }
  }
  return out;
}

/** Linked records the cache doesn't hold (a column taken over, a link made through the API), up to FILL_BATCH a sync. */
function missingRecords(ctx: Ctx, conn: IntegrationConnection, provider: Provider, linked: Map<string, Set<string>>): Map<string, string[]> {
  const out = new Map<string, string[]>();
  let left = FILL_BATCH;
  for (const [entity, set] of [...linked].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (left <= 0 || !(entity in provider.entities) || !set.size) continue;
    const cached = new Set(ctx.db.raw<{ external_id: string }>(
      "SELECT external_id FROM external_record WHERE connection_id = ? AND entity = ? AND external_id IN (SELECT value FROM json_each(?))",
      conn.id, entity, ids(set)).map((r) => r.external_id));
    const lacking = [...set].filter((i) => !cached.has(i)).sort().slice(0, left);
    if (lacking.length) {
      out.set(entity, lacking);
      left -= lacking.length;
    }
  }
  return out;
}

/** Cached records of the kinds rows use that name a record whose name just changed (`Provider.links`: an invoice's
 *  customer), to read again: they carry its name (in theirs, in a field), and the service reports no change to them.
 *  `marked`: records whose name changed in the cache outside the feed (records.ts `RENAMED`). */
function naming(ctx: Ctx, conn: IntegrationConnection, provider: Provider, use: Usage, changes: RemoteChange[],
  marked: Map<string, Set<string>> = new Map()): Map<string, string[]> {
  const byEntity = new Map<string, Map<string, string>>();
  for (const c of changes) {
    if (c.record.deleted) continue;
    if (!byEntity.has(c.entity)) byEntity.set(c.entity, new Map());
    byEntity.get(c.entity)!.set(c.record.id, c.record.display);
  }
  const renamed = new Map<string, Set<string>>();
  for (const [entity, names] of byEntity) {
    const cached = records.getMany(ctx, conn.id, entity, names.keys());
    renamed.set(entity, new Set([...names].filter(([i, name]) => cached.get(i)?.display !== name).map(([i]) => i))); // unknown: maybe
  }
  // Renamed in the cache already (`marked`): the comparison above finds nothing for these.
  for (const [entity, set] of marked) renamed.set(entity, new Set([...(renamed.get(entity) ?? []), ...set]));
  const fresh = new Set(changes.map((c) => `${c.entity}|${c.record.id}`));
  const out = new Map<string, string[]>();
  let left = FILL_BATCH;
  for (const entity of [...use.entities].filter((e) => e in provider.entities).sort()) {
    for (const link of provider.links(entity)) {
      const list = [...(renamed.get(link.entity) ?? [])].sort();
      if (!list.length || left <= 0) continue;
      const have = out.get(entity) ?? [];
      const more = ctx.db.raw<{ external_id: string }>(
        `SELECT external_id FROM external_record WHERE connection_id = ? AND entity = ? AND deleted = 0
           AND json_extract(fields, ?) IN (SELECT value FROM json_each(?)) LIMIT ?`, conn.id, entity, path(link.field), ids(list), left)
        .map((r) => r.external_id).filter((i) => !fresh.has(`${entity}|${i}`) && !have.includes(i));
      if (more.length) {
        out.set(entity, [...have, ...more]);
        left -= more.length;
      }
    }
  }
  return out;
}

/** Related records the "add the item for the record" steps of record-created automations will link for these changes,
 *  which the cache lacks and the changes do not carry: fetched now, stored with the changes, so making the items needs no
 *  request. */
async function relatedMissing(ctx: Ctx, conn: IntegrationConnection, provider: Provider, api: Api, use: Usage,
  changes: RemoteChange[], carried: Set<string>): Promise<Map<string, RecordData[]>> {
  const want = new Map<string, Set<string>>();
  for (const c of changes) {
    if (c.record.deleted || !["created", "seen"].includes(c.op)) continue;
    for (const [automation, f] of use.creators.get(c.entity) ?? []) {
      const step = firstRecordItem(automation, f);
      if (!step) continue;
      for (const [entity, pairs] of relatedWanted(ctx, f.board_id, conn, provider, c.entity, step, c.record.fields)) {
        if (!want.has(entity)) want.set(entity, new Set());
        for (const [, rid] of pairs) want.get(entity)!.add(rid);
      }
    }
  }
  const out = new Map<string, RecordData[]>();
  let left = FILL_BATCH;
  for (const [entity, set] of want) {
    const cached = records.getMany(ctx, conn.id, entity, set);
    // Not what these changes carry (a new order's new customer): the changes are stored before the items are made.
    const lacking = [...set].filter((i) => !cached.has(i) && !carried.has(`${entity}|${i}`)).sort().slice(0, Math.max(0, left));
    if (!lacking.length) continue;
    left -= lacking.length;
    try {
      out.set(entity, await provider.fetch(api, entity, lacking));
    } catch (e) {
      if (!(e instanceof IntegrationError)) throw e; // linked once the service answers (the step run again), or never
    }
  }
  return out;
}

/** Statuses that move with the date (an invoice falls overdue) for the cached records rows use. */
function restatus(ctx: Ctx, conn: IntegrationConnection, provider: Provider, use: Usage, today: string): Changed[] {
  const out: Changed[] = [];
  for (const entity of use.entities) {
    const spec = provider.entities[entity];
    if (!spec || !Object.keys(spec.statuses).length) continue;
    const labels = new Map(spec.fields.map((f) => [f.key, f.label]));
    for (const rec of ctx.db.all<ExternalRecord>("external_record",
      "SELECT * FROM external_record WHERE connection_id = ? AND entity = ? AND deleted = 0", conn.id, entity)) {
      const status = provider.status(entity, rec.fields ?? {}, today);
      if (status === rec.status) continue;
      const before = records.snapshot(rec)!;
      rec.status = status;
      if ("status" in (rec.fields ?? {})) rec.fields = { ...rec.fields, status };
      ctx.db.update("external_record", { status, fields: rec.fields }, "id = ?", rec.id);
      if (status === null) ctx.db.run("UPDATE external_record SET status = NULL WHERE id = ?", rec.id);
      const after = records.snapshot(rec)!;
      out.push({ entity, rec, op: "updated", events: ["updated", ...provider.transitions(entity, before, after)], changes: diff(labels, before, after) });
    }
  }
  return out;
}

/** Tell the rows linking to each changed record; create items for new records where automations ask to (`addItems`).
 *  `refresh`: boards whose records changed with no event to tell (filled into the cache). `actor`: who changed them (the
 *  provider's system actor unless a step did). Returns the number of row events. Synchronous: call it inside `ctx.db.tx`. */
export function dispatch(ctx: Ctx, conn: IntegrationConnection, provider: Provider, use: Usage, changed: Changed[],
  opts: { refresh?: Set<string>; actor?: Actor | null; addItems?: boolean; linked?: Map<string, Set<string>> } = {}): number {
  const actor = opts.actor ?? makeActor({ type: "system", label: provider.label });
  const addItems = opts.addItems ?? true;
  const refresh = opts.refresh ?? new Set<string>();
  const pending: DomainEvent[] = [];
  const touched = new Set(refresh);
  if (!changed.length && !touched.size) return 0;

  /** `added`: the item was just added for a new record (record-created triggers run on it; change triggers don't). */
  const event = (f: Field, rowId: string, c: Changed, added = false): DomainEvent => domainEvent({
    type: RECORD_CHANGED, workspace_id: conn.workspace_id, board_id: f.board_id, row_id: rowId, actor,
    data: { field_id: f.id, connection_id: conn.id, provider: conn.provider, entity: c.entity, external_id: c.rec.external_id,
      name: c.rec.display, status: c.rec.status, op: c.op, events: c.events, changes: c.changes, ...(added ? { added: true } : {}) },
  });

  // The rows linking each changed record, one query per column.
  const linking = new Map<string, string[]>();
  for (const entity of new Set(changed.map((c) => c.entity))) {
    let list = [...new Set(changed.filter((c) => c.entity === entity).map((c) => c.rec.external_id))];
    // `linked`: the ids that a row (live or trashed) linked when the sync started, valid now (no row write since).
    // A changed record that no row links needs no read of the boards.
    const known = opts.linked?.get(entity);
    if (opts.linked) list = list.filter((x) => known?.has(String(x)));
    if (!list.length) continue;
    for (const f of use.columns.get(entity) ?? []) {
      for (const r of ctx.db.raw<{ id: string; v: unknown }>(
        `SELECT id, json_extract(data, ?) AS v FROM "row" WHERE board_id = ? AND deleted_at IS NULL
           AND json_extract(data, ?) IN (SELECT value FROM json_each(?))`, path(f.id), f.board_id, path(f.id), ids(list))) {
        const key = `${f.id}|${String(r.v)}`;
        if (!linking.has(key)) linking.set(key, []);
        linking.get(key)!.push(r.id);
      }
    }
  }
  for (const c of changed) {
    const linkedBoards = new Set<string>();
    for (const f of use.columns.get(c.entity) ?? []) {
      for (const rid of linking.get(`${f.id}|${c.rec.external_id}`) ?? []) {
        linkedBoards.add(f.board_id);
        if (c.quiet) continue;
        pending.push(event(f, rid, c));
        touched.add(f.board_id);
      }
    }
    // New, or held back before by an automation's conditions (a draft order that is paid now).
    if (addItems && !c.rec.deleted && (c.events.includes("created") || c.rec.pending & records.HELD)) {
      let held = false;
      for (const [automation, f] of use.creators.get(c.entity) ?? []) {
        if (linkedBoards.has(f.board_id)) continue;
        if (!wantedBy(provider, conn, automation, c)) {
          // Only its status is wrong yet (a workflow run in progress, for an import of failed runs): ask again at its next change.
          if (waitsForStatus(provider, conn, automation, c)) held = true;
          continue;
        }
        const row = createItem(ctx, conn, provider, automation, f, c);
        if (row === "held") held = true;
        else if (row) {
          pending.push(event(f, row.id, c, true));
          linkedBoards.add(f.board_id); // one item per board, however many automations ask
        }
      }
      records.setHeld(ctx, c.rec, held);
    }
  }
  // F7: the items that the changed records name hear `record.named` (a provider without `mentions` sends none).
  const named = hasMentions(provider) ? namedEvents(ctx, conn, provider, changed, actor) : [];
  const perBoard = new Map<string, number>();
  for (const e of pending) perBoard.set(e.board_id!, (perBoard.get(e.board_id!) ?? 0) + 1);
  for (const e of pending) publish(ctx, e, { realtime: perBoard.get(e.board_id!)! <= BULK_ROWS });
  for (const boardId of [...new Set([...touched, ...perBoard.keys()])].sort()) {
    const n = perBoard.get(boardId) ?? 0;
    if (n > BULK_ROWS || (refresh.has(boardId) && !n)) {
      publish(ctx, domainEvent({ type: ROWS_BULK, workspace_id: conn.workspace_id, board_id: boardId, actor }));
    }
  }
  for (const e of named) queueAutomations(ctx, e);
  return pending.length + named.length;
}

/** The most items one record names that the sync looks at (addresses and keys, each). */
export const MAX_NAMED = 50;

/** The boards with an enabled "names the item" automation (`<provider>.record_named`) for the connection. */
function namingBoards(ctx: Ctx, conn: IntegrationConnection, provider: Provider): Set<string> {
  return new Set(ctx.db.raw<{ board_id: string }>(
    `SELECT DISTINCT a.board_id FROM automation a JOIN board b ON b.id = a.board_id WHERE a.enabled = 1 AND b.deleted_at IS NULL
       AND json_extract(a."trigger", '$.type') = ? AND json_extract(a."trigger", '$.connection_id') = ?`,
    `${provider.key}.${RecordNamedTrigger.key}`, conn.id).map((r) => r.board_id));
}

/** The items a record names (`Provider.mentions`), by row id, in the order it names them, with their board and whether
 *  the record closes them. A key counts as the row that `Provider.resolveKey` gives. Only a live top-level item of a
 *  board in the connection's workspace counts. */
export function namedRows(ctx: Ctx, conn: IntegrationConnection, provider: Provider, entity: string,
  fields: Record<string, any>): Map<string, { board: string; closes: boolean }> {
  const m = provider.mentions(entity, fields);
  if (!m) return new Map();
  const texts = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x !== "").slice(0, MAX_NAMED) : []);
  const closes = new Set(texts(m.closes));
  const wanted = new Map<string, boolean>();
  const want = (rowId: string, closing: boolean) => wanted.set(rowId, (wanted.get(rowId) ?? false) || closing);
  for (const r of texts(m.rows)) want(r.toLowerCase(), closes.has(r));
  for (const k of texts(m.keys)) {
    const rowId = provider.resolveKey(ctx, conn, k);
    if (rowId) want(String(rowId).toLowerCase(), closes.has(k));
  }
  if (!wanted.size) return new Map();
  const live = new Map(ctx.db.raw<{ id: string; board_id: string }>(
    `SELECT r.id, r.board_id FROM "row" r JOIN board b ON b.id = r.board_id
      WHERE r.id IN (SELECT value FROM json_each(?)) AND r.deleted_at IS NULL AND r.parent_row_id IS NULL
        AND b.kind = 'board' AND b.deleted_at IS NULL AND b.workspace_id = ?`, ids([...wanted.keys()]), conn.workspace_id)
    .map((r) => [r.id, r.board_id]));
  const out = new Map<string, { board: string; closes: boolean }>();
  for (const [rowId, closing] of wanted) if (live.has(rowId)) out.set(rowId, { board: live.get(rowId)!, closes: closing });
  return out;
}

/** `record.named` for each item that a changed record names, on a board with a "names the item" automation for the
 *  connection. `first`: the record did not name the item before this change. A deleted record and a record seen
 *  without a change (`quiet`) name nothing. */
function namedEvents(ctx: Ctx, conn: IntegrationConnection, provider: Provider, changed: Changed[], actor: Actor): DomainEvent[] {
  const out: DomainEvent[] = [];
  if (!changed.some((c) => !c.quiet && !c.rec.deleted)) return out;
  const boards = namingBoards(ctx, conn, provider);
  if (!boards.size) return out;
  for (const c of changed) {
    if (c.quiet || c.rec.deleted) continue;
    const rows = namedRows(ctx, conn, provider, c.entity, c.rec.fields ?? {});
    if (![...rows.values()].some((r) => boards.has(r.board))) continue;
    const beforeFields = "beforeFields" in c ? c.beforeFields : c.rec.fields ?? {};
    const before = beforeFields ? namedRows(ctx, conn, provider, c.entity, beforeFields) : new Map();
    for (const [rowId, { board, closes }] of rows) {
      if (!boards.has(board)) continue;
      out.push(domainEvent({
        type: RECORD_NAMED, workspace_id: conn.workspace_id, board_id: board, row_id: rowId, actor,
        data: { connection_id: conn.id, provider: conn.provider, entity: c.entity, external_id: c.rec.external_id, name: c.rec.display,
          status: c.rec.status, op: c.op, events: c.events, changes: c.changes, first: !before.has(rowId), closes },
      }));
    }
  }
  return out;
}

/** The changes worth storing. A file service's feed reports every file changed anywhere in the account (a phone's camera
 *  uploads, a synced folder), so for file records only those rows link, or that an automation adds items for (in its
 *  folder), are kept; the rest would only fill the cache. */
function relevant(provider: Provider, use: Usage, linked: Map<string, Set<string>>, changes: RemoteChange[]): RemoteChange[] {
  const out: RemoteChange[] = [];
  for (const c of changes) {
    const spec = provider.entities[c.entity];
    if (!spec || !spec.files || linked.get(c.entity)?.has(c.record.id)) {
      out.push(c);
      continue;
    }
    const wheres = (use.creators.get(c.entity) ?? []).map(([a]) => whereOf(a.trigger ?? {}));
    if (!c.record.deleted && wheres.some((w) => !Object.keys(w).length || provider.matches(c.entity, c.record, w))) out.push(c);
  }
  return out;
}

/** Whether the record passes what the record-created trigger asks (a folder, for files). */
function wantedBy(provider: Provider, conn: IntegrationConnection, automation: Automation, c: Changed): boolean {
  const where = whereOf(automation.trigger ?? {});
  return !Object.keys(where).length || provider.matchesFor(conn, c.entity, { ...records.asData(c.rec), deleted: false }, where);
}

/** Whether a record that the trigger refuses passes it with any status: the trigger keeps an import's statuses
 *  (`ImportSpec.newStatuses`) and the record can still get one of them. A trigger without statuses never waits. */
function waitsForStatus(provider: Provider, conn: IntegrationConnection, automation: Automation, c: Changed): boolean {
  const rest = provider.waitWhere(whereOf(automation.trigger ?? {}));
  if (!rest) return false;
  return provider.matchesFor(conn, c.entity, { ...records.asData(c.rec), deleted: false }, rest);
}

/** An item for a record no item on the board links yet, as the automation (it never triggers itself, but the
 *  `record.changed` that follows is the provider's, so its actions then run on the new item). When its first step is
 *  "add the item for the record", the item comes in as that step makes it (named, grouped, linking related records);
 *  otherwise it's named as the service shows the record, in the first group. "held": the automation's conditions refuse
 *  the item as it would be, so none is made now (records.ts `HELD`). */
function createItem(ctx: Ctx, conn: IntegrationConnection, provider: Provider, automation: Automation, f: Field, c: Changed): Row | "held" | null {
  const board = ctx.db.get<Board>("board", f.board_id);
  if (!board || board.deleted_at) return null;
  const g = new DataGraph(ctx);
  g.loadBoards([board.id]);
  const values: Record<string, unknown> = { [f.id]: c.rec.external_id };
  const primary = g.primaryField(board.id);
  if (primary && primary.id !== f.id && !g.ftype(primary).computed) values[primary.id] = c.rec.display;
  const actor = makeActor({ type: "automation", user_id: automation.created_by, label: `⚡ ${automation.name}`, automation_id: automation.id });
  try {
    let groupId: string | null = null;
    const step = firstRecordItem(automation, f);
    const rs = new RowService(ctx, actor);
    rs.ensureRoom(new Map([[board.id, 1]])); // a full board is refused before anything is written
    if (step) {
      const [more, group] = itemFor(ctx, actor, board, conn, provider, provider.entity(c.entity), step, records.asData(c.rec));
      Object.assign(values, more);
      groupId = group;
    }
    // "Only if", and an "If" before "add the item for the record": these conditions are about the item, so they are
    // checked on the item as it would be, before it exists. An item that is added and then fails them would stay.
    {
      const now = nowIso();
      const draft: Row = { id: uuid(), number: 0, board_id: board.id, parent_row_id: null, position: 0, data: values, title: null,
        group_id: groupId ?? ctx.db.value<string>("SELECT id FROM board_group WHERE board_id = ? ORDER BY position LIMIT 1", board.id) ?? null,
        created_by: actor.user_id, updated_by: actor.user_id, deleted_at: null, deleted_by: null, created_at: now, updated_at: now };
      const dg = new DataGraph(ctx);
      dg.tz = automationZone(automation);
      dg.load([draft]);
      if (!wantsItem(automation, f, (conditions) => checkConditions(dg, draft, conditions)[0])) return "held";
    }
    // Values a column won't take are left out: there's no savepoint to undo a half-made item with.
    return rs.create(board, values, { groupId, refused: {} });
  } catch (e) {
    if (!(e instanceof ServiceError)) throw e; // a full board: the record waits for a row like any other
    console.warn(`automation ${automation.id} couldn't add an item for ${c.entity} ${c.rec.external_id}: ${e.message}`);
    return null;
  }
}

/** Cached records no row (live or trashed) links to and nobody has looked at for `days` (retention, hourly). The linked
 *  ids are read once, one pass over each record column of a connection and kind that has an old record: a check of each
 *  old record against the rows read a board once for each record (a minute for 10,000 linked records). An old record
 *  that a row links gets a new `fetched_at`, so the next passes skip it for `days` and read no row for it. */
export function prune(ctx: Ctx, days = 30): number {
  const before = new Date(Date.now() - days * 86_400_000).toISOString();
  if (ctx.db.value("SELECT 1 FROM external_record WHERE fetched_at < ? LIMIT 1", before) === undefined) return 0;
  const key = (connectionId: unknown, entity: unknown, externalId: unknown) => JSON.stringify([connectionId, entity, externalId]);
  const kinds = new Set(ctx.db.raw<{ c: string; e: string }>("SELECT DISTINCT connection_id AS c, entity AS e FROM external_record WHERE fetched_at < ?", before)
    .map((k) => JSON.stringify([k.c, k.e])));
  const linked = new Set<string>();
  for (const f of ctx.db.raw<{ id: string; board_id: string; c: unknown; e: unknown }>(
    `SELECT id, board_id, json_extract(config, '$.connection_id') AS c, json_extract(config, '$.entity') AS e
       FROM field WHERE type IN (SELECT value FROM json_each(?))`, ids(typesWith("linksRecords")))) {
    if (!kinds.has(JSON.stringify([f.c, f.e]))) continue;
    for (const r of ctx.db.raw<{ v: string | null }>(
      `SELECT DISTINCT CAST(json_extract(data, ?) AS TEXT) AS v FROM "row" WHERE board_id = ? AND json_type(data, ?) IS NOT NULL`, path(f.id), f.board_id, path(f.id))) {
      if (r.v !== null) linked.add(key(f.c, f.e, r.v));
    }
  }
  const gone: number[] = [];
  const kept: number[] = [];
  for (const r of ctx.db.raw<{ id: number; c: string; e: string; x: string }>(
    "SELECT id, connection_id AS c, entity AS e, external_id AS x FROM external_record WHERE fetched_at < ?", before)) {
    if (linked.has(key(r.c, r.e, r.x))) {
      kept.push(r.id);
      continue;
    }
    gone.push(r.id);
    if (gone.length >= PRUNE_BATCH) break;
  }
  return ctx.db.tx(() => {
    for (let i = 0; i < kept.length; i += PRUNE_BATCH) {
      ctx.db.run("UPDATE external_record SET fetched_at = ? WHERE id IN (SELECT value FROM json_each(?))", nowIso(), JSON.stringify(kept.slice(i, i + PRUNE_BATCH)));
    }
    return gone.length ? ctx.db.run("DELETE FROM external_record WHERE id IN (SELECT value FROM json_each(?))", JSON.stringify(gone)) : 0;
  });
}
