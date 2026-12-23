/** Domain events (services/events.py). Every mutation publishes a DomainEvent. Publishing:
 *   - queues a live message in `ctx.live`; the TenantDO sends it to connected browsers once the request's writes are
 *     done (the original's NOTIFY after COMMIT). `v`: the event may change who sees which pages, so the live feed
 *     re-checks visibility before relaying it;
 *   - for public events, inserts `run_automations`, `fan_out_webhooks` and `notify` jobs (transactional outbox, the same
 *     SQLite database), each only when it has something to do. The TenantDO's alarm runs them. */
import type { Ctx } from "../ctx";
import { nowIso, uuid } from "../db/sql";
import { edition } from "../edition";
import { featureOn, webhookDeliveriesLeft } from "./entitlements";
import { type Actor, SYSTEM, actorDict, actorFrom } from "./actor";

export interface EventType {
  public?: boolean;
  page?: string | null;
  renames?: boolean;
  schema?: boolean;
  structural?: boolean;
  columns?: boolean;
  row?: string | null;
  linking?: boolean;
  comments?: boolean;
  subitems?: boolean;
  bulk?: boolean;
  trash?: boolean;
  inbox?: boolean;
  reset?: boolean;
  visibility?: "always" | "sometimes" | "never";
}

const FLAGS = ["public", "page", "renames", "schema", "structural", "columns", "row", "linking", "comments", "subitems", "bulk", "trash", "inbox", "reset", "visibility"] as const;

/** An event type with every flag spelled out, as `/meta` gives clients. */
export function describeEventType(t: EventType): Record<string, unknown> {
  const defaults: Record<string, unknown> = { page: null, row: null, visibility: "never" };
  return Object.fromEntries(FLAGS.map((k) => [k, t[k] ?? (k in defaults ? defaults[k] : false)]));
}

export const ROW_CREATED = "row.created", ROW_UPDATED = "row.updated", ROW_DELETED = "row.deleted", ROW_RESTORED = "row.restored", ROW_REORDERED = "row.reordered";
/** To another board: published on both (`data`: `from_board_id` or `to_board_id`). */
export const ROW_MOVED = "row.moved";
export const ROWS_BULK = "rows.bulk", SUBITEMS_CHANGED = "subitems.changed", LINKS_CHANGED = "links.changed", BUTTON_CLICKED = "button.clicked";
export const COMMENT_CREATED = "comment.created", COMMENT_UPDATED = "comment.updated";
/** To one user: notifications came or were read (`notifyUser`). */
export const INBOX_CHANGED = "inbox.changed";
export const RECORD_CHANGED = "record.changed";
/** A record names an item (F7, src/integrations/sync.ts `dispatch`): a pull request's branch or text holds the item's key
 *  or address. Only for automations: not public (no webhook), no live message (the row does not change). */
export const RECORD_NAMED = "record.named";
export const FIELD_CREATED = "field.created", FIELD_UPDATED = "field.updated", FIELD_DELETED = "field.deleted";
export const GROUP_CREATED = "group.created", GROUP_UPDATED = "group.updated", GROUP_DELETED = "group.deleted";
export const VIEW_UPDATED = "view.updated";
export const BOARD_CREATED = "board.created", BOARD_UPDATED = "board.updated", BOARD_DELETED = "board.deleted", BOARD_FOLDERS = "board.folders";
export const NOTEBOOK_CREATED = "notebook.created", NOTEBOOK_UPDATED = "notebook.updated", NOTEBOOK_EDITED = "notebook.edited", NOTEBOOK_DELETED = "notebook.deleted";
export const PANE_CREATED = "pane.created", PANE_UPDATED = "pane.updated", PANE_EDITED = "pane.edited", PANE_DELETED = "pane.deleted";
export const BOARD_RESTORED = "board.restored", NOTEBOOK_RESTORED = "notebook.restored", PANE_RESTORED = "pane.restored";
export const WORKSPACE_RESTORED = "workspace.restored";
/** Not published: the event an automation's test run passes its actions. */
export const AUTOMATION_TEST = "automation.test";
/** Not published either: the event a scheduled automation's runs pass their actions, one per item. */
export const AUTOMATION_SCHEDULED = "automation.scheduled";
/** Not published either: the event the runs of a manual firing ("Run now") pass their actions, one per item. */
export const AUTOMATION_MANUAL = "automation.manual";

const SCHEMA: EventType = { schema: true };
export const EVENT_TYPES: Record<string, EventType> = {
  [ROW_CREATED]: { public: true, row: "create" },
  [ROW_UPDATED]: { public: true, row: "patch", linking: true },
  [ROW_DELETED]: { public: true, row: "remove", linking: true, trash: true },
  [ROW_RESTORED]: { public: true, row: "place", linking: true, trash: true },
  [ROW_REORDERED]: { row: "place" },
  [ROW_MOVED]: { public: true, structural: true, linking: true },
  [ROWS_BULK]: { structural: true, bulk: true, trash: true },
  [SUBITEMS_CHANGED]: { row: "patch", subitems: true },
  [LINKS_CHANGED]: { structural: true },
  [BUTTON_CLICKED]: { public: true },
  [COMMENT_CREATED]: { public: true, row: "patch", comments: true },
  [COMMENT_UPDATED]: { row: "patch", comments: true },
  [RECORD_CHANGED]: { public: true, row: "patch" },
  [RECORD_NAMED]: {},
  [INBOX_CHANGED]: { inbox: true },
  [FIELD_CREATED]: { schema: true, columns: true },
  [FIELD_UPDATED]: { schema: true, structural: true },
  [FIELD_DELETED]: { schema: true, columns: true },
  [GROUP_CREATED]: SCHEMA,
  [GROUP_UPDATED]: SCHEMA,
  [GROUP_DELETED]: { schema: true, structural: true },
  [VIEW_UPDATED]: SCHEMA,
  [BOARD_CREATED]: { page: "board", schema: true, visibility: "always" },
  [BOARD_UPDATED]: { page: "board", schema: true, renames: true, visibility: "sometimes" },
  [BOARD_DELETED]: { page: "board", schema: true, renames: true, trash: true, visibility: "always" },
  [BOARD_RESTORED]: { page: "board", schema: true, renames: true, trash: true, visibility: "always" },
  [BOARD_FOLDERS]: { page: "folder", renames: true, visibility: "sometimes" },
  [NOTEBOOK_CREATED]: { page: "notebook", visibility: "always" },
  [NOTEBOOK_UPDATED]: { page: "notebook", renames: true, visibility: "sometimes" },
  [NOTEBOOK_EDITED]: { page: "notebook" },
  [NOTEBOOK_DELETED]: { page: "notebook", renames: true, trash: true, visibility: "always" },
  [NOTEBOOK_RESTORED]: { page: "notebook", renames: true, trash: true, visibility: "always" },
  [PANE_CREATED]: { page: "pane", visibility: "always" },
  [PANE_UPDATED]: { page: "pane", renames: true, visibility: "sometimes" },
  [PANE_EDITED]: { page: "pane" },
  [PANE_DELETED]: { page: "pane", renames: true, trash: true, visibility: "always" },
  [PANE_RESTORED]: { page: "pane", renames: true, trash: true, visibility: "always" },
  [WORKSPACE_RESTORED]: { reset: true, visibility: "always" },
};
/** Events that external integrations and automations can subscribe to. */
export const PUBLIC_EVENTS = Object.entries(EVENT_TYPES).filter(([, t]) => t.public).map(([k]) => k);

export interface DomainEvent {
  id: string;
  type: string;
  workspace_id: string;
  board_id: string | null;
  row_id: string | null;
  actor: Actor;
  data: Record<string, any>;
  occurred_at: string;
  /** May change who sees which pages (live feed only; not serialized). */
  visibility?: boolean;
}

export function domainEvent(e: { type: string; workspace_id: string; board_id?: string | null; row_id?: string | null; actor?: Actor;
  data?: Record<string, any>; visibility?: boolean }): DomainEvent {
  return {
    id: uuid().replaceAll("-", ""),
    type: e.type,
    workspace_id: e.workspace_id,
    board_id: e.board_id ?? null,
    row_id: e.row_id ?? null,
    actor: e.actor ?? SYSTEM,
    data: e.data ?? {},
    occurred_at: nowIso(),
    visibility: e.visibility ?? false,
  };
}

export function eventToDict(e: DomainEvent): Record<string, unknown> {
  return {
    id: e.id, type: e.type, workspace_id: e.workspace_id, board_id: e.board_id, row_id: e.row_id,
    actor: actorDict(e.actor), data: e.data, occurred_at: e.occurred_at,
  };
}

export function eventFromDict(d: Record<string, any>): DomainEvent {
  return {
    id: d.id, type: d.type, workspace_id: d.workspace_id, board_id: d.board_id ?? null, row_id: d.row_id ?? null,
    actor: actorFrom(d.actor), data: d.data ?? {}, occurred_at: d.occurred_at,
  };
}

/** Queue a live message; the TenantDO sends it after the request. Large messages shrink to their routing keys.
 *  `o` is the client id of the browser tab whose request caused the message (`ctx.client`). A job has none. The hub
 *  sends `o` only to the socket of that tab (src/realtime.ts). */
export function notify(ctx: Ctx, message: Record<string, unknown>): void {
  const { o: _o, ...rest } = message;
  const payload: Record<string, unknown> = ctx.client ? { ...rest, o: ctx.client } : rest;
  const body = JSON.stringify(payload);
  if (body.length > 7000) {
    ctx.live.push(Object.fromEntries(["t", "w", "b", "r", "v", "to", "o"].filter((k) => k in payload).map((k) => [k, payload[k]])));
  } else ctx.live.push(payload);
}

/** Tell one user's open tabs their notifications changed. */
export function notifyUser(ctx: Ctx, userId: string): void {
  notify(ctx, { t: INBOX_CHANGED, to: userId });
}

/** Publish an event about a board as a whole. `visibility`: it may change who sees the board. */
export function publishBoardEvent(ctx: Ctx, board: { id: string; workspace_id: string }, type: string, actor: Actor,
  opts: { visibility?: boolean } & Record<string, unknown> = {}): void {
  const { visibility, ...data } = opts;
  publish(ctx, domainEvent({ type, workspace_id: board.workspace_id, board_id: board.id, actor, data, visibility: Boolean(visibility) }));
}

/** `realtime: false` skips the live update (bulk writes send one `rows.bulk` per board instead). */
export function publish(ctx: Ctx, event: DomainEvent, opts: { realtime?: boolean } = {}): void {
  const et = EVENT_TYPES[event.type];
  if (!et) throw new Error(`Unknown event type ${event.type}: add it to EVENT_TYPES`);
  event.visibility = event.visibility || et.visibility === "always";
  if (opts.realtime ?? true) {
    notify(ctx, {
      t: event.type, w: event.workspace_id, b: event.board_id, r: event.row_id, u: event.actor.user_id,
      ...(event.visibility ? { v: 1 } : {}),
    });
  }
  if (et.public) enqueueEventJobs(ctx, event);
}

// ── hooks the automation, webhook and notification modules fill in (they import this module, not the reverse) ──
export interface TriggerInfo {
  events: readonly string[];
  subitems: boolean;
}
/** Trigger type → the events it listens for (automations/triggers registers them). */
export const TRIGGER_EVENTS = new Map<string, TriggerInfo>();
/** Whether `notifyEvent` could notify anyone about the event (set by services/notifications). */
/** `queueNotify`: queues the event's notification job (services/notifications: a plain update waits and merges). */
export const hooks: { wantsEvent: (e: DomainEvent, ctx?: Ctx) => boolean; queueNotify?: (ctx: Ctx, e: DomainEvent, payload: Record<string, unknown>) => void } =
  { wantsEvent: () => false };

/** Separate jobs so a retry of one never re-runs the others. A job is queued only when it could do something. */
export function enqueueEventJobs(ctx: Ctx, event: DomainEvent): void {
  const payload = { event: eventToDict(event) };
  if (event.board_id && event.row_id && automationEvents(ctx, event.board_id).has(event.type)) {
    enqueue(ctx, "run_automations", payload, { rowId: event.row_id });
  }
  if (webhooksWant(ctx, event)) enqueue(ctx, "fan_out_webhooks", payload);
  if (hooks.wantsEvent(event, ctx)) {
    if (hooks.queueNotify) hooks.queueNotify(ctx, event, payload);
    else enqueue(ctx, "notify", payload);
  }
}

/** Queue the `run_automations` job of an event that is not published (`RECORD_NAMED`), when an enabled automation of
 *  its board listens for it. Returns whether it queued one. */
export function queueAutomations(ctx: Ctx, event: DomainEvent): boolean {
  if (!event.board_id || !event.row_id || !automationEvents(ctx, event.board_id).has(event.type)) return false;
  enqueue(ctx, "run_automations", { event: eventToDict(event) }, { rowId: event.row_id });
  return true;
}

/** Event types the board's enabled automations listen for, with those of its item board's automations whose triggers
 *  fire on subitems, when it's a subitems board. */
function automationEvents(ctx: Ctx, boardId: string): Set<string> {
  return ctx.memo(`automation_events:${boardId}`, () => {
    const found = ctx.db.raw<{ board_id: string; trigger: string }>(
      `SELECT board_id, "trigger" FROM automation WHERE enabled = 1 AND (board_id = ? OR board_id = (SELECT parent_board_id FROM board WHERE id = ?))`,
      boardId, boardId);
    const out = new Set<string>();
    for (const a of found) {
      let t: Record<string, unknown> = {};
      try {
        t = JSON.parse(a.trigger || "{}");
      } catch {
        // a broken trigger listens for nothing
      }
      const info = TRIGGER_EVENTS.get(String(t.type ?? ""));
      if (info && info.subitems === (a.board_id !== boardId)) for (const e of info.events) out.add(e);
    }
    return out;
  });
}

/** Whether an enabled subscription in the workspace could take the event. */
function webhooksWant(ctx: Ctx, event: DomainEvent): boolean {
  if (!featureOn(ctx, "webhooks")) return false; // the plan has no webhooks (after a change to a smaller plan): they pause
  const subs = ctx.memo(`webhook_subscriptions:${event.workspace_id}`, () =>
    ctx.db.raw<{ board_id: string | null; events: string }>(
      "SELECT board_id, events FROM webhook_subscription WHERE workspace_id = ? AND enabled = 1", event.workspace_id,
    ).map((s) => ({ board_id: s.board_id, events: JSON.parse(s.events || "[]") as string[] })));
  if (!subs.some((s) => (s.board_id === null || s.board_id === event.board_id) && (s.events.includes("*") || s.events.includes(event.type)))) return false;
  // This month's deliveries are used up: the event is not sent, now or later. Read once a request: with cells, the count
  // reads every cell's number, and a request can make many events. The fan-out job checks again, exactly.
  if (ctx.memo("webhook_deliveries_left", () => webhookDeliveriesLeft(ctx)) <= 0) {
    edition.onWebhookLimit?.(ctx);
    return false;
  }
  return true;
}

/** Kind → what a job is for, kept in `job.ref` so retention can find unfinished jobs by it. */
export const JOB_REFS: Record<string, (p: Record<string, any>) => unknown> = {
  run_automations: (p) => p.event.id,
  deliver_webhook: (p) => p.delivery_id,
  integration_sync: (p) => p.connection_id,
  run_schedule: (p) => p.automation_id,
  board_cache: (p) => p.board_id,
};

/** Queue a job. `rowId`: the row a `run_automations` job is about, which orders the jobs for one row. `delay`: seconds
 *  before it may run. */
export function enqueue(ctx: Ctx, kind: string, payload: Record<string, unknown>,
  opts: { maxAttempts?: number; rowId?: string | null; delay?: number } = {}): void {
  const clean = JSON.parse(JSON.stringify(payload));
  const ref = kind in JOB_REFS ? JOB_REFS[kind](clean) : null;
  const now = new Date();
  ctx.db.insert("job", {
    kind, payload: clean, max_attempts: opts.maxAttempts ?? 5, row_id: opts.rowId ?? null,
    ref: ref === null || ref === undefined ? null : String(ref), status: "pending", attempts: 0,
    run_at: new Date(now.getTime() + (opts.delay ?? 0) * 1000).toISOString(), created_at: now.toISOString(),
  });
  ctx.jobsQueued = true;
}
