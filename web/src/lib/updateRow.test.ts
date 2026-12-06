import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { keepPending, mergeServerRow } from "./hooks";
import type { Row, RowsPage } from "./types";

const row = (extra: Partial<Row> = {}): Row => ({
  id: "r", number: 1, board_id: "b", group_id: "g1", parent_row_id: null, position: 1, title: "r", created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z", created_by: null, updated_by: null, values: {}, subitem_count: 0, ...extra,
});

describe("keepPending", () => {
  it("keeps nothing without other edits on their way", () => {
    expect(keepPending(row(), row(), [])).toEqual({});
  });

  it("keeps the values, group and position that edits still on their way set", () => {
    // The first edit set a = 1 and was answered; the second set b = 2 and the move to g2, and waits.
    const cached = row({ group_id: "g2", position: 5, values: { a: 1, b: 2, c: "x" } });
    const server = row({ updated_at: "2026-01-01T00:00:01Z", values: { a: 1, b: null, c: "x", total: 3 } });
    const kept = keepPending(cached, server, [{ rowId: "r", values: { b: 2 }, group_id: "g2", position: 5 }]);
    expect(kept).toEqual({ values: { a: 1, b: 2, c: "x", total: 3 }, group_id: "g2", position: 5 });
  });

  it("keeps what an edit shows (optimistic) as well as what it sends", () => {
    const cached = row({ values: { p: [{ id: "u1", name: "Ann" }] } });
    const server = row({ values: { p: null } });
    expect(keepPending(cached, server, [{ rowId: "r", values: { p: ["u1"] }, optimistic: { p: [{ id: "u1", name: "Ann" }] } }]).values)
      .toEqual({ p: [{ id: "u1", name: "Ann" }] });
  });

  it("merged into the caches, a server copy then leaves the waiting edit on screen", () => {
    const qc = new QueryClient();
    const key = ["rows", "b", { filters: [] }];
    qc.setQueryData<RowsPage>(key, { rows: [row({ values: { a: 1, b: 2 } })], total: 1, limit: 5000, offset: 0 });
    const server = row({ updated_at: "2026-01-01T00:00:01Z", values: { a: 1, b: null } });
    mergeServerRow(qc, server, (r) => keepPending(r, server, [{ rowId: "r", values: { b: 2 } }]));
    expect(qc.getQueryData<RowsPage>(key)!.rows[0].values).toEqual({ a: 1, b: 2 });
    expect(qc.getQueryData<RowsPage>(key)!.rows[0].updated_at).toBe("2026-01-01T00:00:01Z");
  });
});
