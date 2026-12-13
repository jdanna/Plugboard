/** The small Hono app of the API key tests (test/apiKeyRefusals.test.ts, test/saas/apiKeyRefusals.test.ts): the
 *  instance and download routes with the app's error answer, as an API key or a browser session. */
import { Hono } from "hono";
import type { HonoEnv } from "../src/api/app";
import { router as instance } from "../src/api/routes/instance";
import { downloadRoutes } from "../src/backups/downloads";
import type { User } from "../src/models";
import { actor } from "../src/services/actor";
import { ServiceError } from "../src/services/errors";
import { ctx, db } from "./rowQueryWorld";

/** A small app with the instance and download routes, and `more` (the hosted test adds the sign-in rules route). */
export function app(type: "user" | "api", userId: string, more: Hono<HonoEnv>[] = []): Hono<HonoEnv> {
  const api = new Hono<HonoEnv>();
  api.onError((err, c) => {
    if (err instanceof ServiceError) return c.json({ detail: err.message, code: err.answerCode ?? null }, err.status as 400);
    return c.json({ detail: String(err) }, 500);
  });
  api.use("*", async (c, next) => {
    c.set("ctx", ctx);
    const user = db.get<User>("user", userId)!;
    c.set("auth", { user, actor: actor({ type, user_id: userId, label: "K" }) });
    await next();
  });
  const downloads = new Hono<HonoEnv>();
  downloadRoutes(downloads, (c) => c.get("auth")!.user);
  api.route("/", instance);
  for (const r of more) api.route("/", r);
  api.route("/", downloads);
  return api;
}

