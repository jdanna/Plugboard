/** formatFixedGrouped and formatG against Python's own output (test/number_format.json, made with CPython). */
import { describe, expect, it } from "vitest";
import cases from "./number_format.json";
import { formatFixedGrouped, formatG } from "../src/formula/values";

function fromHex(hex: string): number {
  const view = new DataView(new ArrayBuffer(8));
  for (let i = 0; i < 8; i++) view.setUint8(i, parseInt(hex.slice(i * 2, i * 2 + 2), 16));
  return view.getFloat64(0);
}

describe("number formatting matches Python", () => {
  for (const c of cases.cases) {
    const x = fromHex(c.bits);
    it(`${c.bits} (${x})`, () => {
      for (const [d, want] of Object.entries(c.fixed)) expect([d, formatFixedGrouped(x, Number(d))]).toEqual([d, want]);
      for (const [p, want] of Object.entries(c.g)) expect([p, formatG(x, Number(p))]).toEqual([p, want]);
    });
  }
});
