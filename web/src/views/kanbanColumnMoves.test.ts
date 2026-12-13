// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";

vi.mock("../edition", () => ({ noteResponse: () => {} }));
const { stepColumn } = await import("./Kanban");

describe("a Kanban column's Move left and Move right", () => {
  const cols = ["todo", "doing", "done"];
  it("move the column past its neighbor", () => {
    expect(stepColumn(cols, "doing", -1)).toEqual(["doing", "todo", "done"]);
    expect(stepColumn(cols, "doing", 1)).toEqual(["todo", "done", "doing"]);
  });
  it("give null at an end or for a missing column", () => {
    expect(stepColumn(cols, "todo", -1)).toBeNull();
    expect(stepColumn(cols, "done", 1)).toBeNull();
    expect(stepColumn(cols, "x", 1)).toBeNull();
  });
});
