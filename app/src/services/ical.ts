/** iCalendar (RFC 5545) feeds, which calendar apps subscribe to: public links of kind "calendar" (routes/publicLinks.ts).
 *  Read-only and in UTC throughout, so no VTIMEZONE; written by hand (escaping, folding, CRLF), being this small
 *  (services/ical.py). */
import { splitRange } from "../fields/basic";

export const PRODID = "-//Plugboard//Calendar feed//EN";
export const REFRESH = "PT1H"; // Outlook and Apple read it; Google refreshes on its own schedule

export function escape(text: string): string {
  return text.replaceAll("\\", "\\\\").replaceAll(";", "\\;").replaceAll(",", "\\,").replaceAll("\r\n", "\n").replaceAll("\r", "\n").replaceAll("\n", "\\n");
}

const utf8 = new TextEncoder();

/** Lines of at most 75 octets, continued on lines starting with a space, never splitting a UTF-8 character. */
export function fold(line: string): string {
  const out: string[] = [];
  let cur = "";
  let size = 0;
  for (const ch of line) {
    const n = utf8.encode(ch).length;
    if (size + n > 75) {
      out.push(cur);
      cur = " ";
      size = 1;
    }
    cur += ch;
    size += n;
  }
  out.push(cur);
  return out.join("\r\n");
}

/** A day (all-day events) or an instant. */
export type Point = { day: string } | { at: Date };

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

function validDay(s: string): boolean {
  const m = DAY.exec(s);
  if (!m) return false;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3];
}

function point(s: unknown): Point | null {
  if (s && typeof s === "object") s = String(s);
  if (typeof s !== "string" || !s.trim()) return null;
  const str = s.trim();
  if (str.length <= 10) return validDay(str) ? { day: str } : null;
  if (!/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(str)) return null;
  // A time without a zone is UTC.
  const zoned = /(Z|[+-]\d{2}:?\d{2})$/.test(str);
  const d = new Date(str.replace(" ", "T") + (zoned ? "" : "Z"));
  return Number.isNaN(d.getTime()) ? null : { at: d };
}

function addDays(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function dayOf(p: Point): string {
  return "day" in p ? p.day : p.at.toISOString().slice(0, 10);
}

/** (DTSTART, DTEND) for a date cell, as the Calendar view places it (web/src/fields/dates.ts `dateSpan`): all day when
 *  the start is a day, then DTEND is the day after the last (exclusive); otherwise UTC instants, DTEND null for a single
 *  time. A day ending a timed span ends with that day. null when there's no date. */
export function eventSpan(value: unknown): [Point, Point | null] | null {
  const [a, b] = value ? splitRange(value) : [null, null];
  const start = point(a);
  const end = b ? point(b) : null;
  if (start === null) return null;
  if ("day" in start) {
    const last = end ? dayOf(end) : start.day;
    return [start, { day: addDays(last > start.day ? last : start.day, 1) }];
  }
  if (end === null) return [start, null];
  const stop = "at" in end ? end.at : new Date(`${addDays(end.day, 1)}T00:00:00Z`);
  return stop.getTime() > start.at.getTime() ? [start, { at: stop }] : [start, null];
}

function stamp(v: Point): string {
  if ("day" in v) return v.day.replaceAll("-", "");
  return v.at.toISOString().slice(0, 19).replaceAll("-", "").replaceAll(":", "") + "Z";
}

export interface Event {
  uid: string;
  summary: string;
  start: Point;
  end: Point | null;
  modified: Date;
  description?: string;
  url?: string;
}

function when(name: string, v: Point): string {
  return "at" in v ? `${name}:${stamp(v)}` : `${name};VALUE=DATE:${stamp(v)}`;
}

export function feed(name: string, events: Event[]): string {
  const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", `PRODID:${PRODID}`, "CALSCALE:GREGORIAN", "METHOD:PUBLISH",
    `X-WR-CALNAME:${escape(name)}`, `REFRESH-INTERVAL;VALUE=DURATION:${REFRESH}`, `X-PUBLISHED-TTL:${REFRESH}`];
  for (const e of events) {
    const mod = stamp({ at: e.modified });
    lines.push("BEGIN:VEVENT", `UID:${e.uid}`, `DTSTAMP:${mod}`, `LAST-MODIFIED:${mod}`, when("DTSTART", e.start));
    if (e.end !== null) lines.push(when("DTEND", e.end));
    lines.push(`SUMMARY:${escape(e.summary)}`);
    if (e.description) lines.push(`DESCRIPTION:${escape(e.description)}`);
    if (e.url) lines.push(`URL:${e.url}`);
    lines.push("END:VEVENT");
  }
  lines.push("END:VCALENDAR");
  return lines.map((x) => fold(x) + "\r\n").join("");
}
