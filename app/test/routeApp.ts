/** The app's route modules in a small Hono app, on the test database of rowQueryWorld.ts, with the app's error answer
 *  (`{detail, code}`). A test names who calls: a person or an API key. */
import { Hono } from "hono";
import type { HonoEnv } from "../src/api/app";
import type { User } from "../src/models";
import { actor } from "../src/services/actor";
import { ServiceError } from "../src/services/errors";
import { ctx, db } from "./rowQueryWorld";

export function routeApp(routers: Hono<HonoEnv>[], userId: string, type: "user" | "api" = "user"): Hono<HonoEnv> {
  const api = new Hono<HonoEnv>();
  api.onError((err, c) => {
    if (err instanceof ServiceError) return c.json({ detail: err.message, code: err.answerCode ?? null }, err.status as 400);
    return c.json({ detail: String(err) }, 500);
  });
  api.use("*", async (c, next) => {
    c.set("ctx", ctx);
    const user = db.get<User>("user", userId)!;
    c.set("auth", { user, actor: actor({ type, user_id: userId, label: user.name }) });
    await next();
  });
  for (const r of routers) api.route("/", r);
  return api;
}

/** A JSON request to the app; returns the status and the answer. */
export async function call(app: Hono<HonoEnv>, method: string, path: string, body?: unknown): Promise<{ status: number; json: any }> {
  const res = await app.request(`http://x${path}`, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}
