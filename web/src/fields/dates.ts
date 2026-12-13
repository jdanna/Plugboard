/** Date values as columns hold them (DateField in app/src/fields/basic.ts): "YYYY-MM-DD" (a day), an ISO timestamp
 *  (an instant, shown in local time), or "start/end" (ISO 8601 interval notation), a span of either; any date cell can hold a
 *  range. Created and last-modified times are instants. */
import type { Field } from "../lib/types";
import { formatDate } from "../lib/util";
import { filterInput } from "./types";

/** [start, end] of a value; end is null for a single date. */
export function splitRange(v: unknown): [string, string | null] | null {
  if (typeof v !== "string" || !v) return null;
  const i = v.indexOf("/");
  return i < 0 ? [v, null] : [v.slice(0, i), v.slice(i + 1) || null];
}

const hasTime = (s: string) => s.length > 10;

/** A day is local midnight (it names a calendar day, not an instant); a timestamp is its instant. */
export function parseDate(s: string): Date | null {
  const d = hasTime(s) ? new Date(s) : new Date(`${s}T00:00:00`);
  return isNaN(d.getTime()) ? null : d;
}

/** A value as the table shows it: one date, or a span ("May 1 – 9, 2026"). */
export function formatDateValue(v: unknown): string {
  const parts = splitRange(v);
  if (!parts) return "";
  const [a, b] = parts;
  if (!b) return formatDate(a, hasTime(a));
  const da = parseDate(a), db = parseDate(b);
  if (!da || !db) return String(v);
  // A time on one end only (each is optional): both ends in full.
  if (hasTime(a) !== hasTime(b)) return `${formatDate(a, hasTime(a))} – ${formatDate(b, hasTime(b))}`;
  return rangeFormat(hasTime(a)).formatRange(da, db);
}

const rangeFormats = new Map<boolean, Intl.DateTimeFormat>();
function rangeFormat(time: boolean): Intl.DateTimeFormat {
  let f = rangeFormats.get(time);
  if (!f) {
    f = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric", ...(time && { hour: "numeric", minute: "2-digit" }) });
    rangeFormats.set(time, f);
  }
  return f;
}

const numericFormats = new Map<string, Intl.DateTimeFormat>();
function numericFormat(year: "numeric" | "2-digit" | null, time: boolean): Intl.DateTimeFormat {
  const key = `${year}|${time}`;
  let f = numericFormats.get(key);
  if (!f) {
    f = new Intl.DateTimeFormat(undefined, { month: "2-digit", day: "2-digit", ...(year && { year }), ...(time && { hour: "numeric", minute: "2-digit" }) });
    numericFormats.set(key, f);
  }
  return f;
}

/** A value's ways of being shown, longest first, for a narrow column to take the first that fits: in full ("Nov 10, 2026"),
 *  then in numbers ("11/10/2026", "11/10/26", "11/10"; with its time first when it has one). Ranges shorten the same way. */
export function dateVariants(v: unknown): string[] {
  const full = formatDateValue(v);
  const parts = splitRange(v);
  const da = parts && parseDate(parts[0]);
  const db = parts?.[1] ? parseDate(parts[1]) : null;
  if (!parts || !da || (parts[1] && !db)) return full ? [full] : [];
  // A time on one end only has no numeric form with it: those shorten to days.
  const timed = hasTime(parts[0]) && (!parts[1] || hasTime(parts[1]));
  type Shape = [year: "numeric" | "2-digit" | null, time: boolean];
  const shapes: Shape[] = [...(timed ? [["numeric", true], ["2-digit", true]] satisfies Shape[] : []), ["numeric", false], ["2-digit", false], [null, false]];
  const out = [full];
  for (const [year, time] of shapes) {
    const f = numericFormat(year, time);
    const s = db ? f.formatRange(da, db) : f.format(da);
    if (!out.includes(s)) out.push(s);
  }
  return out;
}

/** The value's last moment has passed: a day once it's over, a range once its end is. */
export function isPast(v: unknown): boolean {
  const parts = splitRange(v);
  const last = parts && (parts[1] ?? parts[0]);
  const d = last ? parseDate(last) : null;
  if (!d) return false;
  if (!hasTime(last!)) d.setDate(d.getDate() + 1);
  return d.getTime() <= Date.now();
}

/** The column holds dates: filters offer a date input for it (date columns, created and last-modified times), and date lookups
 *  of integration records (`config.value_type`) are placed on calendars and grouped by period. Mirrors the backend's
 *  `holds_dates`. */
export const holdsDates = (f: Field) => filterInput(f.type) === "date" || f.config?.value_type === "date";

/** Comparisons on dates in words: "> 7 days ago" read as "more than 7 days ago", the opposite of what it does (later than that
 *  day). The meaning stays the server's (`gt`: after the day). */
const DATE_OPS: Record<string, string> = { gt: "is after", gte: "is on or after", lt: "is before", lte: "is on or before" };

/** A column's filter operators (its type's, from /meta), named for dates when it holds them. */
export function filterOperators<O extends { key: string; label: string }>(f: Field | undefined, ops: O[]): O[] {
  return f && holdsDates(f) ? ops.map((o) => (DATE_OPS[o.key] ? { ...o, label: DATE_OPS[o.key] } : o)) : ops;
}

/** What a value covers on a calendar: `end` is the last day (inclusive) for days, the end instant for times. `allDay`: the
 *  start is a day without a time. `endTimed`: the end has a time (each end of a range is a day or a time on its own). */
export interface DateSpan { start: Date; end: Date; allDay: boolean; endTimed: boolean }

export function dateSpan(field: Field, value: unknown): DateSpan | null {
  if (!holdsDates(field)) return null;
  const parts = splitRange(value);
  if (!parts) return null;
  const start = parseDate(parts[0]);
  const end = parts[1] ? parseDate(parts[1]) : start;
  if (!start || !end) return null;
  const endTimed = hasTime(parts[1] ?? parts[0]);
  return end < start ? { start, end: start, allDay: !hasTime(parts[0]), endTimed: hasTime(parts[0]) }
    : { start, end, allDay: !hasTime(parts[0]), endTimed };
}

/** A value as a date input shows it ("YYYY-MM-DD", or local "YYYY-MM-DDTHH:MM" with times). */
export function toDateInput(v: string | null | undefined, withTime: boolean): string {
  if (!v) return "";
  if (!withTime) return v.slice(0, 10);
  const d = new Date(v.length <= 10 ? `${v}T00:00:00Z` : v);
  if (isNaN(d.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** One end of a value as the editor's inputs hold it: the day, and the local time ("HH:MM") when it has one. */
export interface DateParts { date: string; time: string }

export function toDateParts(v: string | null | undefined): DateParts {
  if (!v) return { date: "", time: "" };
  if (!hasTime(v)) return { date: v.slice(0, 10), time: "" };
  const [date, time = ""] = toDateInput(v, true).split("T");
  return { date, time };
}

/** The inputs as the column stores them: a day, or the instant of that local time. `timed`: the column holds times
 *  ("Include time"), so a day without a time goes as the reader's midnight. The server would read a bare day as UTC's
 *  midnight, which is the day before in the Americas. */
export const fromDateParts = (p: DateParts, timed = false): string | null =>
  !p.date ? null : p.time ? new Date(`${p.date}T${p.time}`).toISOString() : timed ? new Date(`${p.date}T00:00`).toISOString() : p.date;

/** "YYYY-MM-DD" of a local day, as date columns hold days. */
export const dayValue = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/** A range from its two ends (either may be empty); one day, or no end, is a single date. */
export function joinRange(start: string | null, end: string | null): string | null {
  if (!start || !end) return start || end || null;
  return start === end ? start : `${start}/${end}`;
}

/** A day counted from today where the reader is ("today", "today-7", "today+3"): date filters read it as that day, so a
 *  saved view or condition keeps up with the calendar (app/src/services/filters.ts `relative_offset`; shared cases in
 *  shared-cases/relative_days.json). The days from today it names, or null for any other value. */
export function relativeDay(operand: unknown): number | null {
  const m = typeof operand === "string" ? /^today(?:\s*([+-])\s*([0-9]{1,4}))?$/i.exec(operand.trim()) : null;
  if (!m) return null;
  const n = Number(m[2] ?? 0);
  return m[1] === "-" && n ? -n : n;
}

export const relativeOperand = (offset: number) => (offset ? `today${offset > 0 ? "+" : "-"}${Math.abs(offset)}` : "today");

/** "today", "tomorrow", "3 days ago"… for a relative day. */
export function relativeDayLabel(offset: number): string {
  if (offset === 0) return "today";
  if (offset === 1) return "tomorrow";
  if (offset === -1) return "yesterday";
  return offset > 0 ? `in ${offset} days` : `${-offset} days ago`;
}
