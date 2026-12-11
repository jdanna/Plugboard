/** TODATE: read a date from text in the usual formats. Pure. It gives a Day when the text has no time, else a DateTime.
 *  A time without a zone is read as UTC, as `DateTime.parse` reads it. The answer never depends on the clock or on the
 *  server's locale, so a formula column's kept value stays right. */
import { DateTime, Day, FormulaError, daysInMonth, isDateLike } from "./values";

export type DateOrder = "MDY" | "DMY";

const MONTHS: Record<string, number> = {};
["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"]
  .forEach((name, i) => {
    MONTHS[name] = i + 1;
    MONTHS[name.slice(0, 3)] = i + 1;
  });
MONTHS.sept = 9;

/** Zone names of RFC 2822, in minutes from UTC. */
const ZONES: Record<string, number> = {
  z: 0, utc: 0, gmt: 0, ut: 0, est: -300, edt: -240, cst: -360, cdt: -300, mst: -420, mdt: -360, pst: -480, pdt: -420,
};

const WEEKDAY = /^(?:mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun)(?:day|sday|nesday|rsday|urday)?\.?,?\s+/i;
const TIME = new RegExp(
  "(?:^|[t\\s,]+|\\s+at\\s+)(\\d{1,2})(?::(\\d{2})(?::(\\d{2})(?:[.,](\\d{1,9}))?)?)?\\s*(a\\.?m\\.?|p\\.?m\\.?)?" +
  "\\s*(z|utc|gmt|ut|[ecmp][sd]t|[+-]\\d{2}:?\\d{2}|[+-]\\d{2})?$", "i",
);
const MAX_LENGTH = 100;

interface Clock {
  h: number;
  min: number;
  s: number;
  ms: number;
  offset: number;
}

export function parseOrder(v: string): DateOrder {
  const o = v.trim().toUpperCase();
  if (o === "MDY" || o === "DMY") return o;
  throw new FormulaError("TODATE: the order is \"MDY\" (month first) or \"DMY\" (day first)");
}

/** Text (or a date) to a date. Blank gives null. */
export function parseLooseDate(v: unknown, order: DateOrder = "MDY"): Day | DateTime | null {
  if (v === null || v === undefined || v === "") return null;
  if (isDateLike(v)) return v;
  if (Array.isArray(v)) return v.length ? parseLooseDate(v[0], order) : null;
  if (typeof v !== "string" && typeof v !== "number") throw new FormulaError(`Cannot convert ${typeof v} to a date`);
  const text = String(v).trim();
  if (!text) return null;
  const bad = () => new FormulaError(`'${text.slice(0, 40)}' is not a date that TODATE can read`);
  if (text.length > MAX_LENGTH) throw bad();

  let rest = text.replace(/\s+/g, " ").replace(WEEKDAY, "");
  let clock: Clock | null = null;
  const t = TIME.exec(rest);
  // A time needs a colon or am/pm: else the last number of "March 4 2026" would be a time.
  if (t && (t[2] !== undefined || t[5]) && t.index > 0) {
    clock = readClock(t, bad);
    rest = rest.slice(0, t.index);
  }
  const day = readDay(rest.replace(/[,\s]+$/, ""), order, bad);
  if (!clock) return day;
  const local = Date.UTC(day.y, day.m - 1, day.d, clock.h, clock.min, clock.s) + clock.ms;
  // Date.UTC reads a year under 100 as 19xx.
  const fixed = day.y < 100 ? new Date(local).setUTCFullYear(day.y) : local;
  return new DateTime(fixed - clock.offset * 60000, clock.offset);
}

function readClock(t: RegExpExecArray, bad: () => FormulaError): Clock {
  let h = Number(t[1]);
  const min = t[2] ? Number(t[2]) : 0;
  const s = t[3] ? Number(t[3]) : 0;
  const ms = t[4] ? Math.round(Number(`0.${t[4]}`) * 1000) : 0;
  const half = t[5]?.replace(/\./g, "").toLowerCase();
  if (half) {
    if (h < 1 || h > 12) throw bad();
    h = (h % 12) + (half === "pm" ? 12 : 0);
  }
  if (h > 23 || min > 59 || s > 59) throw bad();
  let offset = 0;
  const z = t[6]?.toLowerCase();
  if (z) {
    if (z in ZONES) offset = ZONES[z];
    else {
      const digits = z.slice(1).replace(":", "");
      const hours = Number(digits.slice(0, 2));
      const minutes = digits.length > 2 ? Number(digits.slice(2)) : 0;
      if (hours > 14 || minutes > 59) throw bad();
      offset = (z[0] === "-" ? -1 : 1) * (hours * 60 + minutes);
    }
  }
  return { h, min, s, ms, offset };
}

/** A year of two digits: 00 to 68 are 2000 to 2068, 69 to 99 are 1969 to 1999 (the rule of Python and POSIX). */
function fullYear(text: string): number {
  const y = Number(text);
  if (text.length > 2) return y;
  return y <= 68 ? 2000 + y : 1900 + y;
}

function readDay(text: string, order: DateOrder, bad: () => FormulaError): Day {
  const s = text.toLowerCase().replace(/(\d)(?:st|nd|rd|th)\b/g, "$1").replace(/\bof /g, "").replace(/,/g, " ").replace(/\s+/g, " ").trim();
  const make = (y: number, m: number, d: number): Day => {
    if (!(y >= 1 && y <= 9999) || !(m >= 1 && m <= 12) || !(d >= 1 && d <= daysInMonth(y, m))) throw bad();
    return new Day(y, m, d);
  };
  const month = (name: string): number => MONTHS[name] ?? 0;
  let m: RegExpExecArray | null;
  // 2026-03-04, 2026/3/4, 2026.03.04
  if ((m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(s))) return make(+m[1], +m[2], +m[3]);
  // 20260304
  if ((m = /^(\d{4})(\d{2})(\d{2})$/.exec(s))) return make(+m[1], +m[2], +m[3]);
  // 3/4/2026, 3-4-26, 4.3.2026: the order decides, unless one number can only be a day.
  if ((m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4}|\d{2})$/.exec(s))) {
    const a = +m[1];
    const b = +m[2];
    const dayFirst = a > 12 ? true : b > 12 ? false : order === "DMY";
    return dayFirst ? make(fullYear(m[3]), b, a) : make(fullYear(m[3]), a, b);
  }
  // 4 March 2026, 4-Mar-26, 04 Mar 2026
  if ((m = /^(\d{1,2})[-/. ]?([a-z]+)\.?[-/. ]?(\d{4}|\d{2})$/.exec(s)) && month(m[2])) return make(fullYear(m[3]), month(m[2]), +m[1]);
  // March 4 2026, Mar. 4 2026, Mar-4-2026
  if ((m = /^([a-z]+)\.?[-/. ]?(\d{1,2})[-/. ](\d{4})$/.exec(s)) && month(m[1])) return make(+m[3], month(m[1]), +m[2]);
  // 2026 March 4, 2026-Mar-04
  if ((m = /^(\d{4})[-/. ]([a-z]+)\.?[-/. ](\d{1,2})$/.exec(s)) && month(m[2])) return make(+m[1], month(m[2]), +m[3]);
  // A month without a day is its first day: March 2026, 2026-03, 03/2026.
  if ((m = /^([a-z]+)\.?[-/. ](\d{4})$/.exec(s)) && month(m[1])) return make(+m[2], month(m[1]), 1);
  if ((m = /^(\d{4})[-/](\d{1,2})$/.exec(s))) return make(+m[1], +m[2], 1);
  if ((m = /^(\d{1,2})[-/](\d{4})$/.exec(s))) return make(+m[2], +m[1], 1);
  throw bad();
}
