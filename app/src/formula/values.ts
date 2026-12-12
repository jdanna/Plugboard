/** Coercions between formula values (formula/values.py): null, boolean, number, string, list, Day (a date), DateTime
 *  (an aware date-time), and objects. Python's date/datetime become the Day/DateTime classes below; Python's int and float
 *  are both JS numbers (they print the same through `formatNumber`). */

export class FormulaError extends Error {}

/** The years a moved date may have (Python's `date`): a year outside them is not read back as a date. */
export const MIN_YEAR = 1;
export const MAX_YEAR = 9999;

/** Throws when `ms` is not a time, or its year (in UTC) is outside MIN_YEAR to MAX_YEAR. */
function checkMs(ms: number): void {
  if (!Number.isFinite(ms)) throw new FormulaError("Date is out of range");
  checkYear(new Date(ms).getUTCFullYear());
}

/** Throws when `y` is outside MIN_YEAR to MAX_YEAR (also NaN). */
export function checkYear(y: number): void {
  if (!(y >= MIN_YEAR && y <= MAX_YEAR)) throw new FormulaError("Date is out of range");
}

/** A calendar date (Python's `date`). */
export class Day {
  constructor(readonly y: number, readonly m: number, readonly d: number) {}
  static fromIso(s: string): Day {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
    if (!m) throw new RangeError(`bad date ${s}`);
    const d = new Day(+m[1], +m[2], +m[3]);
    if (d.m < 1 || d.m > 12 || d.d < 1 || d.d > daysInMonth(d.y, d.m)) throw new RangeError("day is out of range for month");
    return d;
  }
  static fromUtcMs(ms: number): Day {
    const t = new Date(ms);
    return new Day(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate());
  }
  /** Midnight UTC, in ms. */
  get ms(): number {
    return Date.UTC(this.y, this.m - 1, this.d);
  }
  iso(): string {
    return `${String(this.y).padStart(4, "0")}-${pad2(this.m)}-${pad2(this.d)}`;
  }
  addDays(n: number): Day {
    const ms = this.ms + Math.floor(n) * 86400000;
    checkMs(ms);
    return Day.fromUtcMs(ms);
  }
  /** 1 = Monday … 7 = Sunday. */
  isoWeekday(): number {
    const w = new Date(this.ms).getUTCDay();
    return w === 0 ? 7 : w;
  }
  toJSON(): string {
    return this.iso();
  }
  toString(): string {
    return this.iso();
  }
}

/** An aware date-time (Python's `datetime` with tzinfo): an instant plus the UTC offset it's shown in. */
export class DateTime {
  constructor(readonly ms: number, readonly offsetMin = 0) {}
  static parse(s: string): DateTime {
    const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?\s*(Z|[+-]\d{2}:?\d{2})?$/i.exec(s.trim());
    if (!m) throw new RangeError(`bad datetime ${s}`);
    const frac = m[7] ? Number(`0.${m[7]}`) * 1000 : 0;
    let off = 0;
    if (m[8] && m[8].toUpperCase() !== "Z") {
      const sign = m[8][0] === "-" ? -1 : 1;
      const digits = m[8].slice(1).replace(":", "");
      off = sign * (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2)));
    }
    const local = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], m[6] ? +m[6] : 0) + Math.round(frac);
    return new DateTime(local - off * 60000, off);
  }
  /** The wall-clock fields in its own offset. */
  private get wall(): Date {
    return new Date(this.ms + this.offsetMin * 60000);
  }
  get y(): number { return this.wall.getUTCFullYear(); }
  get m(): number { return this.wall.getUTCMonth() + 1; }
  get d(): number { return this.wall.getUTCDate(); }
  get hour(): number { return this.wall.getUTCHours(); }
  get minute(): number { return this.wall.getUTCMinutes(); }
  get second(): number { return this.wall.getUTCSeconds(); }
  date(): Day {
    return new Day(this.y, this.m, this.d);
  }
  isoWeekday(): number {
    const w = this.wall.getUTCDay();
    return w === 0 ? 7 : w;
  }
  addMs(n: number): DateTime {
    const ms = this.ms + n;
    checkMs(ms + this.offsetMin * 60000);
    return new DateTime(ms, this.offsetMin);
  }
  offsetText(): string {
    const o = this.offsetMin;
    const s = o < 0 ? "-" : "+";
    const a = Math.abs(o);
    return `${s}${pad2(Math.floor(a / 60))}:${pad2(a % 60)}`;
  }
  /** Python's isoformat(timespec="minutes"). */
  isoMinutes(): string {
    const w = this.wall;
    return `${w.toISOString().slice(0, 16)}${this.offsetText()}`;
  }
  /** Python's isoformat(). */
  iso(): string {
    const w = this.wall;
    const msPart = w.getUTCMilliseconds();
    const base = w.toISOString().slice(0, 19);
    return `${base}${msPart ? `.${String(msPart * 1000).padStart(6, "0")}` : ""}${this.offsetText()}`;
  }
  toJSON(): string {
    return this.iso();
  }
  toString(): string {
    return this.iso();
  }
}

export function isDateLike(v: unknown): v is Day | DateTime {
  return v instanceof Day || v instanceof DateTime;
}

export function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

export function daysInMonth(y: number, m: number): number {
  return [31, isLeap(y) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1];
}

export function isLeap(y: number): boolean {
  return y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
}

export function isBlank(v: unknown): boolean {
  return v === null || v === undefined || v === "" || (Array.isArray(v) && v.length === 0);
}

export function toNumber(v: unknown, opts: { strict?: boolean } = {}): number {
  if (v === null || v === undefined || v === "") return 0;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "number") return v;
  if (Array.isArray(v)) {
    if (v.length === 1) return toNumber(v[0], opts);
    return v.reduce((s: number, x) => s + toNumber(x), 0);
  }
  if (typeof v === "string") {
    let s = v.trim().replaceAll(",", "");
    for (const sym of ["$", "€", "£", "%"]) s = s.replaceAll(sym, "");
    const n = parseFloatStrict(s);
    if (n === null) {
      if (opts.strict) throw new FormulaError(`'${v}' is not a number`);
      return 0;
    }
    return n;
  }
  if (isDateLike(v)) throw new FormulaError("Cannot use a date as a number; try DAYS() or DATEADD()");
  throw new FormulaError(`Cannot convert ${typeof v} to a number`);
}

/** Python's float(s): the whole (trimmed) text must be a number; also inf/nan words. */
export function parseFloatStrict(s: string): number | null {
  const t = s.trim();
  if (/^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(t.replaceAll("_", ""))) return Number(t.replaceAll("_", ""));
  const low = t.toLowerCase();
  if (["inf", "+inf", "infinity", "+infinity"].includes(low)) return Infinity;
  if (["-inf", "-infinity"].includes(low)) return -Infinity;
  if (["nan", "+nan", "-nan"].includes(low)) return NaN;
  return null;
}

/** A finite double's exact decimal value: its sign, integer digits and fraction digits (no trailing zeros). Python
 *  formats floats from this exact value, rounding half to even; `toFixed`/`toExponential` round a tie away from zero
 *  (2.25 → "2.3" where Python gives "2.2"), so formatting goes through here instead. */
function exactDecimal(x: number): { neg: boolean; int: string; frac: string } {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, x);
  const hi = view.getUint32(0), lo = view.getUint32(4);
  const neg = hi >>> 31 === 1;
  const e = (hi >>> 20) & 0x7ff;
  let m = (BigInt(hi & 0xfffff) << 32n) | BigInt(lo);
  let exp = -1074;
  if (e !== 0) {
    m |= 1n << 52n;
    exp = e - 1075;
  }
  if (exp >= 0) return { neg, int: (m << BigInt(exp)).toString(), frac: "" };
  const k = -exp; // m / 2^k = m·5^k / 10^k
  const digits = (m * 5n ** BigInt(k)).toString().padStart(k + 1, "0");
  return { neg, int: digits.slice(0, -k).replace(/^0+(?=\d)/, ""), frac: digits.slice(-k).replace(/0+$/, "") };
}

/** `kept` (a digit string as a BigInt) rounded half to even by the digits that follow it. */
function roundHalfEven(kept: bigint, rest: string): bigint {
  if (!rest) return kept;
  const first = rest[0];
  const up = first > "5" || (first === "5" && (/[1-9]/.test(rest.slice(1)) || kept % 2n === 1n));
  return up ? kept + 1n : kept;
}

/** Python's `f"{x:.{d}f}"` (finite x): `d` decimals, rounded half to even, a minus sign kept on a negative zero. */
export function pyFixed(x: number, d: number): string {
  const { neg, int, frac } = exactDecimal(x);
  const n = roundHalfEven(BigInt(int + frac.slice(0, d).padEnd(d, "0")), frac.slice(d));
  const s = n.toString().padStart(d + 1, "0");
  return (neg ? "-" : "") + (d ? `${s.slice(0, -d)}.${s.slice(-d)}` : s);
}

/** Python's `f"{x:.{p}g}"`. */
export function formatG(x: number, p: number): string {
  if (Number.isNaN(x)) return "nan";
  if (!Number.isFinite(x)) return x > 0 ? "inf" : "-inf";
  if (x === 0) return Object.is(x, -0) ? "-0" : "0";
  p = Math.max(1, p);
  const { neg, int, frac } = exactDecimal(x);
  // The significant digits and the exponent X of the first one (value = d.ddd × 10^X), rounded to p digits.
  let X: number, sig: string;
  if (int !== "0") {
    X = int.length - 1;
    sig = int + frac;
  } else {
    const zeros = /^0*/.exec(frac)![0].length;
    X = -(zeros + 1);
    sig = frac.slice(zeros);
  }
  let digits = roundHalfEven(BigInt(sig.slice(0, p).padEnd(p, "0")), sig.slice(p)).toString();
  if (digits.length > p) {
    digits = digits.slice(0, p); // 9.99… rounded up to 10.0…
    X += 1;
  }
  const sign = neg ? "-" : "";
  const trim = (s: string) => (s.includes(".") ? s.replace(/0+$/, "").replace(/\.$/, "") : s);
  if (X >= -4 && X < p) {
    const s = X >= 0 ? `${digits.slice(0, X + 1)}.${digits.slice(X + 1)}` : `0.${"0".repeat(-X - 1)}${digits}`;
    return sign + trim(s);
  }
  return `${sign}${trim(`${digits[0]}.${digits.slice(1)}`)}e${X < 0 ? "-" : "+"}${String(Math.abs(X)).padStart(2, "0")}`;
}

export function formatNumber(f: number): string {
  if (!Number.isFinite(f)) return "";
  if (f === Math.trunc(f) && Math.abs(f) < 1e15) return String(Math.trunc(f) === 0 ? 0 : Math.trunc(f));
  return formatG(f, 10);
}

/** Python's `f"{x:,.{d}f}"`: fixed decimals with thousands separators. */
export function formatFixedGrouped(x: number, d: number): string {
  if (Number.isNaN(x)) return "nan";
  if (!Number.isFinite(x)) return x > 0 ? "inf" : "-inf";
  const s = pyFixed(x, d);
  const neg = s.startsWith("-");
  const [int, frac] = (neg ? s.slice(1) : s).split(".");
  const grouped = int.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const out = frac !== undefined ? `${grouped}.${frac}` : grouped;
  return neg ? `-${out}` : out;
}

/** A number as a column shows it: fixed decimals with thousands separators, or automatic; percent columns get a % unless
 *  they have their own suffix. */
export function formatNumeric(value: unknown, decimals: number | null | undefined, prefix: string | null = "", suffix: string | null = "", percent = false): string {
  const v = Number(value);
  const body = decimals !== null && decimals !== undefined ? formatFixedGrouped(v, decimals) : formatNumber(v);
  return `${prefix || ""}${body}${suffix || (percent ? "%" : "")}`;
}

/** Validate a column config's `decimals` in place: null (automatic) or 0–10. */
export function clampDecimals(cfg: Record<string, any>): Record<string, any> {
  if (cfg.decimals !== null && cfg.decimals !== undefined) cfg.decimals = Math.max(0, Math.min(10, Math.trunc(Number(cfg.decimals))));
  return cfg;
}

/** Sort numbers first, by value, then everything else by `text(value)`. */
export function numericSortKey(value: unknown, text: (v: unknown) => string): [number, number, string] {
  if (typeof value === "number") return [0, value, ""];
  return [1, 0, text(value)];
}

export function toText(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "number") return formatNumber(v);
  if (v instanceof DateTime) return v.isoMinutes();
  if (v instanceof Day) return v.iso();
  if (Array.isArray(v)) return v.filter((x) => !isBlank(x)).map(toText).join(", ");
  if (typeof v === "object") {
    const o = v as Record<string, unknown>;
    return String(o.title || o.name || o.label || "");
  }
  return String(v);
}

export function toBool(v: unknown): boolean {
  if (typeof v === "boolean") return v;
  if (v === null || v === undefined) return false;
  if (typeof v === "number") return v !== 0;
  if (typeof v === "string") return !["", "false", "0", "no", "off"].includes(v.trim().toLowerCase());
  if (Array.isArray(v)) return v.length > 0;
  return true;
}

export function toDate(v: unknown): Day | DateTime | null {
  if (v === null || v === undefined || v === "") return null;
  if (isDateLike(v)) return v;
  if (Array.isArray(v)) return v.length ? toDate(v[0]) : null;
  if (typeof v === "string") {
    const s = v.trim();
    try {
      if (s.length <= 10) return Day.fromIso(s);
      return DateTime.parse(s);
    } catch {
      throw new FormulaError(`'${v}' is not a date (use YYYY-MM-DD)`);
    }
  }
  throw new FormulaError(`Cannot convert ${typeof v} to a date`);
}

/** Python's _as_datetime: a Day becomes midnight UTC. */
export function asDateTime(d: Day | DateTime): DateTime {
  return d instanceof DateTime ? d : new DateTime(d.ms, 0);
}

export function flatten(args: unknown[]): unknown[] {
  const out: unknown[] = [];
  // No spread: a call takes one argument for each value, and the engine refuses more than about 120,000 of them.
  const add = (list: unknown[]) => {
    for (const a of list) {
      if (Array.isArray(a)) add(a);
      else out.push(a);
    }
  };
  add(args);
  return out;
}

/** The smallest number, as `Math.min(...n)` gives it (NaN when one is NaN), for a list of any length. */
export function minOf(n: number[]): number {
  return n.reduce((m, x) => Math.min(m, x), Infinity);
}

/** The largest number, as `Math.max(...n)` gives it, for a list of any length. */
export function maxOf(n: number[]): number {
  return n.reduce((m, x) => Math.max(m, x), -Infinity);
}

/** Formula result → JSON-safe value. Numbers keep 15 significant digits, which drops binary noise (0.1 + 0.2 is 0.3,
 *  100 * 1.1 is 110) without changing any value a double can tell apart, so filters and sums see what's shown. */
export function toJson(v: unknown): unknown {
  if (typeof v === "number") {
    if (!Number.isFinite(v)) return null;
    const r = Number(v.toPrecision(15));
    return r;
  }
  if (isDateLike(v)) return v.iso();
  if (Array.isArray(v)) return v.map(toJson);
  return v;
}

/** Python's `==` for plain JSON-ish values (deep, order-sensitive for lists, key-insensitive order for objects). */
export function pyEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || a === undefined || b === undefined) return (a ?? null) === (b ?? null);
  if (typeof a === "number" && typeof b === "boolean") return a === (b ? 1 : 0);
  if (typeof a === "boolean" && typeof b === "number") return (a ? 1 : 0) === b;
  if (isDateLike(a) || isDateLike(b)) return isDateLike(a) && isDateLike(b) && a.constructor === b.constructor && a.iso() === b.iso();
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((x, i) => pyEqual(x, b[i]));
  }
  if (typeof a === "object" && typeof b === "object") {
    const ka = Object.keys(a as object);
    const kb = Object.keys(b as object);
    if (ka.length !== kb.length) return false;
    return ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && pyEqual((a as any)[k], (b as any)[k]));
  }
  return false;
}

/** Compare sort keys the way Python compares tuples/lists/numbers/strings. */
export function pyCompare(a: unknown, b: unknown): number {
  if (Array.isArray(a) && Array.isArray(b)) {
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
      const c = pyCompare(a[i], b[i]);
      if (c) return c;
    }
    return a.length - b.length;
  }
  if (typeof a === "boolean") a = a ? 1 : 0;
  if (typeof b === "boolean") b = b ? 1 : 0;
  if (typeof a === "number" && typeof b === "number") return a < b ? -1 : a > b ? 1 : 0;
  if (typeof a === "string" && typeof b === "string") return a < b ? -1 : a > b ? 1 : 0;
  if (isDateLike(a) && isDateLike(b)) return asDateTime(a).ms - asDateTime(b).ms;
  if (a === null || a === undefined) return b === null || b === undefined ? 0 : -1;
  if (b === null || b === undefined) return 1;
  const ta = typeof a;
  const tb = typeof b;
  return ta < tb ? -1 : ta > tb ? 1 : 0;
}
