import { describe, expect, it } from "vitest";
import { COLORS } from "../lib/util";
import { addOption } from "./optionDraft";

describe("a typed option", () => {
  it("is added with the next color, trimmed", () => {
    const start = [{ id: "a", label: "Open", color: COLORS[0] }];
    expect(addOption(start, "  Urgent ")).toEqual([...start, { label: "Urgent", color: COLORS[1 % COLORS.length] }]);
  });
  it("adds nothing when only spaces were typed", () => {
    const start = [{ label: "Open", color: COLORS[0] }];
    expect(addOption(start, "   ")).toBe(start);
  });
});
