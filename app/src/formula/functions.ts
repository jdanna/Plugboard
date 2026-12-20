/** Formula function library (formula/functions.py). Each function receives evaluated arguments; names in LAZY are
 *  evaluated by the Evaluator itself. */
import {
  Day, DateTime, FormulaError, asDateTime, checkYear, daysInMonth, flatten, formatFixedGrouped, isBlank, isDateLike, maxOf,
  minOf, pad2,
  toBool, toDate, toNumber, toText,
} from "./values";
import { parseLooseDate, parseOrder } from "./parseDate";
import { regexTest } from "./regex";

export type Rng = () => number;
type Fn = (args: unknown[], rng?: Rng) => unknown;

/** The longest text one function gives. */
export const MAX_TEXT = 100_000;
export const FUNCTIONS: Record<string, Fn> = {};
export const DOCS: Record<string, string> = {};

function fn(name: string, doc: string, f: Fn): void {
  FUNCTIONS[name] = f;
  DOCS[name] = doc;
}

function arity(name: string, args: unknown[], lo: number, hi: number = lo): void {
  if (args.length < lo || (hi >= 0 && args.length > hi)) {
    const want = lo === hi ? `${lo}` : hi < 0 ? `${lo}+` : `${lo}-${hi}`;
    throw new FormulaError(`${name}() takes ${want} argument(s), got ${args.length}`);
  }
}

const nums = (args: unknown[]) => flatten(args).filter((a) => !isBlank(a)).map((a) => toNumber(a));
const int = (n: number) => Math.trunc(n);

// ── math ──
fn("SUM", "SUM(a, b, …) – add numbers or lists", (a) => nums(a).reduce((s, x) => s + x, 0));
const avg: Fn = (a) => {
  const n = nums(a);
  return n.length ? n.reduce((s, x) => s + x, 0) / n.length : 0;
};
fn("AVG", "AVG(a, b, …) – average", avg);
FUNCTIONS.AVERAGE = avg;
fn("MIN", "MIN(a, b, …)", (a) => {
  const n = nums(a);
  return n.length ? minOf(n) : 0;
});
fn("MAX", "MAX(a, b, …)", (a) => {
  const n = nums(a);
  return n.length ? maxOf(n) : 0;
});
fn("COUNT", "COUNT(list, …) – number of non-empty values", (a) => flatten(a).filter((x) => !isBlank(x)).length);
fn("ROUND", "ROUND(n, digits=0)", (a) => {
  arity("ROUND", a, 1, 2);
  // Floats carry ~15 significant digits; a bigger exponent only costs time.
  const digits = a.length > 1 ? Math.max(-15, Math.min(15, int(toNumber(a[1])))) : 0;
  const q = 10 ** digits;
  const x = toNumber(a[0]) * q;
  return (x >= 0 ? Math.floor(x + 0.5) : -Math.floor(-x + 0.5)) / q;
});
fn("FLOOR", "FLOOR(n)", (a) => {
  arity("FLOOR", a, 1);
  return Math.floor(toNumber(a[0]));
});
fn("CEIL", "CEIL(n)", (a) => {
  arity("CEIL", a, 1);
  return Math.ceil(toNumber(a[0]));
});
fn("ABS", "ABS(n)", (a) => {
  arity("ABS", a, 1);
  return Math.abs(toNumber(a[0]));
});
fn("SQRT", "SQRT(n)", (a) => {
  arity("SQRT", a, 1);
  const v = toNumber(a[0]);
  if (v < 0) throw new FormulaError("SQRT() of a negative number");
  return Math.sqrt(v);
});
fn("POWER", "POWER(base, exp)", (a) => {
  arity("POWER", a, 2);
  const b = toNumber(a[0]);
  const e = toNumber(a[1]);
  if (b === 0 && e < 0) throw new FormulaError("POWER(): 0.0 cannot be raised to a negative power");
  const r = b ** e;
  if (Number.isNaN(r)) throw new FormulaError("POWER() result is not a real number");
  if (!Number.isFinite(r)) throw new FormulaError("POWER(): (34, 'Numerical result out of range')");
  return r;
});
const mod = (x: number, y: number) => x - y * Math.floor(x / y);
fn("MOD", "MOD(a, b)", (a) => {
  arity("MOD", a, 2);
  const b = toNumber(a[1]);
  if (b === 0) throw new FormulaError("MOD() by zero");
  return mod(toNumber(a[0]), b);
});
const number: Fn = (a) => {
  arity("NUMBER", a, 1);
  return toNumber(a[0], { strict: true });
};
fn("NUMBER", "NUMBER(text) – parse a number", number);
FUNCTIONS.VALUE = number;

// ── text ──
fn("CONCAT", "CONCAT(a, b, …) – join as text", (a) => a.map(toText).join(""));
fn("JOIN", "JOIN(list, separator=', ')", (a) => {
  arity("JOIN", a, 1, 2);
  const sep = a.length > 1 ? toText(a[1]) : ", ";
  const items = flatten(Array.isArray(a[0]) ? a[0] : [a[0]]).filter((x) => !isBlank(x));
  // Checked before the join: the separators alone can make a text that does not fit in memory.
  if (sep.length * Math.max(0, items.length - 1) > MAX_TEXT) throw new FormulaError("Text result is too long");
  return items.map(toText).join(sep);
});
fn("TEXT", "TEXT(value) – convert to text", (a) => {
  arity("TEXT", a, 1);
  return toText(a[0]);
});
fn("UPPER", "UPPER(text)", (a) => {
  arity("UPPER", a, 1);
  return toText(a[0]).toUpperCase();
});
fn("LOWER", "LOWER(text)", (a) => {
  arity("LOWER", a, 1);
  return toText(a[0]).toLowerCase();
});
/** Python's str.title(): a letter after a non-letter is upper case, every other letter lower case. */
export function pyTitle(s: string): string {
  let prevLetter = false;
  let out = "";
  for (const ch of s) {
    const letter = /\p{L}/u.test(ch);
    out += letter ? (prevLetter ? ch.toLowerCase() : ch.toUpperCase()) : ch;
    prevLetter = letter;
  }
  return out;
}
fn("TITLE", "TITLE(text) – Title Case", (a) => {
  arity("TITLE", a, 1);
  return pyTitle(toText(a[0]));
});
fn("TRIM", "TRIM(text)", (a) => {
  arity("TRIM", a, 1);
  return toText(a[0]).split(/\s+/).filter(Boolean).join(" ");
});
fn("LEN", "LEN(text_or_list)", (a) => {
  arity("LEN", a, 1);
  if (Array.isArray(a[0])) return a[0].length;
  return [...toText(a[0])].length;
});
fn("LEFT", "LEFT(text, n)", (a) => {
  arity("LEFT", a, 2);
  return [...toText(a[0])].slice(0, Math.max(0, int(toNumber(a[1])))).join("");
});
fn("RIGHT", "RIGHT(text, n)", (a) => {
  arity("RIGHT", a, 2);
  const n = Math.max(0, int(toNumber(a[1])));
  return n ? [...toText(a[0])].slice(-n).join("") : "";
});
fn("MID", "MID(text, start, length) – start is 1-based", (a) => {
  arity("MID", a, 3);
  const s = Math.max(1, int(toNumber(a[1]))) - 1;
  return [...toText(a[0])].slice(s, s + Math.max(0, int(toNumber(a[2])))).join("");
});
const replace: Fn = (a) => {
  arity("REPLACE", a, 3);
  const find = toText(a[1]);
  const text = toText(a[0]);
  const rep = toText(a[2]);
  // Checked before the join: many matches with a long replacement make a text that does not fit in memory.
  const room = (matches: number): void => {
    if (text.length + matches * rep.length > MAX_TEXT) throw new FormulaError("Text result is too long");
  };
  if (find === "") {
    // Python's str.replace with "" inserts between every character.
    room(text.length + 1);
    return rep + [...text].join(rep) + (text ? rep : "");
  }
  const parts = text.split(find);
  room(parts.length - 1);
  return parts.join(rep);
};
fn("REPLACE", "REPLACE(text, find, replacement)", replace);
FUNCTIONS.SUBSTITUTE = replace;
fn("CONTAINS", "CONTAINS(text_or_list, search)", (a) => {
  arity("CONTAINS", a, 2);
  const needle = toText(a[1]).toLowerCase();
  if (Array.isArray(a[0])) return flatten(a[0]).some((x) => toText(x).toLowerCase() === needle);
  return toText(a[0]).toLowerCase().includes(needle);
});
fn("STARTSWITH", "STARTSWITH(text, prefix)", (a) => {
  arity("STARTSWITH", a, 2);
  return toText(a[0]).toLowerCase().startsWith(toText(a[1]).toLowerCase());
});
fn("ENDSWITH", "ENDSWITH(text, suffix)", (a) => {
  arity("ENDSWITH", a, 2);
  return toText(a[0]).toLowerCase().endsWith(toText(a[1]).toLowerCase());
});
fn("FIND", "FIND(search, text) – 1-based position or 0", (a) => {
  arity("FIND", a, 2);
  const hay = toText(a[1]);
  const i = hay.indexOf(toText(a[0]));
  return i < 0 ? 0 : [...hay.slice(0, i)].length + 1;
});
fn("SPLIT", "SPLIT(text, separator) – returns a list", (a) => {
  arity("SPLIT", a, 2);
  const sep = toText(a[1]);
  return sep ? toText(a[0]).split(sep).map((p) => p.trim()) : [...toText(a[0])];
});

// A JavaScript regular expression has no time limit. regex.ts refuses the patterns that can take too long.
fn("REGEXMATCH", "REGEXMATCH(text, pattern)", (a) => {
  arity("REGEXMATCH", a, 2);
  return regexTest(toText(a[0]), toText(a[1]));
});
fn("REPEAT", "REPEAT(text, n)", (a) => {
  arity("REPEAT", a, 2);
  const text = toText(a[0]);
  const n = Math.min(1000, Math.max(0, int(toNumber(a[1]))));
  if (text.length * n > MAX_TEXT) throw new FormulaError("Text result is too long");
  return text.repeat(n);
});
fn("FORMAT", "FORMAT(number, decimals=2, prefix='', suffix='')", (a) => {
  arity("FORMAT", a, 1, 4);
  const decimals = a.length > 1 ? Math.min(20, int(toNumber(a[1]))) : 2;
  const prefix = a.length > 2 ? toText(a[2]) : "";
  const suffix = a.length > 3 ? toText(a[3]) : "";
  return `${prefix}${formatFixedGrouped(toNumber(a[0]), Math.max(0, decimals))}${suffix}`;
});

const RANDOM_CHARS: Record<string, string> = { numbers: "0123456789", letters: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789" };
fn("RANDOMID", 'RANDOMID(length, kind="numbers") – a random code: "numbers" (digits) or "letters" (letters and digits); '
  + "the same for an item in a Formula column, new each run in an automation; not checked for uniqueness", (a, rng) => {
  arity("RANDOMID", a, 1, 2);
  const n = toNumber(a[0]);
  if (n !== int(n) || n < 1 || n > 64) throw new FormulaError("RANDOMID() length must be a whole number from 1 to 64");
  const kind = a.length > 1 && !isBlank(a[1]) ? toText(a[1]).trim().toLowerCase() : "numbers";
  if (!(kind in RANDOM_CHARS)) throw new FormulaError('RANDOMID() kind must be "numbers" or "letters"');
  const chars = RANDOM_CHARS[kind];
  // The seeded path must stay as it is: a Formula column's stored codes come from it.
  const pick = rng ? () => Math.floor(rng() * chars.length) : () => secureIndex(chars.length);
  let out = "";
  for (let i = 0; i < n; i++) out += chars[pick()];
  return out;
});

// ── logic ──
fn("AND", "AND(a, b, …)", (a) => a.every(toBool));
fn("OR", "OR(a, b, …)", (a) => a.some(toBool));
fn("NOT", "NOT(a)", (a) => {
  arity("NOT", a, 1);
  return !toBool(a[0]);
});
fn("ISBLANK", "ISBLANK(value)", (a) => {
  arity("ISBLANK", a, 1);
  return isBlank(a[0]);
});
fn("COALESCE", "COALESCE(a, b, …) – first non-empty value", (a) => a.find((x) => !isBlank(x)) ?? null);

// ── lists ──
fn("FIRST", "FIRST(list)", (a) => {
  arity("FIRST", a, 1);
  return Array.isArray(a[0]) ? (a[0].length ? a[0][0] : null) : a[0];
});
fn("LAST", "LAST(list)", (a) => {
  arity("LAST", a, 1);
  return Array.isArray(a[0]) ? (a[0].length ? a[0][a[0].length - 1] : null) : a[0];
});
fn("UNIQUE", "UNIQUE(list)", (a) => {
  const seen = new Set<string>();
  const out: unknown[] = [];
  for (const x of flatten(a)) {
    const k = toText(x);
    if (!seen.has(k)) {
      seen.add(k);
      out.push(x);
    }
  }
  return out;
});
fn("LIST", "LIST(a, b, …) – build a list", (a) => [...a]);

// ── dates ──
fn("TODAY", "TODAY()", () => Day.fromUtcMs(Date.now()));
fn("NOW", "NOW()", () => new DateTime(Math.floor(Date.now() / 1000) * 1000, 0));
fn("DATE", "DATE(year, month, day) or DATE(text)", (a) => {
  if (a.length === 1) return toDate(a[0]);
  arity("DATE", a, 3);
  const y = int(toNumber(a[0]));
  const m = int(toNumber(a[1]));
  const d = int(toNumber(a[2]));
  if (y < 1 || y > 9999) throw new FormulaError(`year ${y} is out of range`);
  if (m < 1 || m > 12) throw new FormulaError("month must be in 1..12");
  if (d < 1 || d > daysInMonth(y, m)) throw new FormulaError("day is out of range for month");
  return new Day(y, m, d);
});
fn(
  "TODATE",
  "TODATE(text, order='MDY') – read a date from text: 2026-03-04, 3/4/2026, March 4, 2026; order 'DMY' reads 3/4 as 3 April",
  (a) => {
    arity("TODATE", a, 1, 2);
    return parseLooseDate(a[0], a.length > 1 && !isBlank(a[1]) ? parseOrder(toText(a[1])) : "MDY");
  },
);
const dayDiff = (end: Day | DateTime, start: Day | DateTime) => Math.floor((asDateTime(end).ms - asDateTime(start).ms) / 86400000);
fn("DAYS", "DAYS(end, start) – whole days between two dates", (a) => {
  arity("DAYS", a, 2);
  const end = toDate(a[0]);
  const start = toDate(a[1]);
  if (!end || !start) return null;
  return dayDiff(end, start);
});
fn("HOURS", "HOURS(end, start) – hours between two date-times", (a) => {
  arity("HOURS", a, 2);
  const end = toDate(a[0]);
  const start = toDate(a[1]);
  if (!end || !start) return null;
  return (asDateTime(end).ms - asDateTime(start).ms) / 3600000;
});

/** date + timedelta(days=n): a Day moves by whole days (Python drops the rest), a DateTime by the exact time. */
export function addDays(d: Day | DateTime, n: number): Day | DateTime {
  if (d instanceof Day) return d.addDays(n);
  return d.addMs(Math.round(n * 86400000));
}

fn("DATEADD", "DATEADD(date, amount, unit='days') – unit: days|weeks|months|years|hours", (a) => {
  arity("DATEADD", a, 2, 3);
  const d = toDate(a[0]);
  if (!d) return null;
  const n = toNumber(a[1]);
  const unit = a.length > 2 ? toText(a[2]).toLowerCase() : "days";
  if (["day", "days", "d"].includes(unit)) return addDays(d, n);
  if (["week", "weeks", "w"].includes(unit)) return addDays(d, n * 7);
  if (["hour", "hours", "h"].includes(unit)) return asDateTime(d).addMs(Math.round(n * 3600000));
  if (["month", "months", "m", "year", "years", "y"].includes(unit)) {
    const months = int(n) * (unit.startsWith("y") ? 12 : 1);
    const total = d.m - 1 + months;
    const year = d.y + Math.floor(total / 12);
    checkYear(year);
    const month = (((total % 12) + 12) % 12) + 1;
    const day = Math.min(d.d, daysInMonth(year, month));
    if (d instanceof Day) return new Day(year, month, day);
    const wall = Date.UTC(year, month - 1, day, d.hour, d.minute, d.second) + (d.ms % 1000);
    return new DateTime(wall - d.offsetMin * 60000, d.offsetMin);
  }
  throw new FormulaError(`Unknown unit '${unit}'`);
});
fn("YEAR", "YEAR(date)", (a) => {
  const d = a.length ? toDate(a[0]) : null;
  return d ? d.y : null;
});
fn("MONTH", "MONTH(date)", (a) => {
  const d = a.length ? toDate(a[0]) : null;
  return d ? d.m : null;
});
fn("DAY", "DAY(date)", (a) => {
  const d = a.length ? toDate(a[0]) : null;
  return d ? d.d : null;
});
fn("WEEKDAY", "WEEKDAY(date) – 1=Monday … 7=Sunday", (a) => {
  const d = a.length ? toDate(a[0]) : null;
  return d ? d.isoWeekday() : null;
});
fn("FORMATDATE", "FORMATDATE(date, pattern='%Y-%m-%d') – strftime pattern", (a) => {
  arity("FORMATDATE", a, 1, 2);
  const d = toDate(a[0]);
  if (!d) return "";
  return strftime(d, a.length > 1 ? toText(a[1]) : "%Y-%m-%d");
});

const DAY_NAMES = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** Python's strftime for the C-locale directives. */
export function strftime(d: Day | DateTime, pattern: string): string {
  const dt = d instanceof DateTime ? d : null;
  const H = dt ? dt.hour : 0;
  const M = dt ? dt.minute : 0;
  const S = dt ? dt.second : 0;
  const wd = d.isoWeekday();
  const jan1 = Date.UTC(d.y, 0, 1);
  const yday = Math.floor((Date.UTC(d.y, d.m - 1, d.d) - jan1) / 86400000) + 1;
  const map: Record<string, () => string> = {
    Y: () => String(d.y).padStart(4, "0"),
    y: () => pad2(d.y % 100),
    m: () => pad2(d.m),
    d: () => pad2(d.d),
    e: () => String(d.d).padStart(2, " "),
    H: () => pad2(H),
    I: () => pad2(H % 12 || 12),
    M: () => pad2(M),
    S: () => pad2(S),
    p: () => (H < 12 ? "AM" : "PM"),
    A: () => DAY_NAMES[wd - 1],
    a: () => DAY_NAMES[wd - 1].slice(0, 3),
    B: () => MONTH_NAMES[d.m - 1],
    b: () => MONTH_NAMES[d.m - 1].slice(0, 3),
    h: () => MONTH_NAMES[d.m - 1].slice(0, 3),
    j: () => String(yday).padStart(3, "0"),
    w: () => String(wd % 7),
    u: () => String(wd),
    f: () => (dt ? String((dt.ms % 1000) * 1000).padStart(6, "0") : "000000"),
    z: () => (dt ? dt.offsetText().replace(":", "") : ""),
    Z: () => (dt ? (dt.offsetMin === 0 ? "UTC" : dt.offsetText()) : ""),
    F: () => `${String(d.y).padStart(4, "0")}-${pad2(d.m)}-${pad2(d.d)}`,
    D: () => `${pad2(d.m)}/${pad2(d.d)}/${pad2(d.y % 100)}`,
    T: () => `${pad2(H)}:${pad2(M)}:${pad2(S)}`,
    R: () => `${pad2(H)}:${pad2(M)}`,
    // glibc's, which Python's strftime passes these to (C locale).
    U: () => pad2(Math.floor((yday - 1 + 7 - (wd % 7)) / 7)),
    W: () => pad2(Math.floor((yday - 1 + 7 - ((wd + 6) % 7)) / 7)),
    V: () => pad2(iso().week),
    G: () => String(iso().year).padStart(4, "0"),
    g: () => pad2(((iso().year % 100) + 100) % 100),
    C: () => pad2(Math.floor(d.y / 100)),
    c: () => `${DAY_NAMES[wd - 1].slice(0, 3)} ${MONTH_NAMES[d.m - 1].slice(0, 3)} ${String(d.d).padStart(2, " ")} ` +
      `${pad2(H)}:${pad2(M)}:${pad2(S)} ${d.y}`,
    x: () => `${pad2(d.m)}/${pad2(d.d)}/${pad2(d.y % 100)}`,
    X: () => `${pad2(H)}:${pad2(M)}:${pad2(S)}`,
    r: () => `${pad2(H % 12 || 12)}:${pad2(M)}:${pad2(S)} ${H < 12 ? "AM" : "PM"}`,
    k: () => String(H).padStart(2, " "),
    l: () => String(H % 12 || 12).padStart(2, " "),
    P: () => (H < 12 ? "am" : "pm"),
    n: () => "\n",
    t: () => "\t",
    "%": () => "%",
  };
  /** ISO 8601 week and week-year: those of the Thursday in this date's Monday-to-Sunday week. */
  function iso(): { year: number; week: number } {
    const thu = new Date(Date.UTC(d.y, d.m - 1, d.d + 4 - wd));
    const start = Date.UTC(thu.getUTCFullYear(), 0, 1);
    return { year: thu.getUTCFullYear(), week: Math.floor((thu.getTime() - start) / 86400000 / 7) + 1 };
  }
  return pattern.replace(/%(-?)([A-Za-z%])/g, (all, dash: string, c: string) => {
    const f = map[c];
    if (!f) return all;
    const v = f();
    return dash ? v.replace(/^[0 ]+(?=.)/, "") : v;
  });
}

/** A secure random whole number from 0 to n - 1 (n at most 2^32), without bias: a draw in the last, partial block of n
 *  values is drawn again. */
function secureIndex(n: number): number {
  const limit = 2 ** 32 - (2 ** 32 % n);
  const draw = new Uint32Array(1);
  for (;;) {
    crypto.getRandomValues(draw);
    if (draw[0] < limit) return draw[0] % n;
  }
}

/** A deterministic random source for a seed (Python's random.Random(seed)): FNV-1a of the seed, then mulberry32. */
export function seededRng(seed: string): Rng {
  let h = 0x811c9dc5;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  let t = h;
  return () => {
    t = (t + 0x6d2b79f5) >>> 0;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r;
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

/** Lazily evaluated by the Evaluator. */
export const LAZY = new Set(["IF", "IFS", "SWITCH", "IFERROR"]);
/** Results change with time alone, so formulas calling them aren't kept in rows. */
export const VOLATILE = new Set(["TODAY", "NOW"]);
/** Take the evaluator's random source: seeded per item and column in a Formula column, so its value stays put. */
export const SEEDED = new Set(["RANDOMID"]);
Object.assign(DOCS, {
  IF: "IF(condition, then, else)",
  IFS: "IFS(cond1, value1, cond2, value2, …, [default])",
  SWITCH: "SWITCH(value, case1, result1, …, [default])",
  IFERROR: "IFERROR(value, fallback)",
});

export { isDateLike };
