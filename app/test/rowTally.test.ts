/** `POST /boards/{board_id}/rows/tally` (audit finding PERF2-8): the distinct values of a few columns with their row
 *  counts, equal to what the rows of `rows/query` hold, in SQL and in the read without SQL. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { API_ITEMS_READ, API_KEY_HASH } from "../src/api/deps";
import { router as rows } from "../src/api/routes/rows";
import { T0, type World, ctx, db, field, seed, uid } from "./rowQueryWorld";
import { call, routeApp } from "./routeApp";

type Tally = { total: number; tallies: unknown[][] };

/** The multiset of `fields`' values of the rows of `rows/query`, as sorted JSON texts. */
async function fromRows(app: ReturnType<typeof routeApp>, w: World, query: Record<string, unknown>, fields: string[]): Promise<string[]> {
  const got = await call(app, "POST", `/boards/${w.main.id}/rows/query`, query);
  expect(got.status).toBe(200);
  return (got.json.rows as { group_id: string | null; values: Record<string, unknown> }[])
    .map((r) => JSON.stringify(fields.map((f) => (f === "$group" ? r.group_id : r.values[f] ?? null))))
    .sort();
}

/** The same multiset from the tally. */
function expand(t: Tally): string[] {
  return t.tallies.flatMap(([n, ...v]) => Array<string>(n as number).fill(JSON.stringify(v))).sort();
}

async function tally(app: ReturnType<typeof routeApp>, w: World, query: Record<string, unknown>) {
  const got = await call(app, "POST", `/boards/${w.main.id}/rows/tally`, query);
  expect(got.status).toBe(200);
  return got.json as Tally;
}

afterEach(() => vi.useRealTimers());

describe("rows/tally", () => {
  it("counts each distinct set of values as the rows hold them, with filters, search and the group", async () => {
    const w = seed(150);
    const app = routeApp([rows], w.users[0]);
    for (const query of [
      { fields: [w.f.status] },
      { fields: [w.f.status, w.f.value, "$group"] },
      { fields: [w.f.weighted, w.f.owner, w.f.client] },
      { fields: [w.f.value], filters: [{ field_id: w.f.value, op: "gt", value: 40 }] },
      { fields: [w.f.status], q: "acme" },
    ]) {
      const t = await tally(app, w, query);
      const { fields, ...rest } = query;
      const want = await fromRows(app, w, rest, fields);
      expect(expand(t), JSON.stringify(query)).toEqual(want);
      expect(t.total).toBe(want.length);
    }
    // Few distinct values: the answer is short.
    expect((await tally(app, w, { fields: [w.f.status] })).tallies.length).toBeLessThanOrEqual(w.opts.status.length + 1);
  });

  it("gives the same counts when SQL cannot read a column (a column that reads the clock)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse("2026-06-01T12:00:00.000Z"));
    const w = seed(60);
    const clock = field(w.main, "Clock", "formula", { expression: "TODAY()" });
    ctx.info.clear();
    const app = routeApp([rows], w.users[0]);
    const fields = [w.f.status, clock, "$group", "not-a-column"];
    const t = await tally(app, w, { fields });
    expect(expand(t)).toEqual(await fromRows(app, w, {}, fields));
  });

  it("counts only the rows a view-limited reader can see", async () => {
    const w = seed(40);
    const view = uid();
    db.insert("board_view", { id: view, board_id: w.main.id, name: "V", type: "table", config: { filters: [{ field_id: w.f.status, op: "eq", value: w.opts.status[0].id }] }, position: 0, created_at: T0, updated_at: T0 });
    const m = db.one<{ id: string }>("workspace_member", "SELECT * FROM workspace_member WHERE workspace_id = ? AND user_id = ?", w.ws, w.users[3])!;
    db.run("UPDATE workspace_member SET restricted = 1 WHERE id = ?", m.id);
    db.insert("member_access", { member_id: m.id, page_type: "board", page_id: w.main.id, view_ids: [view] });
    ctx.info.clear();
    const app = routeApp([rows], w.users[3]);
    const t = await tally(app, w, { fields: [w.f.value] });
    expect(expand(t)).toEqual(await fromRows(app, w, {}, [w.f.value]));
    expect(t.total).toBeLessThan(40);
  });

  it("counts every row it reads as an item read through the API, not the entries of its answer", async () => {
    const w = seed(80);
    const app = routeApp([rows], w.users[0], "api");
    ctx.info.clear();
    ctx.info.set(API_KEY_HASH, "key");
    try {
      const t = await tally(app, w, { fields: [w.f.status] });
      expect(t.tallies.length).toBeLessThan(t.total);
      expect(ctx.info.get(API_ITEMS_READ)).toBe(t.total);
    } finally {
      ctx.info.clear();
    }
  });

  it("refuses no column and more than 200", async () => {
    const w = seed(2);
    const app = routeApp([rows], w.users[0]);
    expect((await call(app, "POST", `/boards/${w.main.id}/rows/tally`, { fields: [] })).status).toBe(422);
    expect((await call(app, "POST", `/boards/${w.main.id}/rows/tally`, { fields: Array.from({ length: 201 }, (_, i) => `c${i}`) })).status).toBe(422);
  });
});
