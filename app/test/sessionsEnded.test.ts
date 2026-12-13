/** AUTH-4: each path that ends a person's sessions outside the auth routes also closes their live sockets, in this
 *  object and through `edition.sessionsEnded` in the others (a hosted home's cells): a new password (set by an owner, or
 *  by a reset link), two-step verification removed, a deactivation and a deleted account. */
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { HonoEnv } from "../src/api/app";
import { router as instance } from "../src/api/routes/instance";
import { edition } from "../src/edition";
import type { User } from "../src/models";
import { actor } from "../src/services/actor";
import { setUserPassword } from "../src/services/authAdmin";
import { ServiceError } from "../src/services/errors";
import { type AuthWorld, authWorld, withPassword } from "./authWorld";

let ended: string[][] = [];
beforeEach(() => {
  ended = [];
  edition.sessionsEnded = async (_ctx, ids) => void ended.push(ids);
});
afterEach(() => {
  delete edition.sessionsEnded;
});

function app(w: AuthWorld, me: string): Hono<HonoEnv> {
  const api = new Hono<HonoEnv>();
  api.onError((err, c) => c.json({ detail: err.message }, err instanceof ServiceError ? (err.status as 400) : 500));
  api.use("*", async (c, next) => {
    c.set("ctx", w.ctx);
    c.set("auth", { user: w.db.get<User>("user", me)!, actor: actor({ type: "user", user_id: me, label: "Owner" }) });
    await next();
  });
  api.route("/", instance);
  return api;
}

const send = (a: Hono<HonoEnv>, method: string, path: string, body?: unknown) =>
  a.request(`http://x${path}`, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });

describe("sockets close when sessions end (AUTH-4)", () => {
  it("for a password that someone else sets, and not for your own", async () => {
    const w = authWorld();
    const owner = await withPassword(w, "owner@example.com", { owner: true });
    const ana = await withPassword(w, "ana@example.com");
    await setUserPassword(w.ctx, ana, "a new long password", { by: owner });
    await setUserPassword(w.ctx, owner, "my own new password", { by: owner });
    // A reset link sets the password with `by: ""`.
    await setUserPassword(w.ctx, ana, "another long password", { by: "" });
    expect(ended).toEqual([[ana], [ana]]);
  });

  it("for the owner's routes: a password, two-step verification removed, a deactivation, a deletion", async () => {
    const w = authWorld();
    const owner = await withPassword(w, "owner@example.com", { owner: true });
    const ana = await withPassword(w, "ana@example.com");
    const a = app(w, owner);
    expect((await send(a, "POST", `/instance/users/${ana}/password`, { password: "a new long password" })).status).toBe(200);
    w.db.run('UPDATE "user" SET twoFactorEnabled = 1 WHERE id = ?', ana);
    expect((await send(a, "DELETE", `/instance/users/${ana}/two-factor`)).status).toBe(200);
    expect((await send(a, "PUT", `/instance/users/${ana}/deactivated`, { deactivated: true })).status).toBe(200);
    expect(ended).toHaveLength(3);
    expect((await send(a, "PUT", `/instance/users/${ana}/deactivated`, { deactivated: false })).status).toBe(200);
    expect(ended).toHaveLength(3);
    expect((await send(a, "DELETE", `/instance/users/${ana}`)).status).toBe(200);
    expect(ended).toEqual([[ana], [ana], [ana], [ana]]);
  });
});
