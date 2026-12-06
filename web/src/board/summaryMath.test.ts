import { describe, expect, it } from "vitest";
import { holdsNumbers, numericSummary } from "./summaryMath";

describe("summary row numbers", () => {
  it("add up plain numbers as before", () => {
    expect(numericSummary("sum", [1, 2, null, "x", 3])).toBe(6);
    expect(numericSummary("median", [5, 1, 3, 2])).toBe(2.5);
    expect(numericSummary("min", [])).toBeNull();
  });

  it("count each number a lookup lists, as charts do", () => {
    const values = [[50], [1500, 200], null, [], ["text"]];
    expect(holdsNumbers(values)).toBe(true);
    expect(numericSummary("sum", values)).toBe(1750);
    expect(numericSummary("avg", values)).toBeCloseTo(583.33, 2);
    expect(numericSummary("max", values)).toBe(1500);
    expect(holdsNumbers([["a"], [], null, "b"])).toBe(false);
  });
});
