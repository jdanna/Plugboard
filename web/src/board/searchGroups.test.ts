import { describe, expect, it } from "vitest";
import { groupReorderBlocked, isSearching, noMatchText, searchedGroups } from "./searchGroups";

const groups = [{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }];
const counts: Record<string, number> = { a: 2, b: 0, c: 1, d: 0 };
const count = (id: string | null) => (id === null ? 0 : counts[id]);

describe("searchedGroups", () => {
  it("hides the groups without a matching item during a search", () => {
    expect(searchedGroups(groups, count, "invoice").map((g) => g.id)).toEqual(["a", "c"]);
  });

  it("keeps the board's order of the groups it shows", () => {
    const many = [{ id: "z" }, { id: "y" }, { id: "x" }];
    expect(searchedGroups(many, (id) => (id === "y" ? 0 : 1), "q").map((g) => g.id)).toEqual(["z", "x"]);
  });

  it("shows every group again, as the same list, when the search is cleared", () => {
    expect(searchedGroups(groups, count, "")).toBe(groups);
    expect(searchedGroups(groups, count, undefined)).toBe(groups);
    expect(searchedGroups(groups, count, null)).toBe(groups);
  });

  it("shows an empty group when no search is active", () => {
    const empty = [{ id: "only" }];
    expect(searchedGroups(empty, () => 0, "")).toEqual(empty);
  });

  it("treats a search of spaces only as no search (the server does not narrow the items for it)", () => {
    expect(searchedGroups(groups, count, "   ")).toBe(groups);
  });

  it("gives the same list when every group has a match", () => {
    expect(searchedGroups(groups, () => 1, "q")).toBe(groups);
  });

  it("hides every group when the search matches no item", () => {
    expect(searchedGroups(groups, () => 0, "nothing")).toEqual([]);
  });

  it("handles the one list of a table without groups (null)", () => {
    const list = [null];
    expect(searchedGroups(list, () => 3, "q")).toBe(list);
    expect(searchedGroups(list, () => 0, "q")).toEqual([]);
    expect(searchedGroups(list, () => 0, "")).toBe(list);
  });
});

describe("the search helpers", () => {
  it("tell a search apart from no search", () => {
    expect(isSearching("a")).toBe(true);
    expect(isSearching(" a ")).toBe(true);
    expect(isSearching("")).toBe(false);
    expect(isSearching("  ")).toBe(false);
    expect(isSearching(undefined)).toBe(false);
  });

  it("name the search text in the note for no match", () => {
    expect(noMatchText(" invoice 42 ")).toBe("No items match “invoice 42”.");
  });

  it("block group reordering only during a search", () => {
    expect(groupReorderBlocked("q")).toMatch(/Clear the search/);
    expect(groupReorderBlocked("")).toBeNull();
    expect(groupReorderBlocked(undefined)).toBeNull();
  });
});
