// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";

vi.mock("../edition", () => ({ noteResponse: () => {}, editionSections: { first: [], last: [] } }));
const { paletteStatus } = await import("./SearchPalette");

describe("paletteStatus", () => {
  it("says Searching while the text waits for its search", () => {
    expect(paletteStatus("abc", "ab", { isFetching: false, error: null })).toBe("Searching…");
    expect(paletteStatus("abc", "abc", { isFetching: true, error: null })).toBe("Searching…");
  });
  it("names a failed search", () => {
    expect(paletteStatus("abc", "abc", { isFetching: false, error: new Error("offline") })).toBe("The search failed: offline");
  });
  it("says No matches only after an answer", () => {
    expect(paletteStatus("abc", "abc", { isFetching: false, error: null })).toBe("No matches");
  });
});
