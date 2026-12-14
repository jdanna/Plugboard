/** How a column sorts rows into categories for charts: groupable types as the table's Group by does (groups.ts), dates by
 *  period, numbers by value, the rest by their text. Keys merge categories across boards: two boards' "Done" are one. */
import type { Field, Row, User } from "../lib/types";
import { dateSpan, holdsDates } from "./dates";
import { durationHours } from "./durations";
import { groupsFor, NONE } from "./groups";
import { cellText } from "./text";
import { hasValue, isGroupable, isMultiValued, LISTING, referenceElement } from "./types";

export type Bucket = "day" | "week" | "month" | "quarter" | "year";

/** `sort` orders categories (numbers before text); `none` is the "no value" category, always last. `short`: the label on
 *  a crowded axis (periods without "Week of" and the year). */
export interface Category { key: string; label: string; short?: string; color?: string | null; sort: number | string; none?: boolean }

/** Neutral gray in a chart, so that rows without a value never look like one of the options. */
export const NO_VALUE: Category = { key: "none", label: "No value", color: "slate", sort: Infinity, none: true };

/** Columns a chart can take categories from. */
export const isCategoryColumn = (f: Field) => hasValue(f.type) && !["long_text", "file", "button"].includes(f.type);

/** Columns a chart can add up (numbers, ratings, numeric formulas and rollups): their summary row offers a sum. */
export const isMeasureColumn = (f: Field) => f.summary.ops.includes("sum") || !!f.summary.numeric?.ops.includes("sum");

/** A cell's number, if it holds one (a time tracking cell's hours). */
export const numberOf = (value: unknown): number | null => (typeof value === "number" && isFinite(value) ? value : durationHours(value));

/** The numbers a cell holds: one, or each one a Reference lists (an integration lookup's amounts on linked items). */
export const numbersOf = (value: unknown): number[] => {
  if (Array.isArray(value)) return value.flatMap(numbersOf);
  const n = numberOf(value);
  return n === null ? [] : [n];
};

const textKey = (label: string) => `t:${label.trim().toLowerCase()}`;

/** The start of the period holding `d`. Weeks start on `weekStart` (0 = Sunday; the reader's, `localWeekStart`, as the
 *  calendar and the Gantt chart count them), Monday by default. */
export function bucketStart(d: Date, bucket: Bucket, weekStart = 1): Date {
  const out = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  if (bucket === "week") out.setDate(out.getDate() - ((out.getDay() - weekStart + 7) % 7));
  if (bucket === "month" || bucket === "quarter" || bucket === "year") out.setDate(1);
  if (bucket === "quarter") out.setMonth(out.getMonth() - (out.getMonth() % 3));
  if (bucket === "year") out.setMonth(0);
  return out;
}

/** The period after the one starting at `d`. */
export function nextBucket(d: Date, bucket: Bucket): Date {
  const out = new Date(d);
  if (bucket === "day") out.setDate(out.getDate() + 1);
  else if (bucket === "week") out.setDate(out.getDate() + 7);
  else out.setMonth(out.getMonth() + (bucket === "month" ? 1 : bucket === "quarter" ? 3 : 12));
  return out;
}

const pad = (n: number) => String(n).padStart(2, "0");
const isoDay = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

// A chart asks for every row's bucket: the labels are made once per bucket (Intl formatting is the cost), not per row.
const bucketCategories = new Map<string, Category>();

export function bucketCategory(d: Date, bucket: Bucket, weekStart = 1): Category {
  const start = bucketStart(d, bucket, weekStart);
  const id = `${bucket}:${start.getTime()}`;
  const known = bucketCategories.get(id);
  if (known) return known;
  if (bucketCategories.size > 5000) bucketCategories.clear();
  const made = makeCategory(start, bucket);
  bucketCategories.set(id, made);
  return made;
}

function makeCategory(start: Date, bucket: Bucket): Category {
  const fmt = (o: Intl.DateTimeFormatOptions) => start.toLocaleDateString(undefined, o);
  const label = {
    day: () => fmt({ month: "short", day: "numeric", year: "numeric" }),
    week: () => `Week of ${fmt({ month: "short", day: "numeric", year: "numeric" })}`,
    month: () => fmt({ month: "short", year: "numeric" }),
    quarter: () => `Q${Math.floor(start.getMonth() / 3) + 1} ${start.getFullYear()}`,
    year: () => String(start.getFullYear()),
  }[bucket]();
  const short = {
    day: () => fmt({ month: "short", day: "numeric" }),
    week: () => fmt({ month: "short", day: "numeric" }),
    month: () => fmt({ month: "short", year: "2-digit" }),
    quarter: () => label,
    year: () => label,
  }[bucket]();
  return { key: `d:${isoDay(start)}`, label, short, sort: start.getTime() };
}

/** The categories each row falls in (several for tags, people and links). */
export function categorizer(field: Field, rows: Row[], members: User[], lookup: (id: string) => Field | undefined,
  bucket: Bucket, weekStart = 1): (row: Row) => Category[] {
  const value = (r: Row) => r.values?.[field.id];
  // A Reference listing values: each item falls in its own column's category (statuses keep their colors, dates their periods).
  const element = field.type === "reference" && LISTING.includes(field.config.aggregate ?? "list") ? referenceElement(field, lookup) : undefined;
  if (element) {
    const items = (r: Row): Row[] => {
      const v = value(r);
      const list = v === null || v === undefined ? [] : field.config.aggregate === "first" || !Array.isArray(v) ? [v] : v;
      return list.map((i) => ({ ...r, values: { [element.id]: isMultiValued(element.type) && !Array.isArray(i) ? [i] : i } }));
    };
    const inner = categorizer(element, rows.flatMap(items), members, lookup, bucket, weekStart);
    return (r) => {
      const found = new Map(items(r).flatMap(inner).map((c) => [c.key, c]));
      return found.size ? [...found.values()] : [NO_VALUE];
    };
  }
  if (holdsDates(field)) {
    return (r) => {
      const span = dateSpan(field, value(r));
      return [span ? bucketCategory(span.start, bucket, weekStart) : NO_VALUE];
    };
  }
  if (isGroupable(field.type, "table")) {
    const { all, keysOf } = groupsFor(field, rows, members);
    // Option colors follow the option; people and ratings take the chart's own colors.
    const colored = field.type === "single_select" || field.type === "multi_select" || field.type === "checkbox";
    const byId = new Map(all.map((g) => [g.id, g.id === NONE ? NO_VALUE
      : { key: field.type === "rating" ? `n:${g.value}` : textKey(g.name), label: g.name, color: colored ? g.color : null, sort: g.position }]));
    return (r) => keysOf(r).map((k) => byId.get(k) ?? NO_VALUE);
  }
  if (field.type === "connection") {
    return (r) => {
      const linked = (value(r) ?? []) as { title: string }[];
      return linked.length ? linked.map((l) => ({ key: textKey(l.title || "Untitled"), label: l.title || "Untitled", sort: (l.title || "").toLowerCase() })) : [NO_VALUE];
    };
  }
  // Statuses a column lists itself (integration status lookups): their colors, in their order.
  const statuses: { label: string; color: string }[] = Array.isArray(field.config.statuses) ? field.config.statuses : [];
  return (r) => {
    const v = value(r);
    const label = cellText(field, v, members, lookup);
    if (!label) return [NO_VALUE];
    const n = numberOf(v);
    const status = statuses.findIndex((s) => s.label === label);
    if (status >= 0) return [{ key: textKey(label), label, color: statuses[status].color, sort: status }];
    return [n !== null ? { key: `n:${n}`, label, sort: n } : { key: textKey(label), label, sort: label.toLowerCase() }];
  };
}

/** Categories in order: numbers by value, then text, "no value" last. */
export function compareCategories(a: Category, b: Category): number {
  if (!!a.none !== !!b.none) return a.none ? 1 : -1;
  if (typeof a.sort === "number" && typeof b.sort === "number") return a.sort - b.sort;
  if (typeof a.sort !== typeof b.sort) return typeof a.sort === "number" ? -1 : 1;
  return String(a.sort).localeCompare(String(b.sort));
}
