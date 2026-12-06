/** Evaluates a formula AST (formula/evaluator.py). `resolve(token)` returns the formula value for a `{token}`. With a
 *  `seed`, random functions give the same results on every evaluation; without one, new ones. */
import { FUNCTIONS, LAZY, SEEDED, addDays, seededRng, type Rng } from "./functions";
import { type Node, parse } from "./parser";
import { DateTime, Day, FormulaError, asDateTime, isBlank, isDateLike, parseFloatStrict, toBool, toDate, toNumber, toText } from "./values";

export type Resolver = (token: string) => unknown;
const MAX_STEPS = 50_000;
const MAX_TEXT = 100_000;

export class Evaluator {
  steps = 0;
  draws = 0;
  constructor(readonly resolve: Resolver, readonly seed: string | null = null) {}

  private rng(): Rng | undefined {
    if (this.seed === null) return undefined;
    this.draws++;
    return seededRng(`${this.seed}:${this.draws}`);
  }

  eval(node: Node): unknown {
    if (++this.steps > MAX_STEPS) throw new FormulaError("Formula is too complex");
    switch (node[0]) {
      case "num":
      case "str":
      case "bool":
        return node[1];
      case "null":
        return null;
      case "tok":
        return this.resolve(node[1]);
      case "un": {
        const v = this.eval(node[2]);
        if (node[1] === "-") return -toNumber(v);
        if (node[1] === "+") return toNumber(v);
        return !toBool(v);
      }
      case "bin":
        return bounded(this.binary(node[1], node[2], node[3]));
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
          try {
            return this.eval(args[0]);
          } catch (e) {
            if (e instanceof FormulaError) return this.eval(args[1]);
            throw e;
          }
      }
    }
    const f = FUNCTIONS[name];
    if (!f) throw new FormulaError(`Unknown function ${name}()`);
    const values = args.map((a) => this.eval(a));
    return SEEDED.has(name) ? f(values, this.rng()) : f(values);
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
  if (Array.isArray(v) && v.length > 10_000) throw new FormulaError("List result is too long");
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
