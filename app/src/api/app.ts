/** The TenantDO's HTTP surface (the original's main.py): Better Auth at /api/auth/*, the REST API at /api/v1, public links,
 *  hooks, the live feed and link previews. Errors become `{detail, errors?}`. The app is built on the first request, so
 *  every edition hook (src/edition.ts) is registered by then. */
import { Hono } from "hono";
import { type Ctx, clientId } from "../ctx";
import { edition } from "../edition";
import { API_KEY_HASH, type Auth, parseCookies, userFromCookie } from "./deps";
import * as audit from "../services/audit";
import { sha256Hex } from "../services/validation";
import { mountRoutes } from "./routes";
import { AVATAR } from "./routes/workspaces";
import { RequestInvalid, limitedText } from "./validate";
import { Forbidden, Invalid, ServiceError } from "../services/errors";
import { cleanDisplayName } from "../services/instance";
import type { TenantDO } from "../tenant";

export type HonoEnv = { Bindings: { tenant: TenantDO }; Variables: { ctx: Ctx; auth?: Auth } };

const AUTH_BODY_BYTES = 64 * 1024;

/** A request to Better Auth as the app lets it through, and what to do when Better Auth accepted it. Two of its
 *  endpoints change an account with fewer rules than the app's own routes, so the app applies its rules first:
 *   - `update-user` sets only `name` and `image`. The name gets the app's form and length (`PATCH /me`). The picture is
 *     null or the address of the caller's own uploaded picture (`POST /me/avatar`): never an address of another site,
 *     which would tell that site who opens a page that shows the picture.
 *   - `change-password` always signs the other devices out (`revokeOtherSessions`).
 *  Every other request goes through as it is. */
/** The audit events of an auth request that Better Auth's own hooks do not show (services/audit.ts): a refused
 *  password sign-in, and a changed password. Returns what to call with the response. A sign-in that works is written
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

export async function authRequest(ctx: Ctx, req: Request): Promise<[Request, (() => void) | null]> {
  if (req.method.toUpperCase() !== "POST") return [req, null];
  let path = new URL(req.url).pathname;
  try {
    path = decodeURIComponent(path);
  } catch {
    // keep the path as it is
  }
  path = path.toLowerCase().replace(/\/+$/, "");
  const update = path.endsWith("/update-user"), password = path.endsWith("/change-password");
  if (!update && !password) return [req, null];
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
  else {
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
      return c.json(body, err.status as 400, err.headers);
    }
    console.error(err);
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
    await next();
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
    const note = await authAudit(ctx, c.req.raw);
    const [request, after] = await authRequest(ctx, c.req.raw);
    const res = await c.env.tenant.auth(ctx.tenant.origin).handler(request);
    if (after && res.ok) after();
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
