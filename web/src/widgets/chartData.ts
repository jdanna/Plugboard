/** A chart widget's numbers: each source's rows sorted into categories (its `x`), split into series (its board, and its
 *  `by` column's values), then counted or combined. Categories merge across boards by label (dates by period), so several
 *  boards show on one axis. Pure, for the chart components and their tests. */
import { bucketCategory, categorizer, compareCategories, nextBucket, numbersOf, type Bucket, type Category } from "../fields/categories";
import { holdsDates } from "../fields/dates";
import { boardLookup } from "../fields/text";
import type { Board, Field, Row, User } from "../lib/types";
import { GROUP, type Aggregate, type Source } from "./types";

export interface SourceRows { source: Source; board: Board; rows: Row[] }

/** A source's chosen columns (`fields`), in order; deleted ones left out. */
export const sourceColumns = ({ source, board }: Pick<SourceRows, "source" | "board">): Field[] =>
  (source.fields ?? []).flatMap((id) => board.fields.find((f) => f.id === id) ?? []);

/** `values[i]` belongs to `categories[i]`; null where nothing was combined (an average of no numbers). `color`: a named
 *  palette color the series takes from its option; otherwise the chart assigns one by position. */
export interface Series { key: string; label: string; color?: string | null; values: (number | null)[]; field?: Field }
export interface ChartData {
  categories: Category[];
  series: Series[];
  /** Each category over every series (pie slices). */
  totals: (number | null)[];
  /** What's measured, for titles and tooltips ("Count", "Sum of Budget"). */
  measure: string;
  /** Series add up to a meaningful total (counts and sums; not averages, minimums or maximums). */
  additive: boolean;
}

/** Series and pie slices beyond this fold into "Other": colors come from a fixed palette of eight and never repeat. */
export const MAX_SERIES = 8;
/** Date axes fill the periods between their first and last with zeros, up to this many. */
const MAX_FILLED = 400;

interface Acc { n: number; sum: number; min: number; max: number; rows: number }
const empty = (): Acc => ({ n: 0, sum: 0, min: Infinity, max: -Infinity, rows: 0 });
/** One row's numbers (none for counts; several when a Reference lists them: each counts in sums, averages and extremes). */
function add(a: Acc, vs: number[]) {
  a.rows++;
  for (const v of vs) {
    a.n++; a.sum += v; a.min = Math.min(a.min, v); a.max = Math.max(a.max, v);
  }
}
function merge(a: Acc, b: Acc): Acc {
  return { n: a.n + b.n, sum: a.sum + b.sum, min: Math.min(a.min, b.min), max: Math.max(a.max, b.max), rows: a.rows + b.rows };
}
function result(a: Acc | undefined, agg: Aggregate): number | null {
  if (agg === "count") return a?.rows ?? 0;
  if (!a || !a.n) return agg === "sum" ? 0 : null;
  return { sum: a.sum, avg: a.sum / a.n, min: a.min, max: a.max }[agg];
}

const AGG_LABELS: Record<Aggregate, string> = { count: "Count", sum: "Sum", avg: "Average", min: "Minimum", max: "Maximum" };

export function columnOf(board: Board, key: string | null | undefined): Field | typeof GROUP | undefined {
  if (key === GROUP) return GROUP;
  return key ? board.fields.find((f) => f.id === key) : undefined;
}

function groupCategories(board: Board) {
  const byId = new Map(board.groups.map((g) => [g.id, { key: `t:${g.name.trim().toLowerCase()}`, label: g.name, color: g.color, sort: g.position }]));
  return (r: Row): Category[] => [byId.get(r.group_id ?? "") ?? { key: "none", label: "No group", sort: Infinity, none: true }];
}

export function chartData(inputs: SourceRows[], members: User[], bucket: Bucket = "month"): ChartData {
  const categories = new Map<string, Category>();
  const series = new Map<string, { s: Omit<Series, "values">; cells: Map<string, Acc>; total: Acc }>();
  const totals = new Map<string, Acc>();
  const aggs = new Set<Aggregate>();
  const measured = new Set<string>();
  let datesOnly = inputs.length > 0;
  const many = inputs.length > 1;
  for (const [idx, { source, board, rows }] of inputs.entries()) {
    const lookup = boardLookup(board);
    const x = columnOf(board, source.x);
    if (!x) continue;
    const by = columnOf(board, source.by);
    const y = source.agg && source.agg !== "count" ? columnOf(board, source.y) : undefined;
    const agg: Aggregate = y && y !== GROUP ? source.agg ?? "count" : "count";
    aggs.add(agg);
    if (agg !== "count" && y && y !== GROUP) measured.add(y.name);
    datesOnly &&= x !== GROUP && holdsDates(x);
    const xOf = x === GROUP ? groupCategories(board) : categorizer(x, rows, members, lookup, bucket);
    const byOf = !by ? null : by === GROUP ? groupCategories(board) : categorizer(by, rows, members, lookup, bucket);
    for (const r of rows) {
      const v = agg === "count" ? [] : numbersOf(r.values?.[(y as Field).id]);
      const splits = byOf ? byOf(r) : [null];
      for (const c of xOf(r)) {
        if (!categories.has(c.key)) categories.set(c.key, c);
        for (const b of splits) {
          const key = b ? `${idx}|${b.key}` : String(idx);
          let entry = series.get(key);
          if (!entry) {
            const label = b ? (many ? `${board.name} · ${b.label}` : b.label) : board.name;
            entry = { s: { key, label, color: b?.color ?? null, field: y && y !== GROUP ? y : undefined }, cells: new Map(), total: empty() };
            series.set(key, entry);
          }
          const cell = entry.cells.get(c.key) ?? empty();
          add(cell, v);
          entry.cells.set(c.key, cell);
          add(entry.total, v);
        }
        const t = totals.get(c.key) ?? empty();
        add(t, v);
        totals.set(c.key, t);
      }
    }
  }
  let cats = [...categories.values()].sort(compareCategories);
  if (datesOnly && cats.length) {
    // A timeline: every period between the first and the last, so gaps show as zero rather than vanishing.
    const dated = cats.filter((c) => !c.none);
    if (dated.length) {
      const filled: Category[] = [];
      for (let d = new Date(dated[0].sort as number); d.getTime() <= (dated[dated.length - 1].sort as number) && filled.length < MAX_FILLED; d = nextBucket(d, bucket)) {
        const c = bucketCategory(d, bucket);
        filled.push(categories.get(c.key) ?? c);
      }
      cats = [...filled, ...cats.filter((c) => c.none)];
    }
  }
  const agg: Aggregate = aggs.size === 1 ? [...aggs][0] : "count";
  // Too many series: the largest keep their own color, the rest add up as "Other".
  let list = [...series.values()];
  if (list.length > MAX_SERIES) {
    list.sort((a, b) => (result(b.total, agg) ?? 0) - (result(a.total, agg) ?? 0));
    const rest = list.slice(MAX_SERIES - 1);
    const other = { s: { key: "other", label: `Other (${rest.length})`, color: "slate" }, cells: new Map<string, Acc>(), total: empty() };
    for (const e of rest) {
      for (const [k, a] of e.cells) other.cells.set(k, merge(other.cells.get(k) ?? empty(), a));
      other.total = merge(other.total, e.total);
    }
    list = [...list.slice(0, MAX_SERIES - 1), other];
  }
  const measure = agg === "count" ? "Count" : `${AGG_LABELS[agg]} of ${[...measured].join(", ")}`;
  return {
    categories: cats,
    series: list.map((e) => ({ ...e.s, values: cats.map((c) => result(e.cells.get(c.key), agg)) })),
    totals: cats.map((c) => result(totals.get(c.key), agg)),
    measure,
    additive: agg === "count" || agg === "sum",
  };
}

/** Pie slices: the largest categories, the rest as "Other". */
export function pieSlices(data: ChartData): { category: Category; value: number }[] {
  const slices = data.categories.map((category, i) => ({ category, value: data.totals[i] ?? 0 })).filter((s) => s.value > 0)
    .sort((a, b) => b.value - a.value);
  if (slices.length <= MAX_SERIES) return slices;
  const rest = slices.slice(MAX_SERIES - 1);
  return [...slices.slice(0, MAX_SERIES - 1),
    { category: { key: "other", label: `Other (${rest.length})`, color: "slate", sort: Infinity }, value: rest.reduce((s, x) => s + x.value, 0) }];
}

/** Round axis ticks from 0 (or the lowest value, when negative) to just past the highest. */
export function niceTicks(min: number, max: number, count = 4): number[] {
  const lo = Math.min(0, min), hi = Math.max(0, max);
  if (lo === hi) return [0, 1];
  const raw = (hi - lo) / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? raw;
  const ticks: number[] = [];
  for (let t = Math.floor(lo / step) * step; t < hi + step / 2; t += step) ticks.push(Math.round(t / step) * step);
  if (ticks[ticks.length - 1] < hi) ticks.push(ticks[ticks.length - 1] + step);
  return ticks;
}
