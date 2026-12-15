/** The summary row's calculations as plain data (summary.tsx draws them; boardHtml.ts writes them into the HTML export). */
import { splitRange } from "../fields/dates";
import { isEmptyValue, numberFormatFor, referenceElement } from "../fields/types";
import type { Field, Row } from "../lib/types";
import { formatDate, formatNumber } from "../lib/util";
import { holdsNumbers, numericSummary, type NumericOp } from "./summaryMath";

export type SummaryOp =
  | "none" | "sum" | "avg" | "median" | "min" | "max" | "count" | "empty" | "percent" | "unique"
  | "distribution" | "checked" | "earliest" | "latest";

/** Short tag shown before the value so it's clear which calculation a cell shows. */
export const TAGS: Partial<Record<SummaryOp, string>> = {
  sum: "Σ", avg: "avg", median: "med", min: "min", max: "max", count: "filled", empty: "empty", unique: "unique",
  earliest: "from", latest: "to",
};

/** A value with its tag, or a distribution bar: each option's color and its number of items, of `total`. */
export type SummaryData =
  | { kind: "text"; tag?: string; text: string }
  | { kind: "dist"; total: number; segments: { id: string; color: string; n: number }[] };

/** Formula errors count as empty. */
const isBlank = (v: any) => isEmptyValue(v) || (typeof v === "object" && !Array.isArray(v) && "error" in v);

/** Operations a column offers and the one it shows when nobody has picked (the server's `FieldType.summary()`). */
export function opsFor(f: Field, rows: Row[]): { ops: SummaryOp[]; fallback: SummaryOp } {
  const s = f.summary.numeric && holdsNumbers(rows.map((r) => r.values[f.id])) ? f.summary.numeric : f.summary;
  return { ops: s.ops as SummaryOp[], fallback: s.default as SummaryOp };
}

/** The calculation a board's summary row shows for a column: the chosen one if the column offers it, else its default. */
export function shownOp(f: Field, rows: Row[], chosen: string | undefined | null): SummaryOp {
  const { ops, fallback } = opsFor(f, rows);
  const op = (chosen as SummaryOp | undefined | null) ?? fallback;
  return ops.includes(op) ? op : fallback;
}

const uniqueKey = (v: any) => (v && typeof v === "object" && "id" in v ? String(v.id) : JSON.stringify(v));

/** One calculation over these rows; null when there is nothing to show. `lookup`: a column by id (a Reference's number
 *  format is its target's). */
export function summaryData(op: SummaryOp, f: Field, rows: Row[], lookup: (id: string) => Field | undefined): SummaryData | null {
  const values = rows.map((r) => r.values[f.id]);
  const filled = values.filter((v) => v !== false && !isBlank(v));
  const tagged = (text: string): SummaryData => ({ kind: "text", tag: TAGS[op], text });
  switch (op) {
    case "none":
      return null;
    case "checked":
      return { kind: "text", text: `${filled.length}/${rows.length}` };
    case "count":
    case "empty":
      return tagged(String(op === "count" ? filled.length : rows.length - filled.length));
    case "percent":
      return rows.length ? { kind: "text", text: `${Math.round((filled.length / rows.length) * 100)}%` } : null;
    case "unique":
      return tagged(String(new Set(filled.flat().map(uniqueKey)).size));
    case "distribution": {
      const opts: { id: string; color: string }[] = f.config.options ?? [];
      const counts = new Map<unknown, number>();
      for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
      return { kind: "dist", total: rows.length, segments: opts.map((o) => ({ id: o.id, color: o.color, n: counts.get(o.id) ?? 0 })).filter((s) => s.n) };
    }
    case "earliest":
    case "latest": {
      // A range's start counts towards the earliest, its end towards the latest.
      // One pass: the first of the earliest, the last of the latest (what a stable sort put at either end).
      let d: string | undefined, at = 0;
      for (const v of filled) for (const s of (splitRange(v) ?? []).filter(Boolean) as string[]) {
        const t = new Date(s).getTime();
        if (isNaN(t)) continue;
        if (d === undefined || (op === "earliest" ? t < at : t >= at)) { d = s; at = t; }
      }
      return d ? tagged(formatDate(d, d.length > 10)) : null;
    }
    default: {
      const value = numericSummary(op as NumericOp, values);
      if (value === null) return null;
      const fmt = numberFormatFor(f, referenceElement(f, lookup));
      // Averages and medians get at most two decimals unless the column sets its own.
      const shown = fmt.decimals == null && (op === "avg" || op === "median") ? Math.round(value * 100) / 100 : value;
      return tagged(formatNumber(shown, fmt));
    }
  }
}
