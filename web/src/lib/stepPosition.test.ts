import { describe, expect, it } from "vitest";
import { stepPosition } from "./util";

describe("stepPosition", () => {
  const p = [1, 2, 3, 4];
  it("moves an entry past the neighbor above or below", () => {
    expect(stepPosition(p, 2, -1)).toBe(1.5); // 3 goes between 1 and 2
    expect(stepPosition(p, 1, 1)).toBe(3.5); // 2 goes between 3 and 4
    expect(stepPosition(p, 1, -1)).toBe(0); // 2 goes before 1
    expect(stepPosition(p, 2, 1)).toBe(5); // 3 goes after 4
  });
  it("gives null at an end", () => {
    expect(stepPosition(p, 0, -1)).toBeNull();
    expect(stepPosition(p, 3, 1)).toBeNull();
    expect(stepPosition(p, -1, 1)).toBeNull();
  });
});
