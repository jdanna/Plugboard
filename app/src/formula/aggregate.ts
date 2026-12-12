/** Formulas over a whole board: the formula tiles of the summary widget (services/tiles.ts).
 *
 *  A tile's formula has two levels. A "total" function (`SUM`, `EARLIEST`, `SUMIF`, …) runs its arguments once for each
 *  item, with the meaning they have in a formula column, and reduces the values to one. The rest of the formula runs
 *  once, with each total as one value. So `SUM({Price} * {Qty}) / COUNTROWS()` works, and a column outside a total is
 *  an error.
 *
 *  Which call is the total: going from the outside in, the first call of a total name that holds a column outside any
 *  other call of a total name. Everything inside it runs for each item. So in `MAX(1, SUM({A}))` SUM is the total, and in
 *  `SUM(MAX({A}, {B}))` MAX is the total: for the larger of two columns of each item, write `SUM(IF({A} > {B}, {A}, {B}))`.
 *
 *  This file is pure. The total names live here and never in `FUNCTIONS`: a formula column and an automation's text
 *  keep the functions and results they have. */
import { Evaluator } from "./evaluator";
import { FUNCTIONS, LAZY, SEEDED, VOLATILE } from "./functions";
import { type Node, calledFunctions, parse } from "./parser";
import { DateTime, Day, FormulaError, asDateTime, flatten, isBlank, isDateLike, toBool, toDate, toJson, toNumber, toText } from "./values";

/** The token that stands for the n-th total in the outer formula. A person cannot type it: `$` tokens are checked. */
const AGG_TOKEN = "$agg:";
/** The most values that `MEDIAN` and `COUNTUNIQUE` hold. */
export const MAX_HELD_VALUES = 100_000;
/** The most totals in one formula. */
export const MAX_TILE_AGGREGATES = 20;
/** The longest text result of a tile. */
const MAX_RESULT_TEXT = 500;

interface AggregateSpec {
  /** The fewest and the most arguments (-1: no limit). */
  min: number;
  max: number;
  doc: string;
}

export const AGGREGATES: Record<string, AggregateSpec> = {
  SUM: { min: 1, max: -1, doc: "SUM(value) – the total over all items" },
  AVG: { min: 1, max: -1, doc: "AVG(value) – the average over the items that have a value; empty when none has" },
  AVERAGE: { min: 1, max: -1, doc: "" },
  MEDIAN: { min: 1, max: -1, doc: "MEDIAN(value) – the middle value" },
  MIN: { min: 1, max: -1, doc: "MIN(value) – the smallest number or the earliest date" },
  MAX: { min: 1, max: -1, doc: "MAX(value) – the largest number or the latest date" },
  EARLIEST: { min: 1, max: -1, doc: "EARLIEST(date) – the earliest date; a date range counts with both ends" },
  LATEST: { min: 1, max: -1, doc: "LATEST(date) – the latest date; a date range counts with both ends" },
  COUNT: { min: 1, max: -1, doc: "COUNT(value) – the number of values that are not empty" },
  COUNTUNIQUE: { min: 1, max: -1, doc: "COUNTUNIQUE(value) – the number of different values" },
  COUNTROWS: { min: 0, max: 1, doc: "COUNTROWS() or COUNTROWS({Column}) – the number of items of the column's board, empty ones too" },
  SUMIF: { min: 2, max: 2, doc: "SUMIF(condition, value) – the total over the items where the condition is true" },
  COUNTIF: { min: 1, max: 2, doc: "COUNTIF(condition, [value]) – the number of items where the condition is true" },
  AVGIF: { min: 2, max: 2, doc: "AVGIF(condition, value) – the average over the items where the condition is true" },
};

/** The help texts of the totals, for the editor (`/meta` `tile_functions`). */
export const AGGREGATE_DOCS: Record<string, string> = Object.fromEntries(
  Object.entries(AGGREGATES).filter(([, s]) => s.doc).map(([name, s]) => [name, s.doc]));

/** One total of a formula: its function, its arguments (run for each item), and its place in the outer formula. */
export interface AggregateCall {
  name: string;
  args: Node[];
  token: string;
}

export interface TilePlan {
  /** The formula with each total replaced by a token. */
  outer: Node;
  calls: AggregateCall[];
  /** The formula calls a function whose result changes with the clock. */
  volatile: boolean;
}

/** Whether a column is in the tree outside every call of a total name. `SUM({A} * 2)` holds one; `MAX(1, SUM({A}))`
 *  holds none at the level of MAX, so MAX is the normal function there and SUM is the total. */
function hasColumn(n: Node): boolean {
  if (n[0] === "tok") return true;
  if (n[0] === "call") return !AGGREGATES[n[1]] && n[2].some(hasColumn);
  if (n[0] === "bin") return hasColumn(n[2]) || hasColumn(n[3]);
  if (n[0] === "un") return hasColumn(n[2]);
  return false;
}

function knownFunction(name: string): void {
  if (SEEDED.has(name)) throw new FormulaError(`${name}() gives a new value at each read: it cannot be used in a tile`);
  if (!FUNCTIONS[name] && !LAZY.has(name)) {
    if (AGGREGATES[name]) throw new FormulaError(`${name}() needs a column, for example ${name}({Column})`);
    throw new FormulaError(`Unknown function ${name}()`);
  }
}

/** The part of a formula that runs for each item: only normal functions. A total function inside it is the normal
 *  function of that name (`SUM({A}, {B})` adds two columns of one item), or unknown. */
function checkInner(n: Node): void {
  if (n[0] === "tok") {
    if (n[1].startsWith(AGG_TOKEN)) throw new FormulaError(`Unknown column {${n[1]}}`);
  } else if (n[0] === "call") {
    if (!FUNCTIONS[n[1]] && !LAZY.has(n[1]) && AGGREGATES[n[1]]) {
      throw new FormulaError(`${n[1]}() cannot be inside another total function`);
    }
    knownFunction(n[1]);
    n[2].forEach(checkInner);
  } else if (n[0] === "bin") {
    checkInner(n[2]);
    checkInner(n[3]);
  } else if (n[0] === "un") checkInner(n[2]);
}

/** Split a formula into its totals and the outer formula. Throws `FormulaError` for a formula that a tile cannot run.
 *  `name(token)`: a column token as text for a message. */
export function planTile(node: Node, name: (token: string) => string = (t) => t): TilePlan {
  const calls: AggregateCall[] = [];
  const outer = (n: Node): Node => {
    switch (n[0]) {
      case "tok":
        throw new FormulaError(`Put {${name(n[1])}} inside SUM(), AVG(), EARLIEST() or another total function`);
      case "call": {
        const spec = AGGREGATES[n[1]];
        if (spec && (n[1] === "COUNTROWS" || n[2].some(hasColumn))) {
          if (n[2].length < spec.min || (spec.max >= 0 && n[2].length > spec.max)) {
            const want = spec.min === spec.max ? `${spec.min}` : spec.max < 0 ? `${spec.min}+` : `${spec.min}-${spec.max}`;
            throw new FormulaError(`${n[1]}() takes ${want} argument(s), got ${n[2].length}`);
          }
          n[2].forEach(checkInner);
          if (calls.length >= MAX_TILE_AGGREGATES) throw new FormulaError(`A tile has at most ${MAX_TILE_AGGREGATES} total functions`);
          const call = { name: n[1], args: n[2], token: `${AGG_TOKEN}${calls.length}` };
          calls.push(call);
          return ["tok", call.token];
        }
        knownFunction(n[1]);
        return ["call", n[1], n[2].map(outer)];
      }
      case "bin":
        return ["bin", n[1], outer(n[2]), outer(n[3])];
      case "un":
        return ["un", n[1], outer(n[2])];
      default:
        return n;
    }
  };
  const tree = outer(node);
  return { outer: tree, calls, volatile: [...calledFunctions(node)].some((f) => VOLATILE.has(f)) };
}

/** Whether a tile's formula calls a function whose result changes with the clock. False for a formula that cannot be
 *  read. A column that depends on the clock is not seen here: the caller knows the columns. */
export function readsClock(expression: string): boolean {
  try {
    return [...calledFunctions(parse(expression))].some((f) => VOLATILE.has(f));
  } catch (e) {
    if (e instanceof FormulaError) return false;
    throw e;
  }
}

/** Collects the values of one total, item by item. `row` gets a function that runs an argument on the current item. */
export interface Reducer {
  row(run: (arg: Node) => unknown): void;
  result(): unknown;
}

/** The values of the arguments of one item: lists opened, blanks left out. */
function values(run: (arg: Node) => unknown, args: Node[]): unknown[] {
  return flatten(args.map(run)).filter((v) => !isBlank(v));
}

/** A number of one item for a total. A value that is not finite (an overflow) makes the item an item in error. */
function finite(x: number): number {
  if (!Number.isFinite(x)) throw new FormulaError("The value is not a finite number");
  return x;
}

class Sum implements Reducer {
  protected sum = 0;
  protected n = 0;
  constructor(protected readonly args: Node[]) {}
  row(run: (arg: Node) => unknown): void {
    // Every value is read before the total changes: an item in error adds nothing.
    const nums = values(run, this.args).map((v) => finite(toNumber(v)));
    for (const x of nums) this.sum += x;
    this.n += nums.length;
  }
  result(): unknown {
    return this.sum;
  }
}

class Avg extends Sum {
  override result(): unknown {
    return this.n ? this.sum / this.n : null;
  }
}

class Median implements Reducer {
  private readonly nums: number[] = [];
  constructor(private readonly args: Node[]) {}
  row(run: (arg: Node) => unknown): void {
    const nums = values(run, this.args).map((v) => finite(toNumber(v)));
    if (this.nums.length + nums.length > MAX_HELD_VALUES) throw new TileTooHeavy();
    for (const x of nums) this.nums.push(x);
  }
  result(): unknown {
    const s = this.nums.sort((a, b) => a - b);
    if (!s.length) return null;
    const mid = s.length >> 1;
    return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
  }
}

/** The smallest or largest number, or the earliest or latest date. `datesOnly`: EARLIEST and LATEST read text as a date. */
class Extreme implements Reducer {
  private best: number | null = null;
  private bestDate: Day | DateTime | null = null;
  private kind: "number" | "date" | null = null;
  constructor(private readonly args: Node[], private readonly largest: boolean, private readonly datesOnly: boolean) {}
  row(run: (arg: Node) => unknown): void {
    const read = values(run, this.args).map((v): [number, Day | DateTime | null] => {
      if (this.datesOnly) {
        const d = toDate(v);
        if (d === null) throw new FormulaError(`'${toText(v)}' is not a date`);
        return [asDateTime(d).ms, d];
      }
      return isDateLike(v) ? [asDateTime(v).ms, v] : [finite(toNumber(v)), null];
    });
    for (const [x, d] of read) {
      const kind = d ? "date" : "number";
      if (this.kind && this.kind !== kind) throw new TileError(`${this.largest ? "MAX" : "MIN"}() cannot compare numbers with dates`);
      this.kind = kind;
      if (this.best === null || (this.largest ? x > this.best : x < this.best)) {
        this.best = x;
        this.bestDate = d;
      }
    }
  }
  result(): unknown {
    return this.kind === "date" ? this.bestDate : this.best;
  }
}

class Count implements Reducer {
  private n = 0;
  constructor(private readonly args: Node[]) {}
  row(run: (arg: Node) => unknown): void {
    this.n += values(run, this.args).length;
  }
  result(): unknown {
    return this.n;
  }
}

class CountUnique implements Reducer {
  private readonly seen = new Set<string>();
  constructor(private readonly args: Node[]) {}
  row(run: (arg: Node) => unknown): void {
    for (const v of values(run, this.args)) {
      this.seen.add(isDateLike(v) ? `d${asDateTime(v).ms}` : typeof v === "number" ? `n${v}` : `t${toText(v).trim().toLowerCase()}`);
      if (this.seen.size > MAX_HELD_VALUES) throw new TileTooHeavy();
    }
  }
  result(): unknown {
    return this.seen.size;
  }
}

class CountRows implements Reducer {
  private n = 0;
  row(): void {
    this.n++;
  }
  result(): unknown {
    return this.n;
  }
}

/** A total over the items where the condition is true. */
class When implements Reducer {
  constructor(private readonly condition: Node, private readonly inner: Reducer) {}
  row(run: (arg: Node) => unknown): void {
    if (toBool(run(this.condition))) this.inner.row(run);
  }
  result(): unknown {
    return this.inner.result();
  }
}

export function reducerFor(call: AggregateCall): Reducer {
  const a = call.args;
  switch (call.name) {
    case "SUM":
      return new Sum(a);
    case "AVG":
    case "AVERAGE":
      return new Avg(a);
    case "MEDIAN":
      return new Median(a);
    case "MIN":
      return new Extreme(a, false, false);
    case "MAX":
      return new Extreme(a, true, false);
    case "EARLIEST":
      return new Extreme(a, false, true);
    case "LATEST":
      return new Extreme(a, true, true);
    case "COUNT":
      return new Count(a);
    case "COUNTUNIQUE":
      return new CountUnique(a);
    case "COUNTROWS":
      return new CountRows();
    case "SUMIF":
      return new When(a[0], new Sum([a[1]]));
    case "AVGIF":
      return new When(a[0], new Avg([a[1]]));
    case "COUNTIF":
      return new When(a[0], a.length > 1 ? new Count([a[1]]) : new CountRows());
  }
  throw new FormulaError(`Unknown function ${call.name}()`);
}

/** An error of the whole tile, not of one item: it is never counted as a skipped item. */
export class TileError extends FormulaError {}
/** The formula needs more work than a tile may do. */
export class TileTooHeavy extends TileError {
  constructor() {
    super("This formula is too heavy for this board. Add a filter or make it simpler.");
  }
}

/** The outer formula, with the totals' results. */
export function evalOuter(plan: TilePlan, results: Map<string, unknown>): unknown {
  return new Evaluator((token) => {
    if (!results.has(token)) throw new FormulaError(`Unknown column {${token}}`);
    return results.get(token);
  }).eval(plan.outer);
}

export type TileValue =
  | { type: "blank"; value: null }
  | { type: "number"; value: number }
  | { type: "text"; value: string }
  | { type: "boolean"; value: boolean }
  | { type: "date" | "datetime"; value: string };

/** A formula's result as the value a tile shows. A list is an error. */
export function tileValue(v: unknown): TileValue {
  if (Array.isArray(v)) {
    if (v.length === 1) return tileValue(v[0]);
    if (!v.length) return { type: "blank", value: null };
    throw new FormulaError("The result is a list. Wrap it in COUNT() or JOIN()");
  }
  if (isBlank(v)) return { type: "blank", value: null };
  if (v instanceof Day) return { type: "date", value: String(toJson(v)) };
  if (v instanceof DateTime) return { type: "datetime", value: String(toJson(v)) };
  if (typeof v === "boolean") return { type: "boolean", value: v };
  if (typeof v === "number") {
    if (!Number.isFinite(v)) throw new FormulaError("The result is not a number");
    return { type: "number", value: toJson(v) as number };
  }
  const text = toText(v);
  return { type: "text", value: text.length > MAX_RESULT_TEXT ? `${text.slice(0, MAX_RESULT_TEXT - 1)}…` : text };
}
