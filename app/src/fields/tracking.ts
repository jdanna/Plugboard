/** Time tracking (fields/tracking.py): a duration with a timer. A cell holds `{"seconds": n}`, plus `"started_at"` (UTC,
 *  ISO) while its timer runs; stopping adds the time since then to `seconds`. Everything but the cell itself reads the
 *  recorded `seconds` only. Durations are written as text (`1:30`, `1h 30m`, `90m`; a bare number is hours). */
import { isBlank, pyEqual, toText } from "../formula/values";
import type { Row } from "../models";
import type { DataGraph } from "../services/graph";
import { FieldType, FieldValueError, SUMMARY_NUMERIC, type WriteContext, change, register, setData } from "./base";

export const MAX_SECONDS = 100_000 * 3600;
const UNITS: Record<string, number> = {
  h: 3600, hr: 3600, hrs: 3600, hour: 3600, hours: 3600, m: 60, min: 60, mins: 60, minute: 60, minutes: 60,
  s: 1, sec: 1, secs: 1, second: 1, seconds: 1,
};
const NUM = String.raw`(?:\d+(?:\.\d*)?|\.\d+)`;
const HOURS_RE = new RegExp(`^${NUM}$`);
const CLOCK_RE = /^(\d+):([0-5]?\d)(?::([0-5]?\d))?$/;
const PART_RE = new RegExp(`(${NUM})\\s*([a-z]+)[\\s,]*`, "y");
/** Automations' "Change a column" writes text: these start and stop the timer. */
const ACTIONS: Record<string, boolean> = { start: true, stop: false };

class BadDuration extends Error {}

/** Seconds in a duration as people write it, null when blank; BadDuration when it isn't one. */
export function parseDuration(raw: unknown): number | null {
  if (typeof raw === "boolean") throw new BadDuration();
  let hours: number;
  if (typeof raw === "number") hours = raw;
  else {
    const s = String(raw ?? "").trim().toLowerCase();
    if (!s) return null;
    let m: RegExpExecArray | null;
    if (HOURS_RE.test(s)) hours = Number(s);
    else if ((m = CLOCK_RE.exec(s))) return checked(Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3] ?? 0));
    else {
      let pos = 0;
      let total = 0;
      for (;;) {
        if (pos >= s.length) break;
        PART_RE.lastIndex = pos;
        const p = PART_RE.exec(s);
        if (!p || !(p[2] in UNITS)) break;
        total += Number(p[1]) * UNITS[p[2]];
        pos = PART_RE.lastIndex;
      }
      if (pos < s.length || pos === 0) throw new BadDuration();
      return checked(roundHalfUp(total));
    }
  }
  if (!Number.isFinite(hours)) throw new BadDuration();
  return checked(roundHalfUp(hours * 3600));
}

function roundHalfUp(x: number): number {
  return Math.floor(x + 0.5);
}

function checked(seconds: number): number {
  if (!(seconds >= 0 && seconds <= MAX_SECONDS)) throw new BadDuration();
  return seconds;
}

/** `1h 30m`, `2h`, `45m`: whole minutes. */
export function formatDuration(seconds: number): string {
  const sign = seconds < 0 ? "-" : "";
  const minutes = Math.floor(Math.abs(seconds) / 60);
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return sign + (h && m ? `${h}h ${m}m` : h ? `${h}h` : `${m}m`);
}

/** [recorded seconds, when the running timer started (ms)] of a cell, null when it holds nothing. */
export function parts(value: unknown): [number, number | null] | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (typeof v.seconds !== "number") return null;
  let started: number | null = null;
  if (typeof v.started_at === "string") {
    const t = Date.parse(v.started_at);
    if (!Number.isNaN(t)) started = t;
  }
  return [Math.trunc(v.seconds), started];
}

function elapsed(started: number | null): number {
  return started !== null ? Math.max(0, Math.floor((Date.now() - started) / 1000)) : 0;
}

function stored(seconds: number, started: number | null): Record<string, unknown> | null {
  if (!seconds && started === null) return null;
  const out: Record<string, unknown> = { seconds: Math.min(seconds, MAX_SECONDS) };
  if (started !== null) out.started_at = new Date(started).toISOString().replace(".000Z", "Z");
  return out;
}

export class TimeTrackingField extends FieldType {
  static override key = "time_tracking";
  static override label = "Time tracking";
  static override description = "Hours and minutes, with a start/stop timer";
  static override convertible = true;
  static override inheritsNumberFormat = true;
  static override summaryOps = SUMMARY_NUMERIC;
  static override operators = ["eq", "neq", "gt", "gte", "lt", "lte", "empty", "not_empty"];

  override summaryDefault(): string {
    return "sum";
  }

  override coerce(raw: unknown): unknown {
    return stored(this.recorded(raw), null);
  }

  /** Seconds in a duration written as text or hours, or as `{"seconds": n}`. */
  private recorded(raw: unknown): number {
    const isObj = raw !== null && typeof raw === "object" && !Array.isArray(raw);
    const inner = isObj ? (raw as Record<string, unknown>).seconds : raw;
    try {
      if (isObj && typeof inner === "number" && Number.isFinite(inner)) return checked(roundHalfUp(inner));
      return parseDuration(inner) ?? 0;
    } catch (e) {
      if (e instanceof BadDuration) throw new FieldValueError(`'${toText(inner)}' is not a duration (try 1:30 or 1h 30m)`);
      throw e;
    }
  }

  /** `{"running": true|false}` (or the text start/stop) starts or stops the timer; a duration replaces the recorded time
   *  and a running timer carries on from it; `{"seconds", "running", "started_at"}` sets any of them. */
  override write(row: Row, raw: unknown, w: WriteContext) {
    const old = w.graph.value(row, this.field);
    let [seconds, started] = parts(old) ?? [0, null];
    if (typeof raw === "string" && raw.trim().toLowerCase() in ACTIONS) raw = { running: ACTIONS[raw.trim().toLowerCase()] };
    const spec = (raw !== null && typeof raw === "object" && !Array.isArray(raw) ? raw : { seconds: raw }) as Record<string, unknown>;
    let nw: Record<string, unknown> | null;
    if (isBlank(raw)) nw = null;
    else if (!["seconds", "running", "started_at"].some((k) => k in spec)) throw new FieldValueError("Time tracking takes a duration, start or stop");
    else {
      if ("seconds" in spec) {
        seconds = this.recorded(raw);
        started = started !== null ? Date.now() : null;
      }
      const running = "running" in spec ? Boolean(spec.running) : started !== null || Boolean(spec.started_at);
      if (spec.started_at && running) {
        const t = Date.parse(String(spec.started_at).match(/(Z|[+-]\d{2}:?\d{2})$/i) ? String(spec.started_at) : `${spec.started_at}Z`);
        if (Number.isNaN(t)) throw new FieldValueError(`'${spec.started_at}' is not a time`);
        started = Math.min(t, Date.now());
      }
      if (running && started === null) started = Date.now();
      else if (!running && started !== null) {
        seconds += elapsed(started);
        started = null;
      }
      nw = stored(seconds, started);
    }
    if (pyEqual(nw, old)) return null;
    setData(row, this.fid, nw);
    w.graph.invalidate();
    return change(this.field, old, nw, this.text(old), this.text(nw));
  }

  override fromText(raw: unknown): unknown {
    return Array.isArray(raw) && raw.length === 1 ? raw[0] : super.fromText(raw);
  }

  /** A copy keeps the time so far, its timer stopped. */
  override copyInput(value: unknown): unknown {
    const p = parts(value);
    return p === null ? null : { seconds: p[0] + elapsed(p[1]) };
  }

  override matchKeys(): [string[], boolean] {
    return [[], false];
  }

  /** Hours, as recorded (a running timer's time counts once it stops). */
  override formulaValue(value: unknown): unknown {
    const p = parts(value);
    return p === null ? null : p[0] / 3600;
  }

  override text(value: unknown, _graph?: DataGraph): string {
    if (typeof value === "number") return formatDuration(roundHalfUp(value * 3600)); // hours: a rollup of the column
    const p = parts(value);
    if (p === null) return "";
    return formatDuration(p[0]) + (p[1] !== null ? " (running)" : "");
  }

  override isEmpty(value: unknown): boolean {
    return parts(value) === null;
  }

  override sortKey(value: unknown): unknown {
    const p = parts(value);
    return p === null ? -Infinity : p[0];
  }

  private operandMinutes(operand: unknown): number | null {
    try {
      const s = operand !== null && typeof operand === "object" ? null : parseDuration(operand);
      return s === null ? null : Math.floor(s / 60);
    } catch {
      return null;
    }
  }

  /** Whole minutes, as cells show them. */
  override matches(value: unknown, op: string, operand: unknown): boolean {
    const p = parts(value);
    if (op === "empty" || op === "not_empty") return (p === null) === (op === "empty");
    if (!["eq", "neq", "gt", "gte", "lt", "lte"].includes(op)) return false;
    const want = this.operandMinutes(operand);
    if (p === null || want === null) return op === "neq";
    const have = Math.floor(p[0] / 60);
    return { eq: have === want, neq: have !== want, gt: have > want, gte: have >= want, lt: have < want, lte: have <= want }[op]!;
  }
}
register(TimeTrackingField);
