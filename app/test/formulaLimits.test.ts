/** Limits that keep one formula from filling the memory or blocking the thread of a Durable Object: the budget of an
 *  evaluation, the length and depth of a formula, and the guard for REGEXMATCH patterns (src/formula/regex.ts). */
import { describe, expect, it } from "vitest";
import { Evaluator, MAX_TOTAL_TEXT, evaluate } from "../src/formula/evaluator";
import { MAX_FORMULA_LENGTH, MAX_NESTING, MAX_TREE_DEPTH, type Node, calledFunctions, parse, referencedTokens } from "../src/formula/parser";
import { MAX_OPEN, MAX_REGEX_WORK, safeRegExp } from "../src/formula/regex";
import { Day, FormulaError } from "../src/formula/values";

const run = (src: string, tokens: Record<string, unknown> = {}) => evaluate(src, (t) => tokens[t] ?? null);
const str = (s: string) => JSON.stringify(s);
const match = (text: string, pattern: string) => run(`REGEXMATCH({Text}, ${str(pattern)})`, { Text: text });

describe("formula memory budget", () => {
  it("stops a formula whose intermediate results are large, before they are all made", () => {
    const arg = 'REPEAT(UPPER(REPEAT("abcdefghij",1000)),10)';
    const ev = new Evaluator(() => null);
    const t0 = performance.now();
    expect(() => ev.eval(parse(`LEN(CONCAT(${Array(150).fill(arg).join(",")}))`))).toThrow("Formula builds too much text");
    expect(performance.now() - t0).toBeLessThan(1000);
    // The evaluation stopped near the budget: it did not make all 150 arguments (18,000,000 characters).
    expect(ev.chars).toBeLessThan(MAX_TOTAL_TEXT + 200_000);
  });

  it("charges token values and list items", () => {
    const big = "x".repeat(90_000);
    expect(() => run(`LEN(CONCAT(${Array(80).fill("{Big}").join(",")}))`, { Big: big })).toThrow("Formula builds too much text");
    const list = Array.from({ length: 9_000 }, (_, i) => i);
    expect(() => run(`COUNT(${Array(30).fill("{L}").join(",")})`, { L: list })).toThrow("Formula builds too many list items");
  });

  it("IFERROR does not hide the budget", () => {
    const arg = 'REPEAT(REPEAT("abcdefghij",1000),10)';
    expect(() => run(`IFERROR(LEN(CONCAT(${Array(60).fill(arg).join(",")})), 0)`)).toThrow("Formula builds too much text");
  });

  it("refuses a join or a replace that would be too long, before the text is made", () => {
    expect(() => run('LEN(JOIN(SPLIT(REPEAT("a,",5000),","), REPEAT("x",100000)))')).toThrow("Text result is too long");
    expect(() => run('LEN(REPLACE(REPEAT("a",100000), "a", REPEAT("x",100000)))')).toThrow("Text result is too long");
    expect(() => run('LEN(REPLACE(REPEAT("a",100000), "", REPEAT("x",100000)))')).toThrow("Text result is too long");
  });

  it("leaves normal formulas as they were", () => {
    expect(run('CONCAT("a", "b", 1)')).toBe("ab1");
    expect(run('JOIN(SPLIT("a, b,c", ","), "-")')).toBe("a-b-c");
    expect(run('REPLACE("banana", "an", "AN")')).toBe("bANANa");
    expect(run('REPLACE("abc", "", "-")')).toBe("-a-b-c-");
    expect(run('LEN(REPEAT("ab", 1000))')).toBe(2000);
    expect(run('IFERROR(1/0, "none")')).toBe("none");
    expect(run('IF({A} > 2, UPPER({Name}), LOWER({Name}))', { A: 3, Name: "Ana" })).toBe("ANA");
    expect(run('SUM({L}) + COUNT({L})', { L: [1, 2, 3] })).toBe(9);
    // A long formula of the usual kind: 300 cases.
    const cases = Array.from({ length: 300 }, (_, i) => `"k${i}", ${i}`).join(", ");
    expect(run(`SWITCH({K}, ${cases}, -1)`, { K: "k299" })).toBe(299);
    expect(run(Array.from({ length: 200 }, (_, i) => `"${i % 10}"`).join(" & "))).toHaveLength(200);
  });
});

describe("formula length and depth", () => {
  it("refuses a formula text over the limit", () => {
    expect(() => parse(`"${"a".repeat(MAX_FORMULA_LENGTH)}"`)).toThrow("Formula is too long");
    expect(parse(`"${"a".repeat(MAX_FORMULA_LENGTH - 2)}"`)).toEqual(["str", "a".repeat(MAX_FORMULA_LENGTH - 2)]);
  });

  it("refuses deep nesting with a formula error, not a stack overflow", () => {
    for (const src of ["(".repeat(5000) + "1" + ")".repeat(5000), "-".repeat(5000) + "1", "1" + "^1".repeat(5000), "ABS(".repeat(4000) + "1" + ")".repeat(4000)]) {
      expect(() => parse(src)).toThrow(FormulaError);
    }
    expect(() => run("1" + "+1".repeat(9000))).toThrow("Formula is nested too deeply");
    expect(run("(".repeat(MAX_NESTING - 1) + "1" + ")".repeat(MAX_NESTING - 1))).toBe(1);
    expect(run("1" + "+1".repeat(400))).toBe(401);
  });

  it("refuses a flat chain of operators deeper than the evaluator goes, at parse time (GAPC-2)", () => {
    expect(() => parse("1" + "+1".repeat(9_999))).toThrow("Formula is nested too deeply");
    expect(() => parse("1" + "+1".repeat(MAX_TREE_DEPTH))).toThrow("Formula is nested too deeply");
    // The deepest chain that parses is also the deepest that the evaluator runs.
    expect(run("1" + "+1".repeat(MAX_TREE_DEPTH - 1))).toBe(MAX_TREE_DEPTH);
    expect(() => parse("ABS(".repeat(150) + "1" + "+1".repeat(400) + ")".repeat(150))).toThrow("Formula is nested too deeply");
  });

  it("walks a tree of any depth without a stack overflow (GAPC-2)", () => {
    let deep: Node = ["tok", "A"];
    for (let i = 0; i < 100_000; i++) deep = i % 2 ? ["bin", "+", deep, ["num", 1]] : ["call", "ABS", [deep]];
    expect([...calledFunctions(deep)]).toEqual(["ABS"]);
    expect([...referencedTokens(deep)]).toEqual(["A"]);
    expect([...referencedTokens(parse("{B} + IF({A}, {C}, {B})"))]).toEqual(["B", "A", "C"]);
  });
});

describe("MIN and MAX of many values (GAPC-5)", () => {
  it("gives the right number for 150,000 values, not a stack error", () => {
    const part = (d: string) => `SPLIT(REPEAT("${d.repeat(10)}", 1000), "")`;
    const args = Array.from({ length: 15 }, (_, i) => part(String((i % 9) + 1))).join(", ");
    expect(run(`MAX(${args})`)).toBe(9);
    expect(run(`MIN(${args})`)).toBe(1);
    expect(run(`COUNT(${args})`)).toBe(150_000);
  });

  it("keeps the answers of Math.min and Math.max for short lists", () => {
    expect(run("MIN(3, -2, 7)")).toBe(-2);
    expect(run("MAX(3, -2, 7)")).toBe(7);
    expect(run("MIN()")).toBe(0);
    expect(Object.is(run("MIN(0, -0)"), -0)).toBe(Object.is(Math.min(0, -0), -0));
  });
});

describe("text that reads as inf or nan (DATA-8)", () => {
  it("is not a number", () => {
    for (const t of ["inf", "Inf", "-inf", "infinity", "+Infinity", "nan", "NaN", "-nan"]) {
      expect(() => run("NUMBER({T})", { T: t }), t).toThrow("is not a number");
      expect(run("{T} + 1", { T: t }), t).toBe(1);
    }
    expect(run('NUMBER("1e3") + NUMBER(" -2.5 ") + NUMBER("1_000")')).toBe(1997.5);
  });
});

describe("date math range (GAPC-6)", () => {
  const due = { Due: new Day(2026, 1, 1) };
  it("refuses a moved date outside the years 1 to 9999", () => {
    expect(() => run("DATEADD({Due}, 1e18)", due)).toThrow("Date is out of range");
    expect(() => run("{Due} + 1e18", due)).toThrow("Date is out of range");
    expect(() => run("{Due} - 1e18", due)).toThrow("Date is out of range");
    expect(() => run('DATEADD(DATE(9999, 6, 1), 1, "years")')).toThrow("Date is out of range");
    expect(() => run('DATEADD(DATE(1, 1, 1), -1, "months")')).toThrow("Date is out of range");
    expect(() => run('DATEADD(DATE(9999, 12, 31), 1)')).toThrow("Date is out of range");
    expect(() => run('DATEADD({Due}, 1e15, "hours")', due)).toThrow("Date is out of range");
    expect(() => run('DATEADD({Due}, 1e18, "weeks")', due)).toThrow("Date is out of range");
  });

  it("keeps the answers inside the range", () => {
    expect(String(run("DATEADD({Due}, 30)", due))).toBe("2026-01-31");
    expect(String(run('DATEADD(DATE(9998, 6, 1), 1, "years")'))).toBe("9999-06-01");
    expect(String(run('DATEADD(DATE(9999, 12, 30), 1)'))).toBe("9999-12-31");
    expect(String(run("{Due} - 365", due))).toBe("2025-01-01");
    expect(String(run('DATEADD(DATE(2026, 1, 31), 1, "months")'))).toBe("2026-02-28");
  });
});

describe("REGEXMATCH guard", () => {
  const slow = ["((a+))+$", "((a|a))+$", "a*a*a*a*a*a*a*a*a*a*b"];
  for (const p of slow) {
    it(`refuses ${p} at once`, () => {
      const t0 = performance.now();
      expect(() => match("a".repeat(26) + "!", p)).toThrow(FormulaError);
      expect(performance.now() - t0).toBeLessThan(200);
    });
  }

  it("refuses the other forms of nested repetition and of many optional parts", () => {
    for (const p of ["(a+)+", "(a*)*b", "(?:a+)*", "(a|aa)+$", "(a|b)*c", "((?:ab|a)(?:b)?)+$", "(?<n>a+)+", "(.*a){12}", "(a?){20}a{20}",
      "a?".repeat(12) + "a".repeat(12), "(\\w+\\s?)+$", "(?=(a+)+b)a", "([a-z]+)*$", "(a{1,9})+", "(x+x+)+y", "(a+){10}b"]) {
      expect(() => safeRegExp(p), p).toThrow(FormulaError);
    }
    expect(() => safeRegExp("a*".repeat(MAX_OPEN + 2) + "b")).toThrow("too many repetitions");
    expect(() => safeRegExp("a".repeat(201))).toThrow("Pattern is too long");
    expect(() => safeRegExp("(a")).toThrow("Bad pattern");
  });

  it("accepts common patterns and gives the right answer", () => {
    const cases: [string, string, boolean][] = [
      ["INV-2024-001", "^INV-\\d{4}-\\d{3}$", true],
      ["INV-24-001", "^INV-\\d{4}-\\d{3}$", false],
      ["ana@example.com", "^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$", true],
      ["ana@example", "^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$", false],
      ["write to ana.b+x@ex-ample.co.uk now", "[\\w.+-]+@[\\w-]+\\.[\\w.-]+", true],
      ["+1 555-123-4567", "^\\+?\\d{1,3}[- ]?\\d{3}[- ]?\\d{3}[- ]?\\d{4}$", true],
      ["https://example.com/a/b?c=1", "^https?://[\\w.-]+(/\\S*)?$", true],
      ["ftp://example.com", "^https?://[\\w.-]+(/\\S*)?$", false],
      ["2026-12-06", "^\\d{4}-\\d{2}-\\d{2}$", true],
      ["192.168.1.20", "^(\\d{1,3}\\.){3}\\d{1,3}$", true],
      ["  Smith ,  Ana ", "^\\s*\\w+\\s*,\\s*\\w+\\s*$", true],
      ["Passw0rdX", "^(?=.*\\d)(?=.*[a-z]).{8,}$", true],
      ["password", "^(?=.*\\d)(?=.*[a-z]).{8,}$", false],
      ["Urgent: call back", "(?:urgent|asap)", false],
      ["this is urgent", "urgent|asap", true],
      ["Hello World", "^[A-Z][a-z]+ [A-Z][a-z]+$", true],
      ["abc123", "\\d+", true],
      ["abc", "^[a-c]*$", true],
      ["#ff00aa", "^#(?:[0-9a-f]{3}){1,2}$", true],
      ["a-b_c", "^[\\w-]+$", true],
      ["SKU 12 / 7", "(\\d+)\\s*/\\s*(\\d+)", true],
      ["naïve café", "^\\p{L}+ \\p{L}+$", true],
      ["aa", "^(a)a$", true],
      ["a1", "^[\\w]\\d$", true],
      ["\u0000", "^\\0$", true],
    ];
    for (const [text, pattern, want] of cases) expect(match(text, pattern), pattern).toBe(want);
  });

  it("tests a long text with a simple pattern, cut at 10,000 characters as before", () => {
    expect(match("x".repeat(9_990) + "needle", "needle")).toBe(true);
    expect(match("x".repeat(20_000) + "needle", "needle")).toBe(false);
    expect(match("word ".repeat(1900), "^[\\w ]+$")).toBe(true);
    expect(safeRegExp("^\\s*\\w+\\s*,\\s*\\w+\\s*$").limit).toBe(10_000);
    expect(safeRegExp("[\\w.+-]+@[\\w-]+\\.[\\w.-]+").limit).toBe(10_000);
  });

  it("refuses back references with a clear message (GAPC-1)", () => {
    for (const p of ["(.*)\\1b", "(a*)\\1\\1b", "(.*?)\\1{2}b", "^(a)\\1$", "(?<n>a+)\\k<n>", "(a)(b)(c)(d)(e)(f)(g)(h)(i)(j)\\10"]) {
      expect(() => safeRegExp(p), p).toThrow("Back references like \\1 or \\k<name> are not allowed in a pattern");
    }
    // Refused before the test runs: no time is spent on the text.
    expect(run('IFERROR(REGEXMATCH(REPEAT("aaaaaaaaaa", 1000), "(.*)\\\\1b"), "no")')).toBe("no");
  });

  it("gives many optional parts with one repetition a lower limit, so the test stays fast (GAPC-1)", () => {
    const { limit, cost } = safeRegExp("(?:a?){8}(?:a*)b");
    expect(limit).toBeLessThan(625);
    // At its limit a test costs at most one unit of the budget (about 0.1 s in the worst case). The wall time has a wide
    // bound only: other suites can load the machine.
    expect(cost(limit)).toBeLessThanOrEqual(1);
    for (const ch of ["a", "b", ","]) {
      const t0 = performance.now();
      match(ch.repeat(limit - 1) + "!", "(?:a?){8}(?:a*)b");
      expect(performance.now() - t0).toBeLessThan(3000);
    }
    // 64 ways or fewer keep the limit they had.
    expect(safeRegExp("(?:a?){6}(?:a*)b").limit).toBe(1250);
  });

  it("limits the pattern work of one evaluation, and IFERROR does not hide it (GAPC-1)", () => {
    const call = 'REGEXMATCH(REPEAT("a", 300), "a*a*b")';
    expect(safeRegExp("a*a*b").cost(300)).toBeGreaterThan(MAX_REGEX_WORK / 4);
    expect(run(Array(3).fill(call).join(" & "))).toBe("falsefalsefalse");
    expect(() => run(Array(4).fill(call).join(" & "))).toThrow("A pattern that starts with ^ costs less");
    // Anchored, the same pattern costs less: four calls pass.
    expect(safeRegExp("^a*a*b").cost(300)).toBeLessThan(safeRegExp("a*a*b").cost(300));
    expect(run(Array(4).fill('REGEXMATCH(REPEAT("a", 300), "^a*a*b")').join(" & "))).toBe("false".repeat(4));
    expect(() => run(`IFERROR(${Array(4).fill(call).join(" & ")}, "x")`)).toThrow("Formula does too much pattern matching");
    // Simple patterns cost almost nothing: many calls on long texts pass.
    expect(run(Array(200).fill('REGEXMATCH(REPEAT("ab", 4000), "^[ab]+$")').join(" & "))).toHaveLength(800);
  });

  it("gives a pattern with repetitions that share text a lower text limit, and stays fast at that limit", () => {
    for (const p of ["a*a*b", "^a*a*a*b", "a*a*a*a*b", ".*.*=.*", "\\w+\\w+\\d", "(.*a){3}", "^(.*,){4}x", "a{0,50}a{0,50}a{0,50}b", "\\s*\\S*\\s*\\S*x"]) {
      const { limit } = safeRegExp(p);
      expect(limit, p).toBeLessThan(10_000);
      for (const ch of ["a", ",", " "]) {
        const t0 = performance.now();
        match(ch.repeat(limit - 1) + "!", p);
        expect(performance.now() - t0, `${p} on ${limit} x '${ch}'`).toBeLessThan(1500);
      }
      expect(() => match("a".repeat(limit + 1), p)).toThrow("The text is too long for this pattern");
    }
  });
});
