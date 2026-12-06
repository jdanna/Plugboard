import { describe, expect, it } from "vitest";
import { indentEdit } from "./indent";

/** `[` and `]` mark the selection, `|` a caret. */
function tab(marked: string, out = false, lists = true): string {
  const caret = marked.indexOf("|");
  const start = caret >= 0 ? caret : marked.indexOf("[");
  const end = caret >= 0 ? caret : marked.indexOf("]") - 1;
  const text = marked.replace(/[|[\]]/g, "");
  const e = indentEdit(text, start, end, out, lists);
  const r = e ? text.slice(0, e.from) + e.insert + text.slice(e.to) : text;
  const [s, n] = e ? [e.start, e.end] : [start, end];
  return s === n ? `${r.slice(0, s)}|${r.slice(s)}` : `${r.slice(0, s)}[${r.slice(s, n)}]${r.slice(n)}`;
}

describe("Tab in plain text", () => {
  it.each([
    ["a caret takes spaces", "fo|o", "fo  |o"],
    ["an empty text", "|", "  |"],
    ["a list item's caret moves its line", "x\n- fo|o\ny", "x\n  - fo|o\ny"],
    ["an ordered item too", "1. |", "  1. |"],
    ["a selection moves its lines", "x\na[b\n\nc]d", "x\n  a[b\n\n  c]d"],
    ["a line the selection only reaches the start of stays", "[ab\n]cd", "  [ab\n]cd"],
  ])("%s", (_, from, to) => expect(tab(from)).toBe(to));
  it("leaves lists alone in code", () => expect(tab("- fo|o", false, false)).toBe("- fo  |o"));
  it.each([
    ["a caret", "x\n    fo|o", "x\n  fo|o"],
    ["a caret inside the indent", "x\n |  foo", "x\n| foo"],
    ["a tab", "\tfo|o", "fo|o"],
    ["one space", " |", "|"],
    ["lines", "  a[b\nc\n   d]e", "a[b\nc\n d]e"],
    ["nothing to take", "fo|o", "fo|o"],
  ])("Shift+Tab: %s", (_, from, to) => expect(tab(from, true)).toBe(to));
});
