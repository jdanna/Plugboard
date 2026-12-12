/** Evaluates a formula AST (formula/evaluator.py). `resolve(token)` returns the formula value for a `{token}`. With a
 *  `seed`, random functions give the same results on every evaluation; without one, new ones. */
import { FUNCTIONS, LAZY, SEEDED, addDays, seededRng, type Rng } from "./functions";
import { MAX_TREE_DEPTH, type Node, parse } from "./parser";
import { MAX_REGEX_WORK, type RegexMeter, regexTest } from "./regex";
import { DateTime, Day, FormulaError, asDateTime, isBlank, isDateLike, parseFloatStrict, toBool, toDate, toNumber, toText } from "./values";

export type Resolver = (token: string) => unknown;
const MAX_STEPS = 50_000;
const MAX_TEXT = 100_000;
const MAX_LIST = 10_000;
/** The budget of one evaluation: the characters of all text results and the items of all list results, intermediate
 *  results and token values included. Each result has its own limit (MAX_TEXT, MAX_LIST), but a formula can make many
 *  results inside the step limit. Without this budget, they can fill the memory of the Durable Object. */
export const MAX_TOTAL_TEXT = 5_000_000;
export const MAX_TOTAL_ITEMS = 200_000;
/** The deepest tree that is evaluated. `eval` calls itself for each level. `parse` refuses a deeper tree. */
export const MAX_DEPTH = MAX_TREE_DEPTH;

export class Evaluator implements RegexMeter {
  steps = 0;
  draws = 0;
  /** Characters and list items charged to the budget. */
  chars = 0;
  items = 0;
  /** The estimated work of the REGEXMATCH calls (formula/regex.ts, MAX_REGEX_WORK). */
  regexWork = 0;
  private depth = 0;
  constructor(readonly resolve: Resolver, readonly seed: string | null = null) {}

  private rng(): Rng | undefined {
    if (this.seed === null) return undefined;
    this.draws++;
    return seededRng(`${this.seed}:${this.draws}`);
  }

  eval(node: Node): unknown {
    if (++this.steps > MAX_STEPS) throw new FormulaError("Formula is too complex");
    if (this.depth >= MAX_DEPTH) throw new FormulaError("Formula is nested too deeply");
    this.depth++;
    const v = this.node(node);
    this.depth--;
    return v;
  }

  /** Charge a result to the budget. A list also pays for the text items it holds. */
  private charge(v: unknown): unknown {
    if (typeof v === "string") this.chars += v.length;
    else if (Array.isArray(v)) {
      this.items += v.length;
      for (const x of v) if (typeof x === "string") this.chars += x.length;
      if (this.items > MAX_TOTAL_ITEMS) throw new FormulaError("Formula builds too many list items");
    } else return v;
    if (this.chars > MAX_TOTAL_TEXT) throw new FormulaError("Formula builds too much text");
    return v;
  }

  private node(node: Node): unknown {
    switch (node[0]) {
      case "num":
      case "str":
      case "bool":
        return node[1];
      case "null":
        return null;
      case "tok":
        return this.charge(this.resolve(node[1]));
      case "un": {
        const v = this.eval(node[2]);
        if (node[1] === "-") return -toNumber(v);
        if (node[1] === "+") return toNumber(v);
        return !toBool(v);
      }
      case "bin":
        return this.charge(bounded(this.binary(node[1], node[2], node[3])));
      case "call":
        return bounded(this.call(node[1], node[2]));
    }
    throw new FormulaError(`Bad node ${(node as unknown[])[0]}`);
  }

  private binary(op: string, ln: Node, rn: Node): unknown {
    if (op === "and" || op === "&&") return toBool(this.eval(ln)) && toBool(this.eval(rn));
    if (op === "or" || op === "||") return toBool(this.eval(ln)) || toBool(this.eval(rn));
    const a = this.eval(ln);
    const b = this.eval(rn);
    if (op === "&") return toText(a) + toText(b);
    if (["=", "==", "!=", "<>", "<", ">", "<=", ">="].includes(op)) return this.compare(op, a, b);
    if (op === "+") {
      if (isDateLike(a) && !isDateLike(b)) return addDays(a, toNumber(b));
      if (typeof a === "string" && typeof b === "string") return a + b;
      return toNumber(a) + toNumber(b);
    }
    if (op === "-") {
      if (isDateLike(a) && isDateLike(b)) return Math.floor((asDateTime(a).ms - asDateTime(b).ms) / 86400000);
      if (isDateLike(a)) return addDays(a, -toNumber(b));
      return toNumber(a) - toNumber(b);
    }
    if (op === "*") return toNumber(a) * toNumber(b);
    if (op === "/") {
      const d = toNumber(b);
      if (d === 0) throw new FormulaError("Division by zero");
      return toNumber(a) / d;
    }
    if (op === "%") {
      const d = toNumber(b);
      if (d === 0) throw new FormulaError("Division by zero");
      const x = toNumber(a);
      return x - d * Math.floor(x / d);
    }
    if (op === "^") {
      const x = toNumber(a);
      const y = toNumber(b);
      if (x === 0 && y < 0) throw new FormulaError("0.0 cannot be raised to a negative power");
      const r = x ** y;
      if (!Number.isFinite(r) && Number.isFinite(x) && Number.isFinite(y)) throw new FormulaError("(34, 'Numerical result out of range')");
      return r;
    }
    throw new FormulaError(`Unknown operator ${op}`);
  }

  compare(op: string, a: unknown, b: unknown): boolean {
    const cmp = (x: any, y: any): boolean => {
      switch (op) {
        case "=":
        case "==":
          return eqValue(x, y);
        case "!=":
        case "<>":
          return !eqValue(x, y);
        case "<":
          return x < y;
        case ">":
          return x > y;
        case "<=":
          return x <= y;
        default:
          return x >= y;
      }
    };
    if (["=", "==", "!=", "<>"].includes(op)) {
      if (isBlank(a) && isBlank(b)) return cmp(0, 0);
      if (Array.isArray(a) || Array.isArray(b)) {
        const la = asList(a).map((x) => toText(x).toLowerCase()).sort();
        const lb = asList(b).map((x) => toText(x).toLowerCase()).sort();
        return cmp(la, lb);
      }
    } else {
      // Ordering a one-item list (a lookup of one linked item) orders its item, as arithmetic reads it.
      a = single(a);
      b = single(b);
    }
    if (isDateLike(a) || isDateLike(b)) {
      const da = toDate(a);
      const db = toDate(b);
      if (da === null || db === null) return (op === "!=" || op === "<>") && !(da === null && db === null);
      return cmp(asDateTime(da).ms, asDateTime(db).ms);
    }
    if (numeric(a) && numeric(b)) return cmp(toNumber(a), toNumber(b));
    return cmp(toText(a).toLowerCase(), toText(b).toLowerCase());
  }

  private call(name: string, args: Node[]): unknown {
    if (LAZY.has(name)) {
      switch (name) {
        case "IF":
          if (args.length !== 2 && args.length !== 3) throw new FormulaError(`IF() takes 2-3 arguments, got ${args.length}`);
          if (toBool(this.eval(args[0]))) return this.eval(args[1]);
          return args.length === 3 ? this.eval(args[2]) : null;
        case "IFS":
          for (let i = 0; i + 1 < args.length; i += 2) if (toBool(this.eval(args[i]))) return this.eval(args[i + 1]);
          return args.length % 2 === 1 ? this.eval(args[args.length - 1]) : null;
        case "SWITCH": {
          if (!args.length) throw new FormulaError("SWITCH() needs a value");
          const v = this.eval(args[0]);
          const rest = args.slice(1);
          for (let i = 0; i + 1 < rest.length; i += 2) if (this.compare("=", v, this.eval(rest[i]))) return this.eval(rest[i + 1]);
          return rest.length % 2 === 1 ? this.eval(rest[rest.length - 1]) : null;
        }
        case "IFERROR":
          if (args.length !== 2) throw new FormulaError("IFERROR() takes 2 arguments");
          {
            const depth = this.depth;
            try {
              return this.eval(args[0]);
            } catch (e) {
              if (!(e instanceof FormulaError)) throw e;
              this.depth = depth;
              // The budget and the step limit are not errors of the value: IFERROR does not hide them.
              if (this.steps > MAX_STEPS || this.chars > MAX_TOTAL_TEXT || this.items > MAX_TOTAL_ITEMS || this.regexWork > MAX_REGEX_WORK) throw e;
              return this.eval(args[1]);
            }
          }
      }
    }
    const f = FUNCTIONS[name];
    if (!f) throw new FormulaError(`Unknown function ${name}()`);
    // Each argument is charged when it is made, so the arguments together stay inside the budget.
    const values = args.map((a) => this.eval(a));
    // REGEXMATCH charges its work to this evaluation's budget (FUNCTIONS.REGEXMATCH gives the arity error).
    if (name === "REGEXMATCH" && values.length === 2) return regexTest(toText(values[0]), toText(values[1]), this);
    // A lazy function (above) gives the result of one argument, which is already charged.
    return this.charge(SEEDED.has(name) ? f(values, this.rng()) : f(values));
  }
}

function eqValue(x: unknown, y: unknown): boolean {
  if (Array.isArray(x) && Array.isArray(y)) return x.length === y.length && x.every((v, i) => v === y[i]);
  if (typeof x === "boolean" && typeof y === "number") return (x ? 1 : 0) === y;
  if (typeof y === "boolean" && typeof x === "number") return (y ? 1 : 0) === x;
  return x === y;
}

function bounded(v: unknown): unknown {
  if (typeof v === "string" && v.length > MAX_TEXT) throw new FormulaError("Text result is too long");
  if (Array.isArray(v) && v.length > MAX_LIST) throw new FormulaError("List result is too long");
  return v;
}

function single(v: unknown): unknown {
  return Array.isArray(v) && v.length === 1 ? v[0] : v;
}

function asList(v: unknown): unknown[] {
  return Array.isArray(v) ? v : v === null || v === undefined ? [] : [v];
}

function numeric(v: unknown): boolean {
  if (typeof v === "boolean" || typeof v === "number") return true;
  if (typeof v === "string") return parseFloatStrict(v.replaceAll(",", "")) !== null;
  return false;
}

export function evaluate(expression: string | Node, resolve: Resolver): unknown {
  const node = typeof expression === "string" ? parse(expression) : expression;
  return new Evaluator(resolve).eval(node);
}

export { Day, DateTime };
