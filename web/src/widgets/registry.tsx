/** Widget types. A new one needs an entry here, a component rendering a WidgetFrame, and a WidgetType on the server
 *  (app/src/services/layouts.ts) that validates what it points at. */
import { BarChartIcon, CalendarIcon, DashboardIcon, LayersIcon, ReaderIcon, StackIcon, TableIcon, TokensIcon } from "@radix-ui/react-icons";
import { useEffect, useReducer, type ComponentType, type ReactNode } from "react";
import { lazyNamed } from "../lib/lazy";
import type { ColorName } from "../lib/util";
import { GanttIcon } from "../views/ganttFields";
import { BoardViewWidgetView } from "./BoardViewWidget";
import { GhostCalendar, GhostChart, GhostCombine, GhostCorrelate, GhostGantt, GhostPage, GhostStats, GhostTable, GhostTiles } from "./ghosts";
import { PagesWidgetView } from "./PagesWidget";
import type { Widget, WidgetBase, WidgetType } from "./types";

export interface WidgetDef<W extends Widget = Widget> {
  type: W["type"];
  label: string;
  icon: ReactNode;
  /** Size when added. */
  size: { w: number; h: number };
  /** How many one layout may hold (the server enforces the same). */
  max?: number;
  /** The fewest grid columns it can be made (default MIN_W; the server's `WidgetType.min_w` says the same). */
  minW?: number;
  Component: ComponentType<{ widget: W }>;
  /** For a lazy `Component`, its module's load; `useWidgetModules` loads a layout's together (see `widgetComponent`). */
  load?: () => Promise<ComponentType<{ widget: W }>>;
  /** The settings form, for types set up in the Add dialog itself (and changed later from the widget's menu). */
  Setup?: ComponentType<{ widget: W; onChange: (w: W) => void }>;
  /** What such a widget starts as, besides id, size and title. */
  blank?: Omit<W, keyof WidgetBase>;
  /** Its tile in the Add dialog: a line on what it shows, a sketch of it (ghosts.tsx) and the tile's color. */
  description: string;
  ghost: ReactNode;
  color: ColorName;
}

// The notebook widget brings the editor (TipTap), so it loads only when a layout shows one.
const notebook = () => import("./NotebookWidget");
const NotebookWidgetView = lazyNamed(notebook, "NotebookWidgetView");
// Widgets reading several boards come with their settings forms, each type a chunk of its own.
const summary = () => import("./SummaryWidget"), chart = () => import("./ChartWidget");
const calendar = () => import("./CalendarWidget"), gantt = () => import("./GanttWidget"), correlate = () => import("./CorrelateWidget");
const combine = () => import("./CombineWidget");

const DEFS: { [T in WidgetType]: WidgetDef<Extract<Widget, { type: T }>> } = {
  pages: { type: "pages", label: "Pages", icon: <DashboardIcon />, size: { w: 12, h: 12 }, max: 1, Component: PagesWidgetView,
    description: "The workspace's boards, notebooks and panes as tiles, by folder.", ghost: <GhostTiles seed="pages" />, color: "blue" },
  board_view: { type: "board_view", label: "Board view", icon: <TableIcon />, size: { w: 6, h: 10 }, Component: BoardViewWidgetView,
    description: "One of a board's views, as a table, Kanban or more, editable in place.", ghost: <GhostTable seed="board-view" />, color: "green" },
  notebook: { type: "notebook", label: "Notebook", icon: <ReaderIcon />, size: { w: 6, h: 10 }, Component: NotebookWidgetView,
    load: () => notebook().then((m) => m.NotebookWidgetView),
    description: "A notebook to read and write in right here.", ghost: <GhostPage seed="notebook" />, color: "amber" },
  summary: { type: "summary", label: "Summary", icon: <TokensIcon />, size: { w: 12, h: 6 }, minW: 1, blank: { type: "summary", sources: [] },
    description: "Totals, averages, counts and more of columns from one or more boards.",
    Component: lazyNamed(summary, "SummaryWidgetView"), load: () => summary().then((m) => m.SummaryWidgetView), Setup: lazyNamed(summary, "SummarySetup"),
    ghost: <GhostStats seed="summary" />, color: "violet" },
  chart: { type: "chart", label: "Chart", icon: <BarChartIcon />, size: { w: 6, h: 10 }, blank: { type: "chart", chart: "bar", bucket: "month", sources: [] },
    description: "Bars, lines, a pie or a heatmap of one or more boards' items.",
    Component: lazyNamed(chart, "ChartWidgetView"), load: () => chart().then((m) => m.ChartWidgetView), Setup: lazyNamed(chart, "ChartSetup"),
    ghost: <GhostChart seed="chart" />, color: "teal" },
  calendar: { type: "calendar", label: "Calendar", icon: <CalendarIcon />, size: { w: 12, h: 14 }, blank: { type: "calendar", sources: [] },
    description: "A month of items on their dates (and date ranges), from one or more boards.",
    Component: lazyNamed(calendar, "CalendarWidgetView"), load: () => calendar().then((m) => m.CalendarWidgetView), Setup: lazyNamed(calendar, "CalendarSetup"),
    ghost: <GhostCalendar seed="calendar" />, color: "orange" },
  gantt: { type: "gantt", label: "Gantt", icon: <GanttIcon />, size: { w: 12, h: 14 }, blank: { type: "gantt", sources: [] },
    description: "Items as bars over time from one or more boards, with arrows between what depends on what.",
    Component: lazyNamed(gantt, "GanttWidgetView"), load: () => gantt().then((m) => m.GanttWidgetView), Setup: lazyNamed(gantt, "GanttSetup"),
    ghost: <GhostGantt seed="gantt" />, color: "lime" },
  correlate: { type: "correlate", label: "Correlate", icon: <LayersIcon />, size: { w: 12, h: 10 }, blank: { type: "correlate", sources: [] },
    description: "A board's items in a table, each beside the items of up to three other boards it's connected to.",
    Component: lazyNamed(correlate, "CorrelateWidgetView"), load: () => correlate().then((m) => m.CorrelateWidgetView), Setup: lazyNamed(correlate, "CorrelateSetup"),
    ghost: <GhostCorrelate seed="correlate" />, color: "pink" },
  combine: { type: "combine", label: "Combine boards", icon: <StackIcon />, size: { w: 12, h: 12 }, blank: { type: "combine", sources: [], match: "name" },
    description: "Several boards' items in one table, with the columns they share shown as one.",
    Component: lazyNamed(combine, "CombineWidgetView"), load: () => combine().then((m) => m.CombineWidgetView), Setup: lazyNamed(combine, "CombineSetup"),
    ghost: <GhostCombine seed="combine" />, color: "cyan" },
};

export const WIDGET_DEFS = Object.values(DEFS) as WidgetDef[];
export const widgetDef = (type: WidgetType) => DEFS[type] as unknown as WidgetDef;
const MIN_W = 2;
/** The fewest grid columns a widget of this type can be made (a summary narrows to one, its tiles stacking). */
export const minWidth = (type: WidgetType) => widgetDef(type)?.minW ?? MIN_W;

// Lazy widget modules once loaded, by type, and those that couldn't be (a chunk gone after a deploy).
const loaded = new Map<WidgetType, ComponentType<{ widget: never }>>();
const failed = new Set<WidgetType>();

/** The component a widget renders: its type's once its module is here (at once for types in the shell), null while the
 *  module loads. A module that failed to load gives the lazy component, which reports the error (lib/lazy.ts). A layout
 *  renders through this rather than suspending on each lazy component, so its widgets show together: React reveals
 *  suspended content as each chunk lands, holding every reveal up to 300 ms behind the last fallback it showed, which
 *  strung a pane's widgets out over a second. */
export function widgetComponent(type: WidgetType): ComponentType<{ widget: never }> | null {
  const def = widgetDef(type);
  if (!def.load || failed.has(type)) return def.Component as ComponentType<{ widget: never }>;
  return loaded.get(type) ?? null;
}

/** Load the modules of these widgets' types together, re-rendering the caller once they're in. */
export function useWidgetModules(widgets: Widget[]): void {
  const wanted = [...new Set(widgets.map((w) => w.type))].filter((t) => widgetDef(t).load && !loaded.has(t) && !failed.has(t)).join();
  const [, bump] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    if (!wanted) return;
    void Promise.all((wanted.split(",") as WidgetType[]).map((t) =>
      widgetDef(t).load!().then((c) => loaded.set(t, c as ComponentType<{ widget: never }>), () => failed.add(t)),
    )).then(bump);
  }, [wanted]);
}
