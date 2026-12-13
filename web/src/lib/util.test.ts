import { describe, expect, it } from "vitest";
import { between, crowded, latestRun, MOD_KEY, modShortcut, spread, webHref } from "./util";

describe("between", () => {
  it("starts at 1", () => expect(between(undefined, undefined)).toBe(1));
  it("goes before the first and after the last", () => {
    expect(between(undefined, 5)).toBe(4);
    expect(between(5, undefined)).toBe(6);
  });
  it("halves the gap", () => expect(between(1, 2)).toBe(1.5));
  it("runs out of room eventually, which crowded reports", () => {
    let hi = 2, p = 0, n = 0;
    while (!crowded((p = between(1, hi)), 1, hi)) (hi = p), n++;
    expect(n).toBeGreaterThan(20);
    expect(crowded(1, 1, 1)).toBe(true);
  });
});

describe("spread", () => {
  it("is between for one", () => expect(spread(1, 2, 1)).toEqual([1.5]));
  it("spaces several evenly between neighbors", () => expect(spread(1, 5, 3)).toEqual([2, 3, 4]));
  it("goes before the first, after the last, or starts at 1", () => {
    expect(spread(undefined, 5, 3)).toEqual([2, 3, 4]);
    expect(spread(5, undefined, 2)).toEqual([6, 7]);
    expect(spread(undefined, undefined, 3)).toEqual([1, 2, 3]);
  });
});

describe("webHref", () => {
  it("keeps web addresses", () => {
    expect(webHref("https://example.com/a")).toBe("https://example.com/a");
    expect(webHref(" HTTP://example.com ")).toBe("HTTP://example.com");
  });
  it("drops scripts, data, files and anything else", () => {
    expect(webHref("javascript:alert(1)")).toBeUndefined();
    expect(webHref("java\tscript:alert(1)")).toBeUndefined();
    expect(webHref(" data:text/html,x")).toBeUndefined();
    expect(webHref("file:///etc/passwd")).toBeUndefined();
    expect(webHref("//evil.example")).toBeUndefined();
    expect(webHref(null)).toBeUndefined();
    expect(webHref(42)).toBeUndefined();
  });
});

describe("latestRun", () => {
  it("lets only the run that started last set its answer (a large file read after a small one)", async () => {
    const runs = latestRun();
    let shown = "";
    const read = async (name: string, ms: number) => {
      const t = runs.start();
      await new Promise((r) => setTimeout(r, ms));
      if (runs.current(t)) shown = name;
    };
    await Promise.all([read("clients.xlsx", 20), read("orders.csv", 1)]);
    expect(shown).toBe("orders.csv");
  });
});

describe("modShortcut", () => {
  it("names the shortcut as this device does", () => {
    expect(modShortcut("K")).toBe(MOD_KEY === "⌘" ? "⌘K" : "Ctrl+K");
    if (MOD_KEY === "Ctrl") expect(modShortcut("S")).not.toContain("⌘");
  });
});
