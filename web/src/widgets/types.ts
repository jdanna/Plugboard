import type { CalendarShowConfig } from "./calendarShow";
import type { Filter, GanttColumnIds, GanttScale, GanttShift, ViewConfig } from "../lib/types";

/** Widgets on a 12-column grid (see app/src/services/layouts.ts, which validates and stores them). A layout is a
 *  list in reading order; each widget sits at column `x`, row `y` (missing on older layouts, which WidgetGrid places in
 *  a flow). Home is one layout; other pages can hold more. */
/** `tab`: on a pane with tabs, the one it's on. */
export interface WidgetBase { id: string; title: string | null; tab?: string | null; x?: number | null; y?: number | null; w: number; h: number }
/** The tab a widget is on: its own while that exists, else the first (undefined: no tabs). As layouts.py `tab_of`. */
export const tabOf = (w: { tab?: string | null }, tabs: { id: string }[]): string | undefined =>
  (tabs.some((t) => t.id === w.tab) ? w.tab! : tabs[0]?.id);
/** The widgets on tab `tab` of a layout with `tabs` (all of them without tabs). */
export const onTab = <W extends { tab?: string | null }>(widgets: W[], tabs: { id: string }[], tab: string | undefined) =>
  (tabs.length ? widgets.filter((w) => tabOf(w, tabs) === tab) : widgets);
/** The workspace's page tiles (boards and notebooks, by folder). `hidden_folders` lists folders it leaves out, and
 *  UNFILED for the pages outside folders; folders added later show. `tile_size` "small": one line per page, no preview. */
export interface PagesWidget extends WidgetBase { type: "pages"; hidden_folders?: string[]; tile_size?: "default" | "small" }
export const UNFILED = "unfiled";
/** `group_heights`: fixed group heights (rows) for this widget alone; without them the view's own apply. */
export interface BoardViewWidget extends WidgetBase { type: "board_view"; board_id: string; view_id: string | null; group_heights?: Record<string, number> | null }
/** `show_toolbar`: the formatting bar is always there; without it there's none (Markdown shortcuts and @ still work). */
export interface NotebookWidget extends WidgetBase { type: "notebook"; notebook_id: string; show_toolbar?: boolean }

/** A board a summary, chart, calendar, gantt, correlate or combine widget reads, every item of it (`SourceIn` in layouts.py). Columns
 *  are field ids, or GROUP (the board's groups) and COUNT (items). */
export interface Source extends GanttColumnIds, CalendarShowConfig {
  board_id: string;
  /** summary: columns summarized; calendar: date columns; gantt: the date column bars read, or its start and end; correlate: columns shown (summarized, with `summarize`); combine:
   *  its columns shown (written from the widget's on save, as are its filters). */
  fields?: string[];
  /** summary, correlate with `summarize`: column → calculation (the summary row's operations). */
  ops?: Record<string, string>;
  /** correlate (boards after the primary): its matching items summarized on each line (`fields` by `ops`), not listed. */
  summarize?: boolean;
  /** chart: the categories, the number measured (null = count items), how it combines, and the second dimension
   *  (series for bars and lines, rows for heatmaps). */
  x?: string | null;
  y?: string | null;
  agg?: Aggregate;
  by?: string | null;
  /** correlate (boards after the primary): this board's connection column to the primary, or its column matching `link`. */
  key?: string | null;
  /** correlate (boards after the primary): the primary's connection column to this board, or its column matching `key`. */
  link?: string | null;
  /** Only the rows matching these, as a view's filters; and (correlate) their order. */
  filters?: Filter[];
  sort?: ViewConfig["sort"];
}
export const GROUP = "$group";
export const COUNT = "$count";
export type Aggregate = "count" | "sum" | "avg" | "min" | "max";
export type Bucket = "day" | "week" | "month" | "quarter" | "year";

/** Summary rows: per board, the chosen columns' calculations. `show_board_header` false: no board name above each
 *  board's tiles (unset, as on older layouts: shown). */
export interface SummaryWidget extends WidgetBase { type: "summary"; sources: Source[]; show_board_header?: boolean; formulas?: FormulaTile[] }
/** A formula tile of a summary widget: a formula over all items of the widget's boards, which the server computes
 *  (widgets/formulaTiles.ts). The stored `expression` names columns by id; text that a person typed names them by name
 *  until the save. A public page gets no `expression`. */
export interface FormulaTile { id: string; label: string; expression?: string; decimals?: number | null; prefix?: string; suffix?: string }
export type ChartKind = "bar" | "line" | "pie" | "heatmap";
/** One chart over one or more boards: categories from each source's `x`, merged by label (dates by `bucket`). `label_splits`
 *  (bars): each bar's series is named on it, not only colored. */
export interface ChartWidget extends WidgetBase {
  type: "chart"; sources: Source[]; chart: ChartKind; horizontal?: boolean; stacked?: boolean; label_splits?: boolean; bucket?: Bucket;
}
/** Items from each source's date columns on a month, a week, or 5 or 3 days from a date (ranges span their days). */
export type CalendarPeriod = "month" | "week" | "5_days" | "3_days";
export interface CalendarWidget extends WidgetBase { type: "calendar"; sources: Source[]; period?: CalendarPeriod }
/** Items from one or more boards as bars over time (widgets/Gantt.tsx); each source says which of its columns to read. */
export interface GanttWidget extends WidgetBase { type: "gantt"; sources: Source[]; scale?: GanttScale; shift?: GanttShift }
/** Boards side by side: one line per item of the first (primary), with each other board's matching items beside it (1 to
 *  3 others, each linked to the primary). */
export interface CorrelateWidget extends WidgetBase { type: "correlate"; sources: Source[]; matched_only?: boolean }

/** A combine widget's column matched by hand: a column of some of its boards (at most one each), shown as one. */
export interface CombineColumn { key: string; name: string; fields: string[] }
/** A combine widget's table, as a view's config but on its own columns (keys: combine.ts). */
/** `widths`: the widget's own column widths (its column keys → px), saved by editors; the source boards keep theirs. */
export type CombineView = Pick<ViewConfig, "filters" | "sort" | "hidden" | "table" | "heights"> & { widths?: Record<string, number> | null };
/** Several boards in one table, a group each: the items' names, then the columns of the same name and type on any of them
 *  (`match` "name", the default) or `columns` (by hand), each shown as one. Each source's `filters` are `view.filters`
 *  as its board's own (combine.ts `withSources`, whenever it's saved), which its row query applies. */
export interface CombineWidget extends WidgetBase { type: "combine"; sources: Source[]; match?: "name" | "manual"; columns?: CombineColumn[]; view?: CombineView }

export type Widget = PagesWidget | BoardViewWidget | NotebookWidget | SummaryWidget | ChartWidget | CalendarWidget | GanttWidget | CorrelateWidget | CombineWidget;
export type WidgetType = Widget["type"];

/** Whether a widget's settings are complete enough to show (the Add and Settings dialogs' button). */
export function isReady(w: Widget): boolean {
  switch (w.type) {
    case "board_view": return !!w.board_id;
    case "notebook": return !!w.notebook_id;
    // A summary can have only formula tiles: its boards then need no column.
    case "summary":
      return w.sources.length > 0 && (w.formulas ?? []).every((t) => !!t.expression?.trim())
        && ((w.formulas?.length ?? 0) > 0 || w.sources.every((s) => (s.fields?.length ?? 0) > 0));
    case "combine":
    case "gantt":
    case "calendar": return w.sources.length > 0 && w.sources.every((s) => (s.fields?.length ?? 0) > 0 || (s.subitem_fields?.length ?? 0) > 0);
    case "chart": return w.sources.length > 0 && w.sources.every((s) => !!s.x);
    case "correlate": return w.sources.length >= 2 && w.sources.slice(1).every((s) => !!(s.key || s.link));
    default: return true;
  }
}

/** 12 hex characters. `getRandomValues`, not `randomUUID`: the latter exists only in secure contexts (https, localhost),
 *  and the app is also opened over plain http on a LAN. */
export const newWidgetId = () => Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => b.toString(16).padStart(2, "0")).join("");

/** Whether a widget shows rows of this source. A summary's source without a column has only formula tiles, which the
 *  server computes: its rows are not loaded. */
export const readsRows = (w: Widget, s: Source): boolean => !(w.type === "summary" && !(s.fields?.length));
