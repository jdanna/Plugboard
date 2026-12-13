/** "Empty the trash" (`DELETE /workspaces/{id}/trash`, src/services/retention.ts `emptyTrash`): a workspace admin deletes
 *  for good what the trash shows them, and only that. */
import { Hono } from "hono";
import { beforeEach, describe, expect, it } from "vitest";
import type { HonoEnv } from "../src/api/app";
import { router } from "../src/api/routes/trash";
import { EMPTY_LIMITS } from "../src/services/retention";
import { Ctx } from "../src/ctx";
import { actor } from "../src/services/actor";
import { ServiceError } from "../src/services/errors";
import type { TenantDO } from "../src/tenant";
import { T0, addRow, board, ctx, db, field, uid } from "./rowQueryWorld";

let ws: string;
let other: string;
let admin: string;
let member: string;
let ben: string;

function app(userId: string) {
  const api = new Hono<HonoEnv>();
  api.onError((err, c) => (err instanceof ServiceError ? c.json({ detail: err.message }, err.status as 400) : c.json({ detail: String(err) }, 500)));
  api.use("*", async (c, next) => {
    c.set("ctx", new Ctx(db, ctx.env, ctx.tenant, { background() {} } as unknown as TenantDO));
    c.set("auth", { user: { id: userId, name: "U" }, actor: actor({ type: "user", user_id: userId, label: "U" }) } as never);
    await next();
  });
  api.route("/api/v1", router);
  return api;
}
const empty = (userId: string, wsId = ws) => app(userId).request(`/api/v1/workspaces/${wsId}/trash`, { method: "DELETE" });
const count = (sql: string, ...params: string[]) => Number(db.value(sql, ...params));

function user(name: string): string {
  const id = uid();
  db.insert("user", { id, name, email: `${name.toLowerCase()}@x.test`, emailVerified: 1, createdAt: T0, updatedAt: T0 });
  return id;
}

beforeEach(() => {
  admin = user("Ann");
  member = user("Max");
  ben = user("Ben");
  ws = uid();
  other = uid();
  for (const w of [ws, other]) db.insert("workspace", { id: w, name: w === ws ? "Main" : "Other", created_at: T0, updated_at: T0 });
  db.insert("workspace_member", { id: uid(), workspace_id: ws, user_id: admin, role: "admin", created_at: T0 });
  db.insert("workspace_member", { id: uid(), workspace_id: ws, user_id: member, role: "member", created_at: T0 });
  db.insert("workspace_member", { id: uid(), workspace_id: ws, user_id: ben, role: "member", created_at: T0 });
  db.insert("workspace_member", { id: uid(), workspace_id: other, user_id: admin, role: "admin", created_at: T0 });
});

function seedTrash() {
  const live = board(ws, "Live");
  field(live, "Name", "text", {}, true);
  const keep = addRow(live, {});
  const gone = addRow(live, {}, { deleted_at: T0 });
  const trashed = board(ws, "Trashed", { deleted_at: T0 });
  field(trashed, "Name", "text", {}, true);
  const sub = board(ws, "Trashed subitems", { kind: "subitems", parent_board_id: trashed.id, deleted_at: T0 });
  const parent = addRow(trashed, {});
  addRow(sub, {}, { parent_row_id: parent });
  // Ben's private board in the trash: the admin does not see it, so it stays.
  const bens = board(ws, "Ben's", { deleted_at: T0, visibility: "private", created_by: ben });
  addRow(bens, {});
  const nb = uid();
  db.insert("notebook", { id: nb, workspace_id: ws, name: "Old notes", deleted_at: T0, created_at: T0, updated_at: T0 });
  const pane = uid();
  db.insert("pane", { id: pane, workspace_id: ws, name: "Old pane", deleted_at: T0, created_at: T0, updated_at: T0 });
  // The other workspace's trash stays.
  const elsewhere = board(other, "Elsewhere", { deleted_at: T0 });
  const elsewhereRow = addRow(board(other, "Other live"), {}, { deleted_at: T0 });
  return { live, keep, gone, trashed, sub, bens, nb, pane, elsewhere, elsewhereRow };
}

describe("empty the trash", () => {
  it("deletes what the admin's trash shows, and writes an audit event with the counts", async () => {
    const t = seedTrash();
    const res = await empty(admin);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ boards: 1, notebooks: 1, panes: 1, items: 1, more: false });
    expect(count("SELECT count(*) FROM board WHERE id IN (?, ?)", t.trashed.id, t.sub.id)).toBe(0);
    expect(count(`SELECT count(*) FROM "row" WHERE id = ?`, t.gone)).toBe(0);
    expect(count(`SELECT count(*) FROM "row" WHERE id = ?`, t.keep)).toBe(1);
    expect(count("SELECT count(*) FROM notebook WHERE id = ?", t.nb)).toBe(0);
    expect(count("SELECT count(*) FROM pane WHERE id = ?", t.pane)).toBe(0);
    expect(count("SELECT count(*) FROM board WHERE id = ?", t.bens.id)).toBe(1);
    expect(count("SELECT count(*) FROM board WHERE id = ?", t.elsewhere.id)).toBe(1);
    expect(count(`SELECT count(*) FROM "row" WHERE id = ?`, t.elsewhereRow)).toBe(1);
    const ev = db.raw<{ action: string; workspace_id: string; detail: string }>("SELECT action, workspace_id, detail FROM audit_event");
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ action: "trash.emptied", workspace_id: ws });
    expect(JSON.parse(ev[0].detail)).toEqual({ boards: 1, notebooks: 1, panes: 1, items: 1, more: false });
  });

  it("refuses a member and a person outside the workspace", async () => {
    const t = seedTrash();
    expect((await empty(member)).status).toBe(403);
    expect((await empty(member, other)).status).toBe(404);
    expect(count("SELECT count(*) FROM board WHERE id = ?", t.trashed.id)).toBe(1);
    expect(count("SELECT count(*) FROM audit_event")).toBe(0);
  });

  it("answers zeros for an empty trash", async () => {
    board(ws, "Live");
    const res = await empty(admin);
    expect(await res.json()).toEqual({ boards: 0, notebooks: 0, panes: 0, items: 0, more: false });
    expect(count("SELECT count(*) FROM audit_event")).toBe(0);
  });

  it("deletes at most EMPTY_LIMITS in one call and says when more is left", async () => {
    const saved = { ...EMPTY_LIMITS };
    try {
      Object.assign(EMPTY_LIMITS, { boards: 1, rows: 3, pages: 1 });
      const live = board(ws, "Live");
      const rows = Array.from({ length: 4 }, () => addRow(live, {}, { deleted_at: T0 }));
      const big = board(ws, "Big", { deleted_at: "2025-01-01T00:00:00.000Z" });
      for (let i = 0; i < 5; i++) addRow(big, {});
      const small = board(ws, "Small", { deleted_at: T0 });
      addRow(small, {});
      for (const name of ["N1", "N2"]) db.insert("notebook", { id: uid(), workspace_id: ws, name, deleted_at: T0, created_at: T0, updated_at: T0 });

      // The oldest board goes first, even over the item limit; nothing else has room.
      expect(await (await empty(admin)).json()).toEqual({ boards: 1, notebooks: 1, panes: 0, items: 0, more: true });
      expect(count("SELECT count(*) FROM board WHERE id = ?", big.id)).toBe(0);
      expect(await (await empty(admin)).json()).toEqual({ boards: 1, notebooks: 1, panes: 0, items: 2, more: true });
      expect(await (await empty(admin)).json()).toEqual({ boards: 0, notebooks: 0, panes: 0, items: 2, more: false });
      expect(count(`SELECT count(*) FROM "row" WHERE id IN (?, ?, ?, ?)`, ...rows)).toBe(0);
      expect(count("SELECT count(*) FROM audit_event WHERE action = 'trash.emptied'")).toBe(3);
    } finally {
      Object.assign(EMPTY_LIMITS, saved);
    }
  });
});
