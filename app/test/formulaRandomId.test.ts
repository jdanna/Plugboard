/** RANDOMID: a Formula column draws from a seeded source, so an item keeps its code on each recompute. An automation
 *  (no seed) draws from crypto.getRandomValues without bias. */
import { describe, expect, it } from "vitest";
import { Evaluator, evaluate } from "../src/formula/evaluator";
import { parse } from "../src/formula/parser";

const seeded = (src: string, seed: string) => new Evaluator(() => null, seed).eval(parse(src));

describe("RANDOMID", () => {
  it("gives the same code for the same seed as before (stored Formula column values do not change)", () => {
    expect(seeded("RANDOMID(12)", "item-1")).toBe("086896477221");
    expect(seeded('RANDOMID(16, "letters")', "item-1")).toBe("cZQ06MzWWpnkJaGr");
    expect(seeded('RANDOMID(8) & RANDOMID(8, "letters")', "item-2")).toBe("91232492CzTfTlm6");
  });

  it("gives codes of the right length and characters without a seed", () => {
    for (let i = 0; i < 200; i++) {
      expect(evaluate("RANDOMID(64)", () => null)).toMatch(/^[0-9]{64}$/);
      expect(evaluate('RANDOMID(64, "letters")', () => null)).toMatch(/^[A-Za-z0-9]{64}$/);
    }
  });

  it("uses every character without a seed", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 100; i++) for (const c of String(evaluate('RANDOMID(64, "letters")', () => null))) seen.add(c);
    expect(seen.size).toBe(62);
  });
});
