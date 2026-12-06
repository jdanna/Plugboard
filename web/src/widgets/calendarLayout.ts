/** A calendar's days in rows (a month as weeks; a week, 5 or 3 days as one row), and items laid out in each row as bars
 *  in lanes: an item spanning days (a date range) is one bar across them, split where it crosses into the next row. Pure,
 *  for Calendar.tsx and its tests. */

/** `parent`: a subitem's item (its title), shown with it. `details`: columns shown after the name (column name, value as text). */
export interface CalItem {
  id: string; rowId: string; title: string; start: Date; end: Date; allDay: boolean; color: string | null; source: string; parent?: string;
  details?: CalDetail[];
}
export interface CalDetail { label: string; text: string }

/** An item's piece in one row: from column `col` across `span` days, in `lane` (0 = top). `cut*`: it goes on before or
 *  after this row. */
export interface Placed { item: CalItem; col: number; span: number; lane: number; cutStart: boolean; cutEnd: boolean }

const DAY = 86400e3;

/** Local midnight of `d`'s day. */
export const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
const addDays = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
/** Whole days from a to b (local dates; daylight saving changes don't shift it). */
const daysBetween = (a: Date, b: Date) => Math.round((startOfDay(b).getTime() - startOfDay(a).getTime()) / DAY);

/** The day an item ends on: a time range ending exactly at midnight ends the day before. */
export function lastDay(item: Pick<CalItem, "start" | "end" | "allDay">): Date {
  const end = startOfDay(item.end);
  return !item.allDay && end.getTime() === item.end.getTime() && item.end > item.start ? addDays(end, -1) : end;
}

/** The weeks showing a month: from the week holding its first day to the one holding its last. `weekStart`: 0 = Sunday. */
export function monthWeeks(month: Date, weekStart: number): Date[][] {
  const first = new Date(month.getFullYear(), month.getMonth(), 1);
  const last = new Date(month.getFullYear(), month.getMonth() + 1, 0);
  let day = addDays(first, -((first.getDay() - weekStart + 7) % 7));
  const weeks: Date[][] = [];
  while (day <= last) {
    weeks.push(Array.from({ length: 7 }, (_, i) => addDays(day, i)));
    day = addDays(day, 7);
  }
  return weeks;
}

/** Items crossing this row of days, in lanes: earlier first, then longer, so long bars sit above the short ones they
 *  cover; on one day, earlier times first, then in the items' order (the rows' sort). */
export function layoutWeek(week: Date[], items: CalItem[]): Placed[] {
  const n = week.length, first = week[0], end = addDays(week[n - 1], 1);
  const crossing = items.flatMap((it, i) => {
    if (startOfDay(it.start) >= end || lastDay(it) < first) return [];
    return [{ it, i, from: Math.max(0, daysBetween(first, it.start)), to: Math.min(n - 1, daysBetween(first, lastDay(it))) }];
  }).sort((a, b) => a.from - b.from || (b.to - b.from) - (a.to - a.from) || a.it.start.getTime() - b.it.start.getTime() || a.i - b.i);
  const lanes: boolean[][] = [];
  return crossing.map(({ it, from, to }) => {
    let lane = 0;
    while (lanes[lane]?.slice(from, to + 1).some(Boolean)) lane++;
    (lanes[lane] ??= Array(n).fill(false)).fill(true, from, to + 1);
    return { item: it, col: from, span: to - from + 1, lane, cutStart: startOfDay(it.start) < first, cutEnd: lastDay(it) >= end };
  });
}

export type Period = "month" | "week" | "5_days" | "3_days";
const DAYS: Record<Exclude<Period, "month">, number> = { week: 7, "5_days": 5, "3_days": 3 };

/** The rows a period shows around `anchor`: the month's weeks, the week holding it, or 5 or 3 days from it. */
export function periodRows(period: Period, anchor: Date, weekStart: number): Date[][] {
  if (period === "month") return monthWeeks(anchor, weekStart);
  const first = period === "week" ? addDays(anchor, -((anchor.getDay() - weekStart + 7) % 7)) : startOfDay(anchor);
  return [Array.from({ length: DAYS[period] }, (_, i) => addDays(first, i))];
}

/** The anchor `step` periods on (a month, a week, or the period's own days). */
export function shiftPeriod(period: Period, anchor: Date, step: number): Date {
  if (period === "month") return new Date(anchor.getFullYear(), anchor.getMonth() + step, 1);
  return addDays(anchor, step * DAYS[period]);
}

/** The first day of the week where the reader is (Intl's week info), else Monday. 0 = Sunday. */
export function localWeekStart(): number {
  try {
    const loc = new Intl.Locale(navigator.language) as Intl.Locale & { getWeekInfo?: () => { firstDay: number }; weekInfo?: { firstDay: number } };
    const first = (loc.getWeekInfo?.() ?? loc.weekInfo)?.firstDay;
    return first ? first % 7 : 1;
  } catch {
    return 1;
  }
}
