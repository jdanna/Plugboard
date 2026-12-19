/** Connections (integrations/connections.py): a workspace admin enters a provider's credentials and signs in to it
 *  (OAuth 2.0, or the credentials are the sign-in: `Provider.oauth` null); columns and automations then use the
 *  connection, built by admins only or by every member who can edit the board (`settings.usable_by`); a read-only one
 *  (`settings.read_only`) never changes anything in the service, and one whose credentials may change only some kinds of
 *  record (`Provider.writeAccess`, kept as `settings.writable` at each sign-in) changes only those. Record columns
 *  remember the account they link (`config.account_id`): when their connection is removed, a new connection to the same
 *  account takes them over (`adopt`).
 *
 *  The OAuth redirect lands on the web app (`/integrations/callback`), which POSTs the code here. `state` is signed and
 *  names the connection, the admin and a nonce kept on the connection until it's used, so a code can't be replayed or
 *  spent on someone else's connection.
 *
 *  A connection on the server's OAuth app (`usesPlatformApp`: the hosted platform's app, src/edition.ts `oauthApps`) has
 *  no client id or secret of its own. The provider redirects to the server's fixed address, which sends the browser on
 *  to this customer: `state` starts with `<slug>~` for that. The server spends the code and refreshes the tokens.
 *
 *  Port notes: the original held one transaction over a sign-in. Here the service is asked first, with the connection
 *  in memory (`Api` detached), and the result is written in one synchronous stretch after it (`ctx.db.tx`), so a refused
 *  sign-in writes nothing. That stretch writes only the columns the operation owns, into the row as it is then: a token
 *  refresh or a sync during the awaits stays. Sealing is async (WebCrypto), so `serialize` is too. */
import type { Ctx } from "../ctx";
import { ids, nowIso, uuid } from "../db/sql";
import { edition } from "../edition";
import { typesWith } from "../fields/base";
import type { Field, IntegrationConnection } from "../models";
import { requireWorkspace } from "../services/access";
import * as audit from "../services/audit";
import { checkFeature, integrationOn } from "../services/entitlements";
import { type Actor, trusted } from "../services/actor";
import { Conflict, Forbidden, Invalid, NotFound } from "../services/errors";
import { FIELD_UPDATED, domainEvent, publish } from "../services/events";
import { ROLE_RANK } from "../services/instance";
import { tokenUrlsafe } from "../services/validation";
import { HOOKED_POLL_MINUTES, IntegrationError, MIN_POLL_MINUTES, Provider, RESERVED_SETTINGS, pollMinutes, usesPlatformApp } from "./base";
import { summary as usageSummary } from "./usage";
import * as crypto from "./crypto";
import { Api, credsOf } from "./http";
import { PROVIDERS, getProvider } from "./registry";

export const USABLE_BY = ["admins", "members"];
export const STATE_TTL = 600;
export const POLL_MINUTES: [number, number] = [MIN_POLL_MINUTES, 1440];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** OAuth redirect URIs use the customer's own address. A connection on the server's OAuth app uses that app's fixed
 *  address. */
export function redirectUri(ctx: Ctx, conn?: IntegrationConnection): string {
  const app = conn && usesPlatformApp(conn) ? edition.oauthApps?.app(ctx, conn.provider) : null;
  return app?.redirect_uri || `${ctx.tenant.origin.replace(/\/+$/, "")}/integrations/callback`;
}

export function webhookUrl(ctx: Ctx, conn: IntegrationConnection): string {
  return `${ctx.tenant.origin.replace(/\/+$/, "")}/api/integrations/hooks/${conn.webhook_token}`;
}

/** What a webhook's signature is checked with (`Provider.verifyWebhook`): the same values as the connection's `Api`
 *  has, the Worker's own OAuth app included. A connection on the server's app has no key here: the server receives that
 *  app's webhooks. */
export async function webhookCreds(ctx: Ctx, conn: IntegrationConnection, provider: Provider): Promise<Record<string, any>> {
  return credsOf(ctx, conn, provider, await crypto.unseal(ctx, conn.credentials)).creds;
}

/** Split what an admin entered into the connection's plain settings and its sealed secrets. Editing (`plain`/`sealed`:
 *  what's stored) keeps a value left out, or a secret left empty. `fixed` fields can't change once `signedIn`
 *  (QuickBooks' environment: its tokens and company belong to one). `supplied`: fields the Worker's variables give
 *  (`Provider.envCredentials`), which needn't be entered. `skip`: fields a connection on the server's OAuth app does
 *  not have (`Provider.platformFields`); what is entered for them is dropped. */
function credentials(provider: Provider, values: Record<string, any>, opts: { plain?: Record<string, any> | null; sealed?: Record<string, any> | null;
  signedIn?: boolean; supplied?: Record<string, string>; skip?: string[] } = {}): [Record<string, any>, Record<string, any>] {
  const editing = opts.plain !== undefined && opts.plain !== null;
  const outPlain = { ...(opts.plain ?? {}) };
  const outSealed = { ...(opts.sealed ?? {}) };
  for (const f of provider.credentialFields) {
    const k = f.key;
    if (opts.skip?.includes(k)) continue;
    const secret = Boolean(f.secret);
    const required = Boolean(f.required) && !opts.supplied?.[k];
    const target = secret ? outSealed : outPlain;
    if (!(k in values) || (secret && editing && (values[k] === null || values[k] === undefined || values[k] === ""))) {
      if (required && !target[k]) throw new Invalid(`'${f.label}' is required`);
      continue;
    }
    const v = String(values[k] ?? "").trim().slice(0, Math.trunc(Number(f.max_length)) || 2000);
    if (f.fixed && opts.signedIn && v !== String(target[k] ?? "")) {
      throw new Invalid(`'${f.label}' can't change once connected: add another connection instead`);
    }
    if (f.type === "select" && v && !((f.options as string[]) ?? []).includes(v)) {
      throw new Invalid(`'${f.label}' must be one of ${((f.options as string[]) ?? []).join(", ")}`);
    }
    if (required && !v) throw new Invalid(`'${f.label}' is required`);
    target[k] = v;
  }
  return [outPlain, outSealed];
}

function settingsOf(provider: Provider, values: Record<string, any>, current: Record<string, any> | null = null): Record<string, any> {
  const out = { ...(current ?? {}) };
  if ("usable_by" in values || !("usable_by" in out)) {
    const usable = values.usable_by || out.usable_by || "admins";
    if (!USABLE_BY.includes(usable)) throw new Invalid("usable_by must be admins or members");
    out.usable_by = usable;
  }
  if ("poll_minutes" in values || !("poll_minutes" in out)) {
    const raw = values.poll_minutes || out.poll_minutes || provider.pollMinutes;
    const minutes = typeof raw === "number" ? Math.trunc(raw) : /^\s*[+-]?\d+\s*$/.test(String(raw)) ? Number(raw) : NaN;
    if (!Number.isFinite(minutes)) throw new Invalid("poll_minutes must be a number");
    out.poll_minutes = Math.max(POLL_MINUTES[0], Math.min(POLL_MINUTES[1], minutes));
  }
  if ("read_only" in values || !("read_only" in out)) out.read_only = Boolean(values.read_only ?? out.read_only ?? false);
  return out;
}

/** Whether the plan includes this provider: integrations at all (`integrations`) and this one
 *  (`integration_<key>`). True without an entitlements record, and for a provider the record does not name.
 *
 *  A connection of a provider that the plan does not include is paused (after a change to a smaller plan). It makes no
 *  sync, no import and no upload, and nobody signs in to it again. What it brought stays: the cached records, the cell
 *  values, and the files that live in the service still open. Nothing is deleted. */
export const planAllows = integrationOn;

/** Refuse (402) something new with a provider that the plan does not include. */
export function requirePlan(ctx: Pick<Ctx, "db">, providerKey: string): void {
  checkFeature(ctx, "integrations", "Integrations");
  checkFeature(ctx, `integration_${providerKey}`, `The ${getProvider(providerKey).label} integration`);
}

const connTarget = (conn: IntegrationConnection) => ({ kind: "connection", id: conn.id, label: conn.name, workspace_id: conn.workspace_id });

function plainKeys(provider: Provider): Set<string> {
  return new Set(provider.credentialFields.filter((f) => !f.secret).map((f) => f.key));
}

/** Secrets never leave: admins see which are set. Other members see what they need to pick the connection. */
export async function serialize(ctx: Ctx, conn: IntegrationConnection, opts: { admin: boolean; usable?: boolean }): Promise<Record<string, unknown>> {
  const provider = getProvider(conn.provider);
  const settings = conn.settings ?? {};
  const w = writable(conn);
  const out: Record<string, unknown> = {
    id: conn.id, workspace_id: conn.workspace_id, provider: conn.provider, name: conn.name, status: conn.status,
    account_name: conn.account_name, usable: opts.usable ?? true, usable_by: settings.usable_by ?? "admins", read_only: readOnly(conn),
    writable: w === null ? null : [...w].sort(), platform_app: usesPlatformApp(conn),
    // "plan": the plan does not include this provider, so the connection is paused (`planAllows`).
    paused: planAllows(ctx, conn.provider) ? null : "plan",
  };
  // The provider's own settings (`Provider.connectionFields`; GitHub's item key prefix). No secret.
  if (provider.connectionFields.length) out.connection_settings = Object.fromEntries(provider.connectionFields.map((f) => [f.key, settings[f.key] ?? null]));
  // `limited`: it reads only the files Plugboard made and the files chosen in the service's picker. `picker`: that
  // picker can open now (integrations/picker.ts gives its token only for a limited connection).
  out.limited = await limited(ctx, conn);
  out.picker = pickerReady(ctx, conn, out.limited as boolean);
  // What the provider shows beyond the account's name (GitHub: the repositories). Only when it has something.
  const details = provider.connectionDetails(ctx, conn);
  if (details) out.details = details;
  if (opts.admin) {
    let stored: Record<string, any> = {};
    try {
      stored = await crypto.unseal(ctx, conn.credentials);
    } catch (e) {
      if (!(e instanceof crypto.SecretsError)) throw e;
    }
    Object.assign(out, {
      credentials: Object.fromEntries([...plainKeys(provider)].map((k) => [k, settings[k] ?? ""])),
      secrets_set: provider.credentialFields.filter((f) => f.secret && stored[f.key]).map((f) => f.key),
      poll_minutes: pollMinutes(conn, provider),
      webhook_url: provider.webhooks && !usesPlatformApp(conn) ? webhookUrl(ctx, conn) : null, // the server receives its app's webhooks
      webhook_registered: provider.registersWebhooks ? Boolean(stored.webhook) && !settings.webhook_error : null,
      webhook_error: provider.registersWebhooks ? settings.webhook_error ?? null : null,
      last_sync_at: conn.last_sync_at, last_error: conn.last_error, created_at: conn.created_at,
    });
    if (Object.keys(provider.entities).length) out.sync = syncSummary(ctx, conn, provider, { creds: { ...settings, ...stored }, platform: usesPlatformApp(conn) });
  }
  return out;
}

/** How the connection syncs, for its settings: the interval that applies now, whether webhooks arrive, and its counts
 *  of the last days (integrations/usage.ts). Only for a provider that keeps records. */
function syncSummary(ctx: Ctx, conn: IntegrationConnection, provider: Provider, facts: { creds: Record<string, any>; platform: boolean }): Record<string, unknown> {
  const now = new Date();
  const poll = pollMinutes(conn, provider);
  const live = provider.webhooks && provider.webhooksLive({ ...facts, lastHookAt: conn.last_hook_at }, now);
  const failures = Math.trunc(Number((conn.cursor ?? {}).failures)) || 0;
  return {
    poll_minutes: poll,
    // What applies now: the poll interval, or the longer one while webhooks bring the changes.
    effective_minutes: live ? Math.max(poll, HOOKED_POLL_MINUTES) : poll,
    hooked_minutes: HOOKED_POLL_MINUTES,
    // "live": webhooks arrive (or come with the app); "waiting": the service can send them, none arrived in the last
    // day; "none": the service sends none.
    webhooks: !provider.webhooks ? "none" : live ? "live" : "waiting",
    last_hook_at: conn.last_hook_at ?? null,
    next_sync_at: conn.status === "connected" ? conn.next_sync_at : null,
    failures,
    limit_note: provider.limitNote || null,
    usage: usageSummary(ctx, conn.id, now.getTime()),
  };
}

/** The item key prefixes of the workspace's connected connections (`Provider.itemKeyPrefix`), oldest connection first:
 *  the item view's "Copy key" and "Copy branch name". Every board load asks for them: it reads only the connections of
 *  providers that have item keys (none: no query), only the columns it needs, and once per request. */
export function itemKeyPrefixes(ctx: Ctx, workspaceId: string): { prefix: string; provider: string; connection_id: string }[] {
  return ctx.memo(`item_key_prefixes:${workspaceId}`, () => {
    const out: { prefix: string; provider: string; connection_id: string }[] = [];
    const keyed = [...PROVIDERS.values()].filter((p) => p.itemKeyPrefix !== Provider.prototype.itemKeyPrefix).map((p) => p.key);
    if (!keyed.length) return out;
    for (const conn of ctx.db.all<Pick<IntegrationConnection, "id" | "provider" | "settings">>("integration_connection",
      `SELECT id, provider, settings FROM integration_connection WHERE workspace_id = ? AND status = 'connected'
         AND provider IN (SELECT value FROM json_each(?)) ORDER BY created_at, id`, workspaceId, ids(keyed))) {
      const prefix = PROVIDERS.get(conn.provider)?.itemKeyPrefix(conn) ?? null;
      if (prefix && !out.some((x) => x.prefix === prefix)) out.push({ prefix, provider: conn.provider, connection_id: conn.id });
    }
    return out;
  });
}

/** Whether the connection reads only a part of its account (`Provider.limitedAccess`). The sign-in keeps the answer in
 *  `settings.limited`. A connection signed in before that record existed is asked through its stored tokens. */
export async function limited(ctx: Ctx, conn: IntegrationConnection): Promise<boolean> {
  const kept = (conn.settings ?? {}).limited;
  if (typeof kept === "boolean") return kept;
  if (!conn.tokens) return false;
  try {
    return getProvider(conn.provider).limitedAccess(await crypto.unseal(ctx, conn.tokens)) ?? false;
  } catch (e) {
    if (e instanceof crypto.SecretsError) return false;
    throw e;
  }
}

/** Whether the service's own file picker can open for the connection: it is signed in, its access is limited (a token
 *  that reads the whole account never goes to a browser), and the server has the picker's values. */
export function pickerReady(ctx: Ctx, conn: IntegrationConnection, isLimited: boolean): boolean {
  return conn.status === "connected" && isLimited && getProvider(conn.provider).pickerConfig(ctx, conn) !== null;
}

/** Whether the service calls the connection's webhook URL (null: an admin sets that up in the service). */
export async function webhookRegistered(ctx: Ctx, conn: IntegrationConnection): Promise<boolean | null> {
  if (!getProvider(conn.provider).registersWebhooks) return null;
  try {
    return Boolean((await crypto.unseal(ctx, conn.credentials)).webhook) && !(conn.settings ?? {}).webhook_error;
  } catch (e) {
    if (e instanceof crypto.SecretsError) return false;
    throw e;
  }
}

type Column = "name" | "status" | "credentials" | "tokens" | "account_id" | "account_name" | "settings" | "cursor" | "last_error" | "next_sync_at";

/** Writes only the given columns of the connection (and `updated_at`). Other columns keep what another request or a
 *  sync wrote during this operation's awaits. NotFound when the connection was removed meanwhile. */
function writeConn(ctx: Ctx, id: string, patch: Partial<Record<Column, unknown>>): void {
  const keys = (Object.keys(patch) as Column[]).filter((k) => patch[k] !== undefined);
  const values = keys.map((k) => (k === "settings" || k === "cursor" ? JSON.stringify(patch[k] ?? {}) : (patch[k] as string | null) ?? null));
  const n = ctx.db.run(`UPDATE integration_connection SET ${[...keys, "updated_at"].map((k) => `"${k}" = ?`).join(", ")} WHERE id = ?`,
    ...values, nowIso(), id);
  if (!n) throw new NotFound("Connection not found");
}

/** The settings as stored now, with the keys that this operation changed (from `before` to `after`). Another admin's
 *  save of other keys during the awaits stays. */
function mergeSettings(stored: Record<string, any>, before: Record<string, any>, after: Record<string, any>): Record<string, any> {
  const out = { ...stored };
  for (const k of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (canonical(before[k]) === canonical(after[k])) continue;
    if (k in after) out[k] = after[k];
    else delete out[k];
  }
  return out;
}

/** What the sync keeps in the cursor for itself (integrations/sync.ts): the provider never sees it. */
export const SYNC_CURSOR_KEYS = ["failures", "more_rounds"];

/** The cursor without what the sync keeps for itself. */
export function providerCursor(cursor: Record<string, any> | null | undefined): Record<string, any> {
  return Object.fromEntries(Object.entries(cursor ?? {}).filter(([k]) => !SYNC_CURSOR_KEYS.includes(k)));
}

/** The columns a sign-in owns (`signedIn` made them in memory), from the row as it is now. A cursor that a sync moved
 *  during the sign-in stays; the sync's count of failures starts again. Invalid when the row was signed in to another
 *  account meanwhile. */
function signInPatch(stored: IntegrationConnection, conn: IntegrationConnection): Partial<Record<Column, unknown>> {
  if (stored.account_id && conn.account_id && stored.account_id !== conn.account_id) {
    throw new Invalid(`This connection is for ${stored.account_name || "another account"}: sign in to that one, or add a new connection`);
  }
  const kept = providerCursor(stored.cursor);
  return {
    status: conn.status, account_id: conn.account_id, account_name: conn.account_name, last_error: null, next_sync_at: conn.next_sync_at,
    cursor: Object.keys(kept).length ? kept : providerCursor(conn.cursor),
  };
}

/** The workspace's connection to a provider that takes one at a time, unless it's a sign-in never finished (then it's
 *  removed: the new one takes its place). */
function checkFree(ctx: Ctx, workspaceId: string, provider: Provider): void {
  if (provider.multipleConnections) return;
  const taken = ctx.db.one<IntegrationConnection>("integration_connection",
    "SELECT * FROM integration_connection WHERE workspace_id = ? AND provider = ? LIMIT 1", workspaceId, provider.key);
  if (!taken) return;
  if (taken.status === "pending" && !taken.account_id && !hasColumns(ctx, taken)) {
    ctx.db.run("DELETE FROM integration_connection WHERE id = ?", taken.id);
    return;
  }
  throw new Conflict(`This workspace is already connected to ${provider.label} (“${taken.name}”): disconnect it to connect another account`);
}

export async function create(ctx: Ctx, workspaceId: string, providerKey: string, name: string, creds: Record<string, any>,
  settings: Record<string, any>, actor: Actor): Promise<IntegrationConnection> {
  const provider = getProvider(providerKey);
  requirePlan(ctx, provider.key);
  ctx.db.tx(() => checkFree(ctx, workspaceId, provider));
  // Whose OAuth app: the admin's own (a client id was entered), else the Worker's variables, else the server's app.
  const supplied = provider.envCredentials(ctx.env);
  const app = provider.oauth && !String(creds.client_id ?? "").trim() && !supplied.client_id ? edition.oauthApps?.app(ctx, provider.key) ?? null : null;
  const [plain, sealed] = credentials(provider, creds, app ? { skip: provider.platformFields } : { supplied });
  // The app's environment is kept, so that links to the service work without the app (`Provider.webUrl`).
  const fromApp = app ? { app: "platform", ...(app.environment ? { environment: app.environment } : {}) } : {};
  const now = nowIso();
  const conn: IntegrationConnection = {
    id: uuid(), workspace_id: workspaceId, provider: provider.key, name: (name || "").trim().slice(0, 200) || provider.label,
    status: "pending", credentials: await crypto.seal(ctx, sealed), tokens: "", account_id: null, account_name: null,
    settings: { ...settingsOf(provider, settings), ...plain, ...fromApp }, cursor: {}, oauth_nonce: null,
    webhook_token: "ih_" + tokenUrlsafe(24), last_sync_at: null, next_sync_at: null, last_error: null, last_hook_at: null,
    created_by: actor.user_id, created_at: now, updated_at: now,
  };
  // A provider without OAuth: its credentials are checked before anything is stored.
  if (!provider.oauth) await checkCredentials(ctx, conn, provider);
  ctx.db.tx(() => {
    checkFree(ctx, workspaceId, provider); // two admins connecting at once take turns
    conn.settings = provider.connectionSettings(ctx, conn, settings ?? {}, conn.settings, true);
    ctx.db.insert("integration_connection", conn);
    if (conn.account_id) adopt(ctx, conn, actor);
    audit.record(ctx, actor, "connection.created", connTarget(conn), { provider: provider.key, own_app: !app });
  });
  return conn;
}

/** Credentials of a provider without OAuth are checked again when they change (and may bring a lost sign-in back), or
 *  when the webhook the provider registers couldn't be. */
export async function update(ctx: Ctx, conn: IntegrationConnection, changes: { name?: string | null; credentials?: Record<string, any> | null;
  settings?: Record<string, any> | null; actor: Actor }): Promise<void> {
  const provider = getProvider(conn.provider);
  if (changes.name !== null && changes.name !== undefined) conn.name = changes.name.trim().slice(0, 200) || provider.label;
  const before = { ...(conn.settings ?? {}) };
  let current = { ...before };
  let changed = false;
  if (changes.credentials !== null && changes.credentials !== undefined) {
    const keys = plainKeys(provider);
    const oldSealed = await crypto.unseal(ctx, conn.credentials);
    const oldPlain = Object.fromEntries(Object.entries(current).filter(([k]) => keys.has(k)));
    const [plain, sealed] = credentials(provider, changes.credentials, { plain: oldPlain, sealed: oldSealed, signedIn: Boolean(conn.account_id),
      ...(usesPlatformApp(conn) ? { skip: provider.platformFields } : { supplied: provider.envCredentials(ctx.env) }) });
    changed = !sameJson(plain, oldPlain) || !sameJson(sealed, oldSealed);
    Object.assign(current, plain);
    conn.credentials = await crypto.seal(ctx, sealed);
  }
  if (changes.settings !== null && changes.settings !== undefined) current = settingsOf(provider, changes.settings, current);
  conn.settings = current;
  const retry = provider.registersWebhooks && Boolean(current.webhook_error); // saving tries the webhook again
  const check = !provider.oauth && (changed || conn.status !== "connected" || retry);
  if (check) await checkCredentials(ctx, conn, provider);
  // After the awaits: only the columns this update owns, merged into the row as it is now.
  ctx.db.tx(() => {
    const stored = ctx.db.get<IntegrationConnection>("integration_connection", conn.id);
    if (!stored) throw new NotFound("Connection not found");
    if (changes.settings) conn.settings = provider.connectionSettings(ctx, conn, changes.settings, conn.settings ?? {}, false);
    const patch: Partial<Record<Column, unknown>> = { settings: mergeSettings(stored.settings ?? {}, before, conn.settings ?? {}) };
    if (changes.name !== null && changes.name !== undefined) patch.name = conn.name;
    if ((changes.credentials !== null && changes.credentials !== undefined) || (check && provider.registersWebhooks)) patch.credentials = conn.credentials;
    if (check) Object.assign(patch, signInPatch(stored, conn));
    // An app token holds the permissions of the read-only setting (GitHub: read permissions only). A change of the
    // setting drops it, so the next request makes a token with the new permissions (INTG-3).
    if (provider.appTokens && Boolean((stored.settings ?? {}).read_only) !== Boolean((conn.settings ?? {}).read_only)) patch.tokens = "";
    writeConn(ctx, conn.id, patch);
    Object.assign(conn, ctx.db.get<IntegrationConnection>("integration_connection", conn.id));
    if (check && conn.account_id) adopt(ctx, conn, changes.actor);
    // The names of what changed, never a value: credentials and settings can hold secrets.
    const now = conn.settings ?? {};
    const settings = [...new Set([...Object.keys(before), ...Object.keys(now)])].filter((k) => canonical(before[k]) !== canonical(now[k])).sort();
    const credentialsChanged = changes.credentials !== null && changes.credentials !== undefined && changed;
    if (patch.name !== undefined || credentialsChanged || settings.length) {
      audit.record(ctx, changes.actor, "connection.changed", connTarget(conn), {
        provider: provider.key, name_changed: patch.name !== undefined && stored.name !== conn.name, credentials_changed: credentialsChanged,
        settings: settings.join(", ") || null,
      });
    }
  });
}

function sameJson(a: unknown, b: unknown): boolean {
  return canonical(a) === canonical(b);
}

export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(v ?? null);
}

/** A provider without OAuth: the credentials are good when `accountInfo` accepts them. It may fill in plain credential
 *  fields with what it learned signing in (`api.settings`). Changes `conn` in memory only. */
async function checkCredentials(ctx: Ctx, conn: IntegrationConnection, provider: Provider): Promise<void> {
  const api = await Api.open(ctx, conn, provider, { detached: true });
  const [accountId, accountName] = await provider.accountInfo(api, {});
  const learned: Record<string, any> = {};
  for (const k of plainKeys(provider)) if (k in api.settings && api.settings[k] !== (conn.settings ?? {})[k]) learned[k] = api.settings[k];
  if (Object.keys(learned).length) conn.settings = { ...(conn.settings ?? {}), ...learned };
  await signedIn(ctx, conn, provider, api, accountId, accountName);
}

function encode(data: Record<string, unknown>): string {
  return crypto.b64url(new TextEncoder().encode(JSON.stringify(data)));
}

/** The browser session in a state (`s`): the tag of the session that starts a sign-in (`Actor.session`, api/deps.ts
 *  `sessionTag`). `required`: a flow that refuses a start without a session (GitHub's). Else a start without one makes a
 *  state without `s`, as before. */
export function stateSession(actor: Actor, required: boolean): { s?: string } {
  const s = typeof actor.session === "string" && actor.session ? actor.session : null;
  if (!s && required) throw new Invalid("Start this in the browser, signed in as yourself");
  return s ? { s } : {};
}

/** Check the browser session of a state at the end of a sign-in. A sign-in finishes only in the browser session that
 *  started it: else a person who signs another browser in to their own account (a sign-in link) could make that browser
 *  finish the person's own sign-in with the other browser's account in the service. `required`: a state without `s` is
 *  refused (GitHub's flows). Else a state without `s` passes: it was made before states had it (it expires after
 *  STATE_TTL). */
export function checkStateSession(data: Record<string, unknown>, actor: Actor, required: boolean): void {
  const again = () => new Invalid("This connect link was started in another browser session: connect again");
  if (!("s" in data) || data.s === undefined) {
    if (required) throw again();
    return;
  }
  const s = typeof actor.session === "string" ? actor.session : "";
  if (typeof data.s !== "string" || !s || !crypto.sameText(data.s, s)) throw again();
}

/** Where the admin signs in to the provider; a new nonce makes earlier links stale. null without OAuth. Writes the nonce. */
export async function authorizeUrl(ctx: Ctx, conn: IntegrationConnection, actor: Actor): Promise<string | null> {
  const provider = getProvider(conn.provider);
  if (!provider.oauth) return null;
  requirePlan(ctx, provider.key);
  const nonce = tokenUrlsafe(16);
  const payload = encode({ c: conn.id, u: actor.user_id, n: nonce, e: Math.floor(Date.now() / 1000) + STATE_TTL,
    ...stateSession(actor, provider.appTokens) });
  const signed = `${payload}.${await crypto.mac(ctx, payload)}`;
  const api = await Api.open(ctx, conn, provider, { detached: true });
  if (api.platform && !api.app) {
    throw new Invalid(`Plugboard's ${provider.label} app is not available for this workspace now. To use your own app keys, add a new connection`);
  }
  if (!api.creds.client_id) throw new Invalid(`${provider.label}: enter the app's client ID before signing in`);
  // The server's fixed callback reads the slug to find this customer (`readState` takes it off again).
  const state = api.platform ? `${ctx.tenant.slug}~${signed}` : signed;
  const url = provider.signInUrl(api, redirectUri(ctx, conn), state);
  conn.oauth_nonce = nonce;
  if (!ctx.db.run("UPDATE integration_connection SET oauth_nonce = ?, updated_at = ? WHERE id = ?", nonce, nowIso(), conn.id)) {
    throw new NotFound("Connection not found");
  }
  return url;
}

async function readState(ctx: Ctx, state: string): Promise<Record<string, any>> {
  const expired = () => new Invalid("This sign-in has expired or was already used; connect again");
  // `<slug>~`: the sign-in went through the server's fixed callback. The signed part never holds a `~`.
  const tilde = (state || "").indexOf("~");
  if (tilde >= 0) {
    if (state.slice(0, tilde) !== ctx.tenant.slug) throw new Invalid("This sign-in belongs to another workspace; connect again");
    state = state.slice(tilde + 1);
  }
  const i = (state || "").indexOf(".");
  const payload = i < 0 ? state || "" : state.slice(0, i);
  const sig = i < 0 ? "" : state.slice(i + 1);
  if (!payload || !crypto.sameText(sig, await crypto.mac(ctx, payload))) throw expired();
  let data: Record<string, any>;
  try {
    data = JSON.parse(new TextDecoder().decode(crypto.unb64url(payload)));
  } catch {
    throw expired();
  }
  if (!data || typeof data !== "object" || (Math.trunc(Number(data.e)) || 0) < Date.now() / 1000) throw expired();
  return data;
}

/** The provider redirected back: spend the code on tokens, and learn which account was connected. */
export async function complete(ctx: Ctx, state: string, code: string, params: Record<string, string>, actor: Actor): Promise<IntegrationConnection> {
  const stale = () => new Invalid("This sign-in has expired or was already used; connect again");
  const data = await readState(ctx, state);
  if (data.u !== actor.user_id) throw new Invalid("This sign-in was started by someone else");
  const nonce = String(data.n ?? "");
  const load = (): IntegrationConnection => {
    const c = UUID_RE.test(String(data.c ?? "")) ? ctx.db.get<IntegrationConnection>("integration_connection", String(data.c).toLowerCase()) : undefined;
    if (!c || !c.oauth_nonce || !crypto.sameText(c.oauth_nonce, nonce)) throw stale();
    return c;
  };
  const conn = load();
  requireWorkspace(ctx, conn.workspace_id, actor, "admin");
  // An app installation on the server's app comes back without a code: the server spent it (`finishInstall`).
  const install = PROVIDERS.get(conn.provider)?.appTokens ?? false;
  checkStateSession(data, actor, install);
  if (!code && !install) throw new Invalid("The sign-in was canceled");
  const provider = getProvider(conn.provider);
  if (!provider.oauth) throw new Invalid(`${provider.label} connects with its credentials, not a sign-in`);
  requirePlan(ctx, provider.key);
  // The nonce is spent now: two requests with the same state can't both spend the code.
  ctx.db.run("UPDATE integration_connection SET oauth_nonce = NULL WHERE id = ? AND oauth_nonce = ?", conn.id, conn.oauth_nonce);
  conn.oauth_nonce = null;
  const api = await Api.open(ctx, conn, provider, { detached: true }); // the tokens aren't stored yet: a refresh stays in memory
  const before = { ...(conn.settings ?? {}) };
  if (api.app?.environment) conn.settings = { ...before, environment: api.app.environment };
  if (install) {
    if (api.platform) await claimInstallation(ctx, conn, provider, params);
    else if (!code) throw new Invalid("The sign-in was canceled");
    await provider.finishInstall(api, code, params, redirectUri(ctx, conn));
    // What the installation told the connection to keep (its installation, its repositories).
    const learned = Object.fromEntries(Object.entries(api.settings).filter(([k, v]) => !RESERVED_SETTINGS.includes(k) && canonical(v) !== canonical(before[k])));
    if (Object.keys(learned).length) conn.settings = { ...(conn.settings ?? {}), ...learned };
  } else {
    api.tokens = await provider.exchangeCode(api, code, redirectUri(ctx, conn));
  }
  const [accountId, accountName] = await provider.accountInfo(api, params);
  await signedIn(ctx, conn, provider, api, accountId, accountName);
  conn.tokens = await crypto.seal(ctx, api.tokens);
  // After the awaits: only the columns a sign-in owns, merged into the row as it is now.
  ctx.db.tx(() => {
    const stored = ctx.db.get<IntegrationConnection>("integration_connection", conn.id);
    if (!stored) throw new NotFound("Connection not found");
    writeConn(ctx, conn.id, {
      tokens: conn.tokens, settings: mergeSettings(stored.settings ?? {}, before, conn.settings ?? {}),
      ...(provider.registersWebhooks ? { credentials: conn.credentials } : {}), ...signInPatch(stored, conn),
    });
    Object.assign(conn, ctx.db.get<IntegrationConnection>("integration_connection", conn.id));
    if (conn.account_id) adopt(ctx, conn, actor);
    audit.record(ctx, actor, "connection.signed_in", connTarget(conn), { provider: provider.key, account: conn.account_name });
  });
  // The server learns which account this connection has (its webhooks name the account). Every sign-in says it again.
  if (usesPlatformApp(conn)) edition.oauthApps?.account(ctx, routed(conn, provider), true);
  return conn;
}

/** The connection as the server's account map knows it: its id that webhooks name (`Provider.routingAccount`). */
function routed(conn: IntegrationConnection, provider: Provider): { id: string; provider: string; account_id: string | null } {
  return { id: conn.id, provider: conn.provider, account_id: provider.routingAccount(conn) };
}

/** An app installation on the server's app came back (`complete`, after the checks of the state): the server's callback
 *  checked the installation and holds its routing row for this connection until the connection claims it with the
 *  callback's one-time `grant`. Only then do the server's token calls work for it. */
async function claimInstallation(ctx: Ctx, conn: IntegrationConnection, provider: Provider, params: Record<string, string>): Promise<void> {
  const again = () => new Invalid(`This ${provider.label} connect link has expired or was not started here: connect again`);
  const account = String(params[provider.oauth?.accountParam ?? ""] ?? "");
  const grant = String(params.grant ?? "");
  if (!account || !grant) throw again();
  const apps = edition.oauthApps;
  if (!apps?.claim || !apps.app(ctx, provider.key)) {
    throw new Invalid(`Plugboard's ${provider.label} app is not available for this workspace now. To use your own app keys, add a new connection`);
  }
  let r: Response | null;
  let text = "";
  try {
    r = await apps.claim(ctx, provider.key, { account_id: account, connection_id: conn.id, grant });
    text = r ? await r.text() : "";
  } catch (e) {
    throw new IntegrationError(`Couldn't reach Plugboard's ${provider.label} app: ${e instanceof Error ? e.name : "Error"}`);
  }
  if (!r) throw new IntegrationError(`Plugboard's ${provider.label} app is not set up on this server`);
  if (r.ok) return;
  let error: unknown;
  try {
    error = (JSON.parse(text) as Record<string, unknown> | null)?.error;
  } catch {
    error = undefined;
  }
  if (error === "installation_unknown") throw again();
  if (error === "app_unavailable") throw new Invalid(`Plugboard's ${provider.label} app is not available for this workspace now`);
  if (error === "rate_limited") throw new Invalid(`Too many requests for ${provider.label}: try again in a minute`);
  throw new IntegrationError(`Plugboard couldn't confirm the ${provider.label} installation (HTTP ${r.status}): connect again`);
}

/** The texts of the error codes that the server's callback of an app installation sends back (`appTokens`). */
const INSTALL_ERRORS: Record<string, (label: string) => string> = {
  // After the approval, the member still cannot connect: the callback accepts only an admin of the organization.
  installation_requested: (l) => `${l} sent your request to an owner of the ${l} organization. After they approve it, an owner of the ${l} organization must connect it here`,
  access_denied: (l) => `The ${l} sign-in was canceled`,
  invalid_request: (l) => `The ${l} connect link was not complete: connect again`,
  app_unavailable: (l) => `Plugboard's ${l} app is not available for this workspace now`,
  code_refused: (l) => `${l} refused the sign-in: connect again`,
  installation_not_found: (l) => `${l} shows no installation of Plugboard's app that you can reach: install it, then connect again`,
  installation_suspended: (l) => `The ${l} installation is suspended: an owner can turn it on again in ${l}`,
  not_an_owner: (l) => `Ask an owner of the ${l} organization to connect it`,
  choice_expired: (l) => `The choice of a ${l} account expired: connect again`,
  provider_unreachable: (l) => `${l} did not answer: try again in a minute`,
};

/** The text for a sign-in that came back with an `error` (the web app's `/integrations/callback`). For a provider with
 *  `appTokens`: its own text (`Provider.callbackError`), else the text of the server's code. Every other provider, and a
 *  state that is not valid: the text it always had. */
export async function callbackRefusal(ctx: Ctx, state: string, error: string): Promise<string> {
  const plain = `The sign-in was canceled or refused (${error.slice(0, 100)})`;
  let provider: Provider | undefined;
  try {
    const data = await readState(ctx, state);
    const c = UUID_RE.test(String(data.c ?? "")) ? ctx.db.get<IntegrationConnection>("integration_connection", String(data.c).toLowerCase()) : undefined;
    provider = c ? PROVIDERS.get(c.provider) : undefined;
  } catch (e) {
    if (!(e instanceof Invalid)) throw e;
    return plain;
  }
  if (!provider?.appTokens) return plain;
  return provider.callbackError(error) ?? INSTALL_ERRORS[error]?.(provider.label) ?? plain;
}

/** The sign-in worked: what the connection becomes, in memory (the caller writes it and adopts columns). */
async function signedIn(ctx: Ctx, conn: IntegrationConnection, provider: Provider, api: Api, accountId: string | null, accountName: string): Promise<void> {
  if (conn.account_id && accountId && accountId !== conn.account_id) {
    throw new Invalid(`This connection is for ${conn.account_name || "another account"}: sign in to that one, or add a new connection`);
  }
  api.accountId = accountId;
  if (!Object.keys(providerCursor(conn.cursor)).length) conn.cursor = await provider.startCursor(api);
  await writeAccess(conn, provider, api);
  limitRecord(conn, provider, api);
  await registerWebhook(ctx, conn, provider, api);
  conn.account_id = accountId;
  conn.account_name = accountName;
  conn.status = "connected";
  conn.last_error = null;
  conn.next_sync_at = nowIso();
}

/** What the credentials just signed in with may change (`Provider.writeAccess`), kept with the settings: asked at every
 *  sign-in, so entering other credentials asks again. Names the provider doesn't know are dropped. */
async function writeAccess(conn: IntegrationConnection, provider: Provider, api: Api): Promise<void> {
  const access = await provider.writeAccess(api);
  const settings = Object.fromEntries(Object.entries(conn.settings ?? {}).filter(([k]) => k !== "writable"));
  if (access !== null) settings.writable = [...access].filter((k) => k in provider.entities || k in provider.writeTargets).sort();
  conn.settings = settings;
}

/** Whether the tokens just signed in with reach only a part of the account (`Provider.limitedAccess`), kept with the
 *  settings as `limited`. Nothing is kept when the provider cannot say. */
function limitRecord(conn: IntegrationConnection, provider: Provider, api: Api): void {
  const answer = provider.limitedAccess(api.tokens);
  const settings = Object.fromEntries(Object.entries(conn.settings ?? {}).filter(([k]) => k !== "limited"));
  if (answer !== null) settings.limited = answer;
  conn.settings = settings;
}

/** A provider that registers its own webhook does so at every sign-in; what it keeps (the service's secret for it) is
 *  sealed with the credentials as `webhook`. When it can't, `settings.webhook_error` says why and syncs poll. */
async function registerWebhook(ctx: Ctx, conn: IntegrationConnection, provider: Provider, api: Api): Promise<void> {
  if (!provider.registersWebhooks) return;
  const sealed = await crypto.unseal(ctx, conn.credentials);
  let kept: Record<string, any> = { ...(sealed.webhook ?? {}) };
  const settings = Object.fromEntries(Object.entries(conn.settings ?? {}).filter(([k]) => k !== "webhook_error"));
  try {
    kept = await provider.registerWebhook(api, webhookUrl(ctx, conn), kept);
  } catch (e) {
    if (!(e instanceof IntegrationError)) throw e;
    settings.webhook_error = e.message.slice(0, 400);
  }
  if (Object.keys(kept).length) sealed.webhook = kept;
  else delete sealed.webhook;
  conn.credentials = await crypto.seal(ctx, sealed);
  conn.settings = settings;
  api.creds = { ...api.creds, webhook: kept };
}

function recordColumns(ctx: Ctx, workspaceId: string, provider: string, extra: string, ...params: (string | null)[]): Field[] {
  return ctx.db.all<Field>("field",
    `SELECT field.* FROM field JOIN board ON board.id = field.board_id
      WHERE board.workspace_id = ? AND field.type IN (SELECT value FROM json_each(?)) AND json_extract(field.config, '$.provider') = ? AND ${extra}`,
    workspaceId, ids(typesWith("linksRecords")), provider, ...params);
}

function hasColumns(ctx: Ctx, conn: IntegrationConnection): boolean {
  return recordColumns(ctx, conn.workspace_id, conn.provider, "json_extract(field.config, '$.connection_id') = ? LIMIT 1", conn.id).length > 0;
}

/** Record columns of the same account whose connection was removed link through this one now (their ids mean the same
 *  records there). The sync fills the cache with what they link. */
function adopt(ctx: Ctx, conn: IntegrationConnection, actor: Actor): void {
  const cols = recordColumns(ctx, conn.workspace_id, conn.provider,
    `json_extract(field.config, '$.account_id') = ?
       AND NOT EXISTS (SELECT 1 FROM integration_connection c WHERE c.id = json_extract(field.config, '$.connection_id'))`,
    String(conn.account_id));
  const now = nowIso();
  for (const f of cols) {
    f.config = { ...(f.config ?? {}), connection_id: conn.id };
    ctx.db.update("field", { config: f.config, updated_at: now }, "id = ?", f.id);
  }
  columnsChanged(ctx, conn, cols, actor);
}

/** What record columns show changed without a row write: open boards reload. (Values compute on read here, so there are
 *  no kept values to invalidate.) */
function columnsChanged(ctx: Ctx, conn: IntegrationConnection, cols: Field[], actor: Actor): void {
  for (const f of cols) {
    publish(ctx, domainEvent({ type: FIELD_UPDATED, workspace_id: conn.workspace_id, board_id: f.board_id, actor, data: { field_id: f.id } }));
  }
}

/** Revoke the provider's tokens and remove a webhook it registered (best effort), then delete the connection with its
 *  cached records. Columns on it stay, showing it's disconnected, until a connection to the same account takes them over. */
export async function disconnect(ctx: Ctx, conn: IntegrationConnection, actor: Actor): Promise<void> {
  const provider = getProvider(conn.provider);
  const quiet = (e: unknown) => {
    if (!(e instanceof IntegrationError || e instanceof crypto.SecretsError)) throw e;
  };
  if (conn.tokens) {
    try {
      await provider.revoke(await Api.open(ctx, conn, provider, { detached: true }));
    } catch (e) {
      quiet(e);
    }
  }
  if (provider.registersWebhooks) {
    try {
      const kept = (await crypto.unseal(ctx, conn.credentials)).webhook;
      if (kept) await provider.unregisterWebhook(await Api.open(ctx, conn, provider, { detached: true }), { ...kept });
    } catch (e) {
      quiet(e);
    }
  }
  ctx.db.tx(() => {
    const cols = recordColumns(ctx, conn.workspace_id, conn.provider, "json_extract(field.config, '$.connection_id') = ?", conn.id);
    ctx.db.run("DELETE FROM external_record WHERE connection_id = ?", conn.id);
    ctx.db.run("DELETE FROM integration_connection WHERE id = ?", conn.id);
    columnsChanged(ctx, conn, cols, actor);
    audit.record(ctx, actor, "connection.disconnected", connTarget(conn), { provider: provider.key, account: conn.account_name });
  });
  if (usesPlatformApp(conn)) edition.oauthApps?.account(ctx, routed(conn, provider), false);
}

/** The wake of a connection that starts to be used (`wake.ts`). */
export { wakeNamed } from "./wake";

export function getConnection(ctx: Ctx, connectionId: unknown): IntegrationConnection | undefined {
  const id = String(connectionId ?? "");
  return UUID_RE.test(id) ? ctx.db.get<IntegrationConnection>("integration_connection", id.toLowerCase()) : undefined;
}

export function forWorkspace(ctx: Ctx, workspaceId: string, connectionId: unknown): IntegrationConnection {
  const conn = getConnection(ctx, connectionId);
  if (!conn || conn.workspace_id !== workspaceId) throw new NotFound("Connection not found");
  return conn;
}

/** Whether `actor` may build on the connection (a column, an automation step). Automations re-check nothing: their steps
 *  were checked when saved. */
export function checkUsable(ctx: Ctx, conn: IntegrationConnection, actor: Actor): void {
  if (trusted(actor)) return;
  const m = requireWorkspace(ctx, conn.workspace_id, actor, "member");
  if (m && ((conn.settings ?? {}).usable_by ?? "admins") === "admins" && (ROLE_RANK[m.role] ?? 0) < ROLE_RANK.admin) {
    throw new Forbidden(`Only workspace admins can use the “${conn.name}” connection`);
  }
}

/** Plugboard only reads from the service through it: automation steps that would change something there are refused when
 *  saved, and its `Api` refuses writes (http.ts). */
export function readOnly(conn: IntegrationConnection): boolean {
  return Boolean((conn.settings ?? {}).read_only);
}

/** What the connection's credentials may change (entity keys, `Provider.writeTargets` keys); null: whatever the provider can. */
export function writable(conn: IntegrationConnection): Set<string> | null {
  const w = (conn.settings ?? {}).writable;
  return w === null || w === undefined ? null : new Set((w as unknown[]).map(String));
}

/** Whether a step may change `target` (an entity key, or a write target; null: nothing in particular) through it. */
export function canWrite(conn: IntegrationConnection, target: string | null = null): boolean {
  const w = writable(conn);
  return !readOnly(conn) && (target === null || w === null || w.has(target));
}

export function checkWritable(conn: IntegrationConnection, what: string, target: string | null = null): void {
  const provider = getProvider(conn.provider);
  if (readOnly(conn)) throw new Invalid(`${what}: “${conn.name}” is read-only, so nothing can be changed in ${provider.label} through it`);
  if (!canWrite(conn, target)) {
    const spec = provider.entities[String(target)];
    const kind = spec ? spec.label.toLowerCase() + " records" : (provider.writeTargets[String(target)] ?? String(target)).toLowerCase();
    throw new Invalid(`${what}: the credentials “${conn.name}” signed in with can't change ${kind} in ${provider.label}. ` +
      "Enter ones that may in Settings → Integrations");
  }
}

export function canUse(conn: IntegrationConnection, role: string): boolean {
  return ((conn.settings ?? {}).usable_by ?? "admins") === "members" || (ROLE_RANK[role] ?? 0) >= ROLE_RANK.admin;
}

/** Requests through a connected connection (`await api(ctx, conn)`). */
export async function api(ctx: Ctx, conn: IntegrationConnection): Promise<Api> {
  if (conn.status === "needs_reauth") throw new IntegrationError(`“${conn.name}” needs reconnecting (Settings → Integrations)`);
  if (conn.status !== "connected") throw new IntegrationError(`“${conn.name}” isn't connected yet`);
  return Api.open(ctx, conn, getProvider(conn.provider));
}
