/** Request authentication (api/deps.py). Browser requests carry Better Auth's session cookie (`<token>.<signature>`);
 *  the signature is checked with the customer's secret, then the token is looked up in the `session` table. External tools use personal API keys: `Authorization: Bearer tsk_…`.
 *  Neither works for a deactivated account (`user_setting.deactivated_at`). Route handlers call these with the Hono
 *  context; the results are memoized per request. */
import { createHmac, timingSafeEqual } from "node:crypto";
import type { Context } from "hono";
import type { Ctx } from "../ctx";
import { nowIso } from "../db/sql";
import { edition } from "../edition";
import type { User } from "../models";
import { type Actor, hopDepth, actor as makeActor } from "../services/actor";
import { Forbidden, HttpError } from "../services/errors";
import { hasLargeBody } from "../services/files";
import type { HonoEnv } from "./app";
import { trustedOrigin } from "../lan";

export const SESSION_COOKIE_NAMES = ["__Secure-better-auth.session_token", "better-auth.session_token"];
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
/** POSTs that only read, so read-only keys may use them. */
const READ_POSTS = /^.*\/(boards\/[^/]+\/(rows\/(query|order|batch|tally)|text-files|formula\/check|export)|rows\/[^/]+\/hidden-by|fields\/[^/]+\/type-check|workspaces\/[^/]+\/(refs|formulas\/evaluate))$/;
const TOUCH_EVERY_MS = 60_000;

export type Auth = { user: User; actor: Actor };

export function parseCookies(header: string | null | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    if (k && !(k in out)) out[k] = part.slice(i + 1).trim();
  }
  return out;
}

/** Browsers always send Origin on cross-site writes; require it to be us when present, or one `env` trusts besides
 *  (src/lan.ts: local-network origins in development, TRUSTED_ORIGINS on a self-hosted server). A request without
 *  Origin passes here: a write that a session cookie authenticates must also pass `ownWrite`. */
export function sameOrigin(origin: string | null | undefined, host: string | null | undefined, publicOrigin: string,
  env?: Parameters<typeof trustedOrigin>[0]): boolean {
  if (!origin) return true;
  if (env && trustedOrigin(env, origin)) return true;
  let o: string;
  try {
    o = new URL(origin).host.toLowerCase();
  } catch {
    return false;
  }
  const allowed = new Set<string>();
  try {
    allowed.add(new URL(publicOrigin).host.toLowerCase());
  } catch {
    /* none */
  }
  if (host) allowed.add(host.toLowerCase());
  return allowed.has(o);
}

/** Whether a write that a session cookie authenticates comes from the app itself. The rule:
 *   1. `Origin` is present: it must be the app's origin, or one `env` trusts (`sameOrigin`).
 *   2. `Origin` is absent and `Sec-Fetch-Site` is present: the value must be `same-origin` or `none`. Every current
 *      browser sends this header, and a page cannot set or remove it.
 *   3. Both are absent: the client must not be a browser (a script, `curl`, the starter-template job). A browser names
 *      itself `Mozilla/…` in `User-Agent`; a browser old enough to send neither header is refused.
 *  API keys (`Authorization: Bearer`) do not come here: a browser does not attach them by itself. */
export function ownWrite(headers: Headers, publicOrigin: string, env?: Parameters<typeof trustedOrigin>[0]): boolean {
  const origin = headers.get("origin");
  if (origin) return sameOrigin(origin, headers.get("host"), publicOrigin, env);
  const site = headers.get("sec-fetch-site");
  if (site !== null) return ["same-origin", "none"].includes(site.trim().toLowerCase());
  return !/^\s*mozilla\//i.test(headers.get("user-agent") ?? "");
}

/** `base64(HMAC-SHA256(secret, token))`: how Better Auth signs a cookie value (better-call `signCookieValue`). */
function tokenSignature(secret: string, token: string): string {
  return createHmac("sha256", secret).update(token).digest("base64");
}

/** The value of a session cookie for `token`, signed as Better Auth signs it (`<token>.<signature>`, URL-encoded), or
 *  null when the customer has no secret yet. For code that calls the app as a person from inside the TenantDO. */
export function sessionCookieValue(ctx: Ctx, token: string): string | null {
  const secret = ctx.db.meta<string>("secret");
  return secret ? encodeURIComponent(`${token}.${tokenSignature(secret, token)}`) : null;
}

/** The session token of a cookie value whose signature is right, or null. Better Auth reads the cookie the same way
 *  (better-call `getSignedCookie`): the signature is after the last `.`, 44 characters that end with `=`. */
export function verifiedToken(secret: string | undefined, raw: string): string | null {
  if (!secret) return null;
  let value: string;
  try {
    value = decodeURIComponent(raw);
  } catch {
    return null;
  }
  const i = value.lastIndexOf(".");
  if (i < 1) return null;
  const token = value.slice(0, i), signature = value.slice(i + 1);
  if (signature.length !== 44 || !signature.endsWith("=")) return null;
  const want = new TextEncoder().encode(tokenSignature(secret, token)), got = new TextEncoder().encode(signature);
  return want.length === got.length && timingSafeEqual(want, got) ? token : null;
}

/** The account of a session cookie. A cookie without a signature, or with a wrong one, is no session: the token alone
 *  (from a copy of the database, for example) does not sign anyone in. The check is synchronous (`node:crypto`), so the
 *  live feed (realtime.ts `Hub.authorize`) uses it as it is. */
export function userFromCookie(ctx: Ctx, cookies: Record<string, string>): User | undefined {
  return sessionFromCookie(ctx, cookies)?.user;
}

/** The account and the session id of a session cookie (`userFromCookie`), for a rule that is bound to one session. */
export function sessionFromCookie(ctx: Ctx, cookies: Record<string, string>): { user: User; sessionId: string } | undefined {
  let secret: string | undefined;
  for (const name of SESSION_COOKIE_NAMES) {
    const raw = cookies[name];
    if (!raw) continue;
    secret ??= ctx.db.meta<string>("secret");
    const token = verifiedToken(secret, raw);
    if (!token) continue;
    const user = ctx.db.one<User & { _session_id: string }>("user",
      `SELECT u.*, s.id AS _session_id FROM "user" u JOIN session s ON s.userId = u.id LEFT JOIN user_setting us ON us.user_id = u.id
       WHERE s.token = ? AND s.expiresAt > ? AND us.deactivated_at IS NULL`, token, nowIso());
    if (user) {
      const { _session_id: sessionId, ...rest } = user;
      return { user: rest as User, sessionId };
    }
  }
  return undefined;
}

/** A short tag of a browser session: an HMAC-SHA256 of the session id with the customer's secret, 16 characters of
 *  base64url. A sign-in to a service keeps it in its state, so only the browser session that started the sign-in can
 *  finish it. The tag does not show the session id, and it is the same in the home and in every cell (they share the
 *  secret). */
export function sessionTag(secret: string, sessionId: string): string {
  const b64 = createHmac("sha256", secret).update(`connect-session:${sessionId}`).digest("base64");
  return b64.replace(/\+/g, "-").replace(/\//g, "_").slice(0, 16);
}

// The counts of an API key's request live in src/apiUsage.ts, so services can note writes without importing the API.
export { API_ITEMS_READ, API_ITEMS_WRITTEN, API_KEY_HASH, noteItemsRead, noteItemsWritten } from "../apiUsage";
import { API_KEY_HASH } from "../apiUsage";

export function userFromApiKey(ctx: Ctx, keyHash: string): { user: User; key: { id: string; name: string; read_only: boolean; workspace_id: string | null; last_used_at: string | null } } | undefined {
  const key = ctx.db.one<{ id: string; user_id: string; name: string; read_only: boolean; workspace_id: string | null; last_used_at: string | null }>("api_key",
    `SELECT k.id, k.user_id, k.name, k.read_only, k.workspace_id, k.last_used_at FROM api_key k
     LEFT JOIN user_setting us ON us.user_id = k.user_id WHERE k.key_hash = ? AND k.revoked_at IS NULL AND us.deactivated_at IS NULL`,
    keyHash);
  if (!key) return undefined;
  const user = ctx.db.one<User>("user", 'SELECT * FROM "user" WHERE id = ?', key.user_id);
  if (!user) return undefined;
  const now = Date.now();
  if (!key.last_used_at || now - Date.parse(key.last_used_at) >= TOUCH_EVERY_MS) {
    ctx.db.run("UPDATE api_key SET last_used_at = ? WHERE id = ?", nowIso(), key.id);
  }
  return { user, key };
}

const API_KEY_FOUND = "apiKeyFound";

/** The account of the request's API key (`userFromApiKey`), or undefined for an unknown, revoked or deactivated key.
 *  The lookup runs once per request: the hosted gate reads it before its rate limits, and `authenticate` reads it
 *  again. */
export function apiKeyOf(ctx: Ctx): ReturnType<typeof userFromApiKey> {
  const hash = ctx.info.get(API_KEY_HASH) as string | undefined;
  if (!hash) return undefined;
  if (!ctx.info.has(API_KEY_FOUND)) ctx.info.set(API_KEY_FOUND, userFromApiKey(ctx, hash) ?? null);
  return (ctx.info.get(API_KEY_FOUND) as ReturnType<typeof userFromApiKey> | null) ?? undefined;
}

/** The actor of a request that another object checked, at the depth that the request's DEPTH_HEADER asks for. */
function withHops(auth: Auth, req: Request): Auth {
  const depth = hopDepth(req.headers);
  return depth > auth.actor.depth ? { ...auth, actor: { ...auth.actor, depth } } : auth;
}

/** Authenticate the request with its Ctx; throws 401/403. */
export function authenticate(ctx: Ctx, req: Request): Auth {
  // Another object of the customer checked the request already (src/edition.ts `identity`).
  const given = edition.identity?.(ctx, req);
  if (given) return withHops(given, req);
  const header = req.headers.get("authorization") ?? "";
  const method = req.method.toUpperCase();
  if (header.toLowerCase().startsWith("bearer ")) {
    const found = apiKeyOf(ctx);
    if (!found) throw new HttpError(401, "Invalid API key");
    const { user, key } = found;
    if (key.read_only && !SAFE_METHODS.has(method) && !READ_POSTS.test(new URL(req.url).pathname)) throw new Forbidden("This API key is read-only");
    return { user, actor: makeActor({ type: "api", user_id: user.id, label: `${user.name} · ${key.name}`, workspace_scope: key.workspace_id, depth: hopDepth(req.headers) }) };
  }
  const found = sessionFromCookie(ctx, parseCookies(req.headers.get("cookie")));
  if (!found) throw new HttpError(401, "Not signed in");
  const { user } = found;
  if (!SAFE_METHODS.has(method) && !ownWrite(req.headers, ctx.tenant.origin, ctx.env)) {
    throw new Forbidden("Cross-origin request rejected");
  }
  // The edition's rule for browser sessions (src/edition.ts `sessionRule`): it throws for a request that it stops.
  edition.sessionRule?.(ctx, user, req);
  const session = sessionTag(ctx.db.meta<string>("secret")!, found.sessionId);
  return { user, actor: makeActor({ type: "user", user_id: user.id, label: user.name || user.email, session }) };
}

/** The signed-in user and actor (FastAPI's `current_user`). */
export function currentUser(c: Context<HonoEnv>): Auth {
  let a = c.get("auth");
  if (!a) {
    a = authenticate(c.get("ctx"), c.req.raw);
    c.set("auth", a);
  }
  return a;
}

/** Just the actor (FastAPI's `actor` dependency). */
export function actorOf(c: Context<HonoEnv>): Actor {
  return currentUser(c).actor;
}

/** For account-level endpoints (profile, API keys, server settings), which a key limited to one workspace can't use. */
export function accountUser(c: Context<HonoEnv>): Auth {
  const a = currentUser(c);
  if (a.actor.workspace_scope) throw new Forbidden("This API key is limited to one workspace");
  return a;
}

/** The `ctx.info` key of a request's turn for a large body (`largeBodyTurn`). The request middleware (api/app.ts) ends
 *  the turn when the request ends. */
export const LARGE_BODY_TURN = "largeBodyTurn";

/** Wait for the object's one turn to hold a large body in memory (services/files.ts `LargeBodyGate`). Only a route that
 *  reads a large body into memory calls it, after it checked who asks: a request without a session or a key never
 *  holds the turn. A body of known length up to LARGE_BODY_BYTES needs no turn. Throws 429 `upload_busy` when the wait
 *  is too long or too many requests wait. */
export async function largeBodyTurn(c: Context<HonoEnv>): Promise<void> {
  const ctx = c.get("ctx");
  if (ctx.info.has(LARGE_BODY_TURN) || !hasLargeBody(c.req.raw)) return;
  const gate = c.env.tenant?.largeBodies;
  if (!gate) return;
  const release = await gate.enter();
  if (release === null) {
    const busy = new HttpError(429, "Another large upload is in progress. Try again in a moment.");
    busy.answerCode = "upload_busy";
    busy.headers = { "Retry-After": "10", "Cache-Control": "no-store" };
    throw busy;
  }
  ctx.info.set(LARGE_BODY_TURN, release);
}

/** The code of the refusal of an API key on a route that needs a browser session (`browserUser`). */
export const SESSION_REQUIRED = "session_required";

/** For the routes that change sign-in, roles or security, and for "Download everything": only a person signed in in a
 *  browser. An API key is refused (403 `session_required`), because a key never passes the second step of sign-in. */
export function browserUser(c: Context<HonoEnv>): Auth {
  const a = accountUser(c);
  if (a.actor.type !== "user") {
    throw new Forbidden("Sign in in the browser to do this. An API key cannot change sign-in, roles or security, or download everything.",
      { code: SESSION_REQUIRED });
  }
  return a;
}
