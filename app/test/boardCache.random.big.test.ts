/** Random writes on the board cache: a board of 1,100 items with the production limits (boardCacheWorld.ts `fuzz`). */
import { expect, it } from "vitest";
import { limits } from "../src/boardCache/index";
import { fuzz, saved } from "./boardCacheWorld";

it("gives the same rows on a board of 1,100 items with the production limits", async () => {
  Object.assign(limits, saved, { rebuildGapMs: 0 });
  const sources = await fuzz(9, 1100, 60);
  expect(sources.cache).toBeGreaterThan(20);
}, 300_000);
