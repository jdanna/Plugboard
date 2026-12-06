import { describe, expect, it } from "vitest";
import cases from "../../../shared-cases/filter_clauses.json";
import type { Board, Filter } from "../lib/types";
import { registerFieldTypes } from "../fields/types";
import type { Meta } from "../lib/types";
import { activeFilters, GROUP, onlyTyped, visibleGroups } from "./Toolbar";

/** activeFilters' flat list back into clauses of field ids ("or" opens one). */
const clausesOf = (filters: Filter[]) =>
  filters.reduce<string[][]>((out, f, i) => (i === 0 || f.join === "or" ? [...out, [f.field_id]] : (out[out.length - 1].push(f.field_id), out)), []);

describe("activeFilters mirrors the backend's active_clauses", () => {
  for (const c of cases.cases) it(c.name, () => expect(clausesOf(activeFilters(c.filters as Filter[]))).toEqual(c.clauses));
});

describe("visibleGroups", () => {
  const board = { groups: [{ id: "g1" }, { id: "g2" }, { id: "g3" }] } as Board;
  const group = (op: string, value: string, join?: "and" | "or"): Filter => ({ field_id: GROUP, op, value, join });

  it("is null without group filters", () => expect(visibleGroups(board, [{ field_id: "x", op: "eq", value: 1 }])).toBeNull());
  it("keeps the matching group", () => expect(visibleGroups(board, [group("eq", "g2")])).toEqual(["g2"]));
  it("excludes with is not", () => expect(visibleGroups(board, [group("neq", "g2")])).toEqual(["g1", "g3"]));
  it("unions or clauses", () => expect(visibleGroups(board, [group("eq", "g1"), group("eq", "g3", "or")])).toEqual(["g1", "g3"]));
  it("is null when one clause doesn't restrict groups", () =>
    expect(visibleGroups(board, [group("eq", "g1"), { field_id: "x", op: "eq", value: 1, join: "or" }])).toBeNull());
});

describe("onlyTyped (which filter changes wait for typing to pause)", () => {
  registerFieldTypes({ field_types: [
    { key: "text", filter_input: "text", has_value: true }, { key: "status", filter_input: "options", has_value: true },
    { key: "date", filter_input: "date", has_value: true },
  ] } as unknown as Meta);
  const board = { id: "b", groups: [], fields: [{ id: "t", type: "text", config: {} }, { id: "s", type: "status", config: {} },
    { id: "d", type: "date", config: {} }] } as unknown as Board;
  const f = (field_id: string, value: unknown, op = "contains"): Filter => ({ field_id, op, value, join: "and" } as Filter);
  it("waits for text typed into a value box", () => expect(onlyTyped(board, [f("t", "ab")], [f("t", "abc")])).toBe(true));
  it("applies at once anything else", () => {
    expect(onlyTyped(board, [f("s", "o1", "eq")], [f("s", "o2", "eq")])).toBe(false);  // an option picked
    expect(onlyTyped(board, [f("d", "2026-01-01", "eq")], [f("d", "2026-01-02", "eq")])).toBe(false);  // a day
    expect(onlyTyped(board, [f("t", "ab")], [f("t", "ab", "eq")])).toBe(false);  // an operator
    expect(onlyTyped(board, [], [f("t", "a")])).toBe(false);  // a filter that just became complete
    expect(onlyTyped(board, [f("t", "ab")], [f("t", "ab"), f("t", "c")])).toBe(false);
    expect(onlyTyped(undefined, [f("t", "ab")], [f("t", "abc")])).toBe(false);
  });
});
