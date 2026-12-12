/** A guard for the patterns that people write in formulas (REGEXMATCH).
 *
 *  A JavaScript regular expression has no time limit, and a Durable Object has one thread. Some patterns need
 *  exponential or high polynomial time on a short text. `safeRegExp` reads the structure of a pattern and refuses the
 *  patterns that can do this:
 *  - a repeated group that contains a repetition, an optional part or an alternation, at any depth: `((a+))+`, `((a|a))+`;
 *  - too many repetitions in sequence that can share the same text: `a*a*a*a*a*a*b`;
 *  - too many optional parts: `a?a?a?a?a?a?a?`.
 *  For the patterns that it accepts, it gives the longest text that the pattern can test in a short time.
 *
 *  The estimate: a pattern with `k` repetitions that can share text needs about n^k / k! steps on a text of n
 *  characters. A repetition is `pinned` when the text gives it only one possible end (see `pin`). Pinned repetitions add
 *  one factor of n together. A pattern without `^` at its start adds one more factor of n.
 *
 *  Back references (`\1`, `\k<name>`) are refused: each try compares up to the whole captured text, so the estimate does
 *  not hold for them (`(.*)\1b` takes seconds on 10,000 characters). REGEXMATCH only tests, so a pattern needs them
 *  rarely.
 *
 *  One evaluation of a formula has a budget for all its REGEXMATCH calls together (`RegexMeter`, MAX_REGEX_WORK): one
 *  call at its text limit costs about one unit. */
import { FormulaError } from "./values";

export const MAX_PATTERN = 200;
/** The text is cut to this length before the test. */
export const MAX_SUBJECT = 10_000;
/** The most repetitions in sequence that can share the same text. */
export const MAX_OPEN = 4;
/** The most ways that the optional and counted parts of a pattern can match (`a?b?` has 4). */
export const MAX_WAYS = 256;
/** A counted repetition `{n,m}` with at least this many possible counts is treated like `*`. */
const OPEN_SPAN = 8;
/** Step budgets. V8 does about 10^8 steps of a simple loop in one second, so these give about 0.1 s in the worst case. */
const STEPS_SIMPLE = 5e7; // k <= 2: V8 runs these loops fast
const STEPS = 5e6;
/** Above this many ways, a pattern with k <= 2 costs more than the estimate: each way above it counts once more. */
const WAYS_SIMPLE = 64;
/** The budget of one evaluation for all its REGEXMATCH calls, in units of one call at its text limit (about 0.1 s in
 *  the worst case). */
export const MAX_REGEX_WORK = 3;

/** The regex work of one evaluation (formula/evaluator.ts). */
export interface RegexMeter {
  regexWork: number;
}

interface Shape {
  /** Ways the optional and counted parts can match. */
  ways: number;
  /** Repetitions in sequence that are not pinned. */
  open: number;
  /** There is a pinned repetition. */
  pinned: boolean;
  /** There is an alternation (for the message). */
  alt: boolean;
}

/** One element of a sequence: an atom and its quantifier. */
interface Element {
  /** `char`: an atom that matches exactly one character. `end`: `$`. `other`: a group, an assertion, a back reference. */
  kind: "char" | "end" | "start" | "other";
  /** The source of a `char` atom. */
  src: string;
  min: number;
  max: number;
  body: Shape;
}

const ONE: Shape = { ways: 1, open: 0, pinned: false, alt: false };

class Reader {
  i = 0;
  /** A modifier group turns on `i`: character sets are then not known exactly, so nothing is pinned. */
  noPins = false;
  private sets = new Map<string, { ascii: boolean[]; wide: boolean }>();
  constructor(readonly p: string) {}

  /** alternatives until `)` or the end. `top`: the pattern itself, not a group. */
  alternatives(top: boolean): Shape & { anchored: boolean } {
    let ways = 0, open = 0, pinned = false, alt = false, anchored = true, count = 0;
    for (;;) {
      const s = this.sequence(top);
      count++;
      ways += s.ways;
      open = Math.max(open, s.open);
      pinned = pinned || s.pinned;
      alt = alt || s.alt;
      anchored = anchored && s.anchored;
      if (this.p[this.i] !== "|") break;
      this.i++;
    }
    return { ways, open, pinned, alt: alt || count > 1, anchored };
  }

  private sequence(top: boolean): Shape & { anchored: boolean } {
    const els: Element[] = [];
    while (this.i < this.p.length && this.p[this.i] !== "|" && this.p[this.i] !== ")") els.push(this.element());
    let ways = 1, open = 0, pinned = false, alt = false;
    els.forEach((e, n) => {
      const s = this.quantified(e, els, n, top);
      ways *= s.ways;
      open += s.open;
      pinned = pinned || s.pinned;
      alt = alt || s.alt;
    });
    return { ways, open, pinned, alt, anchored: els.length > 0 && els[0].kind === "start" };
  }

  /** The shape of an element with its quantifier. */
  private quantified(e: Element, els: Element[], n: number, top: boolean): Shape {
    const b = e.body;
    if (e.min === 1 && e.max === 1) return b;
    const span = e.max - e.min;
    if (e.max === Infinity || span >= OPEN_SPAN) {
      // A repetition without a small limit. Its body must match in one way only.
      if (b.open > 0 || b.pinned) throw new FormulaError("Nested repetition like (a+)+ is not allowed");
      if (b.ways > 1) throw new FormulaError(b.alt ? "Repeated alternation like (a|aa)* is not allowed" : "Nested repetition like (a+)+ is not allowed");
      return this.pin(els, n, top) ? { ways: 1, open: 0, pinned: true, alt: false } : { ways: 1, open: 1, pinned: false, alt: false };
    }
    // A counted or optional part: every count is one more way to match.
    let ways = 0;
    for (let k = e.min; k <= e.max && ways <= MAX_WAYS; k++) ways += b.ways === 1 ? 1 : b.ways ** k;
    if (ways > MAX_WAYS) throw new FormulaError("The pattern has too many optional parts");
    return { ways, open: b.open * e.max, pinned: b.pinned, alt: b.alt };
  }

  /** True when the text gives the repetition at `n` only one possible end: its atom matches one character, and no
   *  character that it matches can start what follows. Then the repetition always takes the longest run, and each
   *  shorter try fails in one step. What follows: atoms of one character up to the first that is not optional, `$`, or
   *  the end of the pattern. */
  private pin(els: Element[], n: number, top: boolean): boolean {
    const e = els[n];
    if (e.kind !== "char" || this.noPins) return false;
    for (let j = n + 1; j < els.length; j++) {
      const f = els[j];
      if (f.kind === "end") return true;
      if (f.kind !== "char" || !this.disjoint(e.src, f.src)) return false;
      if (f.min >= 1) return true;
    }
    // At the end of the pattern (or of one of its alternatives), the first try is a match.
    return top;
  }

  private disjoint(a: string, b: string): boolean {
    const x = this.set(a), y = this.set(b);
    if (x.wide && y.wide) return false;
    for (let c = 0; c < 128; c++) if (x.ascii[c] && y.ascii[c]) return false;
    return true;
  }

  /** The characters an atom matches: the ASCII ones exactly (the engine is asked), and whether it can match others. */
  private set(src: string): { ascii: boolean[]; wide: boolean } {
    let s = this.sets.get(src);
    if (!s) {
      const re = new RegExp(`^${src}$`, "u");
      s = { ascii: Array.from({ length: 128 }, (_, c) => re.test(String.fromCharCode(c))), wide: wide(src) };
      this.sets.set(src, s);
    }
    return s;
  }

  private element(): Element {
    const p = this.p;
    const start = this.i;
    const c = p[this.i++];
    let kind: Element["kind"] = "char";
    let body = ONE;
    if (c === "(") {
      kind = "other";
      if (p[this.i] === "?") {
        this.i++;
        if (p[this.i] === "<" && p[this.i + 1] !== "=" && p[this.i + 1] !== "!") this.i = p.indexOf(">", this.i) + 1; // (?<name>
        else if (p[this.i] === "<") this.i += 2; // (?<= (?<!
        else if (p[this.i] === ":" || p[this.i] === "=" || p[this.i] === "!") this.i++;
        else {
          // Modifiers: (?i:…)
          const colon = p.indexOf(":", this.i);
          this.noPins = true;
          this.i = colon < 0 ? p.length : colon + 1;
        }
      }
      body = this.alternatives(false);
      this.i++; // ")"
    } else if (c === "[") {
      while (this.i < p.length && p[this.i] !== "]") this.i += p[this.i] === "\\" ? 2 : 1;
      this.i++;
    } else if (c === "\\") {
      const e = p[this.i++];
      if ((e === "u" || e === "p" || e === "P") && p[this.i] === "{") this.i = p.indexOf("}", this.i) + 1;
      else if (e === "u") this.i += 4;
      else if (e === "x") this.i += 2;
      else if (e === "c") this.i++;
      else if (e === "k" || (e >= "1" && e <= "9")) throw new FormulaError("Back references like \\1 or \\k<name> are not allowed in a pattern");
      else if (e === "b" || e === "B") kind = "other";
    } else if (c === "^") kind = "start";
    else if (c === "$") kind = "end";
    else if (c >= "\ud800" && c <= "\udbff") this.i++; // one character outside the BMP is two units
    const src = p.slice(start, this.i);
    let min = 1, max = 1;
    const q = p[this.i];
    if (q === "*" || q === "+" || q === "?") {
      this.i++;
      min = q === "+" ? 1 : 0;
      max = q === "?" ? 1 : Infinity;
    } else if (q === "{") {
      const close = p.indexOf("}", this.i);
      const [lo, hi] = p.slice(this.i + 1, close).split(",");
      min = Number(lo);
      max = hi === undefined ? min : hi.trim() === "" ? Infinity : Number(hi);
      this.i = close + 1;
    }
    if ((min !== 1 || max !== 1) && p[this.i] === "?") this.i++; // lazy
    return { kind, src, min, max, body };
  }
}

/** True when an atom of one character can match a character outside ASCII. The answer errs to true. */
function wide(src: string): boolean {
  // eslint-disable-next-line no-control-regex
  if (/[^\x00-\x7f]/.test(src)) return true;
  if (src === ".") return true;
  const ascii = (e: string): boolean => "dwtnrfv0".includes(e) || !/[A-Za-z0-9]/.test(e);
  if (src[0] === "\\") return !ascii(src[1]);
  if (src[0] === "[") {
    if (src[1] === "^") return true;
    for (let i = 1; i < src.length - 1; i++) {
      if (src[i] !== "\\") continue;
      const e = src[++i];
      if (e !== "b" && !ascii(e)) return true;
    }
    return false;
  }
  return false;
}

const factorial = (n: number): number => (n <= 1 ? 1 : n * factorial(n - 1));

export interface SafePattern {
  re: RegExp;
  /** The longest text the pattern tests. */
  limit: number;
  /** The work of a test of a text of n characters, in units of MAX_REGEX_WORK. */
  cost: (n: number) => number;
}

const cache = new Map<string, SafePattern | FormulaError>();

/** The compiled pattern and the longest text that it can test in a short time. Throws FormulaError for a pattern
 *  that is not valid or that can take too long. */
export function safeRegExp(pattern: string): SafePattern {
  const hit = cache.get(pattern);
  if (hit instanceof FormulaError) throw hit;
  if (hit) return hit;
  let out: SafePattern | FormulaError;
  try {
    out = check(pattern);
  } catch (e) {
    if (!(e instanceof FormulaError)) throw e;
    out = e;
  }
  if (cache.size > 500) cache.clear();
  if (pattern.length <= MAX_PATTERN) cache.set(pattern, out);
  if (out instanceof FormulaError) throw out;
  return out;
}

function check(pattern: string): SafePattern {
  if (pattern.length > MAX_PATTERN) throw new FormulaError("Pattern is too long");
  let re: RegExp;
  try {
    re = new RegExp(pattern, "u");
  } catch (e) {
    throw new FormulaError(`Bad pattern: ${(e as Error).message}`);
  }
  // The pattern is valid, so the reader can trust its syntax.
  const s = new Reader(pattern).alternatives(true);
  if (s.ways > MAX_WAYS) throw new FormulaError("The pattern has too many optional parts");
  if (s.open > MAX_OPEN) throw new FormulaError("The pattern has too many repetitions (+ or *) in sequence");
  const k = s.open + (s.pinned ? 1 : 0) + (s.anchored ? 0 : 1);
  const budget = k <= 2 ? STEPS_SIMPLE : STEPS;
  // Measured: with k = 2, 256 ways take about four times the estimate at the limit; 64 ways or fewer take it.
  const weight = k <= 2 ? s.ways * Math.max(1, s.ways / WAYS_SIMPLE) : s.ways;
  let limit = MAX_SUBJECT;
  if (k >= 2) limit = Math.min(MAX_SUBJECT, Math.floor(((budget / weight) * factorial(k)) ** (1 / k)));
  const power = Math.max(1, k);
  const cost = (n: number) => (weight * Math.max(1, n) ** power) / factorial(power) / budget;
  return { re, limit, cost };
}

/** Test `text` against `pattern`. A text longer than MAX_SUBJECT is cut, as before. A text longer than a lower limit
 *  of the pattern is refused: a cut text would give a wrong answer without a sign. */
export function regexTest(text: string, pattern: string, meter?: RegexMeter): boolean {
  const { re, limit, cost } = safeRegExp(pattern);
  if (text.length > MAX_SUBJECT) text = text.slice(0, MAX_SUBJECT);
  if (text.length > limit) throw new FormulaError(`The text is too long for this pattern (up to ${limit.toLocaleString("en-US")} characters)`);
  if (meter) {
    meter.regexWork += cost(text.length);
    if (meter.regexWork > MAX_REGEX_WORK) throw new FormulaError("Formula does too much pattern matching (REGEXMATCH). A pattern that starts with ^ costs less, and a shorter text too");
  }
  return re.test(text);
}
