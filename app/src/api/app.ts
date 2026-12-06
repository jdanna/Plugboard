/** The TenantDO's HTTP surface (the original's main.py): Better Auth at /api/auth/*, the REST API at /api/v1, public links,
 *  hooks, the live feed and link previews. Errors become `{detail, errors?}`. The app is built on the first request, so
 *  every edition hook (src/edition.ts) is registered by then. */
import { Hono } from "hono";
import type { Ctx } from "../ctx";
import { edition } from "../edition";
import { API_KEY_HASH, type Auth } from "./deps";
import { sha256Hex } from "../services/validation";
import { mountRoutes } from "./routes";
import { RequestInvalid } from "./validate";
import { ServiceError } from "../services/errors";
import type { TenantDO } from "../tenant";

export type HonoEnv = { Bindings: { tenant: TenantDO }; Variables: { ctx: Ctx; auth?: Auth } };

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
    const authz = c.req.header("authorization") ?? "";
    if (authz.toLowerCase().startsWith("bearer ")) ctx.info.set(API_KEY_HASH, await sha256Hex(authz.slice(7).trim()));
    await next();
    // Live messages and queued jobs go out only for a request that succeeded (its transaction committed).
    if (!c.error) c.env.tenant.afterRequest(ctx);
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

  api.all("/api/auth/*", (c) => c.env.tenant.auth(c.get("ctx").tenant.origin).handler(c.req.raw));

  mountRoutes(api);
  return api;
}

let api: Hono<HonoEnv> | undefined;

export async function handle(request: Request, tenant: TenantDO): Promise<Response> {
  api ??= build();
  return api.fetch(request, { tenant });
}
