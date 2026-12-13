/** Basic column types (fields/basic.py): text, long text, email, phone, link, number, rating, checkbox, date. */
import {
  DateTime, Day, clampDecimals, formatNumeric, isBlank, parseFloatStrict, toBool, toDate, toText, asDateTime, pad2,
} from "../formula/values";
import type { Row } from "../models";
import { EMAIL_RE } from "../services/validation";
import { trusted } from "../services/actor";
import { fileIds } from "../services/refs";
import type { DataGraph } from "../services/graph";
import {
  type ConfigContext, FieldConfigError, FieldType, FieldValueError, SUMMARY_COUNTS, SUMMARY_NUMERIC, type WriteContext,
  register,
} from "./base";
import { canReadFile, markForCheck, markHeld } from "../services/files";

export const TEXT_OPS = ["eq", "neq", "contains", "not_contains", "empty", "not_empty"];
export const NUM_OPS = ["eq", "neq", "gt", "gte", "lt", "lte", "empty", "not_empty"];

export class TextField extends FieldType {
  static override key = "text";
  static override formInput = true;
  static override label = "Text";
  static override description = "A single line of text";
  static override canBePrimary = true;
  static override convertible = true;
  static override operators = TEXT_OPS;

  override coerce(raw: unknown, _w: WriteContext): unknown {
    const s = typeof raw === "string" ? raw : toText(raw);
    return s.replaceAll("\r", "").replaceAll("\n", " ").trim();
  }
}
register(TextField);

/** Markdown, written as notebooks are: it may hold references and images and files. A cell holding a file lets whoever
 *  sees the row read it, and keeps it from the orphan sweep.
 *  `config.html` says that the content is HTML. The server stores the text as it comes; only the browser reads the
 *  option, and it shows the HTML in a sandboxed frame. */
export class LongTextField extends TextField {
  static override key = "long_text";
  static override markdown = true;
  static override label = "Long text";
  static override description = "Formatted text: headings, lists, links, images and references";

  static override prepareConfig(config: Record<string, unknown> | null | undefined) {
    const cfg: Record<string, any> = { ...this.defaultConfig, ...(config ?? {}) };
    if (cfg.html === true) cfg.html = true;
    else delete cfg.html;
    return cfg;
  }

  override coerce(raw: unknown): unknown {
    return typeof raw !== "string" ? toText(raw) : raw.replaceAll("\r\n", "\n");
  }

  override write(row: Row, raw: unknown, w: WriteContext) {
    const before = new Set(fileIds(w.graph.value(row, this.field)));
    const added = fileIds(raw).filter((f) => !before.has(f));
    if (added.length && w.actor && !trusted(w.actor)) checkReadable(w, added);
    const ch = super.write(row, raw, w);
    if (ch) {
      const now = new Set(fileIds(ch.new));
      const dropped = fileIds(ch.old).filter((f) => !now.has(f));
      if (dropped.length) markForCheck(w.ctx, dropped);
      const had = new Set(fileIds(ch.old));
      markHeld(w.ctx, w.workspaceId, [...now].filter((f) => !had.has(f)));
    }
    return ch;
  }

  override onValuesMoved(ctx: WriteContext["ctx"], values: unknown[]): void {
    markForCheck(ctx, values.flatMap(fileIds));
  }

  override onValuesDropped(ctx: WriteContext["ctx"]): void {
    const texts = ctx.db.raw<{ t: string }>(
      `SELECT json_extract(data, '$."' || ? || '"') AS t FROM "row" WHERE board_id = ?`, this.fid, this.field.board_id,
    );
    markForCheck(ctx, texts.flatMap((r) => fileIds(r.t)));
  }
}
register(LongTextField);

/** As in notebooks: a file goes in only from someone who can already read it, or the cell would open it to the row's readers. */
function checkReadable(w: WriteContext, ids: string[]): void {
  for (const i of [...ids].sort()) {
    const f = w.ctx.db.one<import("../models").StoredFile>("stored_file", "SELECT * FROM stored_file WHERE id = ? AND workspace_id = ?", i, w.workspaceId);
    if (!f || !canReadFile(w.ctx, f, w.actor!)) throw new FieldValueError(`Unknown file ${i}`);
  }
}

export class EmailField extends TextField {
  static override key = "email";
  static override label = "Email";
  static override description = "An email address";
  override coerce(raw: unknown): unknown {
    const s = String(raw).trim();
    if (!EMAIL_RE.test(s)) throw new FieldValueError(`'${s}' is not a valid email address`);
    return s;
  }
}
register(EmailField);

export class PhoneField extends TextField {
  static override key = "phone";
  static override label = "Phone";
  static override description = "A phone number";
  override coerce(raw: unknown): unknown {
    const s = String(raw).trim();
    if (!/^[+()\d\s.\-x]{3,40}$/.test(s)) throw new FieldValueError(`'${s}' is not a valid phone number`);
    return s;
  }
}
register(PhoneField);

export const UNSAFE_SCHEMES = new Set(["javascript", "vbscript", "data", "blob", "file"]);

export class UrlField extends TextField {
  static override key = "url";
  static override label = "Link";
  static override description = "A web address";
  override coerce(raw: unknown): unknown {
    if (raw && typeof raw === "object" && !Array.isArray(raw)) raw = (raw as Record<string, unknown>).url ?? "";
    let s = String(raw).trim();
    if (s && !/^[a-zA-Z][a-zA-Z0-9+.\-]*:\/\//.test(s)) s = "https://" + s;
    // App links (slack://, notion://…) are fine; schemes that run code or embed content are not.
    if (UNSAFE_SCHEMES.has(s.replace(/[\x00-\x20]/g, "").split(":", 1)[0].toLowerCase())) {
      throw new FieldValueError(`'${s}' is not an allowed link`);
    }
    return s;
  }
}
register(UrlField);

export class NumberField extends FieldType {
  static override key = "number";
  static override formInput = true;
  static override label = "Number";
  static override description = "Numbers, currency or percentages";
  static override convertible = true;
  static override inheritsNumberFormat = true;
  static override summaryOps = SUMMARY_NUMERIC;
  static override operators = NUM_OPS;
  // format: number | currency | percent ; decimals: null = automatic
  static override defaultConfig: Record<string, unknown> = { format: "number", decimals: null, prefix: "", suffix: "" };

  static override prepareConfig(config: Record<string, unknown> | null | undefined, _c: ConfigContext) {
    const cfg: Record<string, any> = { ...this.defaultConfig, ...(config ?? {}) };
    if (!["number", "currency", "percent"].includes(cfg.format)) throw new FieldConfigError("format must be number, currency or percent");
    clampDecimals(cfg);
    if (cfg.format === "currency" && !cfg.prefix && !cfg.suffix) cfg.prefix = "$";
    return cfg;
  }

  override coerce(raw: unknown, _w?: WriteContext): unknown {
    if (typeof raw === "boolean") return raw ? 1 : 0;
    let v: number;
    if (typeof raw === "number") v = raw;
    else {
      let s = String(raw).trim().replaceAll(",", "");
      for (const sym of [this.config.prefix || "", this.config.suffix || "", "%", "$", "€", "£"]) if (sym) s = s.replaceAll(sym, "");
      const n = parseFloatStrict(s.trim());
      if (n === null) throw new FieldValueError(`'${raw}' is not a number`);
      v = n;
    }
    if (!Number.isFinite(v)) throw new FieldValueError(`'${raw}' is not a number`);
    return v;
  }

  override summaryDefault(): string {
    return "sum";
  }

  override formulaValue(value: unknown): unknown {
    return value === null || value === undefined ? null : Number(value);
  }

  override text(value: unknown): string {
    if (value === null || value === undefined) return "";
    const c = this.config;
    return formatNumeric(value, c.decimals, c.prefix, c.suffix, c.format === "percent");
  }

  override sortKey(value: unknown): unknown {
    return value === null || value === undefined ? -Infinity : Number(value);
  }
}
register(NumberField);

export class RatingField extends NumberField {
  static override key = "rating";
  static override label = "Rating";
  static override description = "A 1–N star rating";
  static override defaultConfig: Record<string, unknown> = { max: 5 };
  static override inheritsNumberFormat = false;
  static override groupable = ["table"];

  override summaryDefault(): string {
    return "none";
  }

  static override prepareConfig(config: Record<string, unknown> | null | undefined) {
    const cfg: Record<string, any> = { ...this.defaultConfig, ...(config ?? {}) };
    cfg.max = Math.max(1, Math.min(10, Math.trunc(Number(cfg.max) || 5)));
    return cfg;
  }

  override coerce(raw: unknown): unknown {
    const v = pyRound(Number(super.coerce(raw)));
    return v <= 0 ? null : Math.min(v, Math.trunc(this.config.max));
  }

  override text(value: unknown): string {
    return !value ? "" : `${value}/${this.config.max}`;
  }
}
register(RatingField);

/** Python's round(): halves to even. */
export function pyRound(x: number): number {
  const r = Math.round(x);
  return Math.abs(x % 1) === 0.5 && r % 2 !== 0 ? r - 1 : r;
}

export class CheckboxField extends FieldType {
  static override key = "checkbox";
  static override formInput = true;
  static override label = "Checkbox";
  static override description = "A yes/no toggle";
  static override convertible = true;
  static override operators = ["eq", "neq"];
  static override summaryOps = ["checked", "percent", "none"];
  static override filterInput = "checkbox";
  static override groupable = ["table"];

  override summaryDefault(): string {
    return "checked";
  }
  override coerce(raw: unknown): unknown {
    return toBool(raw);
  }
  override write(row: Row, raw: unknown, w: WriteContext) {
    // Unchecked is stored as absent so "empty" == false.
    return super.write(row, toBool(raw) ? true : null, w);
  }
  override formulaValue(value: unknown): unknown {
    return Boolean(value);
  }
  override text(value: unknown): string {
    return value ? "✓" : "";
  }
  override isEmpty(value: unknown): boolean {
    return !value;
  }
  override sortKey(value: unknown): unknown {
    return value ? 1 : 0;
  }
}
register(CheckboxField);

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_OPS: Record<string, (a: string, b: string) => boolean> = {
  eq: (a, b) => a === b, neq: (a, b) => a !== b, gt: (a, b) => a > b, gte: (a, b) => a >= b, lt: (a, b) => a < b, lte: (a, b) => a <= b,
};
export const RANGE_SEP = /\s*(?:\/|,|\s[–—-]\s|\s+to\s+)\s*/;
const IMPORT_RANGE_SEP = /\s+(?:[–—-]|to)\s+/;

/** A date or date-time, or a span of them: a span is stored as `start/end`, a single value when they're the same. */
export class DateField extends FieldType {
  static override key = "date";
  static override formInput = true;
  static override label = "Date";
  static override description = "A date, optionally with time, or a date range (either end may have a time)";
  static override convertible = true;
  static override operators = ["eq", "neq", "gt", "gte", "lt", "lte", "empty", "not_empty"];
  static override summaryOps = ["earliest", "latest", ...SUMMARY_COUNTS, "none"];
  static override filterInput = "date";
  static override defaultConfig: Record<string, unknown> = { include_time: false };

  override coerce(raw: unknown): unknown {
    const [start, end] = splitRange(raw);
    const blank = (v: unknown) => v === null || v === undefined || v === "";
    if (blank(start) && blank(end)) return null;
    let a = this.point(!blank(start) ? start : end);
    if (blank(end) || blank(start)) return a;
    let b = this.point(end);
    if (instant(b) < instant(a)) [a, b] = [b, a];
    return a === b ? a : `${a}/${b}`;
  }

  /** Spreadsheet text: ISO dates, or the common written forms; a range as "start – end" or "start to end". */
  override fromImport(raw: unknown): unknown {
    if (typeof raw !== "string") return raw;
    const parts = splitOnce(raw.trim(), IMPORT_RANGE_SEP);
    const points = parts.map(parseWrittenDate);
    return points.length === 1 ? points[0] : points;
  }

  point(raw: unknown): string {
    let dt: DateTime;
    if (raw instanceof DateTime) dt = raw;
    else if (raw instanceof Day) return raw.iso();
    else {
      let s = String(raw).trim();
      if (s.slice(-4).toUpperCase() === " UTC") s = s.slice(0, -4).trimEnd() + "+00:00";
      try {
        if (s.length <= 10) {
          const d = Day.fromIso(s);
          return !this.config.include_time ? d.iso() : new DateTime(d.ms, 0).iso();
        }
        dt = DateTime.parse(s);
      } catch {
        throw new FieldValueError(`'${raw}' is not a date (expected YYYY-MM-DD)`);
      }
    }
    // A time is optional on each end: kept when given.
    return new DateTime(dt.ms, 0).isoMinutes();
  }

  /** A date, or [start, end] for a range (functions taking one date read the start). */
  override formulaValue(value: unknown): unknown {
    if (!value) return null;
    const [start, end] = splitRange(value);
    return end ? [toDate(start), toDate(end)] : toDate(start);
  }

  override text(value: unknown): string {
    if (!value) return "";
    const [start, end] = splitRange(value);
    return [start, end].filter((p) => p).map((p) => shown(toDate(p)!)).join(" – ");
  }

  override sortKey(value: unknown): unknown {
    return value || "9999";
  }

  override matches(value: unknown, op: string, operand: unknown, graph: DataGraph): boolean {
    const day = value && op in DAY_OPS ? wholeDay(operand) : null;
    if (day !== null) {
      // A day asked about: each end read as the day it falls on where the viewer is (`graph.tz`).
      const [start, end] = splitRange(value) as [string, string | null];
      try {
        const first = dayOf(start, graph.tz);
        const last = end ? dayOf(end, graph.tz) : first;
        if (op === "eq" || op === "neq") {
          const hit = first <= day && day <= last;
          return op === "eq" ? hit : !hit;
        }
        return DAY_OPS[op](op === "gt" || op === "gte" ? first : last, day);
      } catch {
        // not a stored date: compared as below
      }
    }
    const [start, end] = value ? (splitRange(value) as [string, string | null]) : [null, null];
    if (!end || op === "empty" || op === "not_empty") return super.matches(value, op, operand, graph);
    if (op === "eq" || op === "neq") {
      const d = dayOperand(operand);
      const hit = d !== null && start!.slice(0, 10) <= d && d <= end.slice(0, 10);
      return op === "eq" ? hit : !hit;
    }
    if (["gt", "gte", "lt", "lte"].includes(op)) return super.matches(op === "gt" || op === "gte" ? start : end, op, operand, graph);
    return op === "not_contains";
  }
}
register(DateField);

/** The day a filter asks about when its operand is one ("2024-05-20"), else null. */
export function wholeDay(operand: unknown): string | null {
  if (typeof operand !== "string") return null;
  const s = operand.trim();
  if (!DAY_RE.test(s)) return null;
  try {
    return Day.fromIso(s).iso();
  } catch {
    return null;
  }
}

const dayFormats = new Map<string, Intl.DateTimeFormat>();

/** The calendar day a stored point names: a day as it is, a time's day in `tz` (an IANA zone). */
export function dayOf(value: string, tz: string): string {
  if (value.length <= 10) return value;
  const dt = DateTime.parse(value);
  if (tz === "UTC") return new Date(dt.ms).toISOString().slice(0, 10);
  let f = dayFormats.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" });
    dayFormats.set(tz, f);
  }
  return f.format(new Date(dt.ms));
}

/** Today's date in `tz`. */
export function todayIn(tz: string, offsetDays = 0): string {
  const ms = Date.now() + offsetDays * 86400000;
  if (tz === "UTC") return new Date(ms).toISOString().slice(0, 10);
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));
}

/** [start, end] of a date value or input: `start/end` text (or "start – end"), a two-item list or a {start, end} object. */
export function splitRange(raw: unknown): [unknown, unknown] {
  if (raw && typeof raw === "object" && !Array.isArray(raw) && !(raw instanceof Day) && !(raw instanceof DateTime)) {
    const o = raw as Record<string, unknown>;
    return [o.start ?? null, o.end ?? null];
  }
  if (Array.isArray(raw)) return [raw.length ? raw[0] : null, raw.length > 1 ? raw[1] : null];
  if (typeof raw === "string") {
    const parts = splitOnce(raw.trim(), RANGE_SEP);
    if (parts.length === 2) return [parts[0], parts[1]];
  }
  return [raw, null];
}

function splitOnce(s: string, re: RegExp): string[] {
  const m = new RegExp(re.source).exec(s);
  if (!m) return [s];
  return [s.slice(0, m.index), s.slice(m.index + m[0].length)];
}

/** The YYYY-MM-DD an "is" filter asks about, or null when the operand isn't a date. */
function dayOperand(operand: unknown): string | null {
  const s = typeof operand === "string" ? operand.trim() : "";
  if (!/^\d{4}-\d{2}-\d{2}/.test(s)) return null;
  try {
    return (toDate(s.slice(0, 10)) as Day).iso();
  } catch {
    return null;
  }
}

function instant(v: string): number {
  return asDateTime(toDate(v)!).ms;
}

function shown(v: Day | DateTime): string {
  if (v instanceof DateTime) return `${v.y}-${pad2(v.m)}-${pad2(v.d)} ${pad2(v.hour)}:${pad2(v.minute)} UTC`.replace(/^(\d+)/, (y) => y.padStart(4, "0"));
  return v.iso();
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** ISO text for a date as people write it in spreadsheets (or the text unchanged when it isn't one). Month first,
 *  unless the first number can't be a month. */
export function parseWrittenDate(text: string): string {
  const s = text.trim().replace(/\s+/g, " ");
  try {
    if (s.length <= 10 && DAY_RE.test(s)) return Day.fromIso(s).iso();
    if (s.length > 10) {
      const iso = DateTime.parse(s).iso();
      // A naive time stays naive (Python's isoformat of a datetime without tzinfo).
      return /(Z|[+-]\d{2}:?\d{2})$/i.test(s) ? iso : iso.slice(0, -6);
    }
  } catch {
    // written forms below
  }
  if (!/\d/.test(s)) return text;
  let rest = s;
  let time = "";
  const tm = /\s(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([ap]m)?$/i.exec(rest);
  if (tm) {
    let h = Number(tm[1]);
    if (tm[4]) {
      if (h < 1 || h > 12) return text;
      h = (h % 12) + (tm[4].toLowerCase() === "pm" ? 12 : 0);
    }
    if (h > 23 || Number(tm[2]) > 59 || Number(tm[3] ?? 0) > 59) return text;
    time = `T${pad2(h)}:${tm[2]}`;
    rest = rest.slice(0, tm.index);
  } else if (rest.includes(":")) return text;
  let y: number, m: number, d: number;
  const yy = (v: string) => (v.length === 2 ? (Number(v) < 69 ? 2000 : 1900) + Number(v) : Number(v));
  let g: RegExpExecArray | null;
  if ((g = /^(\d{1,2})([/\-.])(\d{1,2})\2(\d{2}|\d{4})$/.exec(rest))) {
    const a = Number(g[1]);
    const b = Number(g[3]);
    if (g[2] === ".") [d, m] = [a, b];
    else if (a > 12 && g[2] === "/") [d, m] = [a, b];
    else if (g[2] === "-" && g[4].length !== 4) return text;
    else [m, d] = [a, b];
    y = yy(g[4]);
  } else if ((g = /^(\d{4})\/(\d{1,2})\/(\d{1,2})$/.exec(rest))) {
    [y, m, d] = [Number(g[1]), Number(g[2]), Number(g[3])];
  } else if ((g = /^([A-Za-z]+)\.? (\d{1,2}),? (\d{4})$/.exec(rest))) {
    m = monthOf(g[1]);
    [d, y] = [Number(g[2]), Number(g[3])];
  } else if ((g = /^(\d{1,2})[ -]([A-Za-z]+)\.?[ -](\d{2}|\d{4})$/.exec(rest))) {
    m = monthOf(g[2]);
    [d, y] = [Number(g[1]), yy(g[3])];
  } else return text;
  try {
    const day = Day.fromIso(`${String(y).padStart(4, "0")}-${pad2(m)}-${pad2(d)}`);
    return day.iso() + time;
  } catch {
    return text;
  }
}

function monthOf(name: string): number {
  const n = name.toLowerCase();
  const i = MONTHS.findIndex((m) => n === m || (n.length > 3 && "january february march april may june july august september october november december".split(" ")[MONTHS.indexOf(m)] === n));
  return i + 1 || 99;
}
