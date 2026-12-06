/** A self-hosted server's backup schedule and what it keeps (backups/settings.py of the original): when the nightly
 *  snapshot is due, and which snapshots stay. Pure functions, apart from reading and writing `_meta`. */
import type { Ctx } from "../../ctx";
import { Invalid } from "../../services/errors";

export interface BackupSettings {
  enabled: boolean;
  /** `HH:MM` in `timezone`. */
  time: string;
  timezone: string;
  include_files: boolean;
  keep_daily: number;
  keep_weekly: number;
  keep_monthly: number;
  /** Kept for the shape of the original's settings; nothing reads it here. */
  check_weekday: number;
  /** How long the copies made before a restore stay. */
  pre_restore_days: number;
  /** The overview warns when no backup has succeeded for this long. */
  alert_hours: number;
}

export interface BackupState {
  /** The local date (in the settings' time zone) of the last nightly run that was queued. */
  scheduled_for?: string;
  last_success_at?: string;
}

export const DEFAULTS: BackupSettings = { enabled: false, time: "02:00", timezone: "UTC", include_files: true, keep_daily: 7, keep_weekly: 4,
  keep_monthly: 12, check_weekday: 6, pre_restore_days: 30, alert_hours: 36 };

const LIMITS: Record<string, [number, number]> = { keep_daily: [0, 365], keep_weekly: [0, 520], keep_monthly: [0, 1200], check_weekday: [0, 6],
  pre_restore_days: [1, 3650], alert_hours: [1, 720] };

export function settings(ctx: Ctx): BackupSettings {
  return { ...DEFAULTS, ...(ctx.db.meta<Partial<BackupSettings>>("backup_settings") ?? {}) };
}

export function state(ctx: Ctx): BackupState {
  return ctx.db.meta<BackupState>("backup_state") ?? {};
}

export function setState(ctx: Ctx, patch: BackupState): void {
  ctx.db.setMeta("backup_state", { ...state(ctx), ...patch });
}

export function validTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** The settings with `changes` applied, checked. */
export function merge(current: BackupSettings, changes: Record<string, unknown>): BackupSettings {
  const out: Record<string, unknown> = { ...current };
  for (const [k, v] of Object.entries(changes)) {
    if (!(k in DEFAULTS) || v === undefined || v === null) continue;
    if (k === "enabled" || k === "include_files") out[k] = Boolean(v);
    else if (k === "time") {
      if (typeof v !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(v)) throw new Invalid("The time must be HH:MM", { details: { fields: { time: "Use HH:MM, such as 02:00" } } });
      out[k] = v;
    } else if (k === "timezone") {
      if (typeof v !== "string" || !validTimezone(v)) throw new Invalid("Unknown time zone", { details: { fields: { timezone: "Unknown time zone" } } });
      out[k] = v;
    } else {
      const [lo, hi] = LIMITS[k];
      if (typeof v !== "number" || !Number.isInteger(v) || v < lo || v > hi) throw new Invalid(`${k} must be a whole number from ${lo} to ${hi}`);
      out[k] = v;
    }
  }
  const s = out as unknown as BackupSettings;
  if (!s.keep_daily && !s.keep_weekly && !s.keep_monthly) throw new Invalid("Keep at least one daily, weekly or monthly backup");
  return s;
}

/** The date and the time of day of an instant in a time zone. */
export function localParts(at: Date, tz: string): { date: string; time: string } {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit",
    minute: "2-digit", hourCycle: "h23" }).formatToParts(at).map((p) => [p.type, p.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
}

/** The instant at which a time zone's clock shows this date and time (the first one, when a clock change repeats it). */
export function zonedInstant(date: string, time: string, tz: string): Date {
  const asUtc = Date.parse(`${date}T${time}:00.000Z`);
  let guess = asUtc;
  for (let i = 0; i < 3; i++) {
    const shown = localParts(new Date(guess), tz);
    const diff = Date.parse(`${shown.date}T${shown.time}:00.000Z`) - asUtc;
    if (!diff) break;
    guess -= diff;
  }
  // When the clock goes back, the hour before shows the same time: take that one.
  const earlier = localParts(new Date(guess - 3_600_000), tz);
  if (earlier.date === date && earlier.time === time) guess -= 3_600_000;
  return new Date(guess);
}

/** Whether the nightly snapshot of today (the time zone's today) must be queued now: once a day, from `time` on. A server
 *  that was off at that time catches up the same day. */
export function due(s: BackupSettings, st: BackupState, now: Date): boolean {
  if (!s.enabled) return false;
  const local = localParts(now, s.timezone);
  return local.time >= s.time && st.scheduled_for !== local.date;
}

/** When the next nightly snapshot is queued; null when backups are off. */
export function nextRun(s: BackupSettings, st: BackupState, now: Date): Date | null {
  if (!s.enabled) return null;
  if (due(s, st, now)) return now;
  const local = localParts(now, s.timezone);
  if (local.time < s.time && st.scheduled_for !== local.date) return zonedInstant(local.date, s.time, s.timezone);
  const tomorrow = localParts(new Date(zonedInstant(local.date, "12:00", s.timezone).getTime() + 86_400_000), s.timezone).date;
  return zonedInstant(tomorrow, s.time, s.timezone);
}

/** The snapshots to keep, as restic's forget policy counts them: the newest snapshot of each of the last `keep_daily`
 *  days that have one, of each of the last `keep_weekly` weeks, and of each of the last `keep_monthly` months (UTC). */
export function keep(snapshots: { id: string; time: string }[], s: Pick<BackupSettings, "keep_daily" | "keep_weekly" | "keep_monthly">): Set<string> {
  const sorted = [...snapshots].sort((a, b) => (a.time < b.time ? 1 : -1));
  const kept = new Set<string>();
  const week = (t: string) => {
    // ISO week: the Thursday of the week names its year and number.
    const d = new Date(`${t.slice(0, 10)}T00:00:00.000Z`);
    d.setUTCDate(d.getUTCDate() + 3 - ((d.getUTCDay() + 6) % 7));
    const first = Date.UTC(d.getUTCFullYear(), 0, 4);
    return `${d.getUTCFullYear()}-W${1 + Math.round((d.getTime() - first) / 604_800_000)}`;
  };
  const rules: [number, (t: string) => string][] = [[s.keep_daily, (t) => t.slice(0, 10)], [s.keep_weekly, week], [s.keep_monthly, (t) => t.slice(0, 7)]];
  for (const [count, bucket] of rules) {
    const seen = new Set<string>();
    for (const snap of sorted) {
      const b = bucket(snap.time);
      if (seen.has(b)) continue;
      if (seen.size >= count) break;
      seen.add(b);
      kept.add(snap.id);
    }
  }
  return kept;
}
