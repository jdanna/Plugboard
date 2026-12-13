import { PlusIcon } from "@radix-ui/react-icons";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Suspense, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { nativeContextMenu, type MenuEntry } from "../components/ui/menu";
import { rowMoveEntries } from "./rowMoves";
import { Spinner } from "../components/ui/primitives";
import { useToast } from "../components/ui/toast";
import { fitWidth } from "../fields/measure";
import { fieldUI } from "../fields/registry";
import { canGroupBy } from "../fields/groups";
import { api } from "../lib/api";
import { useApiAction, useCreateRow, useMoveSubitem, useSubitems, useUpdateRow } from "../lib/hooks";
import { useOpenedOnce } from "../lib/lazy";
import type { Board, Field, Group, Row, TableConfig } from "../lib/types";
import { cx, isEnter, spread } from "../lib/util";
import { BulkBar } from "./BulkBar";
import { BoardContext, findField, useBoardCtx, type BoardCtx } from "./context";
import { useRowActions } from "./actions";
import { CellEditProvider } from "./CellEditor";
import {
  COLUMN_VIRTUALIZE_AT, DndContext, focusAddOnMount, GridActionsContext, HANDLE_W, NO_DRAG, SelectionContext, Store, SubitemDragContext, orderedFields, placeBetween, placeManyBetween, primaryChrome, storedCollapsed,
  useSelectionState, useStableFn, useStore, SubitemSortContext, type ColWindow, type Dnd, type DragState, type SubitemSort,
} from "./gridShared";
import { GroupSection, useHoverToggleKeys } from "./GroupSection";
import { sortRows } from "../fields/sort";
import { FieldDialog } from "./lazy";
import { valueGrouping } from "./valueGroups";
import { groupReorderBlocked, isSearching, noMatchText, searchedGroups } from "./searchGroups";

interface GridProps {
  board: Board;
  rows: Row[];
  parentRowId?: string;
  hidden?: string[];
  depth?: number;
  sortable?: boolean;
  /** Rows follow manual (drag) order; false when the view is sorted. */
  manualOrder?: boolean;
  /** Only show these groups (view filter); null = all. */
  visibleGroupIds?: string[] | null;
  onSort?: (fieldId: string, dir: "asc" | "desc") => void;
  /** The sort the header's menu shows as chosen and can clear (subitem tables; a view's own sort is the toolbar's). */
  sorted?: { field_id: string; dir: "asc" | "desc" } | null;
  onClearSort?: () => void;
  onHide?: (fieldId: string) => void;
  /** The view's subitem order and its setter (top-level tables): every subitem table in this grid follows it. */
  subitemSort?: { field_id: string; dir: "asc" | "desc" }[];
  onSubitemSortChange?: (sort: { field_id: string; dir: "asc" | "desc" }[]) => void;
  /** Collapsed group ids remembered by the view. Undefined = not saved yet (falls back to this browser's memory). */
  collapsedGroups?: string[];
  /** Makes group collapse view-controlled; without it, collapse is remembered per browser. */
  onCollapsedGroupsChange?: (ids: string[]) => void;
  /** Fixed-height groups in the view (group id → rows). */
  groupHeights?: Record<string, number>;
  /** Lets people fix, resize and release group heights; without it the view's heights only show. */
  onGroupHeightsChange?: (heights: Record<string, number>) => void;
  /** The view's layout: group by a column's values, one flat list, row shading. Top-level tables only. */
  layout?: TableConfig;
  /** The search text that the rows already match (top-level tables). While it is set, a group without a matching item
   *  hides, groups cannot move, and a search without a match shows a note in place of the groups. */
  search?: string;
}

const NO_HIDDEN: string[] = [];

export function BoardGrid({ board, rows, parentRowId, hidden = NO_HIDDEN, depth = 0, sortable = true, manualOrder = true, visibleGroupIds = null, onSort, onHide,
  sorted = null, onClearSort, subitemSort, onSubitemSortChange, collapsedGroups, onCollapsedGroupsChange, groupHeights, onGroupHeightsChange, layout, search }: GridProps) {
  const ctx = useBoardCtx();
  useHoverToggleKeys();
  const [widths, setWidths] = useState<Record<string, number>>({});
  // Widths set here (resizing, Fit width now) hold until a column's saved width or fit changes, wherever that came from.
  const saved = board.fields.map((f) => `${f.id}:${f.width}:${f.fit_width}`).join();
  useEffect(() => setWidths((w) => (Object.keys(w).length ? {} : w)), [saved]);
  const [fieldDialog, setFieldDialog] = useState<{ open: boolean; field: Field | null }>({ open: false, field: null });
  const fieldDialogUsed = useOpenedOnce(fieldDialog.open);
  // Subitem tables share the top-level grid's subitem store (drags between parents); the top-level grid keeps its own.
  const subDrag = useContext(SubitemDragContext);
  const [ownDrag] = useState(() => new Store<DragState>(NO_DRAG));
  const [subitemStore] = useState(() => new Store<DragState>(NO_DRAG));
  const drag = parentRowId && subDrag ? subDrag : ownDrag;
  const groupDrag = useStore(drag, (s) => s.groupDrag);
  const update = useUpdateRow();
  const qc = useQueryClient();
  const run = useApiAction();
  const parentSelection = useContext(SelectionContext);
  const ownSelection = useSelectionState();
  const selection = parentSelection ?? ownSelection;
  const fields = useMemo(() => orderedFields(board, hidden), [board, hidden]);
  // Rows showing their subitems; shared by all groups so one chevron can open every selected row.
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const toggleExpanded = (row: Row) => {
    const targets = selection.has(row.id) && selection.rows.size > 1 ? [...selection.rows.keys()] : [row.id];
    setExpanded((s) => {
      const open = !s.has(row.id);
      const n = new Set(s);
      for (const id of targets) if (open) n.add(id); else n.delete(id);
      return n;
    });
  };
  // The view can show one flat list, or groups by a column's values in place of the board's groups (which stay as they are).
  const flat = !parentRowId && !!layout?.flat;
  const groupField = !parentRowId && !flat && layout?.group_by
    ? board.fields.find((f) => f.id === layout.group_by && canGroupBy(f, (id) => findField(ctx, id))) : undefined;
  const lastGroups = useRef(new Map<string, Group>());
  const grouping = useMemo(() => {
    if (!groupField) return null;
    const g = valueGrouping(groupField, rows, ctx.members, (id) => findField(ctx, id));
    // Value groups are rebuilt from the rows on every change; keep the old object for one that's unchanged, so its section
    // (memoized) doesn't re-render for an edit elsewhere.
    const prev = lastGroups.current;
    const groups = g.groups.map((x) => {
      const old = prev.get(x.id) as typeof x | undefined;
      return old && old.name === x.name && old.color === x.color && old.position === x.position && JSON.stringify(old.value) === JSON.stringify(x.value) ? old : x;
    });
    lastGroups.current = new Map(groups.map((x) => [x.id, x]));
    return { ...g, groups };
  }, [groupField, rows, ctx]);
  const allGroups = useMemo<(Group | null)[]>(() => (parentRowId || board.kind === "subitems" || !board.groups.length || flat ? [null]
    : grouping ? grouping.groups : board.groups), [parentRowId, board, flat, grouping]);
  const filtered = grouping || flat ? allGroups : allGroups.filter((g) => !g || !visibleGroupIds || visibleGroupIds.includes(g.id));
  // Subitem tables are never searched: only a top-level table hides groups for a search.
  const searchText = parentRowId ? undefined : search;
  const searching = isSearching(searchText);

  // Fitted widths are remembered per column and recomputed only when its values (or the column) change,
  // so a live edit to one cell doesn't re-measure every fitted column of a big board.
  // The name column also counts each row's chevron and badges (`extra`, per row).
  const nests = depth < 1 && board.kind === "board";
  const fitCache = useRef(new Map<string, { field: Field; ctx: BoardCtx; extra: number[]; values: unknown[]; width: number }>());
  const fitted = useMemo(() => {
    const out: Record<string, number> = {};
    const chrome = rows.map((r) => primaryChrome(r, nests));
    for (const f of fields) {
      if (!f.fit_width) continue;
      const extra = f.is_primary ? chrome : [];
      const values = rows.map((r) => r.values?.[f.id]);
      const hit = fitCache.current.get(f.id);
      if (hit && hit.field === f && hit.ctx === ctx && hit.values.length === values.length && hit.values.every((v, i) => v === values[i])
        && hit.extra.length === extra.length && hit.extra.every((v, i) => v === extra[i])) {
        out[f.id] = hit.width;
        continue;
      }
      out[f.id] = fitWidth(f, rows, ctx.members, (id) => findField(ctx, id), f.is_primary ? (_, i) => chrome[i] : 0);
      fitCache.current.set(f.id, { field: f, ctx, extra, values, width: out[f.id] });
    }
    return out;
  }, [fields, rows, ctx, nests]);
  // Each column's width, kept as the same object while no width changes (rows and sections are memoized on it).
  const lastWidths = useRef<Record<string, number>>({});
  const colWidths = useMemo(() => {
    const next = Object.fromEntries(fields.map((f) => [f.id, widths[f.id] ?? fitted[f.id] ?? f.width ?? fieldUI(f.type).defaultWidth]));
    const prev = lastWidths.current;
    if (Object.keys(prev).length === fields.length && fields.every((f) => prev[f.id] === next[f.id])) return prev;
    return (lastWidths.current = next);
  }, [fields, widths, fitted]);
  const width = useCallback((f: Field) => colWidths[f.id] ?? f.width ?? fieldUI(f.type).defaultWidth, [colWidths]);

  const lastByGroup = useRef(new Map<string | null, Row[]>());
  const byGroup = useMemo(() => {
    const m = new Map<string | null, Row[]>();
    if (grouping) for (const g of grouping.groups) m.set(g.id, [...grouping.rows.get(g.id)!]);
    else {
      for (const g of allGroups) m.set(g?.id ?? null, []);
      for (const r of rows) {
        const key = allGroups[0] === null ? null : m.has(r.group_id) ? r.group_id : allGroups[0]!.id;
        m.get(key)!.push(r);
      }
    }
    if (manualOrder) for (const list of m.values()) list.sort((a, b) => a.position - b.position || a.number - b.number);
    // A group whose rows are all the same objects keeps its old list, so its section skips rendering.
    const prev = lastByGroup.current;
    for (const [k, list] of m) {
      const old = prev.get(k);
      if (old && old.length === list.length && old.every((r, i) => r === list[i])) m.set(k, old);
    }
    lastByGroup.current = m;
    return m;
  }, [rows, allGroups, grouping, manualOrder]);
  // During a search, only the groups with a matching item show (searchGroups.ts).
  const groups = searchedGroups(filtered, (id) => byGroup.get(id)?.length ?? 0, searchText);
  const reorderBlocked = groupReorderBlocked(searchText);
  // The group a row is dragged out of: with groups by tags or people, a row shows in several.
  const dragFrom = useRef<string | null>(null);

  // Group drags collapse every group, which moves things under the cursor. Keep the dragged group's
  // header where it was on screen (when collapsing and when expanding again) by scrolling to match.
  const listRef = useRef<HTMLDivElement>(null);
  const anchor = useRef<{ id: string; top: number } | null>(null);
  const headTop = (id: string) =>
    listRef.current?.querySelector<HTMLElement>(`:scope > section[data-group-id="${id}"] .group-head`)?.getBoundingClientRect().top;
  const keepInPlace = () => {
    const id = drag.state.groupDrag;
    const top = id ? headTop(id) : undefined;
    if (id && top !== undefined) anchor.current = { id, top };
  };
  useLayoutEffect(() => {
    const a = anchor.current;
    anchor.current = null;
    const now = a ? headTop(a.id) : undefined;
    const scroller = listRef.current?.closest(".board-body, .page, .widget-body, .sheet-body") as HTMLElement | null;
    if (a && now !== undefined && scroller) scroller.scrollTop += now - a.top;
  }, [groupDrag]); // eslint-disable-line react-hooks/exhaustive-deps

  // The board scrolls all groups sideways together. The list is as wide as the tables (--list-w), so group titles and the
  // like can stay pinned; what stays put as it scrolls (subitem areas, fixed-height groups) is as wide as the board shows
  // (--view-w), and a fixed-height group's rows reach as far as the list so they scroll exactly as far as the board.
  const [sizes, setSizes] = useState<{ view: number; list: number } | null>(null);
  useLayoutEffect(() => {
    const list = listRef.current, scroller = list?.parentElement?.closest<HTMLElement>(".board-body, .widget-body");
    if (parentRowId || !list || !scroller) return;
    const ro = new ResizeObserver(() => {
      const s = getComputedStyle(scroller);
      const view = scroller.clientWidth - parseFloat(s.paddingLeft) - parseFloat(s.paddingRight), w = list.offsetWidth;
      setSizes((old) => (old?.view === view && old.list === w ? old : { view, list: w }));
    });
    ro.observe(scroller);
    ro.observe(list);
    return () => ro.disconnect();
  }, [parentRowId]);

  // While a group is dragged, the whole list (gaps included) is one drop zone: the target is
  // whichever group's midpoint the cursor is above, or after the last group.
  const groupListDrop = {
    onDragOver: (e: React.DragEvent) => {
      if (!drag.state.groupDrag || !listRef.current) return;
      e.preventDefault();
      const sections = Array.from(listRef.current.querySelectorAll<HTMLElement>(":scope > section[data-group-id]"));
      const before = sections.find((el) => { const r = el.getBoundingClientRect(); return e.clientY < r.top + r.height / 2; });
      const target = before ?? sections[sections.length - 1];
      if (target?.dataset.groupId) dnd.hoverGroup(target.dataset.groupId, !before);
    },
    onDrop: (e: React.DragEvent) => {
      if (!drag.state.groupDrag) return;
      e.preventDefault();
      dnd.dropGroup();
    },
  };

  // Drag actions read the latest render's rows and groups through `latest`, so the object (and every row using it) stays the same.
  const moveSubitem = useMoveSubitem();
  const latest = useRef({ byGroup, board, grouping, rows, update, run, qc, parentRowId, moveSubitem, selection });
  latest.current = { byGroup, board, grouping, rows, update, run, qc, parentRowId, moveSubitem, selection };
  const dnd = useMemo<Dnd>(() => {
    const L = () => latest.current;
    /** The grouped-by column's value for a row moved to another of its groups: from the group the drag started in, or
     *  (another selected row, not in it) the first group it shows in. */
    const movedValues = (rowId: string, to: string | null) => {
      const { grouping, rows } = L();
      const row = grouping && to ? rows.find((r) => r.id === rowId) : undefined;
      if (!row) return undefined;
      const from = grouping!.rows.get(dragFrom.current ?? "")?.includes(row) ? dragFrom.current
        : [...grouping!.rows].find(([, list]) => list.includes(row))?.[0] ?? null;
      const value = grouping!.moveValue(row, from, to!);
      return value === undefined ? undefined : { [grouping!.field.id]: value };
    };
    /** Moves the dragged rows to `positions` (in order) in group `groupId`. */
    const place = (ids: string[], positions: number[], groupId: string | null, dragParent?: string | null) => {
      const { grouping, update, parentRowId, moveSubitem } = L();
      ids.forEach((id, i) => {
        const position = positions[i];
        // A subitem dragged in from another parent's table moves under this one.
        if (parentRowId && dragParent !== parentRowId) moveSubitem(id, dragParent, parentRowId, position);
        else if (grouping) update.mutate({ rowId: id, position, values: movedValues(id, groupId) });
        else update.mutate({ rowId: id, position, group_id: groupId ?? undefined });
      });
    };
    const stop = () => drag.set((s) => ({ ...s, dragId: null, dragIds: undefined, over: null }));
    const self: Dnd = {
      drag,
      start: (id, groupId) => {
        dragFrom.current = groupId ?? null;
        // Dragging one of several selected rows takes them all along, in the order they show (a row in several value groups once).
        const { selection, byGroup } = L();
        const ids = selection.has(id) && selection.rows.size > 1
          ? [...new Set([...byGroup.values()].flat().filter((r) => selection.has(r.id)).map((r) => r.id))] : [id];
        drag.set((s) => ({ ...s, dragId: id, dragIds: ids.includes(id) ? ids : [id], dragParent: L().parentRowId ?? null }));
      },
      hover: (key, after) => drag.set((s) => (s.over?.key === key && s.over.after === after ? s : { ...s, over: { key, after } })),
      end: stop,
      dropOnRow: (target, after, groupId) => {
        const { dragId, dragIds, dragParent } = drag.state;
        stop();
        self.moveRows(dragIds ?? (dragId ? [dragId] : []), target, after, groupId, dragParent);
      },
      moveRows: async (ids, target, after, groupId, dragParent) => {
        if (!ids.length || ids.includes(target.id)) return;
        const { byGroup, board, run } = L();
        const moving = new Set(ids);
        const list = (byGroup.get(groupId) ?? []).filter((r) => !moving.has(r.id));
        const idx = list.findIndex((r) => r.id === target.id);
        run(async () => {
          const positions = await placeManyBetween(board.id, "rows", after ? target : list[idx - 1], after ? list[idx + 1] : target, ids.length);
          place(ids, positions, groupId, dragParent);
        }, { failed: ids.length > 1 ? "Couldn't move items" : "Couldn't move item" });
      },
      dropOnGroup: (groupId) => {
        const { dragId, dragIds, dragParent } = drag.state;
        stop();
        const ids = dragIds ?? (dragId ? [dragId] : []);
        if (!ids.length) return;
        const { byGroup, grouping } = L();
        const moving = new Set(ids);
        const list = (byGroup.get(groupId) ?? []).filter((r) => !moving.has(r.id));
        // A value group only takes rows whose value changes (dropping a row on its own group does nothing).
        const go = grouping ? ids.filter((id) => movedValues(id, groupId)) : ids;
        place(go, spread(list[list.length - 1]?.position, undefined, go.length), groupId, dragParent);
      },
      // Deferred: changing layout inside dragstart (sections collapse while dragging) cancels the drag in Chrome.
      startGroup: (id) => {
        const top = headTop(id);
        setTimeout(() => {
          if (top !== undefined) anchor.current = { id, top };
          drag.set((s) => ({ ...s, groupDrag: id }));
        }, 0);
      },
      hoverGroup: (id, after) => drag.set((s) => (s.groupOver?.id === id && s.groupOver.after === after ? s : { ...s, groupOver: { id, after } })),
      endGroup: () => {
        keepInPlace();
        drag.set((s) => ({ ...s, groupDrag: null, groupOver: null }));
      },
      dropGroup: () => {
        const { groupDrag: id, groupOver: target } = drag.state;
        keepInPlace();
        drag.set((s) => ({ ...s, groupDrag: null, groupOver: null }));
        if (id && target) self.moveGroup(id, target.id, target.after);
      },
      moveGroup: async (id, targetId, after) => {
        if (id === targetId) return;
        const { board, run, qc } = L();
        const list = board.groups.filter((g) => g.id !== id);
        const idx = list.findIndex((g) => g.id === targetId);
        if (idx < 0) return;
        await run(async () => {
          const position = await placeBetween(board.id, "groups", after ? list[idx] : list[idx - 1], after ? list[idx + 1] : list[idx]);
          qc.setQueryData<Board>(["board", board.id], (b) => b && {
            ...b, groups: b.groups.map((g) => (g.id === id ? { ...g, position } : g)).sort((a, z) => a.position - z.position),
          });
          await api.patch(`/boards/${board.id}/groups/${id}`, { position });
        }, { failed: "Couldn't move group", invalidate: [["board", board.id]] });
      },
    };
    return self;
  }, [drag]); // eslint-disable-line react-hooks/exhaustive-deps

  // Callbacks for the (memoized) sections and rows keep their identity; whether one is given still depends on the props.
  const collapseFn = useStableFn((id: string, v: boolean) => {
    // First change in a view that never saved this: start from what each group shows now.
    const base = collapsedGroups ?? (grouping?.groups ?? board.groups).filter((g) => storedCollapsed(g.id)).map((g) => g.id);
    onCollapsedGroupsChange?.(v ? [...new Set([...base, id])] : base.filter((x) => x !== id));
  });
  // Fixed heights belong to the board's groups, and the flattened list's to the board (keyed by its id); value groups have none.
  const heightFn = useStableFn((id: string, rows: number | null) => {
    const { [id]: _, ...rest } = groupHeights ?? {};
    onGroupHeightsChange?.(rows ? { ...rest, [id]: rows } : rest);
  });
  const sortFn = useStableFn((id: string, dir: "asc" | "desc") => onSort?.(id, dir));
  const hideFn = useStableFn((id: string) => onHide?.(id));
  const clearSortFn = useStableFn(() => onClearSort?.());
  const setSubitemSort = useStableFn((s: { field_id: string; dir: "asc" | "desc" }[]) => onSubitemSortChange?.(s));
  const subitemSortValue = useMemo(() => (onSubitemSortChange ? { sort: subitemSort ?? [], set: setSubitemSort } : null),
    [subitemSort, !onSubitemSortChange, setSubitemSort]); // eslint-disable-line react-hooks/exhaustive-deps
  const openField = useCallback((f: Field | null) => setFieldDialog({ open: true, field: f }), []);
  const allRows = useStableFn(() => rows);
  const colWindow = useColumnWindow(listRef, fields, colWidths, !parentRowId && fields.length > COLUMN_VIRTUALIZE_AT);
  const shared = {
    board, fields, width, widths: colWidths, colWindow, setWidths, parentRowId, depth, sortable, onSort: onSort && sortFn, onHide: onHide && hideFn,
    sorted, onClearSort: onClearSort && clearSortFn,
    allRows, expanded, collapsedGroups, setGroupCollapsed: onCollapsedGroupsChange && collapseFn,
    groupHeights: grouping ? undefined : groupHeights, setGroupHeight: !grouping && onGroupHeightsChange ? heightFn : undefined,
    groupBy: grouping?.field ?? null, striped: !parentRowId && !!layout?.striped, fill: flat && !!layout?.fill, openField, reorderBlocked,
  };
  const rowActions = useRowActions(board, { openRow: ctx.openRow, full: ctx.full });
  const toggleFn = useStableFn(toggleExpanded);
  const rowsIn = useStableFn((groupId: string | null) => byGroup.get(groupId) ?? []);
  // The item menu also moves an item up or down in its group: the keyboard's way to change the order (drag needs a
  // pointer). Only where the order is the manual one: a sorted table would put it back.
  const rowMenu = useStableFn((row: Row, canEdit: boolean): MenuEntry[] => {
    const entries = rowActions.menu(row, canEdit);
    if (!canEdit || !manualOrder) return entries;
    const moves = rowMoveEntries(row, byGroup, (target, after, groupId) => dnd.moveRows([row.id], target, after, groupId, parentRowId ?? null));
    const at = entries.findLastIndex((e) => !!e && "kind" in e && e.kind === "separator");
    return at < 0 ? [...entries, ...moves] : [...entries.slice(0, at), ...moves, ...entries.slice(at)];
  });
  const gridActions = useMemo(() => ({ toggleExpanded: toggleFn, rowsIn, rowMenu }), [toggleFn, rowsIn, rowMenu]);

  // Top-level grid owns the selection: reset it on board change, and drop rows that left this list.
  const { clear: clearSelection, setMany: setSelected } = ownSelection;
  useEffect(() => clearSelection(), [board.id]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (parentSelection) return;
    const present = new Set(rows.map((r) => r.id));
    const gone = [...ownSelection.rows.values()].filter((r) => r.board_id === board.id && !present.has(r.id));
    if (gone.length) setSelected(gone, false);
  }, [rows]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <CellEditProvider>
    <GridActionsContext.Provider value={gridActions}>
    <SelectionContext.Provider value={selection}>
    <DndContext.Provider value={dnd}>
    <SubitemSortProvider value={parentRowId ? undefined : subitemSortValue}>
    <SubitemDragContext.Provider value={parentRowId && subDrag ? subDrag : subitemStore}>
      <div ref={listRef} {...groupListDrop} className={cx(!parentRowId && "group-list", groupDrag && "group-list-dragging")}
        style={sizes ? ({ "--view-w": `${sizes.view}px`, "--list-w": `${sizes.list}px` } as React.CSSProperties) : undefined}>
        {groups.map((g) => (
          <GroupSection key={g?.id ?? "all"} group={g} groupRows={byGroup.get(g?.id ?? null) ?? []} {...shared} />
        ))}
        {searching && !groups.length && <div className="empty search-empty" role="status" style={{ width: "var(--view-w, auto)" }}>{noMatchText(searchText!)}</div>}
        {/* A new group has no item, so a search would hide it at once. */}
        {!parentRowId && board.kind === "board" && !visibleGroupIds && !grouping && !flat && !searching && <AddGroupButton board={board} />}
      </div>
      {fieldDialogUsed && (
        <Suspense fallback={null}>
          <FieldDialog board={board} field={fieldDialog.field} open={fieldDialog.open} onOpenChange={(o) => setFieldDialog((s) => ({ ...s, open: o }))} sampleRowId={rows[0]?.id} />
        </Suspense>
      )}
      {!parentSelection && <BulkBar board={board} selection={selection} />}
    </SubitemDragContext.Provider>
    </SubitemSortProvider>
    </DndContext.Provider>
    </SelectionContext.Provider>
    </GridActionsContext.Provider>
    </CellEditProvider>
  );
}

function AddGroupButton({ board }: { board: Board }) {
  const qc = useQueryClient();
  const toast = useToast();
  const { canEdit } = useBoardCtx();
  const add = useMutation({
    mutationFn: () => api.post(`/boards/${board.id}/groups`, { name: "New group", color: ["blue", "violet", "amber", "pink", "green"][board.groups.length % 5] }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["board", board.id] }),
    onError: (e) => toast.error("Couldn't add group", e),
  });
  if (!canEdit) return null;
  return <button className="btn add-group" disabled={add.isPending} onClick={() => add.mutate()}><PlusIcon /> Add group</button>;
}

/** A top-level grid's subitem order for the subitem tables in it; subitem grids leave their parent's in place. */
function SubitemSortProvider({ value, children }: { value: SubitemSort | null | undefined; children: React.ReactNode }) {
  return value === undefined ? children : <SubitemSortContext.Provider value={value}>{children}</SubitemSortContext.Provider>;
}

export function SubitemsSection({ row, parentBoard, depth }: { row: Row; parentBoard: Board; depth: number }) {
  const outer = useBoardCtx();
  const order = useContext(SubitemSortContext);
  // Under a board standing for several (a combine widget's), the item's own board stands in for it.
  const own = outer.own?.board(row);
  const ctx = useMemo(() => (own ? { ...outer, rootBoard: own, canEdit: outer.own!.canEdit, writeAs: undefined, own: undefined } : outer), [outer, own]);
  const subs = useSubitems(row.id);
  const sub = subs.data?.board;
  const subCtx = useMemo(() => (sub ? { ...ctx, board: sub, rootBoard: ctx.rootBoard, full: false } : null), [ctx, sub]);
  // The view's subitem order, by columns this subitems board still has (a deleted column's sort is ignored).
  const sort = useMemo(() => (order?.sort ?? []).filter((s) => sub?.fields.some((f) => f.id === s.field_id)), [order?.sort, sub]);
  const list = subs.data?.rows;
  const rows = useMemo(() => (sort.length && sub && subCtx ? sortRows(list ?? [], sort, sub, subCtx.members, (id) => findField(subCtx, id)) : list ?? []),
    [list, sort, sub, subCtx]);
  const onSort = useCallback((field_id: string, dir: "asc" | "desc") => order?.set([{ field_id, dir }]), [order]);
  const onClearSort = useCallback(() => order?.set([]), [order]);
  if (subs.isLoading) return <Spinner />;
  if (!sub || !subCtx) return <BoardContext.Provider value={ctx}><FirstSubitem row={row} parentBoard={own ?? parentBoard} /></BoardContext.Provider>;
  return (
    <BoardContext.Provider value={subCtx}>
      <BoardGrid board={sub} rows={rows} parentRowId={row.id} depth={depth} sortable={!!order} manualOrder={!sort.length}
        onSort={order ? onSort : undefined} sorted={sort[0] ?? null} onClearSort={sort.length ? onClearSort : undefined} />
    </BoardContext.Provider>
  );
}

/** A row without subitems yet (its board has no subitems board until the first one): a box to add the first. */
export function FirstSubitem({ row, parentBoard }: { row: Row; parentBoard: Board }) {
  const ctx = useBoardCtx();
  const create = useCreateRow(parentBoard.subitems_board?.id ?? "", row.id);
  const [draft, setDraft] = useState("");
  if (!ctx.canEdit) return <div className="hint">No subitems</div>;
  return (
    <div className="row" style={{ maxWidth: 420 }}>
      <input className="input" placeholder="Add the first subitem…" value={draft} onChange={(e) => setDraft(e.target.value)} {...nativeContextMenu}
        onKeyDown={(e) => {
          if (isEnter(e) && draft.trim() && !create.isPending) {
            focusAddOnMount(row.id);
            // The draft stays until the subitem exists: a refused create (the item limit, offline) keeps the typed name.
            create.mutate({ values: { Name: draft.trim() } }, { onSuccess: () => setDraft(""), onError: () => focusAddOnMount(null) });
          }
        }} />
    </div>
  );
}

/** Rendered beyond the visible columns on each side, so sideways scrolling and arrow keys find cells ready. */
const COLUMN_OVERSCAN = 600;

/** On a wide top-level table (`on`), the columns that meet the board's visible width plus overscan: rows render only those
 *  (and the name column, which stays pinned). Follows the board's sideways scroll and size; null when off. */
function useColumnWindow(listRef: React.RefObject<HTMLDivElement | null>, fields: Field[], widths: Record<string, number>, on: boolean): ColWindow | null {
  const [win, setWin] = useState<ColWindow | null>(null);
  useLayoutEffect(() => {
    const list = listRef.current, scroller = list?.closest<HTMLElement>(".board-body, .widget-body");
    if (!on || !list || !scroller) { setWin(null); return; }
    const lefts: number[] = [];
    let x = HANDLE_W;
    for (const f of fields) { lefts.push(x); x += widths[f.id]; }
    let frame = 0;
    const measure = () => {
      frame = 0;
      // The list's left edge in the scroller's content, then the visible span in list coordinates.
      const offset = list.getBoundingClientRect().left - scroller.getBoundingClientRect().left + scroller.scrollLeft;
      const lo = scroller.scrollLeft - offset - COLUMN_OVERSCAN, hi = scroller.scrollLeft - offset + scroller.clientWidth + COLUMN_OVERSCAN;
      let from = 1;
      while (from < fields.length - 1 && lefts[from] + widths[fields[from].id] < lo) from++;
      let to = from;
      while (to < fields.length - 1 && lefts[to + 1] < hi) to++;
      const before = lefts[from] - lefts[1];
      const after = x - (lefts[to] + widths[fields[to].id]);
      setWin((w) => (w?.from === from && w.to === to && w.before === before && w.after === after ? w : { from, to, before, after }));
    };
    measure();
    const onScroll = () => { if (!frame) frame = requestAnimationFrame(measure); };
    scroller.addEventListener("scroll", onScroll, { passive: true });
    const ro = new ResizeObserver(onScroll);
    ro.observe(scroller);
    return () => {
      scroller.removeEventListener("scroll", onScroll);
      ro.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [listRef, fields, widths, on]);
  return on ? win : null;
}
