import { describe, expect, it } from "vitest";
import { TIP_LINES, tipLines } from "./views";

describe("a long text's tooltip", () => {
  it("shows the first lines, then a mark that there are more", () => {
    const lines = Array.from({ length: 9 }, (_, i) => `line ${i + 1}`);
    const tip = tipLines(lines);
    expect(tip.text.split("\n")).toEqual([...lines.slice(0, TIP_LINES), "…"]);
    expect(tip.more).toBe(true);
  });
  it("shows all of a short text without the mark", () => {
    expect(tipLines(["a", "b"])).toEqual({ text: "a\nb", more: true });
  });
  it("of one line says no more than the cell", () => {
    expect(tipLines(["only"])).toEqual({ text: "only", more: false });
  });
});
