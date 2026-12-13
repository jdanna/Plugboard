/** The items of a scheduled firing (src/automations/schedule.ts `matchingRows`): the light scan in SQL gives the same
 *  items in the same order as a load of every row with the conditions in JS. */
import { describe, expect, it } from "vitest";
import { matchingRows } from "../src/automations/schedule";
import type { Row } from "../src/models";
import { ROW_COLUMNS } from "../src/models";
import { compileFilters, lightFilters } from "../src/services/filters";
import { DataGraph } from "../src/services/graph";
import { T0, ctx, db, seed, uid } from "./rowQueryWorld";

/** The firing's items as they were found before: every row loaded, the conditions in JS. */
function reference(boardId: string, conditions: Record<string, unknown>[], tz = "UTC"): string[] {
  const board = db.get<{ id: string }>("board", boardId)!;
  const rows = db.all<Row>("row", `SELECT ${ROW_COLUMNS.split(", ").map((c) => `r.${c}`).join(", ")} FROM "row" r LEFT JOIN board_group g ON g.id = r.group_id
    WHERE r.board_id = ? AND r.deleted_at IS NULL ORDER BY g.position, r.position, r.number`, boardId);
  const g = new DataGraph(ctx);
  g.tz = tz;
  g.load(rows);
  const keep = compileFilters(g, board as never, conditions as never);
  return (keep ? rows.filter(keep) : rows).map((r) => r.id);
}

function automation(boardId: string, conditions: Record<string, unknown>[]): string {
  const id = uid();
  db.insert("automation", { id, board_id: boardId, name: "S", enabled: true, trigger: { type: "schedule", schedule: { mode: "interval", every: 5, unit: "minutes" } },
    conditions, actions: [{ type: "add_comment", body: "x" }], created_by: null, run_count: 0, created_at: T0, updated_at: T0 });
  return id;
}

describe("the items of a scheduled firing", () => {
  it("agree with the JS reference for stored, kept and computed columns", () => {
    const w = seed(120);
    const cases: Record<string, unknown>[][] = [
      [],
      [{ field_id: w.f.status, op: "eq", value: w.opts.status[0].id }],
      [{ field_id: w.f.value, op: "gt", value: 50 }, { field_id: w.f.done, op: "eq", value: true, join: "and" }],
      [{ field_id: w.f.weighted, op: "gt", value: 10 }],
      [{ field_id: w.f.name, op: "contains", value: "a" }, { field_id: w.f.rating, op: "gte", value: 3, join: "or" }],
      [{ field_id: w.f.value, op: "gt", value: 10_000_000 }],
    ];
    const g = new DataGraph(ctx);
    g.loadSchema([w.main.id]);
    // These conditions take the light scan, not the JS fallback.
    for (const c of cases.slice(1)) expect(lightFilters(g, w.main, c as never, []), JSON.stringify(c)).not.toBeNull();
    for (const c of cases) {
      const aid = automation(w.main.id, c);
      expect(matchingRows(ctx, aid), JSON.stringify(c)).toEqual(reference(w.main.id, c));
    }
  });

  it("gives no items for a condition on a column that is gone, and null for a disabled automation", () => {
    const w = seed(10);
    const aid = automation(w.main.id, [{ field_id: uid(), op: "eq", value: "x" }]);
    expect(matchingRows(ctx, aid)).toEqual([]);
    db.update("automation", { enabled: false }, "id = ?", aid);
    expect(matchingRows(ctx, aid)).toBeNull();
  });
});
