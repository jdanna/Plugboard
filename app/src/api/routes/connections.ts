/** api/routes/connections.py, mounted at /api/v1 (and `publicRouter` at /api): integration connections (Settings →
 *  Integrations), the record picker of record columns, and providers' webhooks.
 *
 *  A request that asks the service keeps its database work in synchronous stretches before and after the awaits. */
import { checkFeature } from "../../services/entitlements";
import { Hono, type Context } from "hono";
import { z } from "zod";
import type { Ctx } from "../../ctx";
import { fieldType } from "../../fields/base";
import { type EntitySpec, IntegrationError, type Provider } from "../../integrations/base";
import * as connections from "../../integrations/connections";
import * as crypto from "../../integrations/crypto";
import * as picker from "../../integrations/picker";
import * as records from "../../integrations/records";
import * as refresh from "../../integrations/refresh";
import { PROVIDERS, getProvider } from "../../integrations/registry";
import * as sync from "../../integrations/sync";
import type { ExternalRecord, Field, IntegrationConnection } from "../../models";
import { requireBoard, requireWorkspace } from "../../services/access";
import type { Actor } from "../../services/actor";
import { Forbidden, Invalid, NotFound } from "../../services/errors";
import { enqueue } from "../../services/events";
import { ROLE_RANK } from "../../services/instance";
import * as ratelimit from "../../services/ratelimit";
import type { HonoEnv } from "../app";
import { actorOf } from "../deps";
import { body, uuidParam } from "../validate";

export const router = new Hono<HonoEnv>();
/** Routes without a signed-in user (mounted at /api). */
export const publicRouter = new Hono<HonoEnv>();
type C = Context<HonoEnv>;

const MAX_HOOK_BYTES = 1_000_000;

const Dict = z.record(z.string(), z.any());
const ConnectionIn = z.object({ provider: z.string(), name: z.string().default(""), credentials: Dict.default({}), settings: Dict.default({}) });
const ConnectionPatch = z.object({ name: z.string().nullable().optional(), credentials: Dict.nullable().optional(), settings: Dict.nullable().optional() });
const OAuthCompleteIn = z.object({ state: z.string(), code: z.string().default(""), error: z.string().nullable().optional(),
  params: z.record(z.string(), z.string()).default({}) });
const RecordSearchIn = z.object({ q: z.string().default(""), limit: z.number().int().min(1).max(50).default(20) });
const RecordPickIn = z.object({ ids: z.array(z.string().min(1).max(200)).min(1).max(picker.MAX_PICKED) });
const PICKERS_PER_MINUTE = 20;

/** Credentials and sign-ins go through the web app, not API keys. */
function browserOnly(act: Actor): void {
  if (act.type === "api") throw new Forbidden("Manage integrations from Settings → Integrations");
}

function getConn(ctx: Ctx, connectionId: string): IntegrationConnection {
  const conn = ctx.db.get<IntegrationConnection>("integration_connection", connectionId);
  if (!conn) throw new NotFound("Connection not found");
  return conn;
}

function adminConn(c: C, act: Actor): IntegrationConnection {
  const ctx = c.get("ctx");
  const conn = getConn(ctx, uuidParam(c, "connection_id"));
  requireWorkspace(ctx, conn.workspace_id, act, "admin");
  return conn;
}

/** Admins get every connection; other members those they may build columns and automations on. */
router.get("/workspaces/:workspace_id/connections", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const workspaceId = uuidParam(c, "workspace_id");
  const m = requireWorkspace(ctx, workspaceId, act);
  const role = m ? m.role : "admin";
  const rank = ROLE_RANK[role] ?? 0;
  const admin = rank >= ROLE_RANK.admin, member = rank >= ROLE_RANK.member;
  const conns = ctx.db.all<IntegrationConnection>("integration_connection",
    "SELECT * FROM integration_connection WHERE workspace_id = ? ORDER BY created_at", workspaceId);
  const out: Record<string, unknown>[] = [];
  for (const conn of conns) {
    if (!PROVIDERS.has(conn.provider) || !(admin || connections.canUse(conn, role))) continue;
    out.push(await connections.serialize(ctx, conn, { admin, usable: member && connections.canUse(conn, role) }));
  }
  return c.json(out);
});

/** Store the provider's credentials (sealed) and start signing in: open `authorize_url`. A provider without OAuth checks
 *  the credentials instead, and the connection comes back connected (`authorize_url` null). */
router.post("/workspaces/:workspace_id/connections", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  browserOnly(act);
  const workspaceId = uuidParam(c, "workspace_id");
  const b = await body(c, ConnectionIn);
  requireWorkspace(ctx, workspaceId, act, "admin");
  connections.requirePlan(ctx, b.provider);
  const conn = await connections.create(ctx, workspaceId, b.provider, b.name, b.credentials, b.settings, act);
  const url = await connections.authorizeUrl(ctx, conn, act);
  return c.json({ connection: await connections.serialize(ctx, conn, { admin: true }), authorize_url: url }, 201);
});

router.patch("/connections/:connection_id", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  browserOnly(act);
  const b = await body(c, ConnectionPatch);
  const conn = adminConn(c, act);
  await connections.update(ctx, conn, { name: b.name, credentials: b.credentials, settings: b.settings, actor: act });
  return c.json(await connections.serialize(ctx, getConn(ctx, conn.id), { admin: true }));
});

/** Revoke the tokens and forget the connection and its cached records. Columns on it stay, shown as disconnected, until
 *  a connection to the same account takes them over. */
router.delete("/connections/:connection_id", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  browserOnly(act);
  await connections.disconnect(ctx, adminConn(c, act), act);
  return c.json({ ok: true });
});

/** Sign in to the provider again (a new connection whose sign-in was abandoned, or one needing reconnecting). */
router.post("/connections/:connection_id/authorize", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  browserOnly(act);
  const conn = adminConn(c, act);
  const url = await connections.authorizeUrl(ctx, conn, act);
  if (url === null) throw new Invalid(`${getProvider(conn.provider).label} connects with its credentials: update them in the connection's settings`);
  return c.json({ authorize_url: url });
});

/** The web app's `/integrations/callback` posts what the provider redirected back with. */
router.post("/integrations/oauth/complete", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  browserOnly(act);
  const b = await body(c, OAuthCompleteIn);
  if (b.error) throw new Invalid(await connections.callbackRefusal(ctx, b.state, b.error));
  const conn = await connections.complete(ctx, b.state, b.code, b.params, act);
  return c.json(await connections.serialize(ctx, conn, { admin: true }));
});

router.post("/connections/:connection_id/sync", (c) => {
  const ctx = c.get("ctx");
  const conn = adminConn(c, actorOf(c));
  if (conn.status !== "connected") throw new Invalid("Connect it first");
  return c.json({ queued: ctx.db.tx(() => sync.requestSync(ctx, conn)) });
});

/** One of the provider's lists its steps pick from (`Provider.choices`: Slack's channels), read from the service now, for
 *  whoever may build automations on the connection. */
router.get("/connections/:connection_id/choices/:kind", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const conn = getConn(ctx, uuidParam(c, "connection_id"));
  connections.checkUsable(ctx, conn, act); // a member of its workspace who may use it
  connections.requirePlan(ctx, conn.provider); // a connection that the plan paused reads nothing from the service
  const provider = getProvider(conn.provider);
  const kind = c.req.param("kind");
  if (!(kind in provider.choices)) throw new NotFound("No such list");
  ratelimit.check(ctx, `choices:${act.user_id}`, 30);
  const api = await connections.api(ctx, conn);
  api.attempts = 1; // a person waits for the list
  const found = await provider.listChoices(api, kind, choiceContext(new URL(c.req.url).searchParams));
  return c.json(found.map((x) => ({ value: x.value, label: x.label, hint: x.hint })));
});

/** What a list of choices depends on (`Provider.listChoices` `context`), from the query: `?repo=owner/name`. At most
 *  `MAX_CONTEXT` short keys of short values; the rest is left out. */
const MAX_CONTEXT = 10;
export function choiceContext(query: URLSearchParams): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of query) {
    if (Object.keys(out).length >= MAX_CONTEXT) break;
    if (/^[a-z][a-z0-9_]{0,39}$/.test(k) && !(k in out) && v.length <= 500) out[k] = v;
  }
  return out;
}

/** The record column of the request, for a member who may write on its board: its connection, provider and kind of
 *  record. Counts against the member's record requests. */
function recordColumn(c: C, act: Actor): { conn: IntegrationConnection; provider: Provider; entity: EntitySpec } {
  const ctx = c.get("ctx");
  const f = ctx.db.get<Field>("field", uuidParam(c, "field_id"));
  if (!f) throw new NotFound("Column not found");
  const board = requireBoard(ctx, f.board_id, act, { write: true });
  if (!fieldType(f).cls.linksRecords) throw new NotFound("Column not found");
  const cfg = f.config ?? {};
  let conn: IntegrationConnection;
  try {
    conn = connections.forWorkspace(ctx, board.workspace_id, cfg.connection_id);
  } catch (e) {
    if (!(e instanceof NotFound)) throw e;
    throw new Invalid("This column's connection was removed");
  }
  connections.requirePlan(ctx, conn.provider); // a search or a pick reads the service: not on a paused connection
  const provider = getProvider(conn.provider);
  const entity = provider.entity(String(cfg.entity));
  ratelimit.check(ctx, `records:${act.user_id}`, 120);
  return { conn, provider, entity };
}

function options(conn: IntegrationConnection, provider: Provider, entity: EntitySpec, stored: ExternalRecord[]): Record<string, unknown>[] {
  return stored.filter((r) => !r.deleted).map((r) => ({ id: r.external_id, name: r.display, status: r.status,
    url: provider.webUrl(conn, entity.key, r.external_id, r.fields), missing: Boolean(r.deleted) }));
}

/** Records a record column can link, from the service (a POST: what it finds is cached, so picking one can link it). When
 *  the service can't be asked (signed out, unreachable), records already cached whose names match, if any. */
router.post("/fields/:field_id/records/search", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const b = await body(c, RecordSearchIn);
  const { conn, provider, entity } = recordColumn(c, act);
  const q = b.q.trim().slice(0, 200);
  let stored: ExternalRecord[];
  try {
    const api = await connections.api(ctx, conn);
    // One attempt: a person waits, and the cached records below are the answer when the service fails. Four attempts
    // at a 429 with `Retry-After: 60` hold the picker for 3 minutes.
    api.attempts = 1;
    // A provider's light search (GitHub's issues and pull requests): names only, nothing stored. A hit that the cache
    // holds is answered from the cache, as the board shows it. Any other hit is `pending`: `/records/pick` reads it
    // whole before a cell links it.
    const light = await provider.searchLight(api, entity.key, q, b.limit);
    if (light) {
      const cached = records.getMany(ctx, conn.id, entity.key, light.map((h) => h.id));
      return c.json(light.map((h) => {
        const rec = cached.get(h.id);
        if (rec && !rec.deleted) return options(conn, provider, entity, [rec])[0];
        return { id: h.id, name: h.name, status: h.status, url: h.url, missing: false, pending: true };
      }));
    }
    const found = await provider.search(api, entity.key, q, b.limit);
    // A change it finds reaches the rows linking the record.
    stored = ctx.db.tx(() => (connections.getConnection(ctx, conn.id) ? sync.observed(ctx, conn, entity.key, found) : []));
  } catch (e) {
    if (!(e instanceof IntegrationError)) throw e;
    stored = records.searchCached(ctx, conn.id, entity.key, q, b.limit);
    if (!stored.length) throw e;
  }
  return c.json(options(conn, provider, entity, stored));
});

/** The records with these ids, read from the service and cached, so that a cell can link them: the files a person
 *  chose in the service's own picker (`/connections/:id/picker`), which no search of a limited connection finds. Ids the
 *  service does not show to the connection are left out. */
router.post("/fields/:field_id/records/pick", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const b = await body(c, RecordPickIn);
  const { conn, provider, entity } = recordColumn(c, act);
  return c.json(options(conn, provider, entity, await picker.pick(ctx, conn, entity.key, b.ids)));
});

/** "Refresh from the service" of a record column: every record that the column's cells link is read again, in a job
 *  (integrations/refresh.ts). The answer says how many records it reads; `started` is false while an earlier refresh
 *  of the column still runs. */
router.post("/fields/:field_id/records/refresh", (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const { provider } = recordColumn(c, act);
  const f = ctx.db.get<Field>("field", uuidParam(c, "field_id"))!;
  const out = ctx.db.tx(() => refresh.start(ctx, f, (payload, delay) => enqueue(ctx, "record_refresh", payload, { delay })));
  return c.json({ started: out.started, total: out.total, done: out.done, batch: refresh.REFRESH_BATCH, gap_seconds: provider.refreshGap });
});

/** What the web app opens the service's own file picker with (Google's): a short-lived access token of the connection
 *  and the picker's public values. Only for a person in the web app who may use the connection, and only for a
 *  connection with limited access: integrations/picker.ts says why a token may go to the browser then. */
router.post("/connections/:connection_id/picker", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  browserOnly(act);
  const conn = getConn(ctx, uuidParam(c, "connection_id"));
  connections.checkUsable(ctx, conn, act);
  connections.requirePlan(ctx, conn.provider);
  ratelimit.check(ctx, `picker:${act.user_id}`, PICKERS_PER_MINUTE);
  c.header("Cache-Control", "no-store");
  return c.json(await picker.pickerGrant(ctx, conn, act));
});

async function readBody(req: Request): Promise<Uint8Array> {
  const tooBig = () => new Invalid(`Payload larger than ${Math.trunc(MAX_HOOK_BYTES / 1_000_000)} MB`);
  if (Number(req.headers.get("content-length") ?? "0") > MAX_HOOK_BYTES) throw tooBig();
  if (!req.body) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = req.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_HOOK_BYTES) {
      await reader.cancel();
      throw tooBig();
    }
    chunks.push(value);
  }
  return crypto.concatBytes(...chunks);
}

function hookConn(ctx: Ctx, token: string): IntegrationConnection {
  const conn = ctx.db.one<IntegrationConnection>("integration_connection", "SELECT * FROM integration_connection WHERE webhook_token = ?", token);
  if (!conn || !PROVIDERS.has(conn.provider)) throw new NotFound("Unknown hook");
  return conn;
}

/** A provider's webhook (signed with the connection's verifier). It's never trusted for content: it only queues a sync. */
publicRouter.post("/integrations/hooks/:token", async (c) => {
  const ctx = c.get("ctx");
  const token = c.req.param("token");
  ratelimit.check(ctx, `ihook-ip:${ratelimit.clientIp(c.req.raw)}`, ratelimit.LIMITS.hookIp);
  ratelimit.check(ctx, `ihook:${token.slice(0, 100)}`, ratelimit.LIMITS.integrationHook);
  const raw = await readBody(c.req.raw);
  const conn = hookConn(ctx, token);
  const provider = getProvider(conn.provider);
  const creds = await connections.webhookCreds(ctx, conn, provider);
  const headers: Record<string, string> = {};
  c.req.raw.headers.forEach((v, k) => (headers[k.toLowerCase()] = v));
  if (!provider.webhooks || !(await provider.verifyWebhook(creds, headers, raw))) throw new Forbidden("Bad signature");
  // What the webhook says changed, for the next sync to read first (the same cursor as the hosted platform's hints).
  let hints: unknown = null;
  try {
    hints = provider.readsHints ? provider.webhookHints(headers, raw) : null;
  } catch (e) {
    console.warn(`webhook hints of ${provider.key} could not be read: ${e instanceof Error ? e.name : "Error"}`); // the sync polls
  }
  const queued = ctx.db.tx(() => {
    const now = connections.getConnection(ctx, conn.id);
    // Hints that do not concern the connection (`Provider.hintsWanted`: a workflow run nobody watches) queue nothing.
    const clean = hints ? sync.cleanHints(hints) : null;
    if (now && clean && !provider.hintsWanted(ctx, now, clean)) return false;
    if (now && now.status === "connected" && hints) sync.addHints(ctx, now, hints);
    return Boolean(now && now.status === "connected" && sync.requestSync(ctx, now));
  });
  return c.json({ ok: true, queued });
});

/** A service checking the connection's webhook URL before it sends events there (Dropbox echoes a `challenge`). */
publicRouter.get("/integrations/hooks/:token", (c) => {
  const ctx = c.get("ctx");
  ratelimit.check(ctx, `ihook-ip:${ratelimit.clientIp(c.req.raw)}`, ratelimit.LIMITS.hookIp);
  const conn = hookConn(ctx, c.req.param("token"));
  const answer = getProvider(conn.provider).hookChallenge(Object.fromEntries(new URL(c.req.url).searchParams));
  if (answer === null) throw new NotFound("Unknown hook");
  return c.body(answer, 200, { "Content-Type": "text/plain; charset=utf-8", "X-Content-Type-Options": "nosniff" });
});
