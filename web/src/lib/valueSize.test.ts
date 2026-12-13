import { describe, expect, it } from "vitest";
import { ITEM_MAX_BYTES, itemTooLarge, NOTEBOOK_MAX_CHARS, notebookTooLarge, utf8Bytes } from "./valueSize";

describe("size limits", () => {
  it("counts bytes as UTF-8", () => {
    expect(utf8Bytes("abc")).toBe(3);
    expect(utf8Bytes("é")).toBe(2);
    expect(utf8Bytes("😀")).toBe(4);
  });
  it("warns about an item whose values pass the limit", () => {
    expect(itemTooLarge({ a: "x".repeat(1000) })).toBeNull();
    expect(itemTooLarge(undefined)).toBeNull();
    expect(itemTooLarge({ a: "x".repeat(ITEM_MAX_BYTES) })).toBe(
      "This item would hold 1.1 MB and an item holds at most 1.0 MB. Put large text in a notebook or a file.");
    // Multi-byte text counts by its bytes, not its characters.
    expect(itemTooLarge({ a: "é".repeat(600_000) })).not.toBeNull();
    expect(itemTooLarge({ a: "e".repeat(600_000) })).toBeNull();
  });
  it("warns about a notebook that passes the limit, counted as the server counts", () => {
    expect(notebookTooLarge("# Notes")).toBeNull();
    expect(notebookTooLarge("x".repeat(NOTEBOOK_MAX_CHARS))).toBeNull();
    expect(notebookTooLarge("x\r\n".repeat(NOTEBOOK_MAX_CHARS / 2))).toBeNull();
    expect(notebookTooLarge("x".repeat(NOTEBOOK_MAX_CHARS + 1))).toBe(
      "This notebook holds 500,001 characters and a notebook holds at most 500,000. Split it into more notebooks.");
  });
});
