/** AUTH-6: the invite token travels in request bodies (`POST /invites/accept/check`, `POST /invites/accept`), never in a
 *  request address. The older routes with the token in the path still work for the emails sent before. */
import { describe, expect, it } from "vitest";
import { router as invites } from "../src/api/routes/invites";
import { sha256Hex } from "../src/services/validation";
import { call, routeApp } from "./routeApp";
import { T0, db, seed, uid } from "./rowQueryWorld";

async function invite(ws: string, email: string, by: string): Promise<string> {
  const token = `tok_${uid()}`;
  db.insert("invite", { id: uid(), workspace_id: ws, email, role: "member", no_access: false, token_hash: await sha256Hex(token), invited_by: by,
    expires_at: "2999-01-01T00:00:00.000Z", accepted_at: null, created_at: T0, updated_at: T0 });
  return token;
}

describe("the invite token (AUTH-6)", () => {
  it("is read from the body by the new routes, and an accepted invite works no more", async () => {
    const w = seed(2);
    const outsider = uid();
    db.insert("user", { id: outsider, name: "Out", email: "out@x.test", emailVerified: 1, createdAt: T0, updatedAt: T0 });
    const token = await invite(w.ws, "out@x.test", w.users[0]);
    const app = routeApp([invites], w.users[0]);
    const info = await call(app, "POST", "/invites/accept/check", { token });
    expect(info.status).toBe(200);
    expect(info.json).toMatchObject({ email: "out@x.test", workspace: "W", account_exists: true });
    expect((await call(app, "POST", "/invites/accept/check", { token: "nope" })).status).toBe(404);
    const done = await call(app, "POST", "/invites/accept", { token, name: "", password: "" });
    expect(done.status).toBe(200);
    expect(done.json).toMatchObject({ ok: true, existing_account: true, workspace_id: w.ws });
    expect(db.value("SELECT role FROM workspace_member WHERE workspace_id = ? AND user_id = ?", w.ws, outsider)).toBe("member");
    expect((await call(app, "POST", "/invites/accept", { token, name: "", password: "" })).status).toBe(404);
  });

  it("still works with the token in the path (the emails sent before)", async () => {
    const w = seed(2);
    const token = await invite(w.ws, "later@x.test", w.users[0]);
    const app = routeApp([invites], w.users[0]);
    const info = await call(app, "GET", `/invites/accept/${token}`);
    expect(info.json).toMatchObject({ email: "later@x.test", account_exists: false });
  });
});
