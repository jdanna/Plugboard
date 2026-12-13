// @vitest-environment happy-dom
/** Which rows a widget source asks for (audit finding PERF2-8): a summary or a chart asks for a tally of only the columns
 *  it reads, unless the board's whole list is in the cache already. A public page asks for the rows with only those
 *  columns. */
import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import type { Board } from "../lib/types";

vi.mock("../edition", () => ({ noteResponse: () => {} }));
const { sourceColumns, sourceRowsQuery, tallyPage } = await import("./sources");
const { setPublicLink } = await import("../lib/api");
const { COUNT, GROUP } = await import("./types");
type Widget = import("./types").Widget;
type Source = import("./types").Source;

const board = { id: "b", fields: [{ id: "f1" }, { id: "f2" }, { id: "f3" }], groups: [] } as unknown as Board;
const base = { id: "w", title: null, w: 4, h: 3 };
const summary = (s: Source) => ({ ...base, type: "summary", sources: [s] }) as Widget;
const chart = (s: Source) => ({ ...base, type: "chart", chart: "bar", sources: [s] }) as Widget;

describe("sourceColumns", () => {
  it("names a summary's columns and a chart's categories, measure, splits and group, never the item count", () => {
    const s: Source = { board_id: "b", fields: ["f2", COUNT, "f1", GROUP], x: GROUP, y: "f3", by: "f1" };
    expect(sourceColumns(summary(s), s)).toEqual(["f2", "f1"]);
    expect(sourceColumns(chart(s), s)).toEqual([GROUP, "f3", "f1"]);
    expect(sourceColumns({ ...base, type: "calendar", sources: [s] } as Widget, s)).toBeNull();
    expect(sourceColumns({ ...base, type: "gantt", sources: [s] } as Widget, s)).toBeNull();
  });
});

describe("sourceRowsQuery", () => {
  const s: Source = { board_id: "b", fields: ["f2"] };
  const tally = { total: 3, tallies: [[2, "g1", 5], [1, null, null]] };

  it("asks for a tally of only the widget's columns while the board's whole list is not in the cache", async () => {
    const qc = new QueryClient();
    const q = sourceRowsQuery(s, board, "", ["f2", GROUP], qc);
    expect(q.queryKey).toEqual(["tally", "b", { filters: [], fields: [GROUP, "f2"] }]);
    const post = vi.fn(async (_url: string, _init: { body: string }) => new Response(JSON.stringify(tally)));
    vi.stubGlobal("fetch", post);
    const got = await qc.fetchQuery(q);
    expect(post.mock.calls[0][0]).toBe("/api/v1/boards/b/rows/tally");
    expect(JSON.parse(post.mock.calls[0][1].body).fields).toEqual([GROUP, "f2"]);
    vi.unstubAllGlobals();
    // The answer is the tally; the widget gets it as rows (`select`).
    const page = (q as unknown as { select: (t: unknown) => { rows: { group_id: string | null; values: Record<string, unknown> }[] } }).select(got);
    expect(page.rows.map((r) => [r.group_id, r.values.f2 ?? null])).toEqual([["g1", 5], ["g1", 5], [null, null]]);
  });

  it("asks a summary with only the item count for a tally of the group", () => {
    expect(sourceRowsQuery(s, board, "", [], new QueryClient()).queryKey).toEqual(["tally", "b", { filters: [], fields: [GROUP] }]);
  });

  it("shares the board's whole list when the cache holds it", () => {
    const qc = new QueryClient();
    qc.setQueryData(["rows", "b", { filters: [] }], { rows: [], total: 0, limit: 0, offset: 0 });
    expect(sourceRowsQuery(s, board, "", ["f2"], qc).queryKey).toEqual(["rows", "b", { filters: [] }]);
  });

  it("asks for every column without a column list", () => {
    expect(sourceRowsQuery(s, board, "", null, new QueryClient()).queryKey).toEqual(["rows", "b", { filters: [] }]);
  });

  it("keeps a source's own filters and search, with only its columns", () => {
    const f: Source = { ...s, filters: [{ field_id: "f1", op: "eq", value: 1 }] as Source["filters"] };
    const qc = new QueryClient();
    qc.setQueryData(["rows", "b", { filters: [] }], { rows: [], total: 0, limit: 0, offset: 0 });
    const q = sourceRowsQuery(f, board, "acme", ["f2"], qc);
    expect(q.queryKey[0]).toBe("tally");
    const key = q.queryKey[2] as Record<string, unknown>;
    expect(key.q).toBe("acme");
    expect(key.filters).toHaveLength(1);
    expect(key.fields).toEqual(["f2"]);
  });

  it("asks a public page for the rows with only the widget's columns", () => {
    setPublicLink({ token: "t", access: null });
    try {
      expect(sourceRowsQuery(s, board, "", ["f2", "f1"], new QueryClient()).queryKey).toEqual(["rows", "b", { filters: [], fields: ["f1", "f2"] }]);
    } finally {
      setPublicLink(null);
    }
  });
});

describe("tallyPage", () => {
  it("gives one stand-in row for each item, and the same page for the same answer", () => {
    const t = { total: 4, tallies: [[3, "a", "g"], [1, null, null]] };
    const page = tallyPage(t, ["f1", GROUP]);
    expect(page.total).toBe(4);
    expect(page.rows).toHaveLength(4);
    expect(page.rows[0]).toBe(page.rows[2]);
    expect(page.rows[0]).toMatchObject({ group_id: "g", values: { f1: "a" } });
    expect(page.rows[3]).toMatchObject({ group_id: null, values: {} });
    expect(tallyPage(t, ["f1", GROUP])).toBe(page);
  });
});
