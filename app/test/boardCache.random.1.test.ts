/** Random writes on the board cache, seed 1 (boardCacheWorld.ts `fuzz`). One seed per file: the seeds run at the
 *  same time. */
import { expect, it } from "vitest";
import { fuzz } from "./boardCacheWorld";

it("gives rowsPayload's rows after each of 500 random writes (seed 1)", async () => {
  const sources = await fuzz(1, 90, 500);
  // The copy is really used, most of the time.
  expect(sources.cache).toBeGreaterThan(200);
}, 120_000);
