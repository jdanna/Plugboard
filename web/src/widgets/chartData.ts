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
export interface Series {
  key: string; label: string; color?: string | null; values: (number | null)[]; field?: Field;
  /** What this series measures ("Sum of Budget"). Sources of one chart can measure in different ways. */
  measure?: string;
}
export interface ChartData {
  categories: Category[];
  series: Series[];
  /** Each category over every series (pie slices). */
  totals: (number | null)[];
  /** What's measured, for titles and tooltips ("Count", "Sum of Budget"; "Count / Sum of Budget" when sources differ). */
  measure: string;
  /** Pie slices left out because their total is below zero (`pieSlices` draws only positive totals). */
  negative: number;
  /** Series add up to a meaningful total (counts and sums; not averages, minimums or maximums). */
  additive: boolean;
}

/** Series and pie slices beyond this fold into "Other": colors come from a fixed palette of eight and never repeat. */
export const MAX_SERIES = 8;
/** The most categories a chart draws. Past this number, the smallest fold into "Other", so no data is lost. A date axis
 *  fills the periods between its first and last with zeros only when the filled axis has at most this many. */
export const MAX_CATEGORIES = 400;
// Apart from pieSlices' own "other", which may fold this one in with the rest.
const OTHER_KEY = "$other";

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

/** `weekStart`: the first day of a week bucket (0 = Sunday), the reader's in the widget. */
export function chartData(inputs: SourceRows[], members: User[], bucket: Bucket = "month", weekStart = 1): ChartData {
  const categories = new Map<string, Category>();
  // Each series keeps its source's own aggregate: two sources may measure in different ways (a sum and a count).
  const series = new Map<string, { s: Omit<Series, "values">; cells: Map<string, Acc>; total: Acc; agg: Aggregate }>();
  const totals = new Map<string, Acc>();
  const aggs = new Set<Aggregate>();
  const measures: string[] = [];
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
    const measure = agg === "count" ? "Count" : `${AGG_LABELS[agg]} of ${(y as Field).name}`;
    if (!measures.includes(measure)) measures.push(measure);
    datesOnly &&= x !== GROUP && holdsDates(x);
    const xOf = x === GROUP ? groupCategories(board) : categorizer(x, rows, members, lookup, bucket, weekStart);
    const byOf = !by ? null : by === GROUP ? groupCategories(board) : categorizer(by, rows, members, lookup, bucket, weekStart);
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
            entry = { s: { key, label, color: b?.color ?? null, field: y && y !== GROUP ? y : undefined, measure }, cells: new Map(), total: empty(), agg };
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
    // A timeline: every period between the first and the last, so gaps show as zero rather than vanishing. When the
    // span holds more periods than a chart draws (a mistyped year), keep only the real periods: never drop data.
    const dated = cats.filter((c) => !c.none);
    if (dated.length) {
      const nones = cats.length - dated.length;
      const last = dated[dated.length - 1].sort as number;
      const filled: Category[] = [];
      let d = new Date(dated[0].sort as number);
      for (; d.getTime() <= last && filled.length + nones <= MAX_CATEGORIES; d = nextBucket(d, bucket)) {
        const c = bucketCategory(d, bucket, weekStart);
        filled.push(categories.get(c.key) ?? c);
      }
      // Use the filled list only when it reached the last period and holds every real period.
      const keys = new Set(filled.map((f) => f.key));
      if (d.getTime() > last && filled.length + nones <= MAX_CATEGORIES && dated.every((c) => keys.has(c.key))) {
        cats = [...filled, ...cats.filter((c) => c.none)];
      }
    }
  }
  // One aggregate for the totals (pie slices) and the folding order. Series that measure in different ways (a sum of
  // Budget and a count, or sums of two columns) have no total: their units differ.
  const mixed = measures.length > 1;
  const agg: Aggregate = aggs.size === 1 ? [...aggs][0] : "count";
  // Too many categories: the largest keep their place, the rest add up as "Other" (last), in every series and the totals.
  if (cats.length > MAX_CATEGORIES) {
    const ranked = [...cats].sort((a, b) => (result(totals.get(b.key), agg) ?? 0) - (result(totals.get(a.key), agg) ?? 0));
    const folded = new Set(ranked.slice(MAX_CATEGORIES - 1).map((c) => c.key));
    const other: Category = { key: OTHER_KEY, label: `Other (${folded.size})`, color: "slate", sort: Infinity };
    const fold = (cells: Map<string, Acc>) => {
      let sum: Acc | undefined;
      for (const k of folded) {
        const a = cells.get(k);
        if (a) sum = merge(sum ?? empty(), a);
      }
      if (sum) cells.set(OTHER_KEY, sum);
    };
    for (const e of series.values()) fold(e.cells);
    fold(totals);
    cats = [...cats.filter((c) => !folded.has(c.key)), other];
  }
  // Too many series: the largest keep their own color, the rest add up as "Other".
  let list = [...series.values()];
  if (list.length > MAX_SERIES) {
    list.sort((a, b) => (result(b.total, b.agg) ?? 0) - (result(a.total, a.agg) ?? 0));
    const rest = list.slice(MAX_SERIES - 1);
    // "Other" combines its series in their one way; series that measure in different ways can only be counted together.
    const restAgg: Aggregate = rest.every((e) => e.agg === rest[0].agg) ? rest[0].agg : "count";
    const other = { s: { key: "other", label: `Other (${rest.length})`, color: "slate", measure: restAgg === rest[0].agg ? rest[0].s.measure : "Count" },
      cells: new Map<string, Acc>(), total: empty(), agg: restAgg };
    for (const e of rest) {
      for (const [k, a] of e.cells) other.cells.set(k, merge(other.cells.get(k) ?? empty(), a));
      other.total = merge(other.total, e.total);
    }
    list = [...list.slice(0, MAX_SERIES - 1), other];
  }
  const out = list.map((e) => ({ ...e.s, values: cats.map((c) => result(e.cells.get(c.key), e.agg)) }));
  const additive = !mixed && (agg === "count" || agg === "sum");
  const totalList = mixed ? cats.map(() => null) : cats.map((c) => result(totals.get(c.key), agg));
  return {
    categories: cats,
    series: out,
    totals: totalList,
    measure: measures.length ? measures.join(" / ") : "Count",
    negative: totalList.filter((v) => v !== null && v < 0).length,
    additive,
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

/** How dark a heatmap cell is, 14 to 100 %, by its size against the largest size (`max`, a value of Math.abs). */
export const heatPercent = (v: number, max: number) => Math.round(14 + 86 * Math.min(1, Math.abs(v) / (max || 1)));

/** The note under a pie that leaves categories out, or null. */
export function pieNote(data: ChartData): string | null {
  if (data.negative) return `A pie can't show values below zero: ${data.negative === 1 ? "1 category is" : `${data.negative} categories are`} left out.`;
  if (data.categories.length && data.totals.every((t) => t === null)) return "A pie needs one way to measure: the boards here measure in different ways.";
  return null;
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
