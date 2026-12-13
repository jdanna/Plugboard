/** Limits and the lifecycle status, as an entitlements record and a lifecycle record in `_meta` set them. Without a
 *  record (a self-hosted server, development, or before the platform's first push) nothing is limited and the status is
 *  "active". The hosted service writes the records (src/saas/platform.ts) and words the messages (src/edition.ts). */
import type { Ctx } from "../ctx";
import type { Db } from "../db/sql";
import { edition } from "../edition";
import { ServiceError } from "./errors";

export type LifecycleStatus = "provisioning" | "trialing" | "active" | "past_due" | "suspended" | "cancelled" | "deleted";

export interface Lifecycle {
  status: LifecycleStatus;
  deadline: string | null;
  reason: string;
  updated_at: string;
}

/** An OAuth app of the platform, as a customer sees it (the hosted service). It holds no secret: the platform keeps the
 *  client secret and makes the token calls (src/edition.ts `oauthApps`). */
export interface PublicApp {
  client_id: string;
  /** The platform's fixed callback address for this provider. */
  redirect_uri: string;
  /** QuickBooks only. */
  environment?: "sandbox" | "production";
  /** Google Drive: the project number and the browser API key of the file picker. */
  app_id?: string;
  api_key?: string;
  /** GitHub only: the app's name in its addresses (`https://github.com/apps/<app_slug>`), for the install page. */
  app_slug?: string;
}

export interface Entitlements {
  plan: string;
  seats: number;
  storage_bytes: number;
  automation_runs_per_month: number;
  /** Webhook deliveries a UTC month: one for each event that one subscription sends (retries are free). Absent or 0: no
   *  limit. The automation step "Send a webhook" is an automation run, not a delivery. */
  webhook_deliveries_per_month?: number;
  /** Requests a minute in each workspace, all API keys together (src/saas/apiLimits.ts). 0: no limit. */
  api_requests_per_minute: number;
  /** Items that API answers return a minute in each workspace, all keys together. Absent or 0: no limit. */
  api_items_per_minute?: number;
  /** Items that API requests make, change, trash, restore or move a minute in each workspace. Absent or 0: no limit. */
  api_writes_per_minute?: number;
  /** The same three for the whole customer. Absent: the workspace's number. 0: no limit. */
  api_requests_per_minute_total?: number;
  api_items_per_minute_total?: number;
  api_writes_per_minute_total?: number;
  /** Requests that API keys make in a UTC month, all keys together. Absent or 0: no limit. */
  api_requests_per_month?: number;
  /** The most workspaces. Absent or 0: no limit. */
  workspaces?: number;
  /** The longest time, in days, that the trash and deleted files are kept (services/instance.ts
   *  `effectiveRetention`). Absent or 0: no maximum. */
  retention_days?: number;
  /** Days a nightly snapshot is kept. Absent or 0: 30. */
  snapshot_days?: number;
  /** The most automations on one board. Absent: AUTOMATIONS_PER_BOARD. 0: no limit. */
  automations_per_board?: number;
  /** The most enabled scheduled automations on one board. Absent: SCHEDULES_PER_BOARD. 0: no limit. */
  schedules_per_board?: number;
  features: Record<string, boolean>;
  flags: Record<string, unknown>;
  /** The platform's OAuth apps this customer may use, by provider key. Absent or empty: none. */
  apps?: Partial<Record<string, PublicApp>>;
  updated_at: string;
}

// ── lifecycle ──
export function lifecycle(db: Db): Lifecycle {
  return db.meta<Lifecycle>("lifecycle") ?? { status: "active", deadline: null, reason: "", updated_at: "" };
}

export function lifecycleStatus(ctx: Pick<Ctx, "db">): LifecycleStatus {
  return lifecycle(ctx.db).status;
}

/** Job kinds that do not run while the customer is suspended or cancelled (they stay pending until it is active again). */
export const PAUSED_JOB_KINDS = new Set(["run_automations", "run_schedule", "fan_out_webhooks", "deliver_webhook", "integration_sync", "record_refresh"]);

export function jobsPaused(db: Db): boolean {
  const s = lifecycle(db).status;
  return s === "suspended" || s === "cancelled";
}

// ── entitlements ──
/** No record yet (a dev tenant, or before the platform's first push): no limits. */
export function entitlements(db: Db): Entitlements | null {
  return db.meta<Entitlements>("entitlements") ?? null;
}

/** Whether a feature is on (true when there is no record, or the record does not name the feature). */
export function featureOn(ctx: Pick<Ctx, "db">, feature: string): boolean {
  const e = entitlements(ctx.db);
  return !e || e.features?.[feature] !== false;
}

/** Whether the plan includes an integration provider: integrations at all (`integrations`) and this one
 *  (`integration_<key>`). True without a record, and for a provider the record does not name. */
export function integrationOn(ctx: Pick<Ctx, "db">, providerKey: string): boolean {
  return featureOn(ctx, "integrations") && featureOn(ctx, `integration_${providerKey}`);
}

// ── counts ──
/** Active members: people in at least one workspace whose account is not deactivated. */
export function seatCount(db: Db): number {
  return Number(db.value(`SELECT count(DISTINCT m.user_id) FROM workspace_member m LEFT JOIN user_setting us ON us.user_id = m.user_id
    WHERE us.deactivated_at IS NULL`) ?? 0);
}

export function workspaceCount(db: Db): number {
  return Number(db.value("SELECT count(*) FROM workspace") ?? 0);
}

/** The `_meta` counter of this object's file bytes. Triggers of migration 15 keep it equal to the sum of
 *  `stored_file.size`. */
export const STORAGE_COUNTER = "usage:storage";

/** The bytes of this object's files: one `_meta` row. When the row is missing, count the files and keep the sum. */
export function storageBytes(db: Db): number {
  const n = db.meta<number>(STORAGE_COUNTER);
  if (typeof n === "number") return n;
  return recountStorage(db);
}

/** Sum every file row and write the counter again. The daily usage report calls it, so a counter that went wrong
 *  (a load that a trigger did not see) is right again the next day. */
export function recountStorage(db: Db): number {
  const sum = Number(db.value("SELECT coalesce(sum(size), 0) FROM stored_file") ?? 0);
  if (db.meta<number>(STORAGE_COUNTER) !== sum) db.setMeta(STORAGE_COUNTER, sum);
  return sum;
}

/** The bytes of all the customer's files: this object's, and what its other objects hold (src/edition.ts
 *  `usageElsewhere`; nothing on a server with one database). The plan's limit counts this. */
export function storageUsed(db: Db): number {
  return storageBytes(db) + (edition.usageElsewhere?.(db)?.storage_bytes ?? 0);
}

// ── plan limits (entitlements), checked where each is used ──
/** Whether `userId` already holds a seat (active member of some workspace). */
function holdsSeat(db: Db, userId: string): boolean {
  return Boolean(db.value(`SELECT 1 FROM workspace_member m LEFT JOIN user_setting us ON us.user_id = m.user_id
    WHERE m.user_id = ? AND us.deactivated_at IS NULL LIMIT 1`, userId));
}

/** Refuse a change that gives `userId` a seat when every seat is taken (adding them to a workspace, reactivating them). */
export function checkSeat(ctx: Pick<Ctx, "db">, userId: string): void {
  const e = entitlements(ctx.db);
  if (!e || holdsSeat(ctx.db, userId)) return;
  if (seatCount(ctx.db) + 1 > e.seats) {
    throw new LimitReached(edition.limitText.seats(e.seats), "seats");
  }
}

/** Refuse an upload that would take the customer's files past the plan's storage. */
export function checkStorage(ctx: Pick<Ctx, "db">, addBytes: number): void {
  const e = entitlements(ctx.db);
  if (!e || !e.storage_bytes) return;
  if (storageUsed(ctx.db) + addBytes > e.storage_bytes) {
    const gb = (e.storage_bytes / 1024 ** 3).toFixed(e.storage_bytes >= 10 * 1024 ** 3 ? 0 : 1);
    throw new LimitReached(edition.limitText.storage(gb), "storage");
  }
}

/** The most bytes of one object's database: Cloudflare's limit of a SQLite Durable Object (services/dbSize.ts). */
export const DB_LIMIT_BYTES = 10_000_000_000;
/** Above this part of DB_LIMIT_BYTES, new items and imports are refused (`checkDbRoom`). Edits and deletes still work. */
export const DB_FULL_FRACTION = 0.95;
export const DB_FULL = "The database of this organization is 95 % full. New items and imports are refused until it has room. "
  + "To make room, delete items, empty the trash, or keep trashed items and item history for a shorter time under Settings → Organization → Retention.";

/** Refuse a write that adds items or imports data when the database is almost full. Every edition has this limit: it
 *  is the limit of the database, not of a plan. At the limit itself every write fails, deletes too. */
export function checkDbRoom(ctx: Pick<Ctx, "db">): void {
  const size = Number(ctx.db.sql.databaseSize);
  if (Number.isFinite(size) && size >= DB_LIMIT_BYTES * DB_FULL_FRACTION) throw new LimitReached(DB_FULL, "database");
}

/** Refuse one more workspace when the plan's number is reached. Only a person's "New workspace" asks: the first
 *  workspace, an import and a restore make theirs without this check. */
export function checkWorkspaces(ctx: Pick<Ctx, "db">): void {
  const e = entitlements(ctx.db);
  if (!e || !e.workspaces) return;
  if (workspaceCount(ctx.db) + 1 > e.workspaces) throw new LimitReached(edition.limitText.workspaces(e.workspaces), "workspaces");
}

/** The plan's maximum, in days, for the trash and for deleted files. Null: no maximum (no record, or the plan sets none). */
export function retentionMaxDays(db: Db): number | null {
  return entitlements(db)?.retention_days || null;
}

/** Days a nightly snapshot is kept. */
export const SNAPSHOT_DAYS = 30;
export function snapshotDays(db: Db): number {
  return entitlements(db)?.snapshot_days || SNAPSHOT_DAYS;
}

// ── automation runs ──
const RUNS = "usage:runs:";
const thisMonth = () => new Date().toISOString().slice(0, 7);

/** Runs this UTC month that were not skipped. A counter in `_meta`, so a check reads one row: the first read of a month
 *  counts the month's runs once (and drops older counters). Deleted runs (retention) still count. */
export function automationRunsUsed(db: Db): number {
  return automationRunsLocal(db) + (edition.usageElsewhere?.(db)?.automation_runs ?? 0);
}

/** The runs of this object alone. The limit counts `automationRunsUsed`. */
export function automationRunsLocal(db: Db): number {
  const key = RUNS + thisMonth();
  const n = db.meta<number>(key);
  if (typeof n === "number") return n;
  const counted = Number(db.value("SELECT count(*) FROM automation_run WHERE started_at >= ? AND status != 'skipped'", `${thisMonth()}-01`) ?? 0);
  db.run("DELETE FROM _meta WHERE key LIKE ? AND key != ?", `${RUNS}%`, key);
  db.setMeta(key, counted);
  return counted;
}

/** Count one run that was not skipped. */
export function countAutomationRun(db: Db): void {
  db.setMeta(RUNS + thisMonth(), automationRunsLocal(db) + 1);
}

export interface AutomationRunUsage {
  used: number;
  /** null: no limit. */
  limit: number | null;
  /** The start of the next UTC month, when the count starts again. */
  resets_at: string;
}

export function automationRunUsage(db: Db): AutomationRunUsage {
  const now = new Date();
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString();
  return { used: automationRunsUsed(db), limit: entitlements(db)?.automation_runs_per_month || null, resets_at: next };
}

/** Whether another automation run fits this month's allowance. */
export function automationRunAllowed(ctx: Pick<Ctx, "db">): boolean {
  const e = entitlements(ctx.db);
  if (!e || !e.automation_runs_per_month) return true;
  return automationRunsUsed(ctx.db) < e.automation_runs_per_month;
}

// ── webhook deliveries ──
const HOOKS = "usage:hooks:";

/** Webhook deliveries this UTC month, of all the customer's objects. A delivery is one event sent to one subscription:
 *  its retries do not count again, and a test ping does not count. */
export function webhookDeliveriesUsed(db: Db): number {
  return webhookDeliveriesLocal(db) + (edition.usageElsewhere?.(db)?.webhook_deliveries ?? 0);
}

/** The deliveries of this object alone: a counter in `_meta`, as for the automation runs. The first read of a month
 *  counts the month's delivery rows once (and drops older counters). Deleted rows (retention) still count. */
export function webhookDeliveriesLocal(db: Db): number {
  const key = HOOKS + thisMonth();
  const n = db.meta<number>(key);
  if (typeof n === "number") return n;
  // Only a subscription's events: not the step "Send a webhook" (an automation run) and not a test ping.
  const counted = Number(db.value("SELECT count(*) FROM webhook_delivery WHERE created_at >= ? AND subscription_id IS NOT NULL AND event != 'ping'",
    `${thisMonth()}-01`) ?? 0);
  db.run("DELETE FROM _meta WHERE key LIKE ? AND key != ?", `${HOOKS}%`, key);
  db.setMeta(key, counted);
  return counted;
}

/** Count `n` deliveries that were queued. */
export function countWebhookDeliveries(db: Db, n: number): void {
  if (n > 0) db.setMeta(HOOKS + thisMonth(), webhookDeliveriesLocal(db) + n);
}

export function webhookDeliveryUsage(db: Db): AutomationRunUsage {
  const now = new Date();
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString();
  return { used: webhookDeliveriesUsed(db), limit: entitlements(db)?.webhook_deliveries_per_month || null, resets_at: next };
}

/** How many more deliveries fit this month. Infinity without a limit. */
export function webhookDeliveriesLeft(ctx: Pick<Ctx, "db">): number {
  const limit = entitlements(ctx.db)?.webhook_deliveries_per_month;
  if (!limit) return Infinity;
  return Math.max(0, limit - webhookDeliveriesUsed(ctx.db));
}

// ── API requests ──
/** The `_meta` counters of requests that API keys made: one key a UTC day (`usage:api:<YYYY-MM-DD>`). The month's number
 *  is the sum of its days. */
export const API_USAGE = "usage:api:";
/** A burst of requests writes its counter at most once in this time, and at least once for this many requests. A row
 *  write is billed, so a client that sends many requests a second must not cost one write for each. */
export const API_COUNT_FLUSH_MS = 10_000;
export const API_COUNT_FLUSH_REQUESTS = 100;
/** Requests counted in memory and not written yet, for each database (one TenantDO has one `Db`). A timer writes them
 *  at the latest API_COUNT_FLUSH_MS after the last write (`countApiRequest` with `keepAlive`). Without the timer they
 *  are lost when the object leaves memory first. */
const WAITING = new WeakMap<Db, { day: string; n: number; wroteAt: number; timer?: boolean }>();

/** Count one request of an API key. The first request after a quiet time is written at once, so a client that sends a
 *  request now and then is always counted. The next ones wait in memory; `keepAlive` (the object's `waitUntil`) keeps
 *  the object alive for one timer that writes them when the burst's time is up, so a burst is counted whole. */
export function countApiRequest(db: Db, now = Date.now(), keepAlive?: (p: Promise<unknown>) => void, units = 1): void {
  const day = new Date(now).toISOString().slice(0, 10);
  let w = WAITING.get(db);
  if (w && w.day !== day) flushApiRequests(db);
  if (!w || w.day !== day) WAITING.set(db, (w = { day, n: 0, wroteAt: w?.wroteAt ?? 0 }));
  w.n += Math.max(1, units);
  if (now - w.wroteAt >= API_COUNT_FLUSH_MS || w.n >= API_COUNT_FLUSH_REQUESTS) {
    flushApiRequests(db, now);
    return;
  }
  if (!keepAlive || w.timer) return;
  const entry = w;
  entry.timer = true;
  keepAlive(new Promise<void>((resolve) => {
    setTimeout(() => {
      entry.timer = false;
      try {
        flushApiRequests(db);
      } catch (e) {
        // The object's data is gone (a deleted customer): nothing to count.
        console.error("the API request count was not written:", e);
      }
      resolve();
    }, Math.max(0, API_COUNT_FLUSH_MS - (now - entry.wroteAt)));
  }));
}

/** The first day (`YYYY-MM-01`) of the month before the month of `day` (`YYYY-MM-DD`). */
function previousMonthStart(day: string): string {
  const y = Number(day.slice(0, 4)), m = Number(day.slice(5, 7));
  return new Date(Date.UTC(y, m - 2, 1)).toISOString().slice(0, 10);
}

/** Write the requests that wait in memory to their day's counter. */
export function flushApiRequests(db: Db, now = Date.now()): void {
  const w = WAITING.get(db);
  if (!w) return;
  if (w.n > 0) {
    const key = API_USAGE + w.day;
    const had = db.meta<number>(key);
    // The first counter of a day drops the counters before the previous month. Only this month and the previous one
    // are read (the limit and the daily usage report), so the older keys are dead rows.
    if (had == null) db.run("DELETE FROM _meta WHERE key >= ? AND key < ?", API_USAGE, API_USAGE + previousMonthStart(w.day));
    db.setMeta(key, (had ?? 0) + w.n);
  }
  w.n = 0;
  w.wroteAt = now;
}

/** Requests that API keys made this UTC month, with those that wait in memory. */
export function apiRequestsUsed(db: Db): number {
  const from = API_USAGE + thisMonth();
  const w = WAITING.get(db);
  const waiting = w && w.day.startsWith(thisMonth()) ? w.n : 0;
  return waiting + Number(db.value("SELECT coalesce(sum(CAST(value AS INTEGER)), 0) FROM _meta WHERE key >= ? AND key < ?", `${from}-`, `${from}.`) ?? 0);
}

/** This month's API requests with the plan's allowance (null: no limit) and the start of the next UTC month. */
export function apiRequestUsage(db: Db): AutomationRunUsage {
  const now = new Date();
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString();
  return { used: apiRequestsUsed(db), limit: entitlements(db)?.api_requests_per_month || null, resets_at: next };
}

/** Refuse a request of an API key when the month's allowance is used up. Browser sessions do not count. */
export function checkApiRequests(ctx: Pick<Ctx, "db">): void {
  const limit = entitlements(ctx.db)?.api_requests_per_month;
  if (!limit) return;
  if (apiRequestsUsed(ctx.db) >= limit) {
    const u = apiRequestUsage(ctx.db);
    const resets = new Date(u.resets_at).toLocaleDateString("en-US", { month: "long", day: "numeric", timeZone: "UTC" });
    throw new LimitReached(edition.limitText.apiRequests(limit, resets), "api_requests");
  }
}

// ── automations on one board ──
/** The defaults of `automations_per_board` and `schedules_per_board`: for a record without the key, and for a server
 *  without a record (self-hosted, `MODE=dev`). */
export const AUTOMATIONS_PER_BOARD = 100;
export const SCHEDULES_PER_BOARD = 10;

/** The board limits of automations. null: no limit. */
export function boardAutomationLimits(db: Db): { automations: number | null; schedules: number | null } {
  const e = entitlements(db);
  const pick = (v: number | undefined, fallback: number) => (v === undefined || v === null ? fallback : v > 0 ? v : null);
  return { automations: pick(e?.automations_per_board, AUTOMATIONS_PER_BOARD), schedules: pick(e?.schedules_per_board, SCHEDULES_PER_BOARD) };
}

/** Refuse a save that adds an automation to a board that holds the most (`adds`), or that turns on one more scheduled
 *  automation on a board that holds the most enabled ones (`addsSchedule`; `except`: the automation that the save
 *  changes). A board that is over a limit already keeps its automations: only a save that adds is refused. */
export function checkBoardAutomations(ctx: Pick<Ctx, "db">, boardId: string, opts: { adds?: boolean; addsSchedule?: boolean; except?: string }): void {
  const limits = boardAutomationLimits(ctx.db);
  if (opts.adds && limits.automations !== null) {
    const n = Number(ctx.db.value("SELECT count(*) FROM automation WHERE board_id = ?", boardId) ?? 0);
    if (n >= limits.automations) throw new LimitReached(edition.limitText.automations(limits.automations), "automations_per_board");
  }
  if (opts.addsSchedule && limits.schedules !== null) {
    const n = Number(ctx.db.value(
      `SELECT count(*) FROM automation WHERE board_id = ? AND enabled = 1 AND json_extract("trigger", '$.type') = 'schedule' AND id != ?`,
      boardId, opts.except ?? "") ?? 0);
    if (n >= limits.schedules) throw new LimitReached(edition.limitText.schedules(limits.schedules), "schedules_per_board");
  }
}

/** Refuse to set up something the plan doesn't include (`integrations`, `integration_<provider>`, `webhooks`,
 *  `audit_log`, `gantt`, `files_view`, `gallery_view`, `public_links`). */
export function checkFeature(ctx: Pick<Ctx, "db">, feature: string, label: string): void {
  if (!featureOn(ctx, feature)) throw new LimitReached(edition.limitText.feature(label), "feature");
}

/** A plan limit: 402 with `code` so the app can point owners at Billing. */
export class LimitReached extends ServiceError {
  status = 402;
  constructor(message: string, readonly limit: string) {
    super(message, { details: { limit } });
  }
}
