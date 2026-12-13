/** `fields` of `POST /boards/{board_id}/rows/query` (audit finding PERF2-8): a widget asks only for the columns it reads.
 *  The rows, their order and every other key equal the plain answer; `values` holds only the asked columns. */
import { describe, expect, it, vi } from "vitest";
import { router as rows } from "../src/api/routes/rows";
import * as lines from "../src/boardCache/lines";
import { T0, type World, ctx, db, seed, uid } from "./rowQueryWorld";
import { call, routeApp } from "./routeApp";

type Out = { id: string; values: Record<string, unknown> } & Record<string, unknown>;

/** The plain answer with only `keep` in each row's values. */
function trimmed(answer: { rows: Out[] } & Record<string, unknown>, keep: string[]) {
  return { ...answer, rows: answer.rows.map((r) => ({ ...r, values: Object.fromEntries(Object.entries(r.values).filter(([k]) => keep.includes(k))) })) };
}

async function both(w: World, user: string, query: Record<string, unknown>, keep: string[]) {
  const app = routeApp([rows], user);
  const plain = await call(app, "POST", `/boards/${w.main.id}/rows/query`, query);
  const some = await call(app, "POST", `/boards/${w.main.id}/rows/query`, { ...query, fields: keep });
  expect(plain.status).toBe(200);
  expect(some.status).toBe(200);
  return { plain: plain.json, some: some.json };
}

describe("rows/query with fields", () => {
  it("gives the whole board with only the asked columns, from stored and kept values", async () => {
    const w = seed(120);
    const keep = [w.f.value, w.f.status, w.f.weighted, "not-a-column"];
    const spy = vi.spyOn(lines, "wholeBoardRows");
    const { plain, some } = await both(w, w.users[0], {}, keep);
    expect(some).toEqual(trimmed(plain, keep));
    expect(Object.keys(some.rows[0].values).sort()).toEqual([w.f.value, w.f.status, w.f.weighted].sort());
    // The fast path built only the asked columns and the primary one.
    expect(spy.mock.calls.some((c) => c[2] instanceof Set)).toBe(true);
    spy.mockRestore();
    // The answer is a fraction of the plain one.
    expect(JSON.stringify(some).length).toBeLessThan(JSON.stringify(plain).length / 2);
  });

  it("keeps filters, sort, search and paging", async () => {
    const w = seed(80);
    const keep = [w.f.value];
    const query = { filters: [{ field_id: w.f.value, op: "gt", value: 20 }], sort: [{ field_id: w.f.value, dir: "desc" }], limit: 10, offset: 5 };
    const { plain, some } = await both(w, w.users[0], query, keep);
    expect(some).toEqual(trimmed(plain, keep));
    expect(some.rows).toHaveLength(10);
  });

  it("gives a view-limited reader only the rows of the views", async () => {
    const w = seed(40);
    const view = uid();
    db.insert("board_view", { id: view, board_id: w.main.id, name: "V", type: "table", config: { filters: [{ field_id: w.f.status, op: "eq", value: w.opts.status[0].id }] }, position: 0, created_at: T0, updated_at: T0 });
    const m = db.one<{ id: string }>("workspace_member", "SELECT * FROM workspace_member WHERE workspace_id = ? AND user_id = ?", w.ws, w.users[3])!;
    db.run("UPDATE workspace_member SET restricted = 1 WHERE id = ?", m.id);
    db.insert("member_access", { member_id: m.id, page_type: "board", page_id: w.main.id, view_ids: [view] });
    ctx.info.clear();
    const { plain, some } = await both(w, w.users[3], {}, [w.f.status]);
    expect(some).toEqual(trimmed(plain, [w.f.status]));
    expect(some.rows.length).toBeLessThan(40);
  });

  it("refuses more than 200 columns", async () => {
    const w = seed(2);
    const app = routeApp([rows], w.users[0]);
    const fields = Array.from({ length: 201 }, (_, i) => `f${i}`);
    expect((await call(app, "POST", `/boards/${w.main.id}/rows/query`, { fields })).status).toBe(422);
  });
});
