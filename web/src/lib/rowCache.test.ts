import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { headPage, insertRow, isWholeList, patchRowCaches, pickRows, refetchAfter, refetchOrderedLists, removeRow, rowsQuery } from "./hooks";
import type { Board, Row, RowsPage } from "./types";

const row = (id: string, extra: Partial<Row> = {}): Row => ({
  id, number: 1, board_id: "b", group_id: "g", parent_row_id: null, position: 1, title: id, created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z", created_by: null, updated_by: null, values: {}, subitem_count: 0, ...extra,
});
const page = (...rows: Row[]): RowsPage => ({ rows, total: rows.length, limit: 5000, offset: 0 });

function setup() {
  const qc = new QueryClient();
  qc.setQueryData(["rows", "b", {}], page(row("a")));
  qc.setQueryData(["rows", "b", { filters: [], sort: [] }], page(row("a")));
  qc.setQueryData(["rows", "b", { q: "x" }], page(row("a")));
  qc.setQueryData(["rows", "b", { limit: 5 }], page(row("a")));
  qc.setQueryData(["rows", "other", {}], page(row("z", { board_id: "other" })));
  return qc;
}
const ids = (qc: QueryClient, key: unknown[]) => qc.getQueryData<RowsPage>(key)!.rows.map((r) => r.id);

describe("row cache splicing", () => {
  it("tells whole-board lists from searched, filtered, sorted and limited ones", () => {
    expect(isWholeList(["rows", "b"])).toBe(true);
    expect(isWholeList(["rows", "b", { filters: [], sort: [] }])).toBe(true);
    expect(isWholeList(["rows", "b", { q: "x" }])).toBe(false);
    expect(isWholeList(["rows", "b", { filters: [{ field_id: "f", op: "is", value: 1 }] }])).toBe(false);
    expect(isWholeList(["rows", "b", { sort: [{ field_id: "f", dir: "asc" }] }])).toBe(false);
    expect(isWholeList(["rows", "b", { limit: 5 }])).toBe(false);
  });

  it("adds a new row to the board's whole lists once, with the total", () => {
    const qc = setup();
    const r = row("n", { url: "/rows/n", deleted: false, fields: { Name: "n" } });
    insertRow(qc, r);
    insertRow(qc, r);
    expect(ids(qc, ["rows", "b", {}])).toEqual(["a", "n"]);
    expect(qc.getQueryData<RowsPage>(["rows", "b", {}])!.total).toBe(2);
    expect(ids(qc, ["rows", "b", { filters: [], sort: [] }])).toEqual(["a", "n"]);
    expect(ids(qc, ["rows", "b", { q: "x" }])).toEqual(["a"]);
    expect(ids(qc, ["rows", "b", { limit: 5 }])).toEqual(["a"]);
    expect(ids(qc, ["rows", "other", {}])).toEqual(["z"]);
    const added = qc.getQueryData<RowsPage>(["rows", "b", {}])!.rows[1];
    expect("url" in added || "fields" in added || "deleted" in added).toBe(false);
  });

  it("adds a subitem to its parent's list and sets the parent's count", () => {
    const qc = setup();
    qc.setQueryData(["rows", "b", {}], page(row("p", { subitem_count: 1 })));
    qc.setQueryData(["subitems", "p"], { ...page(row("s1", { board_id: "sub", parent_row_id: "p" })), board: { id: "sub" } as Board });
    insertRow(qc, row("s2", { board_id: "sub", parent_row_id: "p" }));
    expect(ids(qc, ["subitems", "p"])).toEqual(["s1", "s2"]);
    expect(qc.getQueryData<RowsPage>(["rows", "b", {}])!.rows[0].subitem_count).toBe(2);
  });

  it("refetches a parent's list that has no subitems board yet", () => {
    const qc = setup();
    qc.setQueryData(["subitems", "p"], { ...page(), board: null });
    insertRow(qc, row("s1", { board_id: "sub", parent_row_id: "p" }));
    expect(qc.getQueryState(["subitems", "p"])!.isInvalidated).toBe(true);
  });

  it("removes a deleted row everywhere and refetches the lists that aren't whole", () => {
    const qc = setup();
    removeRow(qc, "a");
    for (const key of [["rows", "b", {}], ["rows", "b", { q: "x" }], ["rows", "b", { limit: 5 }]]) expect(ids(qc, key)).toEqual([]);
    expect(qc.getQueryData<RowsPage>(["rows", "b", {}])!.total).toBe(0);
    expect(qc.getQueryState(["rows", "b", {}])!.isInvalidated).toBe(false);
    expect(qc.getQueryState(["rows", "b", { limit: 5 }])!.isInvalidated).toBe(true);
  });

  it("patches many rows in one pass, keeping the others as they were", () => {
    const qc = new QueryClient();
    const keep = row("c");
    qc.setQueryData(["rows", "b", {}], page(row("a"), row("b"), keep));
    qc.setQueryData(["row", "a"], row("a"));
    patchRowCaches(qc, ["a", "b"], (r) => ({ ...r, title: "x" }));
    const rows = qc.getQueryData<RowsPage>(["rows", "b", {}])!.rows;
    expect(rows.map((r) => r.title)).toEqual(["x", "x", "c"]);
    expect(rows[2]).toBe(keep);
    expect(qc.getQueryData<Row>(["row", "a"])!.title).toBe("x");
  });

  it("patches only the lists holding the row, leaving the others untouched (not even marked updated)", () => {
    const qc = setup();
    const cache = qc.getQueryCache();
    const stamp = (key: unknown[]) => cache.find({ queryKey: key, exact: true })!.state.dataUpdatedAt;
    const other = ["rows", "other", {}], before = stamp(other);
    const untouched = qc.getQueryData(other);
    let updates = 0;
    const stop = cache.subscribe((e) => { if (e.type === "updated" && e.action.type === "success") updates++; });
    patchRowCaches(qc, "a", (r) => ({ ...r, title: "A" }));
    stop();
    expect(updates).toBe(4);  // the four lists of board b holding "a"
    expect(qc.getQueryData(other)).toBe(untouched);
    expect(stamp(other)).toBe(before);
    expect(qc.getQueryData<RowsPage>(["rows", "b", { q: "x" }])!.rows[0].title).toBe("A");
    expect(qc.getQueryData(["row", "a"])).toBeUndefined();  // no single-row entry made where none was cached
  });
});

describe("row query keys", () => {
  const key = (q: Parameters<typeof rowsQuery>[1]) => JSON.stringify(rowsQuery("b", q).queryKey);
  it("ask for the same rows under one key, however they're written", () => {
    expect(key({ filters: [], sort: [] })).toBe(key({}));
    expect(key({ filters: [], sort: undefined, q: "" })).toBe(key({ filters: [] }));
    expect(key({ sort: [{ field_id: "f", dir: "asc" }] })).not.toBe(key({}));
    expect(key({ limit: 0 })).not.toBe(key({}));
    expect(key({ q: "x" })).not.toBe(key({}));
  });
});

describe("board rows from an order", () => {
  it("shows the whole list's rows in the order's order, leaving out rows it doesn't hold yet", () => {
    const whole = page(row("a"), row("b"), row("c"));
    const shown = pickRows(whole, { ids: ["c", "new", "a"], total: 3 });
    expect(shown.rows.map((r) => r.id)).toEqual(["c", "a"]);
    expect(shown.rows[0]).toBe(whole.rows[2]);
    expect(shown.total).toBe(3);
  });

  it("refetches a board's orders with its ordered lists, and leaves its whole lists alone", () => {
    const qc = setup();
    qc.setQueryData(["order", "b", { sort: [{ field_id: "f", dir: "asc" }] }], { ids: ["a"], total: 1 });
    qc.setQueryData(["order", "other", { q: "x" }], { ids: [], total: 0 });
    qc.setQueryData(["tally", "b", { filters: [], fields: ["f"] }], { total: 1, tallies: [[1, null]] });
    qc.setQueryData(["tally", "other", { filters: [], fields: ["f"] }], { total: 0, tallies: [] });
    refetchOrderedLists(qc, "b");
    const stale = (key: unknown[]) => qc.getQueryCache().find({ queryKey: key, exact: true })!.state.isInvalidated;
    expect(stale(["order", "b", { sort: [{ field_id: "f", dir: "asc" }] }])).toBe(true);
    expect(stale(["rows", "b", { q: "x" }])).toBe(true);
    expect(stale(["rows", "b", {}])).toBe(false);
    expect(stale(["order", "other", { q: "x" }])).toBe(false);
    // A tally counts every row's values: any change can change it.
    expect(stale(["tally", "b", { filters: [], fields: ["f"] }])).toBe(true);
    expect(stale(["tally", "other", { filters: [], fields: ["f"] }])).toBe(false);
  });

  it("fetches a whole list once more after the fetch under way, however often it's asked to", async () => {
    const qc = new QueryClient();
    const gates: (() => void)[] = [];
    let calls = 0;
    const observer = new QueryObserver(qc, {
      queryKey: ["rows", "w", {}],
      queryFn: () => { calls++; return new Promise<RowsPage>((done) => gates.push(() => done(page()))); },
    });
    const unsubscribe = observer.subscribe(() => {});
    const settle = () => new Promise((r) => setTimeout(r, 0));
    await settle();
    expect(calls).toBe(1);
    for (let i = 0; i < 5; i++) refetchAfter(qc, ["rows", "w"]);
    expect(calls).toBe(1); // the fetch under way isn't dropped for another
    gates.shift()!();
    await settle();
    expect(calls).toBe(2); // one more, for all five
    gates.shift()!();
    await settle();
    expect(calls).toBe(2);
    refetchAfter(qc, ["rows", "w"]); // nothing under way: fetches at once
    await settle();
    expect(calls).toBe(3);
    unsubscribe();
  });
});

describe("first items of a board", () => {
  const groups = ["g1", "g2", "g3", "g4"].map((id, i) => ({ id, name: id, color: "teal", position: i }));
  const head = (rows: Row[], total: number): RowsPage => ({ rows, total, limit: 200, offset: 0 });

  it("keeps the groups the items hold whole, empty ones before the last group they reach too", () => {
    const shown = headPage(head([row("a", { group_id: "g1" }), row("b", { group_id: "g1" }), row("c", { group_id: "g3" })], 10), groups)!;
    expect(shown.groups.map((g) => g.id)).toEqual(["g1", "g2"]);
    expect(shown.rows.map((r) => r.id)).toEqual(["a", "b"]);
  });

  it("shows nothing from part of the first group, and everything from the whole board", () => {
    expect(headPage(head([row("a", { group_id: "g1" })], 10), groups)).toBeNull();
    const all = headPage(head([row("a", { group_id: "g1" }), row("c", { group_id: "g3" })], 2), groups)!;
    expect(all.groups).toBe(groups);
    expect(all.rows.map((r) => r.id)).toEqual(["a", "c"]);
  });
});
