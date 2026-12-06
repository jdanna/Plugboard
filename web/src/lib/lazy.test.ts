import { describe, expect, it } from "vitest";
import { isChunkError } from "./lazy";

describe("isChunkError", () => {
  it("knows each browser's failed dynamic import", () => {
    for (const m of [
      "Failed to fetch dynamically imported module: https://x/assets/Home-1.js", // Chrome
      "error loading dynamically imported module: https://x/assets/CombineWidget-CGX0lwWH.js", // Firefox
      "Importing a module script failed.", // Safari
      "Unable to preload CSS for /assets/BoardPage-2.css", // Vite
    ]) expect(isChunkError(new TypeError(m))).toBe(true);
    expect(isChunkError(new Error("Cannot read properties of undefined"))).toBe(false);
    expect(isChunkError(null)).toBe(false);
  });
});
