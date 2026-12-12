/** The TenantDO's HTTP surface (the original's main.py): Better Auth at /api/auth/*, the REST API at /api/v1, public links,
 *  hooks, the live feed and link previews. Errors become `{detail, errors?}`. The app is built on the first request, so
 *  every edition hook (src/edition.ts) is registered by then. */
import { Hono } from "hono";
import { type Ctx, clientId } from "../ctx";
import { edition } from "../edition";
import { API_KEY_HASH, type Auth, LARGE_BODY_TURN, SESSION_COOKIE_NAMES, parseCookies, userFromCookie, verifiedToken } from "./deps";
import { PASSWORD_REQUIRED, PASSWORD_REQUIRED_TOTP_TEXT, hasPassword } from "../auth/auth";
import * as notices from "../auth/notices";
import { passkeyGate } from "../auth/passkeyGrant";
import * as totp from "../auth/totp";
import * as audit from "../services/audit";
import { sha256Hex } from "../services/validation";
import { mountRoutes } from "./routes";
import { AVATAR } from "./routes/workspaces";
import { RequestInvalid, limitedText } from "./validate";
import { Conflict, Forbidden, Invalid, ServiceError, Unauthorized } from "../services/errors";
import { nowIso } from "../db/sql";
import { cleanDisplayName } from "../services/instance";
import type { TenantDO } from "../tenant";
import { logError } from "../errorLog";

export type HonoEnv = { Bindings: { tenant: TenantDO }; Variables: { ctx: Ctx; auth?: Auth } };

const AUTH_BODY_BYTES = 64 * 1024;

/** A request to Better Auth as the app lets it through, and what to do when Better Auth accepted it. Two of its
 *  endpoints change an account with fewer rules than the app's own routes, so the app applies its rules first:
 *   - `update-user` sets only `name` and `image`. The name gets the app's form and length (`PATCH /me`). The picture is
 *     null or the address of the caller's own uploaded picture (`POST /me/avatar`): never an address of another site,
 *     which would tell that site who opens a page that shows the picture.
 *   - `change-password` always signs the other devices out (`revokeOtherSessions`).
 *   - `two-factor/verify-*` never trusts a device (`trustDevice` is removed): every password sign-in asks for a code.
 *   - `two-factor/verify-totp` refuses a code of a time step that was used before (auth/totp.ts).
 *   - `passkey/verify-registration` and `passkey/update-passkey` get a trimmed name of at most PASSKEY_NAME_MAX.
 *   - `two-factor/enable` of a person without a password: 409 `password_required` (auth/auth.ts `hasPassword`).
 *   - `unlink-account` of the password while two-step verification is on: 409 `totp_on`.
 *  Every other request goes through as it is. A passkey registration also needs a grant (auth/passkeyGrant.ts
 *  `passkeyGate`, called in the handler of `/api/auth/*`). */
/** The audit events of an auth request that Better Auth's own hooks do not show (services/audit.ts): a refused
 *  password sign-in, a changed password, two-step verification on or off, new backup codes, and a passkey added or
 *  removed. Returns what to call with the response. A sign-in that works is written
 *  where its session is made (auth/auth.ts). */
async function authAudit(ctx: Ctx, req: Request): Promise<((res: Response) => void) | null> {
  if (req.method.toUpperCase() !== "POST") return null;
  const path = new URL(req.url).pathname.toLowerCase().replace(/\/+$/, "");
  if (path.endsWith("/change-password")) {
    const user = userFromCookie(ctx, parseCookies(req.headers.get("cookie")));
    return (res) => {
      if (res.ok && user) audit.record(ctx, audit.byUser(user), "user.password_changed", audit.userTarget(ctx, user.id));
    };
  }
  // Two-step verification and passkeys of the signed-in person: the state before, compared with the state after.
  if (/\/api\/auth\/(two-factor|passkey)\//.test(path)) {
    const user = userFromCookie(ctx, parseCookies(req.headers.get("cookie")));
    if (!user) return null;
    const before = secondFactors(ctx, user.id);
    return (res) => {
      if (!res.ok) return;
      const after = secondFactors(ctx, user.id);
      const by = audit.byUser(user), target = audit.userTarget(ctx, user.id);
      // The person also gets an email about each change that lets someone sign in (auth/notices.ts).
      if (!before.totp && after.totp) {
        audit.record(ctx, by, "user.totp_enabled", target);
        notices.notify(ctx, user, "totp_on");
      }
      if (before.totp && !after.totp) {
        audit.record(ctx, by, "user.totp_disabled", target);
        notices.notify(ctx, user, "totp_off");
      }
      if (after.totp && path.endsWith("/two-factor/generate-backup-codes")) audit.record(ctx, by, "user.backup_codes_created", target);
      for (const [id, name] of after.passkeys) {
        if (before.passkeys.has(id)) continue;
        audit.record(ctx, by, "user.passkey_added", target, { passkey: name });
        notices.notify(ctx, user, "passkey_added", { passkey: name });
      }
      for (const [id, name] of before.passkeys) if (!after.passkeys.has(id)) audit.record(ctx, by, "user.passkey_removed", target, { passkey: name });
    };
  }
  if (!path.endsWith("/sign-in/email")) return null;
  // The address that was tried, from a copy of a small body. A large body is not read here.
  let email = "";
  if (Number(req.headers.get("content-length") ?? 0) <= 2000) {
    try {
      const sent = JSON.parse(await req.clone().text()) as { email?: unknown };
      if (typeof sent?.email === "string") email = sent.email.trim().toLowerCase().slice(0, 200);
    } catch {
      // not JSON: Better Auth refuses it
    }
  }
  return (res) => {
    if (res.status === 401 || res.status === 403) audit.record(ctx, { type: "user", user_id: null, label: email }, "user.sign_in_failed", { kind: "user", label: email });
  };
}

/** The second steps of a person: TOTP on or off, and the passkeys (id → name). No secret is read. */
function secondFactors(ctx: Ctx, userId: string): { totp: boolean; passkeys: Map<string, string> } {
  const totp = !!ctx.db.value('SELECT twoFactorEnabled FROM "user" WHERE id = ?', userId);
  const passkeys = new Map(ctx.db.raw<{ id: string; name: string | null }>("SELECT id, name FROM passkey WHERE userId = ?", userId).map((p) => [p.id, p.name ?? ""]));
  return { totp, passkeys };
}

/** The cookie of a sign-in that waits for its second step (Better Auth's twoFactor plugin: `two_factor`). */
const TWO_FACTOR_COOKIES = SESSION_COOKIE_NAMES.map((n) => n.replace(/session_token$/, "two_factor"));

/** The person of a second step: the signed-in person (the setup), or the person of the sign-in that waits for its
 *  second step (the signed `two_factor` cookie names a `verification` row whose value is the user id). */
function secondStepUser(ctx: Ctx, req: Request): string | null {
  const cookies = parseCookies(req.headers.get("cookie"));
  const user = userFromCookie(ctx, cookies);
  if (user) return user.id;
  const secret = ctx.db.meta<string>("secret");
  for (const name of TWO_FACTOR_COOKIES) {
    const id = cookies[name] ? verifiedToken(secret, cookies[name]) : null;
    if (!id) continue;
    const userId = ctx.db.value<string>("SELECT value FROM verification WHERE identifier = ? AND expiresAt > ?", id, nowIso());
    if (userId) return userId;
  }
  return null;
}

/** The longest name of a passkey. */
export const PASSKEY_NAME_MAX = 100;

export const PASSWORD_KEPT_TEXT = "Turn off two-step verification before you remove your password.";

export async function authRequest(ctx: Ctx, req: Request): Promise<[Request, (() => void) | null]> {
  if (req.method.toUpperCase() !== "POST") return [req, null];
  let path = new URL(req.url).pathname;
  try {
    path = decodeURIComponent(path);
  } catch {
    // keep the path as it is
  }
  path = path.toLowerCase().replace(/\/+$/, "");
  // Two-step verification needs a password: a sign-in link and a social sign-in never ask for the code. The app refuses
  // the setup here, so the rule does not depend on Better Auth's options.
  if (path.endsWith("/two-factor/enable")) {
    const user = userFromCookie(ctx, parseCookies(req.headers.get("cookie")));
    if (user && !hasPassword(ctx.db, user.id)) throw new Conflict(PASSWORD_REQUIRED_TOTP_TEXT, { code: PASSWORD_REQUIRED });
  }
  const update = path.endsWith("/update-user"), password = path.endsWith("/change-password");
  // The second step of a sign-in: a device is never "trusted" to skip it later (Better Auth's `trustDevice`).
  const verify = /\/two-factor\/verify-(totp|backup-code|otp)$/.test(path);
  // A passkey's name, from the person: trimmed and at most PASSKEY_NAME_MAX characters.
  const named = path.endsWith("/passkey/verify-registration") || path.endsWith("/passkey/update-passkey");
  // The removal of a sign-in method. The password stays while two-step verification is on.
  const unlink = path.endsWith("/unlink-account");
  if (!update && !password && !verify && !named && !unlink) return [req, null];
  let b: unknown;
  try {
    b = JSON.parse((await limitedText(req, AUTH_BODY_BYTES)) || "{}");
  } catch (e) {
    if (e instanceof ServiceError) throw e;
    throw new RequestInvalid([{ type: "json_invalid", loc: ["body"], msg: "JSON decode error" }]);
  }
  if (!b || typeof b !== "object" || Array.isArray(b)) throw new RequestInvalid([{ type: "json_invalid", loc: ["body"], msg: "Expected an object" }]);
  const sent = b as Record<string, unknown>;
  let out: Record<string, unknown>;
  let after: (() => void) | null = null;
  if (password) out = { ...sent, revokeOtherSessions: true };
  else if (verify) {
    out = { ...sent };
    delete out.trustDevice;
    // A TOTP code works once (auth/totp.ts): a code of a time step that was used before is refused here. The step of a
    // right code is kept at once, before Better Auth runs, so two requests with the same code cannot both pass. A
    // right code that Better Auth still refuses (a sign-in that timed out) uses its step up too: the next code works.
    const userId = path.endsWith("/two-factor/verify-totp") && typeof sent.code === "string" ? secondStepUser(ctx, req) : null;
    if (userId) {
      const step = await totp.codeStep(ctx.owner.auth(ctx.tenant.origin), ctx.db, userId, sent.code as string);
      if (step !== null) {
        if (totp.stepUsed(ctx.db, userId, step)) throw new Unauthorized(totp.TOTP_CODE_USED_TEXT, { code: totp.TOTP_CODE_USED });
        totp.noteStep(ctx.db, userId, step);
      }
    }
  } else if (named) {
    out = { ...sent };
    if ("name" in sent) {
      const name = typeof sent.name === "string" ? sent.name.trim().slice(0, PASSKEY_NAME_MAX) : "";
      if (name) out.name = name;
      else if (path.endsWith("/passkey/update-passkey")) throw new Invalid("Give the passkey a name");
      else delete out.name;
    }
  } else if (unlink) {
    out = { ...sent };
    // Better Auth removes the credential account (the password) when the person has a social account too. Then a
    // social sign-in, which never asks for the code, would be the only way in.
    const user = userFromCookie(ctx, parseCookies(req.headers.get("cookie")));
    if (user?.twoFactorEnabled) {
      const credential = ctx.db.value<string>("SELECT id FROM account WHERE userId = ? AND providerId = 'credential' LIMIT 1", user.id);
      if (credential !== undefined && (sent.accountId === credential || sent.providerId === "credential")) {
        throw new Conflict(PASSWORD_KEPT_TEXT, { code: "totp_on" });
      }
    }
  } else {
    out = {};
    const user = userFromCookie(ctx, parseCookies(req.headers.get("cookie")));
    if ("name" in sent) {
      const name = cleanDisplayName(typeof sent.name === "string" ? sent.name : "");
      if (!name) throw new Invalid("Display name is required");
      out.name = name;
      // Names show in rows' derived values, as in `PATCH /me` (computed.invalidate_user).
      if (user && user.name !== name) {
        after = () => ctx.db.run(
          "UPDATE board SET computed_version = computed_version + 1 WHERE workspace_id IN (SELECT workspace_id FROM workspace_member WHERE user_id = ?)", user.id);
      }
    }
    if ("image" in sent) {
      if (sent.image === null || sent.image === "") out.image = null;
      else if (user && typeof sent.image === "string" && AVATAR.key({ id: user.id, image: sent.image }) !== null) out.image = sent.image;
      else throw new Forbidden("Upload a profile picture in the app. The address of a picture on another site is not accepted.");
    }
  }
  const headers = new Headers(req.headers);
  headers.delete("content-length");
  headers.set("content-type", "application/json");
  return [new Request(req.url, { method: req.method, headers, body: JSON.stringify(out) }), after];
}

function build(): Hono<HonoEnv> {
  const api = new Hono<HonoEnv>();

  api.onError((err, c) => {
    if (err instanceof RequestInvalid) return c.json({ detail: err.message, errors: err.errors }, 422);
    if (err instanceof ServiceError) {
      const body: Record<string, unknown> = { detail: err.message };
      if (Object.keys(err.details).length) body.errors = err.details;
      if (err.answerCode) body.code = err.answerCode;
      return c.json(body, err.status as 400, err.headers);
    }
    let tenant: string | null = null;
    try {
      tenant = c.get("ctx")?.tenant.id ?? null;
    } catch {
      tenant = null;
    }
    // The path without the query: a query can hold a token.
    logError("api", { method: c.req.method, path: c.req.path, tenant }, err);
    return c.json({ detail: "Internal server error" }, 500);
  });

  api.notFound((c) => c.json({ detail: "Not Found" }, 404));

  api.use("*", async (c, next) => {
    const ctx = c.env.tenant.requestCtx(c.req.raw);
    c.set("ctx", ctx);
    // The browser tab's client id: live messages of this request carry it, so the tab knows its own edits. A browser
    // cannot set a header on a WebSocket, so the live feed's socket sends the id in the address.
    ctx.client = clientId(c.req.header("x-client-id") ?? (c.req.path === "/api/ws" ? c.req.query("client") : undefined));
    const authz = c.req.header("authorization") ?? "";
    if (authz.toLowerCase().startsWith("bearer ")) ctx.info.set(API_KEY_HASH, await sha256Hex(authz.slice(7).trim()));
    try {
      await next();
    } finally {
      // A route that read a large body into memory (`largeBodyTurn`) gives the turn to the next request.
      (ctx.info.get(LARGE_BODY_TURN) as (() => void) | undefined)?.();
    }
    // Live messages and queued jobs go out only for a request that succeeded (its transaction committed).
    if (!c.error) c.env.tenant.afterRequest(ctx);
    else c.env.tenant.afterFailedRequest(ctx);
  });

  if (edition.gate) api.use("/api/*", edition.gate);

  api.get("/api/health", (c) => c.json({ ok: true }));

  api.get("/api/auth/providers", (c) => {
    const env = c.env.tenant.bindings;
    const social = [env.GITHUB_CLIENT_ID && "github", env.GOOGLE_CLIENT_ID && "google"].filter(Boolean);
    // `signup` stays false for web apps of older builds: accounts come from administrators only.
    return c.json({ social, signup: false });
  });

  for (const m of edition.mount) m(api);

  api.all("/api/auth/*", async (c) => {
    const ctx = c.get("ctx");
    // A passkey registration needs a grant of its session (auth/passkeyGrant.ts).
    const note = await authAudit(ctx, c.req.raw);
    const [request, after] = await authRequest(ctx, c.req.raw);
    const granted = passkeyGate(ctx, c.req.raw);
    const res = await c.env.tenant.auth(ctx.tenant.origin).handler(request);
    if (after && res.ok) after();
    granted?.(res);
    note?.(res);
    return res;
  });

  mountRoutes(api);
  return api;
}

let api: Hono<HonoEnv> | undefined;

export async function handle(request: Request, tenant: TenantDO): Promise<Response> {
  api ??= build();
  return api.fetch(request, { tenant });
}
