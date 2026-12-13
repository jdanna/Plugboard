import { describe, expect, it } from "vitest";
import { isStructured, pairsOf, pairsValue, pairText, repeatedKeys, samePairs, type Pair } from "./pairs";

describe("the lines of a key and value list", () => {
  it("keep two lines while a new header's name passes through an existing one", () => {
    let pairs = pairsOf({ "X-Api": "abc" });
    pairs = [...pairs, ["", ""]];               // + Header
    pairs = pairs.map((p, i) => (i === 1 ? ["X-Api", p[1]] : p)) as Pair[];  // typed so far
    expect(pairs).toEqual([["X-Api", "abc"], ["X-Api", ""]]);
    expect(repeatedKeys(pairs)).toEqual(new Set([1]));
    pairs = pairs.map((p, i) => (i === 1 ? ["X-Api-Key", p[1]] : p)) as Pair[];
    expect(pairsValue(pairs)).toEqual({ "X-Api": "abc", "X-Api-Key": "" });
    expect(repeatedKeys(pairs).size).toBe(0);
  });

  it("add two new lines for two presses of + Header, and store neither until named", () => {
    const pairs: Pair[] = [["", ""], ["", ""]];
    expect(pairs.length).toBe(2);
    expect(pairsValue(pairs)).toEqual({});
    expect(repeatedKeys(pairs).size).toBe(0);
  });

  it("store the last line of a repeated key", () => {
    expect(pairsValue([["s", "1"], ["o", "2"], ["s", "3"]])).toEqual({ s: "3", o: "2" });
  });

  it("know when the step changed elsewhere", () => {
    expect(samePairs([["a", "1"], ["", ""]], { a: "1" })).toBe(true);
    expect(samePairs([["a", "1"]], { a: "2" })).toBe(false);
    expect(samePairs([], undefined)).toBe(true);
  });

  it("keep values that are not text as they are", () => {
    const value = { done: true, count: 3, people: { ids: ["u1"] }, none: null };
    const pairs = pairsOf(value);
    expect(pairsValue(pairs)).toEqual(value);
    expect(pairs.map(([, v]) => pairText(v))).toEqual(["true", "3", '{"ids":["u1"]}', ""]);
    expect(pairs.map(([, v]) => isStructured(v))).toEqual([false, false, true, false]);
    expect(samePairs(pairs, value)).toBe(true);
    expect(pairsOf(["a"])).toEqual([]);
  });
});
