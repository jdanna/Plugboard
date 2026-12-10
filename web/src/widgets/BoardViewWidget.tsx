import { EnterFullScreenIcon, PlusIcon, TableIcon } from "@radix-ui/react-icons";
import { useState } from "react";
import { useNavigate } from "react-router";
import { BoardContext, useBoardCtxValue, useRowParam } from "../board/context";
import { BoardGrid } from "../board/Grid";
import { activeFilters, visibleGroups } from "../board/Toolbar";
import type { MenuEntry } from "../components/ui/menu";
import { Skeleton } from "../components/ui/primitives";
import { useWorkspace } from "../layout/workspace";
import { useBoard, useBoardRows, useMembers } from "../lib/hooks";
import { resolveView, viewColumns, viewType } from "../views/registry";
import { NewItemDialog } from "./draft";
import { useFrame, useWidgetSearch, WidgetFrame } from "./frame";
import type { BoardViewWidget } from "./types";

/** Rows a widget loads per page: a grid row is at most about 1.5 table rows, so this covers its height twice. */
const widgetPage = (h: number) => Math.max(25, h * 3);

/** One view of a board. Items open over the page holding the widget (`?row=`), and new ones are created in place. */
export function BoardViewWidgetView({ widget }: { widget: BoardViewWidget }) {
  const ws = useWorkspace();
  const members = useMembers(ws?.id);
  const board = useBoard(widget.board_id);
  const navigate = useNavigate();
  const { onChange, editable } = useFrame();
  const search = useWidgetSearch("Search items");
  // Starts from the view's saved collapsed groups; toggling here only affects this widget.
  const [collapsed, setCollapsed] = useState<string[] | undefined>();
  const view = resolveView(board.data, widget.view_id);
  const config = view?.config ?? {};
  // Tables load what the widget shows (more on request), not the whole board; other layouts need every row.
  const [pages, setPages] = useState(1);
  const paged = !!viewType(view?.type).pages;
  const rows = useBoardRows(widget.board_id, { q: search.q || undefined, filters: activeFilters(config.filters), sort: config.sort,
    ...(paged && { limit: widgetPage(widget.h) * pages }) }, { narrow: true });
  const more = paged && rows.data ? rows.data.total - rows.data.rows.length : 0;
  const title = board.data ? `${board.data.name}${view && board.data.views.length > 1 ? ` · ${view.name}` : ""}` : "…";

  const { openRow } = useRowParam();
  const ctx = useBoardCtxValue(board.data, ws, members.data, openRow);
  // New items are filled in first and created on confirm, in the first group.
  const [creating, setCreating] = useState(false);
  const newItem = () => setCreating(true);

  const menu: MenuEntry[] = [
    ctx?.canEdit && { label: "New item", icon: <PlusIcon />, onSelect: newItem },
    { label: "Open board", icon: <EnterFullScreenIcon />, onSelect: () => navigate(`/boards/${widget.board_id}`) },
    editable && (board.data?.views.length ?? 0) > 1 && {
      kind: "sub", label: "Show view", icon: <TableIcon />,
      items: (board.data?.views ?? []).map((v) => ({ label: v.name + (v.id === view?.id ? " ✓" : ""), onSelect: () => onChange({ view_id: v.id }, true) })),
    },
    { kind: "separator" },
  ];

  return (
    <WidgetFrame search={search} title={title} href={`/boards/${widget.board_id}`} color={board.data?.color} hint={rows.data?.total ?? ""} menu={menu}
      actions={ctx?.canEdit && (
        <button className="btn ghost icon sm" title="New item" aria-label={`New item in ${board.data?.name ?? "board"}`}
          onClick={newItem}><PlusIcon /></button>
      )}>
      {!ctx || rows.isLoading ? <Skeleton rows={Math.max(2, widget.h - 4)} /> : (
        <BoardContext.Provider value={ctx}>
          {viewType(view?.type).key === "table" ? (
            <BoardGrid board={ctx.board} rows={rows.data?.rows ?? []} hidden={config.hidden} manualOrder={!config.sort?.length}
              visibleGroupIds={visibleGroups(ctx.board, config.filters)}
              collapsedGroups={collapsed ?? config.collapsed} onCollapsedGroupsChange={setCollapsed}
              groupHeights={widget.group_heights ?? config.heights}
              onGroupHeightsChange={editable ? (heights) => onChange({ group_heights: heights }, true) : undefined}
              layout={config.table} search={search.q} />
          ) : viewType(view?.type).render({ board: ctx.board, rows: rows.data?.rows ?? [], config, setConfig: () => {}, viewId: `${widget.id}:${view?.id}`, search: search.q })}
          {more > 0 && (
            <button className="btn ghost sm widget-more" disabled={rows.isFetching} onClick={() => setPages((p) => p + 1)}>
              Show more ({more} not shown)
            </button>
          )}
        </BoardContext.Provider>
      )}
      {creating && ctx && (
        <NewItemDialog ctx={ctx} groupId={ctx.board.groups[0]?.id ?? null} onClose={() => setCreating(false)}
          first={viewColumns(ctx.board, view)} />
      )}
    </WidgetFrame>
  );
}
