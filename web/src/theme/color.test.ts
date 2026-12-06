import { describe, expect, it } from "vitest";
import { clampPastel, contrast, fromOklch, hexToRgb, mix, rgbToHex, toOklch } from "./color";
import { schemeVars } from "./engine";
import { PRESETS } from "./schemes";

describe("color", () => {
  it("round-trips hex", () => {
    expect(hexToRgb("#1a2B3c")).toEqual([26, 43, 60]);
    expect(rgbToHex([26, 43, 60])).toBe("#1a2b3c");
    expect(rgbToHex([-4, 300, 127.6])).toBe("#00ff80");
  });
  it("mixes in sRGB", () => expect(mix("#000000", "#ffffff", 50)).toBe("#808080"));
  it("measures WCAG contrast", () => {
    expect(contrast("#000000", "#ffffff")).toBeCloseTo(21, 5);
    expect(contrast("#777777", "#777777")).toBe(1);
  });
  it("round-trips OKLCH within a step", () => {
    for (const hex of ["#000000", "#ffffff", "#ff0000", "#3a7bd5", "#9b59b6", "#f1c40f"]) {
      const back = hexToRgb(fromOklch(toOklch(hex)));
      hexToRgb(hex).forEach((v, i) => expect(Math.abs(back[i] - v)).toBeLessThanOrEqual(1));
    }
  });
  it("keeps pastels in band", () => {
    const [L, C] = toOklch(clampPastel("#ff0000", "dark"));
    expect(L).toBeGreaterThan(0.66);
    expect(L).toBeLessThan(0.79);
    expect(C).toBeLessThanOrEqual(0.111);
  });
});

describe("presets", () => {
  for (const s of PRESETS) {
    it(`${s.name} defines every token`, () => {
      for (const [k, v] of Object.entries(schemeVars(s))) expect(v, k).toMatch(/^(?!.*(undefined|NaN)).+$/);
    });
  }
});
