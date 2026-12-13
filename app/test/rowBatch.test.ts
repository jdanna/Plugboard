/** `POST /boards/{board_id}/rows/batch` (audit finding PERF-8): several rows in one request, each as `GET /rows/{row_id}`
 *  gives it, and only the rows the reader may see. */
import { beforeEach, describe, expect, it } from "vitest";
import { router as rows } from "../src/api/routes/rows";
import { T0, type World, ctx, db, seed, uid } from "./rowQueryWorld";
import { call, routeApp } from "./routeApp";

function view(w: World, filters: Record<string, unknown>[]): string {
  const id = uid();
  db.insert("board_view", { id, board_id: w.main.id, name: "V", type: "table", config: { filters }, position: 0, created_at: T0, updated_at: T0 });
  return id;
}

describe("rows/batch", () => {
  // A row's address needs the server's origin.
  beforeEach(() => {
    (ctx.tenant as { origin?: string }).origin = "https://acme.example";
  });

  it("gives each row as GET /rows/{id} does, in the order asked, rows in the trash too", async () => {
    const w = seed(12);
    db.run('UPDATE "row" SET deleted_at = ? WHERE id = ?', T0, w.rows[4]);
    const app = routeApp([rows], w.users[0]);
    const asked = [w.rows[5], w.rows[1], w.rows[4], w.rows[1]];
    const got = await call(app, "POST", `/boards/${w.main.id}/rows/batch`, { ids: asked });
    expect(got.status).toBe(200);
    const one = await Promise.all([w.rows[5], w.rows[1], w.rows[4]].map(async (id) => (await call(app, "GET", `/rows/${id}?format=values`)).json));
    expect(got.json.rows).toEqual(one);
    expect(got.json.rows[2].deleted).toBe(true);
  });

  it("leaves out unknown rows, rows of another board, and rows a view-limited reader cannot see", async () => {
    const w = seed(20);
    const app = routeApp([rows], w.users[0]);
    const other = await call(app, "POST", `/boards/${w.main.id}/rows/batch`, { ids: [w.clientRows[0], uid(), w.rows[0]] });
    expect(other.json.rows.map((r: { id: string }) => r.id)).toEqual([w.rows[0]]);

    // A member limited to a view of open deals only.
    const open = w.opts.status[0].id;
    const granted = view(w, [{ field_id: w.f.status, op: "eq", value: open }]);
    const m = db.one<{ id: string }>("workspace_member", "SELECT * FROM workspace_member WHERE workspace_id = ? AND user_id = ?", w.ws, w.users[3])!;
    db.run("UPDATE workspace_member SET restricted = 1 WHERE id = ?", m.id);
    db.insert("member_access", { member_id: m.id, page_type: "board", page_id: w.main.id, view_ids: [granted] });
    ctx.info.clear();
    const limited = routeApp([rows], w.users[3]);
    const shown = new Set<string>();
    for (const id of w.rows) if ((await call(limited, "GET", `/rows/${id}?format=values`)).status === 200) shown.add(id);
    expect(shown.size).toBeGreaterThan(0);
    expect(shown.size).toBeLessThan(w.rows.length);
    const got = await call(limited, "POST", `/boards/${w.main.id}/rows/batch`, { ids: w.rows });
    expect(got.json.rows.map((r: { id: string }) => r.id)).toEqual(w.rows.filter((id) => shown.has(id)));
  });

  it("refuses more than 100 ids", async () => {
    const w = seed(2);
    const app = routeApp([rows], w.users[0]);
    const ids = Array.from({ length: 101 }, () => uid());
    expect((await call(app, "POST", `/boards/${w.main.id}/rows/batch`, { ids })).status).toBe(422);
  });
});
