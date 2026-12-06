/** Time tracking cells: `{seconds, started_at?}` (started_at while the timer runs). Mirrors app/src/fields/tracking.ts;
 *  parsing and formatting share the cases in shared-cases/durations.json. */
import { useEffect, useState } from "react";
import { formatDuration } from "../lib/util";

export { formatDuration };

const MAX_SECONDS = 100_000 * 3600;
const UNITS: Record<string, number> = {
  h: 3600, hr: 3600, hrs: 3600, hour: 3600, hours: 3600, m: 60, min: 60, mins: 60, minute: 60, minutes: 60,
  s: 1, sec: 1, secs: 1, second: 1, seconds: 1,
};
const NUM = String.raw`(?:\d+(?:\.\d*)?|\.\d+)`;
const HOURS_RE = new RegExp(`^${NUM}$`);
const CLOCK_RE = /^(\d+):([0-5]?\d)(?::([0-5]?\d))?$/;
const PART_RE = new RegExp(`(${NUM})\\s*([a-z]+)[\\s,]*`, "y");

const checked = (s: number) => (s >= 0 && s <= MAX_SECONDS ? s : undefined);

/** Seconds in a duration as people write it (`1:30`, `1h 30m`, `90m`; a bare number is hours): null when blank,
 *  undefined when it isn't one. */
export function parseDuration(raw: unknown): number | null | undefined {
  if (typeof raw === "boolean") return undefined;
  if (typeof raw === "number") return isFinite(raw) ? checked(Math.round(raw * 3600)) : undefined;
  const s = String(raw ?? "").trim().toLowerCase();
  if (!s) return null;
  if (HOURS_RE.test(s)) return checked(Math.round(parseFloat(s) * 3600));
  const clock = CLOCK_RE.exec(s);
  if (clock) return checked(Number(clock[1]) * 3600 + Number(clock[2]) * 60 + Number(clock[3] ?? 0));
  let pos = 0, total = 0;
  for (;;) {
    PART_RE.lastIndex = pos;
    const m = PART_RE.exec(s);
    if (!m || !Object.hasOwn(UNITS, m[2])) break;
    total += parseFloat(m[1]) * UNITS[m[2]];
    pos = PART_RE.lastIndex;
    if (pos >= s.length) break;
  }
  return pos < s.length || pos === 0 ? undefined : checked(Math.round(total));
}

export interface Timer { seconds: number; startedAt: number | null }

/** A cell's recorded seconds and its running timer's start (ms), or null when empty. */
export function timerOf(value: unknown): Timer | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as { seconds?: unknown; started_at?: unknown };
  if (typeof v.seconds !== "number") return null;
  const started = typeof v.started_at === "string" ? Date.parse(v.started_at) : NaN;
  return { seconds: v.seconds, startedAt: isNaN(started) ? null : started };
}

/** The time on the clock now: recorded, plus the running timer's. */
export const totalSeconds = (t: Timer, now: number) => t.seconds + (t.startedAt === null ? 0 : Math.max(0, Math.floor((now - t.startedAt) / 1000)));

/** A running timer as a clock, `1:05:09`. */
export function formatClock(seconds: number): string {
  const s = Math.floor(seconds), pad = (n: number) => String(n).padStart(2, "0");
  return `${Math.floor(s / 3600)}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}`;
}

/** Hours recorded (what formulas, sums and charts count), or null. */
export const durationHours = (value: unknown): number | null => {
  const t = timerOf(value);
  return t ? t.seconds / 3600 : null;
};

/** The current time, every second while `active` (running timers tick). */
export function useNow(active: boolean): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [active]);
  return now;
}
