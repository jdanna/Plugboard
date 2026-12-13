/** api/routes/integrations.py, mounted at /api/v1: API keys, event types, outgoing webhooks, inbound hooks; and the public
 *  `POST /api/hooks/:token` that inbound hooks receive on. */
import * as audit from "../../services/audit";
import { checkFeature } from "../../services/entitlements";
import { type Context, Hono } from "hono";
import { z } from "zod";
import type { Ctx } from "../../ctx";
import { ids, nowIso, uuid } from "../../db/sql";
import type { ApiKey, Board, Field, InboundHook, Row, WebhookDelivery, WebhookSubscription, Workspace } from "../../models";
import { ROW_COLUMNS } from "../../models";
import { canSeeBoard, requireBoard, requireWorkspace, rowGate } from "../../services/access";
import { type Actor, hopDepth, actor as makeActor } from "../../services/actor";
import { Forbidden, Invalid, NotFound } from "../../services/errors";
import { PUBLIC_EVENTS, enqueue } from "../../services/events";
import { DataGraph } from "../../services/graph";
import { ROLE_RANK } from "../../services/instance";
import { getMembership } from "../../services/memberships";
import * as ratelimit from "../../services/ratelimit";
import { isUuid } from "../../services/refs";
import { RowService, getRow } from "../../services/rows";
import { sha256Hex, tokenUrlsafe } from "../../services/validation";
import { BlockedURL, checkUrl, isAdmin, newSecret, outbound } from "../../services/webhooks";
import type { HonoEnv } from "../app";
import { accountUser, actorOf } from "../deps";
import { body, query, uuidParam } from "../validate";
import { takeOver } from "../../services/handOver";

export const router = new Hono<HonoEnv>();
/** Routes without a signed-in user (mounted at /api). */
export const publicRouter = new Hono<HonoEnv>();
export const MAX_HOOK_BYTES = 2_000_000;

const Dict = z.record(z.string(), z.any());
const ApiKeyIn = z.object({
  name: z.string(),
  /** Only GET requests (and row queries / formula checks). */
  read_only: z.boolean().default(false),
  /** Limit the key to this workspace; it can't use account endpoints. */
  workspace_id: z.string().uuid().nullable().optional(),
});
const WebhookIn = z.object({
  name: z.string(),
  url: z.string(),
  board_id: z.string().uuid().nullable().optional(),
  events: z.array(z.string()).default(["*"]),
  enabled: z.boolean().default(true),
});
const WebhookPatch = z.object({
  name: z.string().nullable().optional(),
  url: z.string().nullable().optional(),
  board_id: z.string().uuid().nullable().optional(),
  events: z.array(z.string()).nullable().optional(),
  enabled: z.boolean().nullable().optional(),
});
const InboundHookIn = z.object({
  name: z.string(),
  mode: z.string().default("create"),
  config: Dict.default({}),
  enabled: z.boolean().default(true),
});
const LimitQuery = z.object({ limit: z.coerce.number().int().min(1).max(500).default(50) });

// ── API keys ────────────────────────────────────────────────────────────
function keyOut(k: ApiKey, workspaceName: string | null): Record<string, unknown> {
  return {
    id: k.id, name: k.name, prefix: k.prefix, created_at: k.created_at ?? null, last_used_at: k.last_used_at ?? null,
    read_only: Boolean(k.read_only), workspace_id: k.workspace_id ?? null, workspace_name: workspaceName,
  };
}

router.get("/api-keys", (c) => {
  const ctx = c.get("ctx");
  const { user } = accountUser(c);
  const keys = ctx.db.all<ApiKey & { workspace_name: string | null }>("api_key",
    `SELECT k.*, w.name AS workspace_name FROM api_key k LEFT JOIN workspace w ON w.id = k.workspace_id
     WHERE k.user_id = ? AND k.revoked_at IS NULL ORDER BY k.created_at, k.rowid`, user.id);
  return c.json(keys.map((k) => keyOut(k, k.workspace_name)));
});

router.post("/api-keys", async (c) => {
  const ctx = c.get("ctx");
  const { user, actor: act } = accountUser(c);
  const b = await body(c, ApiKeyIn);
  if (act.type === "api") throw new Forbidden("API keys cannot create API keys");
  const token = "tsk_" + tokenUrlsafe(32);
  const hash = await sha256Hex(token);
  const [k, ws] = ctx.db.tx(() => {
    const workspaceId = b.workspace_id ? b.workspace_id.toLowerCase() : null;
    let ws: Workspace | undefined;
    if (workspaceId !== null) {
      requireWorkspace(ctx, workspaceId, act);
      ws = ctx.db.get<Workspace>("workspace", workspaceId);
    }
    const k: ApiKey = {
      id: uuid(), user_id: user.id, name: b.name.trim().slice(0, 200) || "API key", prefix: token.slice(0, 10), key_hash: hash,
      read_only: b.read_only, workspace_id: workspaceId, created_at: nowIso(), last_used_at: null, revoked_at: null,
    };
    ctx.db.insert("api_key", k);
    audit.record(ctx, act, "api_key.created", { kind: "api_key", id: k.id, label: k.name, workspace_id: workspaceId }, { read_only: k.read_only });
    return [k, ws] as const;
  });
  return c.json({ ...keyOut(k, ws ? ws.name : null), token }, 201);
});

router.delete("/api-keys/:key_id", (c) => {
  const ctx = c.get("ctx");
  const { user } = accountUser(c);
  const k = ctx.db.get<ApiKey>("api_key", uuidParam(c, "key_id"));
  if (!k || k.user_id !== user.id) throw new NotFound("Key not found");
  ctx.db.tx(() => {
    ctx.db.update("api_key", { revoked_at: nowIso() }, "id = ?", k.id);
    audit.record(ctx, audit.byUser(user), "api_key.revoked", { kind: "api_key", id: k.id, label: k.name, workspace_id: k.workspace_id });
  });
  return c.json({ ok: true });
});

// ── outgoing webhooks ───────────────────────────────────────────────────
function wh(w: WebhookSubscription, reveal = false): Record<string, unknown> {
  return {
    id: w.id, workspace_id: w.workspace_id, board_id: w.board_id ?? null, name: w.name, url: w.url, events: w.events,
    enabled: Boolean(w.enabled), secret: reveal ? w.secret : w.secret.slice(0, 10) + "…", created_at: w.created_at ?? null,
  };
}

router.get("/events", (c) => c.json([...PUBLIC_EVENTS]));

/** Admins see every webhook; others see the board webhooks they made and may still hold. */
router.get("/workspaces/:workspace_id/webhooks", (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const wsId = uuidParam(c, "workspace_id");
  const m = requireWorkspace(ctx, wsId, act);
  const all = ctx.db.all<WebhookSubscription>("webhook_subscription", "SELECT * FROM webhook_subscription WHERE workspace_id = ? ORDER BY created_at, rowid", wsId);
  if (m === null || isAdmin(m)) return c.json(all.map((w) => wh(w)));
  return c.json(all.filter((w) => w.created_by === act.user_id && w.board_id !== null && holds(ctx, w, act)).map((w) => wh(w)));
});

/** True for admins, who manage every webhook. Others may subscribe to a board they can edit (n8n's trigger with a
 *  member's key), unless restricted (`webhooks.maySubscribe`). */
function rights(ctx: Ctx, workspaceId: string, boardId: string | null, act: Actor): boolean {
  const m = requireWorkspace(ctx, workspaceId, act);
  if (m === null || isAdmin(m)) return true;
  if (boardId === null) throw new Forbidden("Only workspace admins can subscribe to the whole workspace: pick a board");
  if (m.restricted) throw new Forbidden("Ask a workspace admin to set this webhook up");
  requireBoard(ctx, boardId, act, { write: true });
  return false;
}

function holds(ctx: Ctx, w: WebhookSubscription, act: Actor): boolean {
  try {
    return rights(ctx, w.workspace_id, w.board_id, act) || w.created_by === act.user_id;
  } catch (e) {
    if (e instanceof NotFound || e instanceof Forbidden) return false;
    throw e;
  }
}

function checkEvents(events: string[]): string[] {
  const bad = events.filter((e) => e !== "*" && !PUBLIC_EVENTS.includes(e));
  if (bad.length) throw new Invalid(`Unknown events: ${bad.join(", ")}`);
  return events.length ? events : ["*"];
}

function checkedUrl(ctx: Ctx, url: string): string {
  if (!url.startsWith("http://") && !url.startsWith("https://")) throw new Invalid("URL must start with http:// or https://");
  try {
    checkUrl(url, outbound(ctx));
  } catch (e) {
    if (e instanceof BlockedURL) throw new Invalid(`URL not allowed: ${e.message}`);
    throw e;
  }
  return url;
}

/** A board-scoped webhook receives that board's events, private boards included, so its board must be one its creator
 *  can see, in the webhook's workspace. */
function checkWebhookBoard(ctx: Ctx, workspaceId: string, boardId: string, act: Actor): void {
  const b = requireBoard(ctx, boardId, act);
  if (b.workspace_id !== workspaceId) throw new Invalid("Board is not in this workspace");
}

/** Subscribe a URL (e.g. an n8n Webhook node) to events. Deliveries are signed:
 *  `X-Plugboard-Signature: t=<unix>,v1=hex(hmac_sha256(secret, "<t>.<body>"))`. */
router.post("/workspaces/:workspace_id/webhooks", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const wsId = uuidParam(c, "workspace_id");
  const b = await body(c, WebhookIn);
  checkFeature(ctx, "webhooks", "Webhooks");
  const w = ctx.db.tx(() => {
    const boardId = b.board_id ? b.board_id.toLowerCase() : null;
    rights(ctx, wsId, boardId, act);
    if (boardId) checkWebhookBoard(ctx, wsId, boardId, act);
    const now = nowIso();
    const w: WebhookSubscription = {
      id: uuid(), workspace_id: wsId, board_id: boardId, name: b.name, url: checkedUrl(ctx, b.url), events: checkEvents(b.events),
      secret: newSecret(), enabled: b.enabled, created_by: act.user_id, created_at: now, updated_at: now,
    };
    ctx.db.insert("webhook_subscription", w);
    audit.record(ctx, act, "webhook.created", { kind: "webhook", id: w.id, label: w.name, workspace_id: wsId });
    return w;
  });
  return c.json(wh(w, true), 201);
});

function getWh(ctx: Ctx, webhookId: string, act: Actor): WebhookSubscription {
  const w = ctx.db.get<WebhookSubscription>("webhook_subscription", webhookId);
  if (!w || !holds(ctx, w, act)) throw new NotFound("Webhook not found");
  return w;
}

router.patch("/webhooks/:webhook_id", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const id = uuidParam(c, "webhook_id");
  const data = await body(c, WebhookPatch);
  const w = ctx.db.tx(() => {
    const w = getWh(ctx, id, act);
    const before = { url: w.url, events: JSON.stringify(w.events), enabled: w.enabled, board: w.board_id, name: w.name };
    // Only the keys the caller sent change (pydantic's exclude_unset).
    if (typeof data.name === "string") w.name = data.name;
    if (typeof data.url === "string") w.url = checkedUrl(ctx, data.url);
    if (Array.isArray(data.events)) w.events = checkEvents(data.events);
    if (typeof data.enabled === "boolean") w.enabled = data.enabled;
    if ("board_id" in data) {
      const boardId = data.board_id ? data.board_id.toLowerCase() : null;
      rights(ctx, w.workspace_id, boardId, act);
      if (boardId) checkWebhookBoard(ctx, w.workspace_id, boardId, act);
      w.board_id = boardId;
    }
    ctx.db.update("webhook_subscription", { name: w.name, url: w.url, events: w.events, enabled: w.enabled, updated_at: nowIso() }, "id = ?", w.id);
    ctx.db.run("UPDATE webhook_subscription SET board_id = ? WHERE id = ?", w.board_id, w.id);
    // The detail names what changed, never the address (it can hold a secret).
    audit.record(ctx, act, "webhook.changed", { kind: "webhook", id: w.id, label: w.name, workspace_id: w.workspace_id }, {
      url_changed: before.url !== w.url, events_changed: before.events !== JSON.stringify(w.events), board_changed: before.board !== w.board_id,
      name_changed: before.name !== w.name, enabled: Boolean(w.enabled),
    });
    return w;
  });
  return c.json(wh(w));
});

router.delete("/webhooks/:webhook_id", (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const w = getWh(ctx, uuidParam(c, "webhook_id"), act);
  ctx.db.tx(() => {
    ctx.db.run("DELETE FROM webhook_subscription WHERE id = ?", w.id);
    audit.record(ctx, act, "webhook.deleted", { kind: "webhook", id: w.id, label: w.name, workspace_id: w.workspace_id });
  });
  return c.json({ ok: true });
});

router.post("/webhooks/:webhook_id/rotate-secret", (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const w = getWh(ctx, uuidParam(c, "webhook_id"), act);
  w.secret = newSecret();
  ctx.db.tx(() => {
    ctx.db.update("webhook_subscription", { secret: w.secret, updated_at: nowIso() }, "id = ?", w.id);
    audit.record(ctx, act, "webhook.secret_rotated", { kind: "webhook", id: w.id, label: w.name, workspace_id: w.workspace_id });
  });
  return c.json(wh(w, true));
});

router.post("/webhooks/:webhook_id/test", (c) => {
  const ctx = c.get("ctx");
  const w = getWh(ctx, uuidParam(c, "webhook_id"), actorOf(c));
  const now = nowIso();
  const id = ctx.db.tx(() => {
    const id = ctx.db.insertId("webhook_delivery", {
      subscription_id: w.id, event: "ping", url: w.url, request_body: JSON.stringify({ event: "ping", webhook_id: w.id, occurred_at: now }),
      status: "pending", attempts: 0, created_at: now,
    });
    enqueue(ctx, "deliver_webhook", { delivery_id: id }, { maxAttempts: 1 });
    return id;
  });
  return c.json({ delivery_id: id });
});

router.get("/webhooks/:webhook_id/deliveries", (c) => {
  const ctx = c.get("ctx");
  const id = uuidParam(c, "webhook_id");
  const q = query(c, LimitQuery);
  getWh(ctx, id, actorOf(c));
  const found = ctx.db.all<WebhookDelivery>("webhook_delivery", "SELECT * FROM webhook_delivery WHERE subscription_id = ? ORDER BY id DESC LIMIT ?",
    id, Math.max(0, Math.min(q.limit, 500)));
  return c.json(found.map((d) => ({
    id: d.id, event: d.event, status: d.status, response_status: d.response_status ?? null, response_body: d.response_body ?? null,
    attempts: d.attempts, created_at: d.created_at, delivered_at: d.delivered_at ?? null,
  })));
});

// ── inbound hooks ───────────────────────────────────────────────────────
function hookOut(ctx: Ctx, h: InboundHook): Record<string, unknown> {
  return {
    id: h.id, board_id: h.board_id, name: h.name, mode: h.mode, config: h.config, enabled: Boolean(h.enabled),
    url: `${ctx.tenant.origin.replace(/\/+$/, "")}/api/hooks/${h.token}`, last_used_at: h.last_used_at ?? null,
  };
}

router.get("/boards/:board_id/inbound-hooks", (c) => {
  const ctx = c.get("ctx");
  const boardId = uuidParam(c, "board_id");
  requireBoard(ctx, boardId, actorOf(c), { write: true });
  const hooks = ctx.db.all<InboundHook>("inbound_hook", "SELECT * FROM inbound_hook WHERE board_id = ? ORDER BY created_at, rowid", boardId);
  return c.json(hooks.map((h) => hookOut(ctx, h)));
});

/** Create a URL that external tools can POST JSON to in order to create (or upsert) rows. */
router.post("/boards/:board_id/inbound-hooks", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const boardId = uuidParam(c, "board_id");
  const b = await body(c, InboundHookIn);
  const h = ctx.db.tx(() => {
    const board = requireBoard(ctx, boardId, act, { write: true });
    if (!["create", "upsert"].includes(b.mode)) throw new Invalid("mode must be create or upsert");
    if (b.mode === "upsert") {
      const mf = b.config.match_field_id;
      if (mf && !isUuid(String(mf))) throw new Invalid("match_field_id must be an id");
      const f = mf ? ctx.db.get<Field>("field", String(mf).toLowerCase()) : undefined;
      if (!f || f.board_id !== board.id) throw new Invalid("Upsert hooks need config.match_field_id (a column on this board)");
    }
    const now = nowIso();
    const h: InboundHook = {
      id: uuid(), board_id: board.id, name: b.name, token: "hk_" + tokenUrlsafe(24), mode: b.mode, config: b.config, enabled: b.enabled,
      created_by: act.user_id, last_used_at: null, created_at: now, updated_at: now,
    };
    ctx.db.insert("inbound_hook", h);
    // An address that writes items without a session: the log names it, never its token.
    audit.record(ctx, act, "inbound_hook.created", { kind: "inbound_hook", id: h.id, label: h.name, workspace_id: board.workspace_id },
      { board: board.name, mode: h.mode });
    return h;
  });
  return c.json(hookOut(ctx, h), 201);
});

router.delete("/inbound-hooks/:hook_id", (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const h = ctx.db.get<InboundHook>("inbound_hook", uuidParam(c, "hook_id"));
  if (!h) throw new NotFound("Hook not found");
  const board = requireBoard(ctx, h.board_id, act, { write: true });
  ctx.db.tx(() => {
    ctx.db.run("DELETE FROM inbound_hook WHERE id = ?", h.id);
    audit.record(ctx, act, "inbound_hook.deleted", { kind: "inbound_hook", id: h.id, label: h.name, workspace_id: board.workspace_id }, { board: board.name });
  });
  return c.json({ ok: true });
});

/** The request body as JSON, refusing more than MAX_HOOK_BYTES before reading it all in. */
async function readJson(c: Context<HonoEnv>): Promise<unknown> {
  const tooBig = () => new Invalid(`Payload larger than ${Math.floor(MAX_HOOK_BYTES / 1_000_000)} MB`);
  const declared = c.req.header("content-length");
  if (declared !== undefined && declared.trim() !== "") {
    if (!/^\s*\d+\s*$/.test(declared)) throw new Invalid("Bad Content-Length");
    if (Number(declared) > MAX_HOOK_BYTES) throw tooBig();
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = c.req.raw.body?.getReader();
  while (reader) {
    // Chunked uploads have no Content-Length.
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_HOOK_BYTES) {
      await reader.cancel();
      throw tooBig();
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const ch of chunks) {
    all.set(ch, at);
    at += ch.byteLength;
  }
  const text = new TextDecoder().decode(all);
  if (!text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch {
    throw new Invalid("Body must be JSON");
  }
}

const isObject = (x: unknown): x is Record<string, any> => Boolean(x) && typeof x === "object" && !Array.isArray(x);

function uuidOr422(value: unknown, what: string): string {
  if (!isUuid(String(value))) throw new Invalid(`${what} must be an id`);
  return String(value).toLowerCase();
}

/** Public endpoint for inbound hooks.
 *
 *  Body: `{"Name": "…", "Status": "Done"}` (keys are column names or ids), or
 *  `{"values": {…}, "row_id": "…", "group_id": "…", "parent_row_id": "…"}`.
 *  A list of such objects creates several rows. */
publicRouter.post("/hooks/:token", async (c) => {
  const ctx = c.get("ctx");
  const token = c.req.param("token");
  ratelimit.check(ctx, `hook-ip:${ratelimit.clientIp(c.req.raw)}`, ratelimit.LIMITS.hookIp);
  ratelimit.check(ctx, `hook:${token.slice(0, 100)}`, ratelimit.LIMITS.hook);
  const payload = await readJson(c);
  const results = ctx.db.tx(() => {
    const h = ctx.db.one<InboundHook>("inbound_hook", "SELECT * FROM inbound_hook WHERE token = ?", token);
    if (!h || !h.enabled) throw new NotFound("Unknown hook");
    const board = ctx.db.get<Board>("board", h.board_id);
    if (!board || board.deleted_at !== null) throw new NotFound("Board no longer exists");
    // The hook never acts as a deactivated person: it passes to an owner at its first use (services/handOver.ts).
    if (h.created_by) {
      const holder = takeOver(ctx, h.created_by);
      if (!holder) throw new NotFound("Unknown hook");
      h.created_by = holder;
    }
    // The hook acts on behalf of its creator: stop working if they lost write access.
    const m = h.created_by ? getMembership(ctx, board.workspace_id, h.created_by) : undefined;
    if (!m || (ROLE_RANK[m.role] ?? 0) < ROLE_RANK.member || !canSeeBoard(ctx, board, m)) throw new NotFound("Unknown hook");
    const act = makeActor({ type: "hook", user_id: h.created_by, label: `Webhook · ${h.name}`, depth: hopDepth(c.req.raw.headers) });
    // A creator limited to some views can only update the rows those views show.
    const gate = rowGate(ctx, board, act);
    const items: unknown[] = Array.isArray(payload) ? payload : [payload || {}];
    if (items.length > 500) throw new Invalid("At most 500 rows per request");
    const rs = new RowService(ctx, act);
    const matcher = new Matcher(ctx, board, h.config.match_field_id);
    const results: { id: string; action: string }[] = [];
    for (const item of items) {
      if (!isObject(item)) throw new Invalid("Each item must be a JSON object");
      let values: Record<string, unknown> = isObject(item.values) ? item.values
        : Object.fromEntries(Object.entries(item).filter(([k]) => !["row_id", "group_id", "parent_row_id"].includes(k)));
      let row: Row | null = null;
      if (item.row_id) {
        row = getRow(ctx, uuidOr422(item.row_id, "row_id")) ?? null;
        if (!row || row.board_id !== board.id || row.deleted_at !== null || (gate !== null && !gate.allows(ctx, [row]).has(row.id))) {
          throw new NotFound(`Row ${item.row_id} not found on this board`);
        }
      } else if (h.mode === "upsert") {
        row = matcher.find(values);
        if (row && gate !== null && !gate.allows(ctx, [row]).has(row.id)) row = null; // not visible to the hook's creator: create a new row instead
        values = matcher.writable(values);
      }
      if (row) {
        rs.update(row, values);
        matcher.wrote(row);
        results.push({ id: row.id, action: "updated" });
      } else {
        const gid = item.group_id ? uuidOr422(item.group_id, "group_id") : h.config.group_id ? uuidOr422(h.config.group_id, "group_id") : null;
        const pid = item.parent_row_id ? uuidOr422(item.parent_row_id, "parent_row_id") : null;
        const parent = pid !== null ? getRow(ctx, pid) : undefined;
        const parentBoard = parent ? ctx.db.get<Board>("board", parent.board_id) : undefined;
        const parentGate = parentBoard ? rowGate(ctx, parentBoard, act) : null;
        if (parent && parentGate !== null && !parentGate.allows(ctx, [parent]).has(parent.id)) throw new NotFound(`Row ${pid} not found`);
        row = rs.create(board, values, { groupId: gid, parentRowId: pid });
        matcher.wrote(row);
        results.push({ id: row.id, action: "created" });
      }
    }
    ctx.db.update("inbound_hook", { last_used_at: nowIso() }, "id = ?", h.id);
    return results;
  });
  return c.json({ ok: true, rows: results });
});

/** Finds the row an upsert item refers to by the hook's match column: the stored value in SQL (select labels resolved to
 *  their option first), else by display text. The text index is built once per request and kept current with the rows
 *  the request writes. */
class Matcher {
  private g: DataGraph | null = null;
  private f: Field | null = null;
  private byText: Map<string, Row> | null = null;

  constructor(readonly ctx: Ctx, readonly board: Board, readonly fieldId: unknown) {}

  private field(): Field | null {
    if (!this.g) {
      this.g = new DataGraph(this.ctx);
      this.g.loadBoards([this.board.id]);
      this.f = this.g.field(this.fieldId);
      if (this.f && this.f.board_id !== this.board.id) this.f = null;
    }
    return this.f;
  }

  find(values: Record<string, unknown>): Row | null {
    const f = this.field();
    if (!f) return null;
    const g = this.g!;
    const incoming = f.id in values ? values[f.id] : values[f.name];
    if (incoming === null || incoming === undefined || incoming === "") return null;
    const [keys, only] = g.ftype(f).matchKeys(incoming);
    const found = this.ctx.db.one<Row>("row",
      `SELECT ${ROW_COLUMNS} FROM "row" WHERE board_id = ? AND deleted_at IS NULL
       AND CAST(json_extract(data, ?) AS TEXT) IN (SELECT value FROM json_each(?)) ORDER BY position, number LIMIT 1`,
      this.board.id, `$."${f.id}"`, ids(keys));
    if (found || only) return found ?? null;
    if (!this.byText) {
      const rows = this.ctx.db.all<Row>("row", `SELECT ${ROW_COLUMNS} FROM "row" WHERE board_id = ? AND deleted_at IS NULL ORDER BY position, number`, this.board.id);
      g.load(rows, [f.id]);
      this.byText = new Map();
      for (const r of rows) {
        const key = g.text(r, f).trim().toLowerCase();
        if (!this.byText.has(key)) this.byText.set(key, r);
      }
    }
    return this.byText.get(String(incoming).trim().toLowerCase()) ?? null;
  }

  /** The item's values minus a computed match column: there it's only the lookup key. */
  writable(values: Record<string, unknown>): Record<string, unknown> {
    const f = this.field();
    if (!f || !this.g!.ftype(f).computed) return values;
    const name = f.name.trim().toLowerCase();
    return Object.fromEntries(Object.entries(values).filter(([k]) => k !== f.id && k.trim().toLowerCase() !== name));
  }

  /** Index a row this request created or updated under its current text. */
  wrote(row: Row): void {
    if (!this.byText || !this.f) return;
    const g = new DataGraph(this.ctx);
    g.load([row], [this.f.id]);
    for (const [k, r] of [...this.byText]) if (r.id === row.id) this.byText.delete(k);
    const key = g.text(row, this.f).trim().toLowerCase();
    if (!this.byText.has(key)) this.byText.set(key, row);
  }
}
