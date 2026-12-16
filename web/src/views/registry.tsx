import { CalendarIcon, FileTextIcon, TableIcon, ViewVerticalIcon } from "@radix-ui/react-icons";
import { Suspense, type ReactNode } from "react";
import { BoardGrid } from "../board/Grid";
import { MobileTable } from "../board/MobileTable";
import { visibleGroups } from "../board/Toolbar";
import { Skeleton } from "../components/ui/primitives";
import { lazyNamed } from "../lib/lazy";
import { PHONE, useMediaQuery } from "../lib/media";
import { orderedFields } from "../board/gridShared";
import { valueGroupFields } from "../board/valueGroups";
import { NONE_COLUMN, type Board, type Field, type Row, type View, type ViewConfig } from "../lib/types";
import { calendarFields } from "./calendarFields";
import { filesColumns, initialFiles } from "./filesFields";
import { GanttIcon, ganttViewColumns, guessGantt } from "./ganttFields";
import { kanbanColumns, kanbanGroupFields, kanbanSettings } from "./kanbanFields";
import { TableCustomize } from "./TableCustomize";

const KanbanView = lazyNamed(() => import("./Kanban"), "KanbanView");
const KanbanCustomize = lazyNamed(() => import("./Kanban"), "KanbanCustomize");
const CalendarView = lazyNamed(() => import("./CalendarView"), "CalendarView");
const CalendarCustomize = lazyNamed(() => import("./CalendarView"), "CalendarCustomize");
const FilesView = lazyNamed(() => import("./FilesView"), "FilesView");
const FilesCustomize = lazyNamed(() => import("./FilesView"), "FilesCustomize");
const GanttView = lazyNamed(() => import("./GanttView"), "GanttView");
const GanttCustomize = lazyNamed(() => import("./GanttView"), "GanttCustomize");

export interface ViewRenderProps {
  board: Board;
  rows: Row[];
  config: ViewConfig;
  /** Which view this is: switching between two of a type keeps their component, and with it what it holds, unless told. */
  viewId?: string;
  setConfig: (c: ViewConfig) => void;
  /** The search text that `rows` already match (empty or unset: no search). Views with groups hide the groups without a
   *  match while it is set (board/searchGroups.ts). */
  search?: string;
}

/** A way to lay out a board's rows. Filters, sort and search come from the shared toolbar.
 *  Adding a type: register it here and add its key to VIEW_TYPES in app/src/services/boards.ts. */
export interface ViewType {
  key: string;
  label: string;
  description: string;
  icon: ReactNode;
  render: (p: ViewRenderProps) => ReactNode;
  /** Extra toolbar controls (shown to people who can edit the view). */
  toolbar?: (p: ViewRenderProps) => ReactNode;
  /** Whether the toolbar's "Hide columns" control applies. */
  hidesColumns?: boolean;
  /** The columns the view shows, in order: what a new item's dialog shows first. */
  columns: (board: Board, config: ViewConfig) => Field[];
  /** Whether the first rows in board order make sense on their own (home widgets then load a page at a time).
   *  Layouts that sort rows into buckets, like Kanban columns, need every row. */
  pages?: boolean;
  /** Config for a freshly added view of this type. */
  initialConfig?: (board: Board) => ViewConfig;
  /** Why the view doesn't show the board's groups (it groups by a column, or shows one list), or null when it does:
   *  "New group" is off then, with this as its hint. */
  groupsHidden?: (board: Board, config: ViewConfig) => string | null;
}

/** The hint for a view grouping rows by the column `id` instead of the board's groups, or null when it doesn't. */
const groupedBy = (board: Board, id: string | null | undefined) => {
  const f = id ? valueGroupFields(board).find((x) => x.id === id) : undefined;
  return f ? `This view is grouped by ${f.name}` : null;
};

/** A table: rows and columns, or on a phone a tree of items (MobileTable) so nothing scrolls sideways. */
function TableView({ board, rows, config, setConfig, search }: ViewRenderProps) {
  const phone = useMediaQuery(PHONE);
  const groups = {
    board, rows, search, hidden: config.hidden, manualOrder: !config.sort?.length, visibleGroupIds: visibleGroups(board, config.filters), layout: config.table,
    collapsedGroups: config.collapsed, onCollapsedGroupsChange: (ids: string[]) => setConfig({ ...config, collapsed: ids }),
  };
  if (phone) return <MobileTable {...groups} />;
  return (
    <BoardGrid {...groups}
      onSort={(field_id, dir) => setConfig({ ...config, sort: [{ field_id, dir }] })}
      subitemSort={config.subitem_sort}
      onSubitemSortChange={(subitem_sort) => setConfig({ ...config, subitem_sort })}
      onHide={(fid) => setConfig({ ...config, hidden: [...(config.hidden ?? []), fid] })}
      groupHeights={config.heights}
      onGroupHeightsChange={(heights) => setConfig({ ...config, heights })} />
  );
}

export const VIEW_TYPES: ViewType[] = [
  {
    key: "table",
    label: "Table",
    description: "Rows and columns, grouped",
    icon: <TableIcon />,
    hidesColumns: true,
    pages: true,
    columns: (board, config) => orderedFields(board, config.hidden),
    render: (p) => <TableView {...p} />,
    toolbar: (p) => <TableCustomize {...p} />,
    groupsHidden: (board, config) => (config.table?.flat ? "This view shows one list" : groupedBy(board, config.table?.group_by)),
  },
  {
    key: "kanban",
    label: "Kanban",
    description: "Cards in columns by a status-style column or the board's groups; drag to move them",
    icon: <ViewVerticalIcon />,
    columns: kanbanColumns,
    render: ({ board, rows, config, setConfig, search }) => (
      <Suspense fallback={<Skeleton rows={10} />}><KanbanView board={board} rows={rows} config={config} setConfig={setConfig} search={search} /></Suspense>
    ),
    toolbar: (p) => <Suspense fallback={null}><KanbanCustomize {...p} /></Suspense>,
    initialConfig: (board) => ({ kanban: { field_id: kanbanGroupFields(board)[0]?.id } }),
    groupsHidden: (board, config) => {
      const { field } = kanbanSettings(board, config);
      return field ? `Cards are in columns by ${field.name}` : null;
    },
  },
  {
    key: "calendar",
    label: "Calendar",
    description: "Items on the days their date columns name, by month, week or days",
    icon: <CalendarIcon />,
    columns: calendarFields,
    render: (p) => <Suspense fallback={<Skeleton rows={10} />}><CalendarView {...p} /></Suspense>,
    toolbar: (p) => <Suspense fallback={null}><CalendarCustomize {...p} /></Suspense>,
    initialConfig: (board) => ({ calendar: { fields: calendarFields(board, {}).map((f) => f.id) } }),
  },
  {
    key: "gantt",
    label: "Gantt",
    description: "Items as bars over time, with what each one waits for; drag to reschedule",
    icon: <GanttIcon />,
    columns: ganttViewColumns,
    render: (p) => <Suspense fallback={<Skeleton rows={10} />}><GanttView key={p.viewId} {...p} /></Suspense>,
    toolbar: (p) => <Suspense fallback={null}><GanttCustomize {...p} /></Suspense>,
    initialConfig: (board) => ({ gantt: guessGantt(board) }),
    groupsHidden: (board, config) => groupedBy(board, config.gantt?.group_by),
  },
  {
    key: "files",
    label: "Files",
    description: "The files on items, as cards, a gallery or a list, with previews",
    icon: <FileTextIcon />,
    hidesColumns: true,
    columns: filesColumns,
    render: (p) => <Suspense fallback={<Skeleton rows={10} />}><FilesView key={p.viewId} {...p} /></Suspense>,
    toolbar: (p) => <Suspense fallback={null}><FilesCustomize {...p} /></Suspense>,
    initialConfig: initialFiles,
    groupsHidden: (board, config) => (config.files?.group_by === NONE_COLUMN ? "This view shows one list" : groupedBy(board, config.files?.group_by)),
  },
];

export const viewType = (key: string | undefined): ViewType => VIEW_TYPES.find((t) => t.key === key) ?? VIEW_TYPES[0];

/** The columns `view` shows; every column when there's no view (a board as a whole, as on its Pages tile). */
export const viewColumns = (board: Board, view: View | undefined): Field[] =>
  view ? viewType(view.type).columns(board, view.config) : orderedFields(board);

/** The view to show: `viewId` if the board has it, else the board's default view, else its first. */
export const resolveView = (board: Board | undefined, viewId?: string | null): View | undefined =>
  board?.views.find((v) => v.id === viewId) ?? board?.views.find((v) => v.id === board.default_view_id) ?? board?.views[0];
