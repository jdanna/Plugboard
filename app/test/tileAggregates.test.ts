/** The language of a formula tile (src/formula/aggregate.ts): the split into totals and the outer formula, each total,
 *  and the value a tile shows. No database. */
import { describe, expect, it } from "vitest";
import { Evaluator, evaluate } from "../src/formula/evaluator";
import { AGGREGATES, AGGREGATE_DOCS, MAX_TILE_AGGREGATES, evalOuter, planTile, readsClock, reducerFor, tileValue } from "../src/formula/aggregate";
import { FUNCTIONS } from "../src/formula/functions";
import { parse } from "../src/formula/parser";
import { Day, FormulaError, toDate } from "../src/formula/values";

type Item = Record<string, unknown>;

/** Run a formula over items, as the service does: an item in error is left out of a total. */
function run(expression: string, items: Item[]): { value: unknown; skipped: number } {
  const plan = planTile(parse(expression));
  const results = new Map<string, unknown>();
  let skipped = 0;
  for (const call of plan.calls) {
    const reducer = reducerFor(call);
    for (const item of items) {
      const ev = new Evaluator((t) => {
        const v = item[t];
        if (v instanceof Error) throw v;
        return v ?? null;
      });
      try {
        reducer.row((arg) => ev.eval(arg));
      } catch (e) {
        if (!(e instanceof FormulaError) || e.constructor !== FormulaError) throw e;
        skipped++;
      }
    }
    results.set(call.token, reducer.result());
  }
  return { value: evalOuter(plan, results), skipped };
}
const value = (expression: string, items: Item[]) => run(expression, items).value;
const d = (s: string) => toDate(s);

const ORDERS: Item[] = [
  { Earnings: 100, Date: d("2026-01-01"), Status: "Paid", Qty: 2 },
  { Earnings: 250, Date: d("2026-01-08"), Status: "Open", Qty: 1 },
  { Earnings: null, Date: null, Status: "Paid", Qty: null },
  { Earnings: 350, Date: d("2026-01-14"), Status: "Paid", Qty: 3 },
];

describe("planTile", () => {
  it("splits a formula into its totals and the outer formula", () => {
    const plan = planTile(parse("SUM({A}) / MAX(1, COUNT({B}))"));
    expect(plan.calls.map((c) => c.name)).toEqual(["SUM", "COUNT"]);
    expect(plan.outer).toEqual(["bin", "/", ["tok", "$agg:0"], ["call", "MAX", [["num", 1], ["tok", "$agg:1"]]]]);
    expect(plan.volatile).toBe(false);
  });

  it("reads a total name without a column as the normal function", () => {
    const plan = planTile(parse("MAX(1, SUM({A}))"));
    expect(plan.calls.map((c) => c.name)).toEqual(["SUM"]);
    expect(value("MAX(1, SUM({A}))", [{ A: 0.25 }])).toBe(1);
  });

  it("takes as the total the first call from outside that holds a column of its own", () => {
    expect(planTile(parse("SUM(MAX({A}, {B}))")).calls.map((c) => c.name)).toEqual(["MAX"]);
    expect(planTile(parse("SUM({A} + MAX({B}, 1))")).calls.map((c) => c.name)).toEqual(["SUM"]);
    expect(value("SUM({A} + MAX({B}, 1))", [{ A: 1, B: 0 }, { A: 1, B: 5 }])).toBe(8);
    expect(planTile(parse("AVG(SUMIF({S} = 1, {V}), 3)")).calls.map((c) => c.name)).toEqual(["SUMIF"]);
    expect(() => planTile(parse("LATEST(MAX({D}))"))).toThrow("LATEST() needs a column");
    expect(() => planTile(parse("SUM({A} + LATEST({D}))"))).toThrow("LATEST() cannot be inside another total function");
  });

  it("refuses a column outside a total, with the column's name", () => {
    expect(() => planTile(parse("{Earnings} * 2"))).toThrow("Put {Earnings} inside SUM(), AVG(), EARLIEST() or another total function");
    expect(() => planTile(parse("SUM({A}) + {id-1}"), () => "Price")).toThrow("Put {Price} inside");
    expect(() => planTile(parse("ROUND({A}, 2)"))).toThrow("Put {A} inside");
  });

  it("refuses a total inside a total, an unknown function and a random one", () => {
    expect(() => planTile(parse("SUM(COUNTROWS() + {A})"))).toThrow("COUNTROWS() cannot be inside another total function");
    expect(() => planTile(parse("SUM({A} + SUMIF({A} > 1, {A}))"))).toThrow("SUMIF() cannot be inside another total function");
    expect(() => planTile(parse("NOPE(1)"))).toThrow("Unknown function NOPE()");
    expect(() => planTile(parse("SUM(NOPE({A}))"))).toThrow("Unknown function NOPE()");
    expect(() => planTile(parse("RANDOMID()"))).toThrow("cannot be used in a tile");
    expect(() => planTile(parse("SUM({A}) & RANDOMID()"))).toThrow("cannot be used in a tile");
    expect(() => planTile(parse("EARLIEST(1)"))).toThrow("EARLIEST() needs a column");
  });

  it("checks the number of arguments of a total", () => {
    expect(() => planTile(parse("SUMIF({A} > 1)"))).toThrow("SUMIF() takes 2 argument(s), got 1");
    expect(() => planTile(parse("COUNTROWS({A}, {B})"))).toThrow("COUNTROWS() takes 0-1 argument(s), got 2");
    expect(() => planTile(parse("COUNTIF({A}, {B}, {C})"))).toThrow("COUNTIF() takes 1-2 argument(s), got 3");
  });

  it("limits the totals of one formula", () => {
    const many = (n: number) => Array.from({ length: n }, () => "SUM({A})").join(" + ");
    expect(planTile(parse(many(MAX_TILE_AGGREGATES))).calls).toHaveLength(MAX_TILE_AGGREGATES);
    expect(() => planTile(parse(many(MAX_TILE_AGGREGATES + 1)))).toThrow("at most 20 total functions");
  });

  it("refuses a token that only the plan may make", () => {
    expect(() => planTile(parse("SUM({$agg:0})"))).toThrow("Unknown column");
  });

  it("marks a formula that reads the clock", () => {
    expect(planTile(parse("DAYS(TODAY(), EARLIEST({D}))")).volatile).toBe(true);
    expect(planTile(parse("SUMIF({D} < NOW(), {A})")).volatile).toBe(true);
  });

  it("readsClock tells a stored formula that reads the clock", () => {
    expect(readsClock("DAYS(TODAY(), EARLIEST({D}))")).toBe(true);
    expect(readsClock("SUMIF({x} < now(), {y})")).toBe(true);
    expect(readsClock("SUM({A})")).toBe(false);
    expect(readsClock("SUM({")).toBe(false);
  });

  it("keeps the functions of formula columns as they are", () => {
    // The totals are no entries of FUNCTIONS: a formula column's SUM, MIN and COUNT do not change.
    for (const name of ["MEDIAN", "EARLIEST", "LATEST", "COUNTUNIQUE", "COUNTROWS", "SUMIF", "COUNTIF", "AVGIF"]) expect(FUNCTIONS[name]).toBeUndefined();
    expect(evaluate("SUM(1, 2) + MIN(4, 3) + COUNT(1, 2)", () => null)).toBe(8);
    expect(evaluate("AVG()", () => null)).toBe(0);
    expect(Object.keys(AGGREGATE_DOCS).sort()).toEqual(Object.keys(AGGREGATES).filter((n) => n !== "AVERAGE").sort());
  });
});

describe("totals", () => {
  it("the owner's example: earnings per week", () => {
    // 700 in 14 days (both ends count): 350 a week.
    expect(value("SUM({Earnings}) / MAX(1, DAYS(LATEST({Date}), EARLIEST({Date})) + 1) * 7", ORDERS)).toBe(350);
  });

  it("SUM, AVG, MEDIAN, COUNT leave out empty values", () => {
    expect(value("SUM({Earnings})", ORDERS)).toBe(700);
    expect(value("AVG({Earnings})", ORDERS)).toBeCloseTo(700 / 3);
    expect(value("AVERAGE({Earnings})", ORDERS)).toBeCloseTo(700 / 3);
    expect(value("MEDIAN({Earnings})", ORDERS)).toBe(250);
    expect(value("MEDIAN({Qty})", [...ORDERS, { Qty: 10 }])).toBe(2.5);
    expect(value("COUNT({Earnings})", ORDERS)).toBe(3);
    expect(value("COUNTROWS()", ORDERS)).toBe(4);
    expect(value("COUNTROWS({Earnings})", ORDERS)).toBe(4);
  });

  it("runs the argument for each item", () => {
    expect(value("SUM({Earnings} * {Qty})", ORDERS)).toBe(200 + 250 + 0 + 1050);
    expect(value("SUM({Earnings}, {Qty})", ORDERS)).toBe(706);
    expect(value("SUM(IF({Status} = \"Paid\", {Earnings}, 0))", ORDERS)).toBe(450);
  });

  it("an empty set: 0 for sums and counts, blank for the others", () => {
    for (const f of ["SUM({A})", "COUNT({A})", "COUNTUNIQUE({A})", "COUNTROWS()", "SUMIF({A} > 0, {A})", "COUNTIF({A} > 0)"]) expect(value(f, []), f).toBe(0);
    for (const f of ["AVG({A})", "MEDIAN({A})", "MIN({A})", "MAX({A})", "EARLIEST({A})", "LATEST({A})", "AVGIF({A} > 0, {A})"]) expect(value(f, []), f).toBeNull();
    expect(value("AVG({A})", [{ A: null }, { A: "" }])).toBeNull();
  });

  it("MIN and MAX read numbers or dates, and never both", () => {
    expect(value("MIN({Earnings})", ORDERS)).toBe(100);
    expect(value("MAX({Earnings})", ORDERS)).toBe(350);
    expect(value("MAX({Date})", ORDERS)).toEqual(d("2026-01-14"));
    expect(value("MIN({Date})", ORDERS)).toEqual(d("2026-01-01"));
    expect(value("MAX({Date}) - MIN({Date})", ORDERS)).toBe(13);
    expect(() => value("MAX({A})", [{ A: 1 }, { A: d("2026-01-01") }])).toThrow("MAX() cannot compare numbers with dates");
  });

  it("EARLIEST and LATEST read a date range with both ends, and text as a date", () => {
    const items = [{ D: [d("2026-03-05"), d("2026-03-09")] }, { D: d("2026-03-07") }, { D: "2026-03-01" }, { D: null }];
    expect(value("EARLIEST({D})", items)).toEqual(d("2026-03-01"));
    expect(value("LATEST({D})", items)).toEqual(d("2026-03-09"));
    expect(value("DAYS(LATEST({D}), EARLIEST({D}))", items)).toBe(8);
  });

  it("COUNTUNIQUE ignores case and counts each value of a list", () => {
    expect(value("COUNTUNIQUE({Status})", ORDERS)).toBe(2);
    expect(value("COUNTUNIQUE({T})", [{ T: ["a", "B"] }, { T: ["b", "c"] }, { T: [] }, { T: " A " }])).toBe(3);
    expect(value("COUNTUNIQUE({N})", [{ N: 1 }, { N: "1" }, { N: 1 }])).toBe(2);
  });

  it("conditional totals", () => {
    expect(value("SUMIF({Status} = \"Paid\", {Earnings})", ORDERS)).toBe(450);
    expect(value("COUNTIF({Status} = \"Paid\")", ORDERS)).toBe(3);
    expect(value("COUNTIF({Status} = \"Paid\", {Earnings})", ORDERS)).toBe(2);
    expect(value("AVGIF({Status} = \"Paid\", {Earnings})", ORDERS)).toBe(225);
    expect(value("AVGIF({Status} = \"Gone\", {Earnings})", ORDERS)).toBeNull();
    expect(value("SUMIF({Status} = \"Paid\", {Earnings}) / SUM({Earnings}) * 100", ORDERS)).toBeCloseTo(64.2857, 3);
    expect(value("SUMIF(AND({Qty} >= 2, {Date} >= DATE(2026, 1, 10)), {Earnings})", ORDERS)).toBe(350);
  });

  it("leaves an item in error out of the total and counts it", () => {
    const items = [{ A: 1 }, { A: new FormulaError("A: Division by zero") }, { A: "abc" }, { A: 4 }];
    // Text that is no number counts as 0, as in a formula column. Only the item in error is left out.
    expect(run("SUM({A})", items)).toEqual({ value: 5, skipped: 1 });
    expect(run("COUNTROWS()", items)).toEqual({ value: 4, skipped: 0 });
    // IFERROR handles the item's error inside the item.
    expect(run("SUM(IFERROR({A}, 10))", items)).toEqual({ value: 15, skipped: 0 });
    // An item whose second value is in error adds nothing of its first value.
    expect(run("SUM({A}, {B})", [{ A: 1, B: 2 }, { A: 5, B: new FormulaError("B: broken") }])).toEqual({ value: 3, skipped: 1 });
  });

  it("the outer formula's own errors are errors of the tile", () => {
    expect(() => value("SUM({A}) / COUNT({A})", [])).toThrow("Division by zero");
    expect(value("IFERROR(SUM({A}) / COUNT({A}), 0)", [])).toBe(0);
    expect(value("IF(SUM({A}) > 100, \"Good\", \"Low\")", [{ A: 50 }])).toBe("Low");
  });
});

describe("tileValue", () => {
  it("names the type of each result", () => {
    expect(tileValue(12.5)).toEqual({ type: "number", value: 12.5 });
    expect(tileValue(null)).toEqual({ type: "blank", value: null });
    expect(tileValue("")).toEqual({ type: "blank", value: null });
    expect(tileValue("Good")).toEqual({ type: "text", value: "Good" });
    expect(tileValue(true)).toEqual({ type: "boolean", value: true });
    expect(tileValue(d("2026-03-01"))).toEqual({ type: "date", value: "2026-03-01" });
    expect(tileValue(new Day(2026, 3, 1))).toEqual({ type: "date", value: "2026-03-01" });
    expect(tileValue(toDate("2026-03-01T10:00:00+00:00")).type).toBe("datetime");
  });

  it("opens a list of one and refuses a longer one", () => {
    expect(tileValue([3])).toEqual({ type: "number", value: 3 });
    expect(tileValue([])).toEqual({ type: "blank", value: null });
    expect(() => tileValue([1, 2])).toThrow("The result is a list");
  });

  it("refuses a number that is not finite and cuts long text", () => {
    expect(() => tileValue(Infinity)).toThrow("not a number");
    expect((tileValue("x".repeat(900)).value as string).length).toBe(500);
  });
});
