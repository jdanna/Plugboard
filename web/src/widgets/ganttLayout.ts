/** A Gantt chart's logic, pure for Gantt.tsx and its tests: rows as items on a line of days, what dragging one writes, the
 *  time scale, the chart's lines and the arrows between them.
 *
 *  Time here is whole local days counted from 1970 (`dayNumber`), so daylight saving never moves a bar. An item covers days
 *  `from` to `to`, both inclusive. It reads either one date column (a cell's date or range) or a start and an end column; a
 *  single date is a one-day bar, since a range shrunk to one day is stored as a single date. Milestones are marked by a
 *  checkbox column. Times in a cell are kept when it's moved, but bars only ever start and end on whole days. */
import { dateSpan, dayValue, joinRange, parseDate, splitRange } from "../fields/dates";
import type { Board, Field, GanttScale, GanttShift, Row } from "../lib/types";
import { lastDay } from "./calendarLayout";

export interface Span { from: number; to: number }

const DAY = 86400e3;
export const dayNumber = (d: Date) => Math.round(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / DAY);
export function dayDate(n: number): Date {
  const d = new Date(n * DAY);
  return new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

/** The columns a board's items are read through. */
export interface GanttColumns { start: Field; end: Field | null; depends: Field | null; milestone: Field | null; color: Field | null }

export interface GanttItem {
  row: Row; rowId: string; boardId: string; title: string;
  /** Where its bar goes; null: no dates yet. */
  span: Span | null;
  columns: GanttColumns;
  /** Row ids of the items it waits for. */
  after: string[];
  milestone: boolean;
  color: string | null;
  /** The board it's on, for a tooltip beside others'. */
  source: string;
  /** Whoever's looking can write this board. */
  canEdit: boolean;
  /** They can also drag it: its date columns are written, not worked out. */
  movable: boolean;
}

/** A cell's first and last points as stored, earlier first, either possibly missing. */
function points(row: Row, { start, end }: GanttColumns): [string | null, string | null] {
  const a = splitRange(row.values[start.id]);
  if (!end) return a ?? [null, null];
  const b = splitRange(row.values[end.id]);
  const first = a?.[0] ?? b?.[0] ?? null, last = b ? b[1] ?? b[0] : a?.[1] ?? null;
  const [x, y] = [first && parseDate(first), last && parseDate(last)];
  return x && y && x > y ? [last, first] : [first, last];
}

export function ganttSpan(row: Row, columns: GanttColumns): Span | null {
  const a = dateSpan(columns.start, row.values[columns.start.id]);
  const b = columns.end ? dateSpan(columns.end, row.values[columns.end.id]) : a;
  const first = a ?? b, last = b ?? a;
  if (!first || !last) return null;
  const from = dayNumber(first.start), to = dayNumber(lastDay(last));
  return { from: Math.min(from, to), to: Math.max(from, to) };
}

const linked = (v: unknown): { id: string; title?: string }[] => (Array.isArray(v) ? v.filter((x) => x && typeof x === "object") : []);

/** A row as an item; `color` is its bar's color when no column gives one. */
export function ganttItem(board: Pick<Board, "id" | "name">, row: Row, columns: GanttColumns, color: string | null, canEdit: boolean, writable: (f: Field) => boolean): GanttItem {
  const { start, end, depends, milestone, color: by } = columns;
  const option = by ? (by.config.options as { id: string; color?: string | null }[] | undefined)?.find((o) => o.id === row.values[by.id]) : undefined;
  return {
    row, rowId: row.id, boardId: board.id, title: row.title || "Untitled", span: ganttSpan(row, columns), columns,
    after: depends ? linked(row.values[depends.id]).map((x) => x.id) : [],
    milestone: !!milestone && !!row.values[milestone.id],
    color: by ? option?.color ?? "slate" : color,
    source: board.name, canEdit, movable: canEdit && writable(start) && (!end || writable(end)),
  };
}

/** A stored point `days` on: a day stays a day, a time stays that time of day where the reader is. `timed`: its column holds
 *  times, so a bare day goes back as the reader's midnight (the server would read it as UTC's, the day before in the Americas). */
export function shiftPoint(raw: string, days: number, timed = false): string {
  const d = parseDate(raw);
  if (!d) return raw;
  if (raw.length <= 10) { const day = dayDate(dayNumber(d) + days); return timed ? day.toISOString() : dayValue(day); }
  d.setDate(d.getDate() + days);
  return d.toISOString();
}

/** What to write so an item's first day moves `first` days and its last `last`. A move carries each cell along whole, ranges
 *  included, and leaves an empty end column empty; a resize moves only the span's two ends. */
export function shiftValues(item: Pick<GanttItem, "row" | "columns">, first: number, last: number): Record<string, unknown> {
  const { start, end } = item.columns;
  const [a, b] = points(item.row, item.columns);
  if (!a && !b) return {};
  const timed = (f: Field) => !!f.config.include_time;
  const moving = first === last;
  const shift = (raw: string, days: number, f: Field) => shiftPoint(raw, days, timed(f));
  if (!end) {
    // Stretched from one midnight: a time range ending at midnight ends the day before (lastDay), so this one needs the next.
    const at = parseDate((a ?? b)!);
    const past = !moving && !b && (timed(start) || a!.length > 10) && at?.getHours() === 0 && at.getMinutes() === 0 ? 1 : 0;
    return { [start.id]: joinRange(shift((a ?? b)!, first, start), shift((b ?? a)!, last + past, start)) };
  }
  const s = splitRange(item.row.values[start.id]), e = splitRange(item.row.values[end.id]);
  const head = shift((a ?? b)!, first, start), tail = shift((b ?? a)!, last, end);
  if (moving) {
    const whole = (f: Field, c: [string, string | null]) => joinRange(shift(c[0], first, f), shift(c[1]!, first, f));
    return { ...(s ? { [start.id]: s[1] ? whole(start, s) : head } : {}), ...(e ? { [end.id]: e[1] ? whole(end, e) : tail } : {}) };
  }
  if (s?.[1] && !e) return { [start.id]: joinRange(head, tail) };
  if (e?.[1] && !s) return { [end.id]: joinRange(head, tail) };
  return { [start.id]: s?.[1] ? joinRange(head, s[1]) : head, [end.id]: e?.[1] ? joinRange(e[0], tail) : tail };
}

/** What gives an item with no dates this span. Columns with times take the local midnight, which is the day it reads back as;
 *  a range of them runs to the midnight after its last day, since one ending at midnight ends the day before (lastDay). */
export function scheduleValues({ start, end }: GanttColumns, { from, to }: Span): Record<string, unknown> {
  const point = (f: Field, day: number) => (f.config.include_time ? dayDate(day).toISOString() : dayValue(dayDate(day)));
  if (end) return { [start.id]: point(start, from), [end.id]: point(end, to) };
  return { [start.id]: joinRange(point(start, from), point(start, start.config.include_time && to > from ? to + 1 : to)) };
}

export type DragKind = "move" | "start" | "end";

/** `span` dragged `delta` days; a bar's ends can't cross. */
export function dragged({ from, to }: Span, kind: DragKind, delta: number): Span {
  if (kind === "move") return { from: from + delta, to: to + delta };
  return kind === "start" ? { from: Math.min(to, from + delta), to } : { from, to: Math.max(from, to + delta) };
}

export interface GanttGraph { byRow: Map<string, GanttItem>; followers: Map<string, string[]> }

/** Items by row (a row in two groups counts once) and who waits for each. Links can reach across boards. */
export function ganttGraph(items: GanttItem[]): GanttGraph {
  const byRow = new Map(items.map((i) => [i.rowId, i]));
  const followers = new Map<string, string[]>();
  for (const i of byRow.values()) {
    for (const id of i.after) {
      const list = followers.get(id);
      if (list) list.push(i.rowId);
      else followers.set(id, [i.rowId]);
    }
  }
  return { byRow, followers };
}

/** `a` waits for `b`, directly or through others. */
export function waitsFor({ byRow }: GanttGraph, a: string, b: string): boolean {
  const seen = new Set<string>(), todo = [a];
  while (todo.length) {
    const id = todo.pop()!;
    if (id === b) return true;
    if (!seen.has(id)) {
      seen.add(id);
      todo.push(...(byRow.get(id)?.after ?? []));
    }
  }
  return false;
}

const shifted = (s: Span, days: number): Span => ({ from: s.from + days, to: s.to + days });

/** Where the items waiting for `rowId` go when it takes span `next`, keyed by row (it and those staying put left out). `push`:
 *  moving its end later pushes those it would now overlap to the day after it, and on down the chain; nothing moves earlier.
 *  `keep`: its end's move moves every follower the same way, gaps and all. Items that can't be dragged stay, and so does
 *  whatever waits for them (the arrow then shows the conflict). Links can loop (they're set anywhere, and hidden rows hide
 *  them from Gantt.tsx's check): `push` goes in dependency order, each item once, so a loop's items stay put rather than
 *  chase each other down the calendar. */
export function cascade(graph: GanttGraph, rowId: string, next: Span, mode: GanttShift): Map<string, Span> {
  const { byRow, followers } = graph;
  const moved = new Map<string, Span>();
  const was = byRow.get(rowId)?.span;
  if (!was || mode === "none" || next.to === was.to || (mode === "push" && next.to < was.to)) return moved;
  const movable = (id: string) => { const i = byRow.get(id); return i?.span && i.movable ? i : null; };
  const todo = [rowId];
  if (mode === "keep") {
    const seen = new Set(todo);
    while (todo.length) {
      for (const id of followers.get(todo.pop()!) ?? []) {
        const item = movable(id);
        if (seen.has(id) || !item) continue;
        seen.add(id);
        moved.set(id, shifted(item.span!, next.to - was.to));
        todo.push(id);
      }
    }
    return moved;
  }
  const follow = (id: string) => (followers.get(id) ?? []).filter((f) => f !== rowId && movable(f));
  const waiting = new Map<string, number>();  // reached from rowId: how many of the items before each are still to place
  for (let i = 0; i < todo.length; i++) {
    for (const f of follow(todo[i])) {
      if (!waiting.has(f)) todo.push(f);
      waiting.set(f, (waiting.get(f) ?? 0) + 1);
    }
  }
  const at = (id: string) => (id === rowId ? next : moved.get(id) ?? byRow.get(id)!.span!);
  const ready = [rowId];
  for (let i = 0; i < ready.length; i++) {
    const id = ready[i];
    for (const f of follow(id)) {
      const earliest = at(id).to + 1, here = at(f);
      if ((id === rowId || moved.has(id)) && here.from < earliest) moved.set(f, shifted(here, earliest - here.from));
      const left = waiting.get(f)! - 1;
      waiting.set(f, left);
      if (!left) ready.push(f);
    }
  }
  return moved;
}

/** An item starting before what it waits for ends. Ending and starting on one day is fine: days are coarse, and one piece of
 *  work often finishes the morning the next begins. */
export const inConflict = (before: Span, after: Span) => after.from < before.to;

/** What bars' colors stand for: the color columns' options some item has, once each. `rows[i]`: the rows `columns[i]` reads. */
export function colorLegend(columns: GanttColumns[], rows: Row[][]): { name: string; color: string | null }[] {
  const out = new Map<string, { name: string; color: string | null }>();
  columns.forEach((c, i) => {
    const options = c.color?.config.options as { id: string; label: string; color?: string | null }[] | undefined;
    for (const o of options ?? []) {
      if (rows[i].some((r) => r.values[c.color!.id] === o.id)) out.set(`${o.label}:${o.color}`, { name: o.label, color: o.color ?? null });
    }
  });
  return [...out.values()];
}

// ── the time scale ─────────────────────────────────────────────────────

export const DAY_WIDTH: Record<GanttScale, number> = { day: 32, week: 14, month: 4.5, quarter: 1.6 };
export const SCALES: { value: GanttScale; label: string }[] = [
  { value: "day", label: "Day" }, { value: "week", label: "Week" }, { value: "month", label: "Month" }, { value: "quarter", label: "Quarter" },
];
// Room beyond the first and last items to drag into.
const MARGIN: Record<GanttScale, number> = { day: 21, week: 42, month: 92, quarter: 184 };

const monthOf = (n: number, months = 0, day = 1) => { const d = dayDate(n); return dayNumber(new Date(d.getFullYear(), d.getMonth() + months, day)); };

/** The first and last day of these spans. */
export function extent(spans: Span[]): Span | null {
  return spans.length ? spans.reduce((all, s) => ({ from: Math.min(all.from, s.from), to: Math.max(all.to, s.to) })) : null;
}

/** The farthest a chart runs from today, in years. A date outside (a mistyped year) would make the chart millions of pixels
 *  wide: its bar is cut at the chart's edge instead (`clipSpan`). */
export const RANGE_YEARS = 20;

/** The days a chart runs over: its items and today with room around them, in whole months, at least `least` days long,
 *  and never more than `RANGE_YEARS` from today. */
export function chartRange(spans: Span[], today: number, scale: GanttScale, least: number): Span {
  const all = extent([...spans, { from: today, to: today }])!;
  const lo = monthOf(today, -12 * RANGE_YEARS), hi = monthOf(today, 12 * RANGE_YEARS + 1, 0);
  const from = Math.max(lo, monthOf(all.from - MARGIN[scale]));
  let to = Math.min(hi, monthOf(all.to + MARGIN[scale], 1, 0));
  while (to - from + 1 < least) to = monthOf(to + 1, 1, 0);
  return { from, to };
}

/** The part of `s` the chart shows: cut at the range's edges (at least one day at the edge, for a span wholly outside it).
 *  `cutStart`, `cutEnd`: the span goes on past that edge. */
export function clipSpan(s: Span, range: Span): Span & { cutStart: boolean; cutEnd: boolean } {
  const from = Math.min(Math.max(s.from, range.from), range.to), to = Math.max(Math.min(s.to, range.to), range.from);
  return { from, to, cutStart: s.from < range.from, cutEnd: s.to > range.to };
}

/** A stretch of the time header. `weekend`: a Saturday or Sunday, on the scale that shows days. */
export interface Tick { day: number; days: number; label: string; weekend?: boolean }

function ticks(range: Span, first: (n: number) => number, next: (n: number) => number, label: (d: Date) => string): Tick[] {
  const out: Tick[] = [];
  for (let n = first(range.from); n <= range.to; n = next(n)) {
    const day = Math.max(n, range.from);
    out.push({ day, days: Math.min(next(n) - 1, range.to) - day + 1, label: label(dayDate(n)) });
  }
  return out;
}

const months = (range: Span, step: number, label: (d: Date) => string) => {
  const first = (n: number) => { const d = dayDate(n); return dayNumber(new Date(d.getFullYear(), d.getMonth() - (d.getMonth() % step), 1)); };
  return ticks(range, first, (n) => monthOf(n, step), label);
};
const years = (range: Span) => months(range, 12, (d) => String(d.getFullYear()));
const fmt = (o: Intl.DateTimeFormatOptions) => { const f = new Intl.DateTimeFormat(undefined, o); return (d: Date) => f.format(d); };

/** The header's two rows: the wider stretches over the narrower. `weekStart`: 0 = Sunday. */
export function scaleTicks(scale: GanttScale, range: Span, weekStart: number): { top: Tick[]; bottom: Tick[] } {
  switch (scale) {
    case "day":
      return {
        top: months(range, 1, fmt({ month: "long", year: "numeric" })),
        bottom: ticks(range, (n) => n, (n) => n + 1, (d) => String(d.getDate()))
          .map((t) => ({ ...t, weekend: [0, 6].includes(dayDate(t.day).getDay()) })),
      };
    case "week":
      return {
        top: months(range, 1, fmt({ month: "long", year: "numeric" })),
        bottom: ticks(range, (n) => n - ((dayDate(n).getDay() - weekStart + 7) % 7), (n) => n + 7, fmt({ month: "short", day: "numeric" })),
      };
    case "month":
      return { top: years(range), bottom: months(range, 1, fmt({ month: "short" })) };
    default:
      return { top: years(range), bottom: months(range, 3, (d) => `Q${Math.floor(d.getMonth() / 3) + 1}`) };
  }
}

// ── the chart's lines ──────────────────────────────────────────────────

/** Items under a heading: a group, a value, a board. */
export interface GanttSection { id: string; name: string; color: string | null; items: GanttItem[] }

/** Rows by their group, to fill sections in one pass of a big board's rows rather than one per group. */
export function byGroup(rows: Row[]): Map<string | null, Row[]> {
  const groups = new Map<string | null, Row[]>();
  for (const r of rows) {
    const list = groups.get(r.group_id);
    if (list) list.push(r);
    else groups.set(r.group_id, [r]);
  }
  return groups;
}

export const UNSCHEDULED = "$unscheduled";

export type GanttLine =
  | { kind: "section"; id: string; name: string; color: string | null; count: number; span: Span | null; collapsed: boolean }
  | { kind: "item"; key: string; item: GanttItem };

/** The chart top to bottom: sections holding dated items, headed once there's more than one, then "Not scheduled", closed
 *  until opened so a board that's mostly undated still reads as a chart. A row in several sections (Group by tags) has a bar
 *  in each, and one line under "Not scheduled". */
export function ganttLines(sections: GanttSection[], collapsed: ReadonlySet<string>, showUnscheduled: boolean): GanttLine[] {
  const dated = sections.map((s) => ({ ...s, items: s.items.filter((i) => i.span) })).filter((s) => s.items.length);
  const lines: GanttLine[] = [];
  for (const s of dated) {
    const closed = dated.length > 1 && collapsed.has(s.id);
    if (dated.length > 1) lines.push({ kind: "section", id: s.id, name: s.name, color: s.color, count: s.items.length, span: extent(s.items.map((i) => i.span!)), collapsed: closed });
    if (!closed) for (const item of s.items) lines.push({ kind: "item", key: `${s.id}:${item.rowId}`, item });
  }
  const undated = [...new Map(sections.flatMap((s) => s.items).filter((i) => !i.span).map((i) => [i.rowId, i])).values()];
  if (undated.length) {
    lines.push({ kind: "section", id: UNSCHEDULED, name: "Not scheduled", color: null, count: undated.length, span: null, collapsed: !showUnscheduled });
    if (showUnscheduled) for (const item of undated) lines.push({ kind: "item", key: `${UNSCHEDULED}:${item.rowId}`, item });
  }
  return lines;
}

const STUB = 10;  // px an arrow runs straight out of one bar and into the next

/** An arrow's path from the end of one bar to the start of the next. With room between them it turns once before the next
 *  bar; otherwise it comes back along the gap between their lines. */
export function arrowPath(x1: number, y1: number, x2: number, y2: number, rowHeight: number): string {
  if (x2 - STUB >= x1 + 4) return `M${x1} ${y1}H${x2 - STUB}V${y2}H${x2}`;
  const gap = y1 + (y2 > y1 ? rowHeight / 2 : -rowHeight / 2);
  return `M${x1} ${y1}H${x1 + STUB}V${gap}H${x2 - STUB}V${y2}H${x2}`;
}
