import { describe, expect, it } from "vitest";
import type { Board } from "../lib/types";
import { defaultMapping, groupCount, mappingProblems } from "./importMapping";

const cols = (...names: string[]) => names.map((name) => ({ name, type: name === "Due" ? "date" : "text" }));
const board = {
  kind: "board",
  fields: [
    { id: "p", name: "Name", type: "text", is_primary: true },
    { id: "s", name: "Status", type: "single_select", is_primary: false },
    { id: "f", name: "Files", type: "file", is_primary: false },
  ],
} as unknown as Board;
const importable = (t: string) => t !== "file";

describe("defaultMapping", () => {
  it("starts a new board from the file's columns", () => {
    expect(defaultMapping(cols("Task", "Due", "Group", "group"), null, importable)).toEqual([
      { target: "primary", name: "Task" }, { target: "new", name: "Due", type: "date" }, { target: "group" },
      { target: "new", name: "group", type: "text" },
    ]);
  });
  it("matches an existing board's columns by name", () => {
    expect(defaultMapping(cols("name", "STATUS", "Files", "Group", "Other", "Status"), board, importable)).toEqual([
      { target: "primary" }, { target: "field", field_id: "s" }, { target: "skip" }, { target: "group" }, { target: "skip" }, { target: "skip" },
    ]);
  });
});

describe("mappingProblems", () => {
  it("flags repeats, unnamed new columns and empty mappings", () => {
    expect(mappingProblems([{ target: "skip" }])).toEqual({ "": "Choose at least one column to import." });
    expect(mappingProblems([{ target: "primary" }, { target: "primary" }, { target: "new", name: " ", type: "text" }, { target: "field", field_id: "s" }]))
      .toEqual({ 1: "Another column already goes here.", 2: "Name the new column." });
  });

  it("flags a group column with more than 200 different values, and names the count", () => {
    const rows = Array.from({ length: 250 }, (_, i) => [`Item ${i}`, `Order ${i}`]);
    expect(mappingProblems([{ target: "primary" }, { target: "group" }], rows))
      .toEqual({ 1: "This column has 250 different values; a board works with up to 200 groups." });
    const few = Array.from({ length: 250 }, (_, i) => [`Item ${i}`, i % 2 ? " East" : "east "]);
    expect(groupCount(few, 1)).toBe(1);
    expect(mappingProblems([{ target: "primary" }, { target: "group" }], few)).toEqual({});
  });
});
