/** Request authentication (api/deps.py). Browser requests carry Better Auth's session cookie (`<token>.<signature>`);
 *  the token is looked up in the `session` table. External tools use personal API keys: `Authorization: Bearer tsk_…`.
 *  Neither works for a deactivated account (`user_setting.deactivated_at`). Route handlers call these with the Hono
 *  context; the results are memoized per request. */
import type { Context } from "hono";
import type { Ctx } from "../ctx";
import { nowIso } from "../db/sql";
import type { User } from "../models";
import { type Actor, actor as makeActor } from "../services/actor";
import { Forbidden, HttpError } from "../services/errors";
import type { HonoEnv } from "./app";
import { trustedOrigin } from "../lan";

export const SESSION_COOKIE_NAMES = ["__Secure-better-auth.session_token", "better-auth.session_token"];
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
/** POSTs that only read, so read-only keys may use them. */
const READ_POSTS = /^.*\/(boards\/[^/]+\/(rows\/(query|order)|text-files|formula\/check|export)|rows\/[^/]+\/hidden-by|workspaces\/[^/]+\/refs)$/;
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
 *  (src/lan.ts: local-network origins in development, TRUSTED_ORIGINS on a self-hosted server). */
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

export function userFromCookie(ctx: Ctx, cookies: Record<string, string>): User | undefined {
  for (const name of SESSION_COOKIE_NAMES) {
    const raw = cookies[name];
    if (!raw) continue;
    let token: string;
    try {
      token = decodeURIComponent(raw).split(".", 1)[0];
    } catch {
      continue;
    }
    const user = ctx.db.one<User>("user",
      `SELECT u.* FROM "user" u JOIN session s ON s.userId = u.id LEFT JOIN user_setting us ON us.user_id = u.id
       WHERE s.token = ? AND s.expiresAt > ? AND us.deactivated_at IS NULL`, token, nowIso());
    if (user) return user;
  }
  return undefined;
}

/** The bearer token's hash, set by the request middleware before the handler runs (hashing is async in Workers). */
export const API_KEY_HASH = "apiKeyHash";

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

/** Authenticate the request with its Ctx; throws 401/403. */
export function authenticate(ctx: Ctx, req: Request): Auth {
  const header = req.headers.get("authorization") ?? "";
  const method = req.method.toUpperCase();
  if (header.toLowerCase().startsWith("bearer ")) {
    const hash = ctx.info.get(API_KEY_HASH) as string | undefined;
    const found = hash ? userFromApiKey(ctx, hash) : undefined;
    if (!found) throw new HttpError(401, "Invalid API key");
    const { user, key } = found;
    if (key.read_only && !SAFE_METHODS.has(method) && !READ_POSTS.test(new URL(req.url).pathname)) throw new Forbidden("This API key is read-only");
    return { user, actor: makeActor({ type: "api", user_id: user.id, label: `${user.name} · ${key.name}`, workspace_scope: key.workspace_id }) };
  }
  const user = userFromCookie(ctx, parseCookies(req.headers.get("cookie")));
  if (!user) throw new HttpError(401, "Not signed in");
  if (!SAFE_METHODS.has(method) && !sameOrigin(req.headers.get("origin"), req.headers.get("host"), ctx.tenant.origin, ctx.env)) {
    throw new Forbidden("Cross-origin request rejected");
  }
  return { user, actor: makeActor({ type: "user", user_id: user.id, label: user.name || user.email }) };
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
