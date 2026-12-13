// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";

vi.mock("../edition", () => ({ noteResponse: () => {} }));
const { movedIds } = await import("./HeaderRow");

describe("Move left and Move right of a column", () => {
  it("put the column before its left neighbor or after its right one", () => {
    expect(movedIds(["a", "b", "c", "d"], "c", "b")).toEqual(["a", "c", "b", "d"]);
    expect(movedIds(["a", "b", "c", "d"], "b", "c")).toEqual(["a", "c", "b", "d"]);
  });
  it("keep hidden columns where they are", () => {
    // "h" is hidden between the shown "b" and "c".
    expect(movedIds(["a", "b", "h", "c"], "c", "b")).toEqual(["a", "c", "b", "h"]);
    expect(movedIds(["a", "b", "h", "c"], "b", "c")).toEqual(["a", "h", "c", "b"]);
  });
  it("change nothing for a missing column", () => {
    expect(movedIds(["a"], "a", "x")).toBeNull();
  });
});
