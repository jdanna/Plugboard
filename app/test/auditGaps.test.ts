/** AUTH-5 = AUTO-15: the changes of access and secrets that wrote no audit event now write one, and no event holds a
 *  secret, a token, a password or an address. */
import { describe, expect, it } from "vitest";
import { router as folders } from "../src/api/routes/folders";
import { router as integrations } from "../src/api/routes/integrations";
import { router as links } from "../src/api/routes/publicLinks";
import type { Board } from "../src/models";
import { actor } from "../src/services/actor";
import { BoardService } from "../src/services/boards";
import { call, routeApp } from "./routeApp";
import { board as plain, ctx, db, field, seed } from "./rowQueryWorld";

const events = (action: string) => db.raw<{ target_id: string; detail: string }>("SELECT target_id, detail FROM audit_event WHERE action = ? ORDER BY id", action);

function admin(): { w: ReturnType<typeof seed>; me: string } {
  const w = seed(2);
  db.run("UPDATE workspace_member SET role = 'admin' WHERE user_id = ?", w.users[0]);
  return { w, me: w.users[0] };
}

describe("audit events of access and secrets (AUTH-5, AUTO-15)", () => {
  it("a webhook's change and a new secret", async () => {
    const { w, me } = admin();
    const app = routeApp([integrations], me);
    const made = await call(app, "POST", `/workspaces/${w.ws}/webhooks`, { name: "Out", url: "https://hooks.example.com/a?token=s3cret" });
    expect(made.status).toBe(201);
    const id = made.json.id as string;
    expect((await call(app, "PATCH", `/webhooks/${id}`, { url: "https://other.example.com/b?key=s3cret2", enabled: false })).status).toBe(200);
    expect((await call(app, "POST", `/webhooks/${id}/rotate-secret`)).status).toBe(200);
    const [changed] = events("webhook.changed");
    expect(changed.target_id).toBe(id);
    expect(JSON.parse(changed.detail)).toMatchObject({ url_changed: true, events_changed: false, board_changed: false, enabled: false });
    expect(changed.detail).not.toContain("example.com");
    expect(events("webhook.secret_rotated").map((e) => e.target_id)).toEqual([id]);
  });

  it("an inbound hook made and deleted, without its token", async () => {
    const { w, me } = admin();
    (ctx.tenant as { origin?: string }).origin = "https://acme.example.com";
    const app = routeApp([integrations], me);
    const made = await call(app, "POST", `/boards/${w.main.id}/inbound-hooks`, { name: "In", mode: "create" });
    expect(made.status, JSON.stringify(made.json)).toBe(201);
    expect((await call(app, "DELETE", `/inbound-hooks/${made.json.id}`)).status).toBe(200);
    expect(events("inbound_hook.created").map((e) => e.target_id)).toEqual([made.json.id]);
    expect(events("inbound_hook.deleted").map((e) => e.target_id)).toEqual([made.json.id]);
    const token = String(made.json.url).split("/").pop()!;
    expect(db.value("SELECT count(*) FROM audit_event WHERE detail LIKE ?", `%${token}%`)).toBe(0);
  });

  it("a public link's new or removed password, never the password", async () => {
    const { w, me } = admin();
    const view = db.insert("board_view", { id: "00000000-0000-4000-8000-00000000ffff", board_id: w.main.id, name: "V", type: "table", config: {},
      position: 0, created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z" }) as { id: string };
    const app = routeApp([links], me);
    const made = await call(app, "POST", "/public-links", { kind: "view", view_id: view.id });
    expect(made.status).toBe(201);
    await call(app, "PATCH", `/public-links/${made.json.id}`, { password: "hunter22" });
    await call(app, "PATCH", `/public-links/${made.json.id}`, { password: null });
    expect(events("public_link.changed").map((e) => JSON.parse(e.detail).password)).toEqual(["set", "removed"]);
    expect(db.value("SELECT count(*) FROM audit_event WHERE detail LIKE '%hunter22%'")).toBe(0);
  });

  it("a page or a folder made private or shared", async () => {
    const { w, me } = admin();
    const svc = new BoardService(ctx, actor({ type: "user", user_id: me, label: "A" }));
    // A board without connections to boards shared with other people.
    const board = { ...plain(w.ws, "Own"), created_by: me } as Board;
    db.run("UPDATE board SET created_by = ? WHERE id = ?", me, board.id);
    field(board, "X", "text");
    svc.update(db.get<Board>("board", board.id)!, { visibility: "private" });
    expect(events("board.visibility_changed").map((e) => JSON.parse(e.detail))).toEqual([{ from: "workspace", to: "private" }]);
    svc.update(db.get<Board>("board", board.id)!, { name: "Renamed" });
    expect(events("board.visibility_changed")).toHaveLength(1);

    const app = routeApp([folders], me);
    const f = await call(app, "POST", `/workspaces/${w.ws}/folders`, { name: "F" });
    expect(f.status).toBe(201);
    await call(app, "PATCH", `/folders/${f.json.id}`, { visibility: "private" });
    expect(events("folder.visibility_changed").map((e) => e.target_id)).toEqual([f.json.id]);
  });
});
