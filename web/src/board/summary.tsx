/** The summary row under each table (and subitem table): one configurable calculation per column. */
import { useQueryClient } from "@tanstack/react-query";
import { useMemo, useRef, type ReactNode } from "react";
import { WithContextMenu, type MenuEntry } from "../components/ui/menu";
import { splitRange } from "../fields/dates";
import { isEmptyValue, numberFormatFor, referenceElement } from "../fields/types";
import { api } from "../lib/api";
import { useApiAction } from "../lib/hooks";
import type { Board, BoardSummary, Field, Row } from "../lib/types";
import { colorStyle, cx, formatDate, formatNumber } from "../lib/util";
import { findField, useBoardCtx, type BoardCtx } from "./context";
import { holdsNumbers, numericSummary, type NumericOp } from "./summaryMath";

export type SummaryOp =
  | "none" | "sum" | "avg" | "median" | "min" | "max" | "count" | "empty" | "percent" | "unique"
  | "distribution" | "checked" | "earliest" | "latest";

export const SUMMARY_LABELS: Record<SummaryOp, string> = {
  none: "None", sum: "Sum", avg: "Average", median: "Median", min: "Minimum", max: "Maximum", count: "Count filled",
  empty: "Count empty", percent: "% filled", unique: "Unique values", distribution: "Distribution bar", checked: "Checked count",
  earliest: "Earliest", latest: "Latest",
};
/** Short tag shown before the value so it's clear which calculation a cell shows. */
const TAGS: Partial<Record<SummaryOp, string>> = {
  sum: "Σ", avg: "avg", median: "med", min: "min", max: "max", count: "filled", empty: "empty", unique: "unique",
  earliest: "from", latest: "to",
};

/** Formula errors count as empty. */
const isBlank = (v: any) => isEmptyValue(v) || (typeof v === "object" && !Array.isArray(v) && "error" in v);

/** Operations a column offers and the one it shows when nobody has picked (the server's `FieldType.summary()`). */
export function opsFor(f: Field, rows: Row[]): { ops: SummaryOp[]; fallback: SummaryOp } {
  const s = f.summary.numeric && holdsNumbers(rows.map((r) => r.values[f.id])) ? f.summary.numeric : f.summary;
  return { ops: s.ops as SummaryOp[], fallback: s.default as SummaryOp };
}

/** The calculation chosen for a column if it offers it, else its default; never "none" (widgets always show something). */
export function summaryOp(f: Field, rows: Row[], chosen: string | undefined): SummaryOp {
  const { ops, fallback } = opsFor(f, rows);
  if (chosen && ops.includes(chosen as SummaryOp)) return chosen as SummaryOp;
  return fallback !== "none" ? fallback : ops.find((o) => o !== "none") ?? allOps(f)[0] ?? "count";
}

/** Every calculation a column offers (numeric ones too, for columns that may hold numbers). */
export const allOps = (f: Field): SummaryOp[] => [...new Set([...(f.summary.numeric?.ops ?? []), ...f.summary.ops])].filter((o) => o !== "none") as SummaryOp[];

const uniqueKey = (v: any) => (v && typeof v === "object" && "id" in v ? String(v.id) : JSON.stringify(v));

/** One calculation over these rows, as the summary row shows it (tag and formatted value). */
export function summaryValue(op: SummaryOp, f: Field, rows: Row[], ctx: BoardCtx): ReactNode {
  const values = rows.map((r) => r.values[f.id]);
  const filled = values.filter((v) => v !== false && !isBlank(v));
  const tag = (t: ReactNode) => <><span className="sum-tag">{TAGS[op]}</span>{t}</>;
  switch (op) {
    case "none":
      return null;
    case "checked":
      return <span className="num">{filled.length}/{rows.length}</span>;
    case "count":
    case "empty":
      return tag(<span className="num">{op === "count" ? filled.length : rows.length - filled.length}</span>);
    case "percent":
      return rows.length ? <span className="num">{Math.round((filled.length / rows.length) * 100)}%</span> : null;
    case "unique":
      return tag(<span className="num">{new Set(filled.flat().map(uniqueKey)).size}</span>);
    case "distribution": {
      const opts: { id: string; color: string }[] = f.config.options ?? [];
      const counts = new Map<unknown, number>();
      for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
      return (
        <div className="dist-bar">
          {opts.map((o) => {
            const n = counts.get(o.id) ?? 0;
            return n ? <span key={o.id} className="dist-seg" title={`${n}`} style={{ width: `${(n / rows.length) * 100}%`, ...colorStyle(o.color) }} /> : null;
          })}
        </div>
      );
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
      return d ? tag(<span className="num">{formatDate(d, d.length > 10)}</span>) : null;
    }
    default: {
      const value = numericSummary(op as NumericOp, values);
      if (value === null) return null;
      const fmt = numberFormatFor(f, referenceElement(f, (id) => findField(ctx, id)));
      // Averages and medians get at most two decimals unless the column sets its own.
      const shown = fmt.decimals == null && (op === "avg" || op === "median") ? Math.round(value * 100) / 100 : value;
      return tag(<span className="num">{formatNumber(shown, fmt)}</span>);
    }
  }
}

/** Save summary settings on the board (shared by everyone, and by every subitem table of a board). */
function useSaveSummary(board: Board | BoardSummary) {
  const qc = useQueryClient();
  const run = useApiAction();
  return (summary: NonNullable<BoardSummary["summary"]>) => {
    qc.setQueryData<Board>(["board", board.id], (b) => b && { ...b, summary });
    return run(() => api.patch(`/boards/${board.id}`, { summary }), { failed: "Couldn't save summary", invalidate: [["board"], ["subitems"]] });
  };
}

/** "Show summary row" toggle for column menus, so a hidden row can be brought back. */
export function useSummaryToggle(board: Board): MenuEntry {
  const save = useSaveSummary(board);
  const hidden = !!board.summary?.hidden;
  return { kind: "check", label: "Show summary row", checked: !hidden, onChange: (v) => save({ fields: board.summary?.fields ?? {}, hidden: !v }) };
}

/** One column's summary: its calculation, the value, and (for editors, when the column has any) the menu that picks it. */
export interface SummaryCell { field: Field; op: SummaryOp; label: string; node: ReactNode; menu?: () => MenuEntry[] }

/** The summary of these rows for each field as the board's settings choose it (shared by every table and subitem view of
 *  the board): the table's summary row and the item panel's subitem tree both show it. `lite` leaves the values out
 *  (`node` null): a row nobody can see yet needn't be worked out. */
export function useSummary(board: Board, rows: Row[], fields: Field[], lite = false): { hidden: boolean; cells: SummaryCell[]; rowMenu?: () => MenuEntry[] } {
  const ctx = useBoardCtx();
  const save = useSaveSummary(board);
  const chosen = board.summary?.fields ?? {};
  const hideRow: MenuEntry = { label: "Hide summary row", onSelect: () => save({ fields: chosen, hidden: true }) };
  // Every row of every column: worked out again only when the rows, columns or choices change, not on each render.
  const worked = useMemo(() => fields.map((f) => {
    const { ops, fallback } = opsFor(f, rows);
    const op = (chosen[f.id] as SummaryOp | undefined) ?? fallback;
    const current = ops.includes(op) ? op : fallback;
    return { ops, current, node: lite ? null : summaryValue(current, f, rows, ctx) };
  }), [fields, rows, board.summary, lite, ctx]); // eslint-disable-line react-hooks/exhaustive-deps
  const cells = fields.map((f, i): SummaryCell => {
    const { ops, current, node } = worked[i];
    const menu = (): MenuEntry[] => [
      { kind: "label", label: `Summary · ${f.name}` },
      ...ops.map((o): MenuEntry => ({
        kind: "check", label: o === "percent" && ops.includes("checked") ? "% checked" : SUMMARY_LABELS[o], checked: o === current,
        onChange: () => save({ hidden: false, fields: { ...chosen, [f.id]: o } }),
      })),
      { kind: "separator" },
      hideRow,
    ];
    return { field: f, op: current, label: SUMMARY_LABELS[current], node, menu: ctx.canEdit && ops.length ? menu : undefined };
  });
  return { hidden: !!board.summary?.hidden, cells, rowMenu: ctx.canEdit ? () => [hideRow] : undefined };
}

/** A summary cell's tooltip: which calculation it shows, and how to change it. */
export const summaryTitle = (c: SummaryCell) => (c.menu ? `${c.label} · right-click to change` : c.label);

/** `lite`: for a group far from view, the row's cells without their values (GroupSection; see `useSummary`). */
export function SummaryRow({ board, rows, fields, width, handleWidth, lite }: {
  board: Board; rows: Row[]; fields: Field[]; width: (f: Field) => number; handleWidth: number; lite?: boolean;
}) {
  const { hidden, cells, rowMenu } = useSummary(board, rows, fields, lite);
  // One right-click menu for the row: the cell's under the pointer (its calculations), else the row's. Cells and row have
  // menus for editors only; one menu per cell, times every group, mounted thousands on a board with many groups and columns.
  const menuCell = useRef<SummaryCell | undefined>(undefined);
  if (hidden) return null;

  return (
    <WithContextMenu items={() => menuCell.current?.menu?.() ?? rowMenu?.() ?? []} disabled={!rowMenu}>
      <div className="grid-row summary-row" onContextMenuCapture={(e) => {
        const id = (e.target as HTMLElement).closest<HTMLElement>("[data-field-id]")?.dataset.fieldId;
        menuCell.current = cells.find((c) => c.field.id === id);
      }}>
        <div className="cell sticky handle" style={{ width: handleWidth }} />
        {cells.map((c, i) => {
          const f = c.field;
          if (i === 0) {
            return (
              <div key={f.id} className="cell sticky primary" style={{ width: width(f), left: handleWidth, minHeight: 34 }}>
                <span className="tag">{rows.length} {rows.length === 1 ? "item" : "items"}</span>
              </div>
            );
          }
          return (
            <div key={f.id} data-field-id={f.id} className={cx("cell", c.menu && "summary-cell")} style={{ width: width(f), minHeight: 34 }} title={summaryTitle(c)}>
              {c.node}
            </div>
          );
        })}
        <div className="cell filler" />
      </div>
    </WithContextMenu>
  );
}
