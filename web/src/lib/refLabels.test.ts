import { describe, expect, it } from "vitest";
import { addLabel, decodeRefs, encodeRefs } from "./refLabels";
import type { NotebookRefs } from "./types";

const A = "0b6f3d1e-6a0f-4c47-9f7e-2d3c4b5a6978", B = "7c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f";
const row = (title: string) => ({ title, number: 1, board_id: B, board_name: "B", board_color: null, subitem: false });
const refs: NotebookRefs = {
  rows: { [A]: row("Fix (it) $1"), [B]: row("Sam") }, boards: { [B]: { name: "Plan", color: null } }, notebooks: {}, panes: {}, files: {},
  users: { u_1: { name: "Sam" }, "u-2": { name: "Sam Lee" }, odd: { name: "{{x}}" } },
};

describe("references as labels", () => {
  it.each([
    ["people", "ask {{user:u_1}} and {{user:u-2}}, ok", "ask @Sam and @Sam Lee, ok"],
    ["items and pages", `{{row:${A}}} on {{board:${B}}}`, "@Fix (it) $1 on @Plan"],
    ["the same one twice", "{{user:u_1}} {{user:u_1}}", "@Sam @Sam"],
    ["two of one name", `{{user:u_1}} {{row:${B}}}`, "@Sam @Sam (2)"],
    ["a name the text already holds", "@Sam is not {{user:u_1}}", "@Sam is not @Sam (2)"],
    ["what isn't known", `{{user:gone}} {{pane:${A}}} {{file:${A}}} {{user:odd}}`, `{{user:gone}} {{pane:${A}}} {{file:${A}}} {{user:odd}}`],
    ["a name running into the next word", "{{user:u_1}}s {{user:u_1}} Lee {{user:u-2}}", "{{user:u_1}}s {{user:u_1}} Lee {{user:u-2}}"],
    ["one stuck to a word", "a{{user:u_1}}", "a{{user:u_1}}"],
    ["everything else", "a < b, <div>x</div>\\n snake_case C:\\\\x\n\n\n    code  ", "a < b, <div>x</div>\\n snake_case C:\\\\x\n\n\n    code  "],
  ])("shows %s, and gives it back", (_, md, shown) => {
    const d = decodeRefs(md, refs);
    expect(d.text).toBe(shown);
    expect(encodeRefs(d.text, d.labels)).toBe(md);
  });
  it("labels what's picked", () => {
    const labels = new Map();
    expect(addLabel(labels, "{{user:u_1}}", "Sam", "hi ")).toBe("@Sam");
    expect(addLabel(labels, "{{user:u_1}}", "Sam", "hi @Sam ")).toBe("@Sam");
    expect(addLabel(labels, `{{row:${B}}}`, "Sam", "hi @Sam ")).toBe("@Sam (2)");
    expect(encodeRefs("hi @Sam, @Sam (2) and @Samuel, me@Sam.com", labels)).toBe(`hi {{user:u_1}}, {{row:${B}}} and @Samuel, me@Sam.com`);
  });
});
