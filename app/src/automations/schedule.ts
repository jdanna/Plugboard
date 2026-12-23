/** Scheduled automations (the `schedule` trigger) and the firings of the `manual` trigger: when they fire, and the pass that queues their runs
 *  (automations/schedule.py).
 *
 *  A schedule is every N minutes or hours (aligned to the clock: every 15 minutes is :00, :15, :30, :45), or a time of day
 *  on chosen weekdays in a timezone. A firing runs the steps on each item matching the automation's conditions (the
 *  `run_schedule` job). Firings never overlap or catch up: one due while the last is still running is skipped, and after
 *  the tenant was idle a schedule fires once, late, then keeps its times. */
import type { Ctx } from "../ctx";
import { nowIso } from "../db/sql";
import type { Automation, Board, Row } from "../models";
import { ROW_COLUMNS } from "../models";
import { Invalid } from "../services/errors";
import { AUTOMATION_SCHEDULED, enqueue } from "../services/events";
import { type LightRow, compileFilters, lightFilters } from "../services/filters";
import { DataGraph } from "../services/graph";

export const TRIGGER = "schedule";
/** The trigger "Manually": a person starts a firing ("Run now"). Its firing is a `run_schedule` job as a schedule's. */
export const MANUAL = "manual";
/** The triggers whose firings run on each matching item (the `run_schedule` job). */
export const FIRING_TRIGGERS: ReadonlySet<string> = new Set([TRIGGER, MANUAL]);
export const JOB = "run_schedule";
export const MIN_INTERVAL_MINUTES = 5;
export const MAX_INTERVAL_MINUTES = 7 * 24 * 60;
export const UNITS: Record<string, number> = { minutes: 1, hours: 60 };
export const DUE_BATCH = 100;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

export interface Schedule {
  mode: "interval" | "daily";
  every?: number;
  unit?: string;
  time?: string;
  days?: number[];
  tz?: string;
}

/** The schedule as saved, or Invalid saying what's wrong with it. */
export function clean(cfg: unknown): Schedule {
  if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) throw new Invalid("Trigger: choose when it runs");
  const c = cfg as Record<string, any>;
  if (c.mode === "interval") {
    const unit = c.unit || "minutes";
    if (!(unit in UNITS)) throw new Invalid("Trigger: repeat every so many minutes or hours");
    const every = toInt(c.every);
    if (every === null) throw new Invalid("Trigger: how often should it run?");
    const minutes = every * UNITS[unit];
    if (minutes < MIN_INTERVAL_MINUTES) throw new Invalid(`Trigger: a schedule runs at most every ${MIN_INTERVAL_MINUTES} minutes`);
    if (minutes > MAX_INTERVAL_MINUTES) throw new Invalid("Trigger: a schedule runs at least once a week");
    return { mode: "interval", every, unit };
  }
  if (c.mode === "daily") {
    if (typeof c.time !== "string" || !TIME_RE.test(c.time)) throw new Invalid("Trigger: give a time as HH:MM");
    const days = c.days;
    if (!Array.isArray(days) || !days.length || !days.every((d) => Number.isInteger(d) && d >= 0 && d <= 6)) {
      throw new Invalid("Trigger: choose at least one day");
    }
    return { mode: "daily", time: c.time, days: [...new Set<number>(days)].sort((a, b) => a - b), tz: zone(c) };
  }
  throw new Invalid("Trigger: choose when it runs");
}

/** Python's int(): whole numbers, and text that is one. */
function toInt(v: unknown): number | null {
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "number") return Number.isFinite(v) ? Math.trunc(v) : null;
  if (typeof v === "string" && /^\s*[+-]?\d+\s*$/.test(v)) return Number(v);
  return null;
}

/** The schedule's timezone name (UTC for interval schedules; unknown names are refused: `clean` checks on save). */
export function zone(cfg: unknown): string {
  const name = cfg && typeof cfg === "object" ? (cfg as Record<string, unknown>).tz : null;
  if (!name) return "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: String(name) });
  } catch {
    throw new Invalid(`Trigger: unknown time zone ${name}`);
  }
  return String(name);
}

/** Where a scheduled automation's conditions read days (relative ones too): its schedule's timezone. Others read UTC. */
export function automationZone(a: Pick<Automation, "trigger">): string {
  const trigger = a.trigger ?? {};
  if (trigger.type !== TRIGGER) return "UTC";
  try {
    return zone(trigger.schedule);
  } catch (e) {
    if (e instanceof Invalid) return "UTC";
    throw e;
  }
}

/** Minutes the zone is ahead of UTC at an instant. */
function offsetMinutes(ms: number, tz: string): number {
  if (tz === "UTC") return 0;
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(new Date(ms));
  const p: Record<string, number> = {};
  for (const x of parts) if (x.type !== "literal") p[x.type] = Number(x.value);
  const wall = Date.UTC(p.year, p.month - 1, p.day, p.hour % 24, p.minute, p.second);
  return Math.round((wall - Math.floor(ms / 1000) * 1000) / 60000);
}

/** The instant a wall-clock time in `tz` names. A time a clock change skips is read with the offset before the change
 *  (so it fires an hour later that day); one it repeats, the first time round (Python's fold=0). */
export function zonedToUtc(y: number, m: number, d: number, hour: number, minute: number, tz: string): number {
  const wall = Date.UTC(y, m - 1, d, hour, minute);
  const before = offsetMinutes(wall - 86400000, tz);
  const after = offsetMinutes(wall + 86400000, tz);
  const valid = [...new Set([before, after])].map((off) => [wall - off * 60000, off]).filter(([t, off]) => offsetMinutes(t, tz) === off).map(([t]) => t);
  return valid.length ? Math.min(...valid) : wall - before * 60000;
}

/** The calendar day it is in `tz` at an instant, as [y, m, d]. */
function dayIn(ms: number, tz: string): [number, number, number] {
  const t = new Date(ms + offsetMinutes(ms, tz) * 60000);
  return [t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate()];
}

/** The first firing strictly after `after`, or null for a schedule that can't fire (an invalid one). */
export function nextRun(cfg: unknown, after: Date): Date | null {
  let c: Schedule;
  try {
    c = clean(cfg);
  } catch (e) {
    if (e instanceof Invalid) return null;
    throw e;
  }
  if (c.mode === "interval") {
    const step = c.every! * UNITS[c.unit!] * 60;
    return new Date((Math.floor(Math.floor(after.getTime() / 1000) / step) + 1) * step * 1000);
  }
  const tz = c.tz ?? "UTC";
  const [hour, minute] = c.time!.split(":").map(Number);
  const [y, m, d0] = dayIn(after.getTime(), tz);
  for (let d = 0; d < 8; d++) {
    const day = new Date(Date.UTC(y, m - 1, d0 + d));
    const weekday = (day.getUTCDay() + 6) % 7; // Monday = 0, as the editor saves days
    if (!c.days!.includes(weekday)) continue;
    const at = zonedToUtc(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), hour, minute, tz);
    if (at > after.getTime()) return new Date(at);
  }
  return null;
}

/** `automation.next_run_at` for an automation as it now is: null unless it's enabled and scheduled. */
export function nextFor(a: Pick<Automation, "trigger" | "enabled">, now?: Date): string | null {
  const trigger = a.trigger ?? {};
  if (!a.enabled || trigger.type !== TRIGGER) return null;
  return nextRun(trigger.schedule, now ?? new Date())?.toISOString() ?? null;
}

const NAMESPACE_URL = [0x6b, 0xa7, 0xb8, 0x11, 0x9d, 0xad, 0x11, 0xd1, 0x80, 0xb4, 0x00, 0xc0, 0x4f, 0xd4, 0x30, 0xc8];

/** Event ids for a firing's runs, the same on every retry (so `automation_run`'s unique key skips rows that ran):
 *  uuid5(NAMESPACE_URL, …) as 32 hex digits. */
export async function firingId(automationId: string, at: string, part = ""): Promise<string> {
  const name = new TextEncoder().encode(`plugboard:schedule:${automationId}:${at}:${part}`);
  const data = new Uint8Array(NAMESPACE_URL.length + name.length);
  data.set(NAMESPACE_URL);
  data.set(name, NAMESPACE_URL.length);
  const h = new Uint8Array(await crypto.subtle.digest("SHA-1", data)).slice(0, 16);
  h[6] = (h[6] & 0x0f) | 0x50;
  h[8] = (h[8] & 0x3f) | 0x80;
  return [...h].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** An enabled schedule on a live board without a time that changed since the pass last ran. Runs after each write
 *  request, so it must use the index `ix_automation_unscheduled` (app migration 14): keep its expression text
 *  `json_extract("trigger", '$.type')` and its conditions `enabled = 1` and `next_run_at IS NULL`. */
export const UNSCHEDULED_SQL = `SELECT 1 FROM automation a JOIN board b ON b.id = a.board_id
  WHERE json_extract(a."trigger", '$.type') = ? AND a.enabled = 1 AND a.next_run_at IS NULL AND b.deleted_at IS NULL
    AND (? IS NULL OR a.updated_at >= ? OR b.updated_at >= ?) LIMIT 1`;

/** When the schedules pass next has work (ms since the epoch), or null: the earliest next time of an enabled schedule;
 *  now when a schedule on a live board has no time yet and it or its board changed since the pass last ran (a copied
 *  board, an import, a new one, a board restored from the trash). One the pass could give no time (an invalid schedule)
 *  doesn't wake it again until it changes. A schedule on a trashed board wakes the pass one time at most: the pass then
 *  clears its time (`duePass`), and a restore gives it a new one. */
export function nextDue(ctx: Ctx, lastRun: string | undefined): number | null {
  const fresh = ctx.db.value(UNSCHEDULED_SQL, TRIGGER, lastRun ?? null, lastRun ?? null, lastRun ?? null);
  if (fresh !== undefined) return Date.now();
  const at = ctx.db.value<string | null>(
    `SELECT MIN(next_run_at) FROM automation WHERE next_run_at IS NOT NULL AND json_extract("trigger", '$.type') = ? AND enabled = 1`, TRIGGER);
  return at ? Date.parse(at) : null;
}

/** Queue the firings that are due (the schedules pass: when `nextDue` says, src/jobs.ts). Moves each schedule on to its next time first, so an
 *  idle or slow tenant never builds a backlog. Automations without a next time yet (copied boards) just get one. A
 *  schedule on a trashed board loses its time and does not fire: it does not wake the customer while the board is in the
 *  trash. The board's restore writes `board.updated_at`, so `nextDue` then gives the schedule a new time. */
export async function duePass(ctx: Ctx): Promise<number> {
  pruneCursors(ctx);
  const select = (now: string) => ctx.db.all<Automation & { trashed: string | null }>("automation",
    `SELECT a.*, b.deleted_at AS trashed FROM automation a JOIN board b ON b.id = a.board_id
     WHERE json_extract(a."trigger", '$.type') = ? AND a.enabled = 1 AND (a.next_run_at IS NULL OR a.next_run_at <= ?)
       AND (a.next_run_at IS NOT NULL OR b.deleted_at IS NULL)
     ORDER BY a.next_run_at IS NOT NULL, a.next_run_at LIMIT ?`, TRIGGER, now, DUE_BATCH);
  const seen = select(nowIso());
  if (!seen.length) return 0;
  // The ids of "still going" log entries need a hash (async): made before the writes, which stay in one stretch.
  const busyIds = new Map<string, string>();
  for (const a of seen) if (a.next_run_at) busyIds.set(`${a.id}|${a.next_run_at}`, await firingId(a.id, a.next_run_at, "busy"));
  return ctx.db.tx(() => {
    const now = new Date();
    let queued = 0;
    for (const a of select(now.toISOString())) {
      const at = a.next_run_at;
      const next = a.trashed !== null ? null : nextRun((a.trigger ?? {}).schedule, now)?.toISOString() ?? null;
      ctx.db.update("automation", { next_run_at: next }, "id = ?", a.id);
      if (at === null || a.trashed !== null) continue;
      const busy = ctx.db.value("SELECT id FROM job WHERE kind = ? AND ref = ? AND status IN ('pending', 'running') LIMIT 1", JOB, a.id);
      if (busy !== undefined) {
        // Recorded where its owner looks (the run log), so a schedule that never gets through its rows shows why.
        const eventId = busyIds.get(`${a.id}|${at}`);
        if (eventId) {
          ctx.db.run(
            `INSERT OR IGNORE INTO automation_run (automation_id, event_id, event, status, log, started_at, finished_at) VALUES (?, ?, ?, 'skipped', ?, ?, ?)`,
            a.id, eventId, AUTOMATION_SCHEDULED,
            JSON.stringify([{ step: "trigger", status: "skipped", message: "The previous scheduled run was still going" }]), now.toISOString(), now.toISOString());
        }
        continue;
      }
      enqueue(ctx, JOB, { automation_id: a.id, at });
      queued++;
    }
    return queued;
  });
}

/** The `_meta` key prefix of a firing's place in its list of items (by job id). */
export const CURSOR_PREFIX = "schedule_cursor:";

/** The index of the next item of the firing that job `jobId` runs (0 when it starts). */
export function cursorOf(ctx: Ctx, jobId: number): number {
  const n = ctx.db.meta<number>(CURSOR_PREFIX + jobId);
  return typeof n === "number" && Number.isInteger(n) && n > 0 ? n : 0;
}

/** Writes the firing's place. A small value: the list of items stays as the job wrote it once. */
export function keepCursor(ctx: Ctx, jobId: number, next: number): void {
  ctx.db.setMeta(CURSOR_PREFIX + jobId, next);
}

export function dropCursor(ctx: Ctx, jobId: number): void {
  ctx.db.run("DELETE FROM _meta WHERE key = ?", CURSOR_PREFIX + jobId);
}

/** Removes the places of firings whose job is not waiting or running any more (it failed for good, or was removed). */
export function pruneCursors(ctx: Ctx): void {
  ctx.db.run(`DELETE FROM _meta WHERE key >= ? AND key < ? AND CAST(substr(key, ?) AS INTEGER) NOT IN (
                SELECT id FROM job WHERE kind = ? AND status IN ('pending', 'running'))`,
    CURSOR_PREFIX, CURSOR_PREFIX.slice(0, -1) + ";", CURSOR_PREFIX.length + 1, JOB);
}

/** The items a firing runs on, in board order: the board's live rows matching the conditions (days read in the
 *  schedule's timezone), at most a board's worth. null when the automation can't fire any more.
 *
 *  When SQL can read every value the conditions ask about (stored columns and kept values: services/computed.ts), a light
 *  scan reads each row's id, group and those values' JSON texts, and each distinct value is asked once
 *  (`lightFilters`, as the row queries do). No row is loaded into a graph. Otherwise the rows load and filter in JS. */
export function matchingRows(ctx: Ctx, automationId: string): string[] | null {
  const a = ctx.db.get<Automation>("automation", automationId);
  if (!a || !a.enabled || !FIRING_TRIGGERS.has(String((a.trigger ?? {}).type ?? ""))) return null;
  const board = ctx.db.get<Board>("board", a.board_id);
  if (!board || board.deleted_at !== null) return null;
  const order = `FROM "row" r LEFT JOIN board_group g ON g.id = r.group_id WHERE r.board_id = ? AND r.deleted_at IS NULL ORDER BY g.position, r.position, r.number`;
  const g = new DataGraph(ctx);
  g.tz = automationZone(a);
  try {
    g.loadSchema([board.id]);
    const exprs: string[] = [];
    const light = lightFilters(g, board, a.conditions ?? [], exprs);
    if (light !== null) {
      const cols = exprs.map((e, i) => `, ${e} AS v${i}`).join("");
      const rows: LightRow[] = ctx.db.raw<Record<string, string>>(`SELECT r.id, r.group_id${cols} ${order}`, board.id)
        .map((r) => ({ id: r.id, group_id: r.group_id ?? null, v: exprs.map((_, i) => r[`v${i}`]) }));
      return (light ? rows.filter(light) : rows).map((r) => r.id);
    }
    // The original runs its row query (`query_rows`) with the conditions as filters; a board's rows filter in memory here.
    const rows = ctx.db.all<Row>("row", `SELECT ${ROW_COLUMNS.split(", ").map((c) => `r.${c}`).join(", ")} ${order}`, board.id);
    g.load(rows);
    const keep = compileFilters(g, board, a.conditions ?? []);
    return (keep ? rows.filter(keep) : rows).map((r) => r.id);
  } catch (e) {
    if (e instanceof Invalid) return [];
    throw e;
  }
}
