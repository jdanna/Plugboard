import { BookmarkIcon, Pencil1Icon, PlusIcon, TrashIcon } from "@radix-ui/react-icons";
import { useVirtualizer } from "@tanstack/react-virtual";
import { flushSync } from "react-dom";
import { Fragment, memo, useContext, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from "react";
import { ActionMenu, nativeContextMenu, type MenuEntry } from "../components/ui/menu";
import { Spinner } from "../components/ui/primitives";
import { useCreateRow } from "../lib/hooks";
import { hoverKeyFree, hovered } from "../lib/hoverKeys";
import type { Row } from "../lib/types";
import { colorStyle, cx, isEnter } from "../lib/util";
import { isPublic } from "../lib/api";
import { usePresetActions } from "./actions";
import { editNewRow, gridTab, tableRows } from "./cellTab";
import { BOARD_FULL_HINT, useBoardCtx, type AddTarget } from "./context";
import { SubitemsSection } from "./Grid";
import { GridRow } from "./GridRow";
import { ADD_COL_W, DndContext, HANDLE_W, ROW_H, SUBITEMS_GAP, VIRTUALIZE_AT, orderedPresets, takeAddFocus, useCollapsed, useStore, type SectionProps } from "./gridShared";
import { GroupHeader } from "./GroupHeader";
import { HeaderRow } from "./HeaderRow";
import { SummaryRow } from "./summary";
import type { ValueGroup } from "./valueGroups";

/** What a top-level table scrolls sideways with: the board (or a widget's body), for all its groups together. */
const BOARD_SCROLLERS = ".board-body, .widget-body";
/** A fixed-height group's box borders across: just the right one (its colored left edge is drawn over the rows). */
const FIXED_BORDERS = 1;
const FOCUSABLE = ['.cell-content[tabindex="0"]', ".status-cell", '[role="checkbox"]', ".btn-cell", ".stars button", ".cell-content"];

/** Arrow-key navigation between cells (spreadsheet style); ↑ and ↓ go on into the groups above and below. Tab and
 *  Shift+Tab open the next or previous cell's editor (`gridTab`, in the capture phase). Escape on a focused cell (not
 *  editing it) lets go of it, so keys that give way to a focused cell (←/→ over groups, Space over widgets) work again. */
function gridKeyNav(e: React.KeyboardEvent) {
  if (e.key === "Escape") {
    const t = e.target as HTMLElement;
    if (e.defaultPrevented || e.altKey || e.metaKey || e.ctrlKey || e.shiftKey || t.closest("input:not([type=checkbox]), textarea, select, [contenteditable]")) return;
    if (t.closest(".grid-row.body > .cell")) t.blur();
    return;
  }
  const dir = { ArrowUp: [0, -1], ArrowDown: [0, 1], ArrowLeft: [-1, 0], ArrowRight: [1, 0] }[e.key];
  if (!dir || e.altKey || e.metaKey || e.ctrlKey) return;
  const t = e.target as HTMLElement;
  if (t.closest("input, textarea, select, [contenteditable]")) return;
  const cell = t.closest(".cell") as HTMLElement | null;
  const row = cell?.closest(".grid-row.body") as HTMLElement | null;
  if (!cell || !row) return;
  const cells = Array.from(row.querySelectorAll<HTMLElement>(":scope > .cell"));
  let ci = cells.indexOf(cell) + dir[0];
  let target: HTMLElement | undefined;
  if (dir[1]) {
    // The same column of the row above or below, also in another group. Groups render their own columns (a wide table
    // renders only those near the view), so the column is found by its field, else by its place.
    const rows = tableRows(row);
    const next = rows[rows.indexOf(row) + dir[1]];
    const id = cell.dataset.fieldId;
    target = (id ? next?.querySelector<HTMLElement>(`:scope > .cell[data-field-id="${CSS.escape(id)}"]`) : null)
      ?? next?.querySelectorAll<HTMLElement>(":scope > .cell")[cells.indexOf(cell)];
  } else {
    ci = Math.max(1, Math.min(cells.length - 2, ci));
    target = cells[ci];
  }
  if (!target || target === cell) return;
  e.preventDefault();
  // In order of preference: a checkbox cell's content box comes first in the document but can't take focus.
  const focusable = FOCUSABLE.map((sel) => target!.querySelector<HTMLElement>(sel)).find(Boolean) ?? target;
  focusable.focus();
  focusable.scrollIntoView({ block: "nearest", inline: "nearest" });
}

/** ← and → over a board: over an item, they close and open its subitems (→ opens an item without any too, to add one);
 *  otherwise they close and open the group under the pointer, or for a subitem table, ← closes it (its parent item's
 *  subitems). So ← over an item whose subitems are closed closes its group. Clicks the same buttons a person would. */
function hoverToggle(e: KeyboardEvent) {
  const open = e.key === "ArrowRight";
  if ((!open && e.key !== "ArrowLeft") || !hoverKeyFree(e)) return;
  const click = (b: HTMLElement) => { e.preventDefault(); b.click(); };
  const row = hovered(".grid-row.body");
  const subs = row?.querySelector<HTMLElement>(".sub-toggle");
  const subsOpen = subs?.dataset.open === "true";
  if (subs && subsOpen !== open) return click(subs);
  const section = hovered("section.group");
  const head = section?.querySelector<HTMLElement>(".group-head .collapse-btn");
  if (head && head.closest("section.group") === section) {
    if ((head.dataset.collapsed === "true") === open) click(head);
  } else if (section && !open) {
    const parent = section.closest(".subitems-wrap")?.previousElementSibling?.querySelector<HTMLElement>(".sub-toggle[data-open=true]");
    if (parent) click(parent);
  }
}

let hoverToggleUsers = 0;
/** Installs ← and → (`hoverToggle`) while any board grid is shown: one listener for them all. */
export function useHoverToggleKeys() {
  useEffect(() => {
    if (!hoverToggleUsers++) window.addEventListener("keydown", hoverToggle);
    return () => { if (!--hoverToggleUsers) window.removeEventListener("keydown", hoverToggle); };
  }, []);
}

/** Render rows, virtualized against whichever ancestor scrolls (board, page, widget, panel, a fixed-height group's box):
 *  always for top-level groups (`always`), which render nothing while they're a screen or more out of view, and for
 *  subitem tables once they're large. */
function RowList({ rows, expanded, renderRow, fixed, always, onNear }: {
  rows: Row[]; expanded: Set<string>; renderRow: (r: Row, i: number) => ReactNode; fixed?: boolean; always?: boolean;
  /** Told whether the list is within a screenful of view, as it changes (virtualized lists only). */
  onNear?: (near: boolean) => void;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  const [scrollEl, setScrollEl] = useState<HTMLElement | null>(null);
  const [margin, setMargin] = useState(0);
  // Within a screenful of the scroller's visible area: only then are rows rendered.
  const [near, setNear] = useState(false);
  const virtual = !!always || rows.length > VIRTUALIZE_AT;

  useLayoutEffect(() => {
    if (!virtual) return;
    const list = listRef.current;
    const el = list?.closest(".fixed-body, .board-body, .page, .widget-body, .sheet-body") as HTMLElement | null;
    setScrollEl(el);
    if (!list || !el) return;
    let wasNear: boolean | null = null;
    const measure = (sync: boolean) => {
      const box = el.getBoundingClientRect(), at = list.getBoundingClientRect();
      const m = at.top - box.top + el.scrollTop;
      setMargin((old) => (Math.abs(old - m) > 1 ? m : old));
      const isNear = at.bottom >= box.top - box.height && at.top <= box.bottom + box.height;
      if (isNear === wasNear) return;
      wasNear = isNear;
      // While scrolling, a group coming into view renders in the same frame (as the virtualizer does), not one later.
      const apply = () => { setNear(isNear); onNear?.(isNear); };
      if (sync) flushSync(apply); else apply();
    };
    measure(false);
    const onScroll = () => measure(true);
    // The scroller too: one that grows (a widget opening from shaded, a window made taller) brings groups into reach.
    const ro = new ResizeObserver(() => measure(false));
    ro.observe(el);
    if (el.firstElementChild) ro.observe(el.firstElementChild);
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      ro.disconnect();
      el.removeEventListener("scroll", onScroll);
    };
  }, [virtual, fixed]);

  const v = useVirtualizer({
    count: virtual && scrollEl ? rows.length : 0,
    getScrollElement: () => scrollEl,
    estimateSize: (i) => (expanded.has(rows[i].id) ? 260 : ROW_H),
    getItemKey: (i) => rows[i].id,
    overscan: 12,
    scrollMargin: margin,
    // On attaching, the virtualizer writes its offset to the scroller: start from where it is, not 0, so a group expanded
    // (or mounted) down a board doesn't scroll it to the top.
    initialOffset: () => scrollEl?.scrollTop ?? 0,
  });

  if (!virtual) return <div ref={listRef}>{rows.map(renderRow)}</div>;
  // First pass: reserve space until the scroll container is known; then only rows near the viewport, none when the group
  // is far from it (the virtualizer would still render a few at its edge).
  if (!scrollEl || !near) return <div ref={listRef} style={{ height: scrollEl ? v.getTotalSize() : rows.length * ROW_H }} />;
  const items = v.getVirtualItems();
  const before = items.length ? items[0].start - margin : 0;
  const after = items.length ? v.getTotalSize() - (items[items.length - 1].end - margin) : v.getTotalSize();
  return (
    <div ref={listRef}>
      <div style={{ height: Math.max(0, before) }} />
      {items.map((it) => (
        <div key={it.key} data-index={it.index} ref={v.measureElement}>{renderRow(rows[it.index], it.index)}</div>
      ))}
      <div style={{ height: Math.max(0, after) }} />
    </div>
  );
}

/** For a fixed-height group: the height of a row and of everything in the scroll box besides the rows (add row, summary,
 *  borders, a horizontal scrollbar), so that `max_rows` rows fit exactly; and the box's side gutter (borders and vertical
 *  scrollbar), which the column header pads by so the two scroll sideways in step. Measured from content, not the box,
 *  since the box can be taller than its rows. */
function useFixedHeight(scrollRef: React.RefObject<HTMLDivElement | null>, rowsRef: React.RefObject<HTMLDivElement | null>, on: boolean) {
  const [fit, setFit] = useState({ chrome: 0, rowH: ROW_H, gutter: 0 });
  useLayoutEffect(() => {
    const scroll = scrollRef.current, rows = rowsRef.current, content = scroll?.firstElementChild as HTMLElement | null;
    if (!on || !scroll || !rows || !content) return;
    const measure = () => {
      const rowH = rows.querySelector<HTMLElement>(".grid-row.body")?.offsetHeight || ROW_H;
      const chrome = content.offsetHeight - rows.offsetHeight + (scroll.offsetHeight - scroll.clientHeight);
      const gutter = scroll.offsetWidth - scroll.clientWidth;
      setFit((old) => (old.rowH === rowH && Math.abs(old.chrome - chrome) < 1 && old.gutter === gutter ? old : { chrome, rowH, gutter }));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(scroll);
    ro.observe(content);
    return () => ro.disconnect();
  }, [on, scrollRef, rowsRef]);
  return fit;
}

/** For a flattened list sized to the window (the table's "Window height"): the rows box's height that reaches the bottom
 *  of what the board shows, less what sits below it (the board's bottom padding and breathing room, the box's border), so
 *  the board itself doesn't scroll down; at least `least`, so a short window still shows a few rows. */
function useFillHeight(scrollRef: React.RefObject<HTMLDivElement | null>, on: boolean, least: number) {
  const [height, setHeight] = useState(0);
  useLayoutEffect(() => {
    const body = scrollRef.current, board = body?.closest<HTMLElement>(BOARD_SCROLLERS);
    if (!on || !body || !board) return;
    const measure = () => {
      const top = body.getBoundingClientRect().top - board.getBoundingClientRect().top - board.clientTop + board.scrollTop;
      const below = (parseFloat(getComputedStyle(board).paddingBottom) || 0) + (parseFloat(getComputedStyle(board, "::after").minHeight) || 0) + 1;
      const next = Math.floor(board.clientHeight - top - below);
      setHeight((old) => (old === next ? old : next));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(board);
    return () => ro.disconnect();
  }, [on, scrollRef]);
  return Math.max(height, least);
}

/** Heights of a group's column header, add row and summary row, measured on groups in view. Far groups put blank space of
 *  these heights in their place: theirs would be thousands of elements nobody sees (a header and a summary cell per column
 *  per group), laid out on every change. The stylesheet's heights until a group in view measures them; when they change
 *  (another density, a zoom), far groups follow, so nothing above the viewport moves when a group comes into reach. */
const chrome = { head: 34, add: 39, sum: 38, version: 0 };
const chromeListeners = new Set<() => void>();
const subscribeChrome = (fn: () => void) => {
  chromeListeners.add(fn);
  return () => { chromeListeners.delete(fn); };
};

function useChromeHeights(table: RefObject<HTMLDivElement | null>, foot: RefObject<HTMLDivElement | null>, measure: boolean) {
  useSyncExternalStore(subscribeChrome, () => chrome.version);
  useLayoutEffect(() => {
    if (!measure) return;
    const els = {
      head: table.current?.querySelector<HTMLElement>(":scope > .grid-frame > .grid-row.header"),
      add: foot.current?.querySelector<HTMLElement>(":scope > div > .add-row"),
      sum: foot.current?.querySelector<HTMLElement>(":scope > .summary-row"),
    };
    const read = () => {
      let changed = false;
      for (const k of ["head", "add", "sum"] as const) {
        const h = els[k]?.getBoundingClientRect().height;
        if (h && Math.abs(h - chrome[k]) > 0.01) { chrome[k] = h; changed = true; }
      }
      if (!changed) return;
      chrome.version++;
      for (const fn of chromeListeners) fn();
    };
    read();
    const ro = new ResizeObserver(read);
    for (const el of Object.values(els)) if (el) ro.observe(el);
    return () => ro.disconnect();
  }, [table, foot, measure]);
  return chrome;
}

/** A row's subitems, pinned under it. Sideways wheel/trackpad scrolling over them never moves the parent table: the
 *  subitem table scrolls on its own, and when it can't (it fits, or it's at an end) the gesture stops here. */
function SubitemsWrap({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (Math.abs(e.deltaX) <= Math.abs(e.deltaY)) return;
      const inner = el.querySelector<HTMLElement>(".grid-scroll");
      const max = inner ? inner.scrollWidth - inner.clientWidth : 0;
      const x = inner?.scrollLeft ?? 0;
      if (max <= 0 || (e.deltaX < 0 && x <= 0) || (e.deltaX > 0 && x >= max - 1)) e.preventDefault();
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);
  return <div ref={ref} className="subitems-wrap">{children}</div>;
}

export const GroupSection = memo(function GroupSection(props: SectionProps) {
  const { board, group, groupRows, fields, width, widths, colWindow, parentRowId, depth, expanded, groupBy, striped } = props;
  // A group of rows by a column's value (the view's "Group by") rather than one of the board's groups.
  const valueGroup = groupBy && group ? (group as ValueGroup) : null;
  const ctx = useBoardCtx();
  const dnd = useContext(DndContext)!;
  const stored = useCollapsed(group?.id ?? `${board.id}:${parentRowId}`);
  // Groups in a view follow the view's saved collapse state.
  const viewControlled = !!group && !!props.setGroupCollapsed;
  const savedCollapsed = viewControlled ? props.collapsedGroups?.includes(group!.id) ?? stored[0] : stored[0];
  const saveCollapsed = viewControlled ? (v: boolean) => props.setGroupCollapsed!(group!.id, v) : stored[1];
  // During a search, a group that shows has a matching item (the others hide, searchGroups.ts): it opens, so that the
  // found item is in sight. A person can still close it. Neither changes the saved state, which returns after the search.
  const searching = !!props.reorderBlocked && !parentRowId;
  const [searchCollapsed, setSearchCollapsed] = useState(false);
  useEffect(() => { if (!searching) setSearchCollapsed(false); }, [searching]);
  const collapsed = searching ? searchCollapsed : savedCollapsed;
  const setCollapsed = searching ? setSearchCollapsed : saveCollapsed;
  // Subitem tables take the color of the group they open in (inherited --c); top-level groups set their own.
  const color = group?.color ?? board.color ?? "teal";
  const tint = parentRowId ? undefined : colorStyle(color);
  // Subitem tables reach only to their last column (plus the add-column button) and fill the rest of the parent's visible
  // width; a wider one scrolls sideways inside its pinned area (.subitems-wrap) instead of widening the parent.
  const totalWidth = HANDLE_W + fields.reduce((s, f) => s + width(f), 0) + (parentRowId ? ADD_COL_W : 48);
  const gridWidth = parentRowId ? `max(100% - ${SUBITEMS_GAP}px, ${totalWidth}px)` : `max(100%, ${totalWidth}px)`;
  const groupKey = `group:${group?.id ?? "all"}`;
  const isGroupTarget = useStore(dnd.drag, (s) => !!s.dragId && s.over?.key === groupKey);
  const groupOver = useStore(dnd.drag, (s) => (group && s.groupDrag && s.groupDrag !== group.id && s.groupOver?.id === group.id
    ? (s.groupOver.after ? "group-drop-after" : "group-drop-before") : ""));
  const groupDragging = useStore(dnd.drag, (s) => (s.groupDrag ? (s.groupDrag === group?.id ? "self" : "other") : ""));
  const showTable = !collapsed && !groupDragging;
  // A combine widget says which boards the add row makes items on; a board makes them on itself.
  const targets: AddTarget[] | null = ctx.addTargets
    ? ctx.addTargets(group, valueGroup && groupBy ? { field: groupBy, value: valueGroup.value } : undefined) : null;
  const canAdd = targets ? targets.length > 0 : ctx.canEdit;
  // A combine widget shows a group's add row only after its header's + (and hides it again when the row loses focus).
  // Its one list ("One list") has no header, so its row always shows.
  const [adding, setAdding] = useState(false);
  const showAdd = canAdd && (!targets || !group || adding);
  // Within a screenful of view (RowList tells; a subitem table, inside its item, always is). Far groups keep their header
  // and summary rows light (no menus, tooltips or calculations): a board of many groups and columns would otherwise mount
  // thousands of those for groups nobody is looking at, and lay them all out on every scroll.
  const [near, setNear] = useState(!!parentRowId);
  const light = !near && !parentRowId;
  const [dragRows, setDragRows] = useState<number | null>(null);
  const [resizing, setResizing] = useState(false);
  // The one list of a flattened table keeps its height under the board's id.
  const heightKey = group?.id ?? (parentRowId ? null : board.id);
  const savedRows = (heightKey && props.groupHeights?.[heightKey]) || null;
  const setRows = heightKey && props.setGroupHeight ? (n: number | null) => props.setGroupHeight!(heightKey, n) : undefined;
  const maxRows = showTable ? dragRows ?? savedRows : null;
  // The flattened list sized to the window instead (exclusive with a fixed height, which the view then has none of).
  const fill = showTable && !group && !parentRowId && !!props.fill;
  const fixed = !!maxRows || fill;
  const scrollRef = useRef<HTMLDivElement>(null);
  const headRef = useRef<HTMLDivElement>(null);
  const rowsRef = useRef<HTMLDivElement>(null);
  const tableRef = useRef<HTMLDivElement>(null);
  const footRef = useRef<HTMLDivElement>(null);
  const fit = useFixedHeight(scrollRef, rowsRef, fixed);
  // A combine widget's group header has a + that shows the group's add row and goes to it (opening the group first).
  const goToAdd = () => {
    flushSync(() => {
      if (collapsed) setCollapsed(false);
      setAdding(true);
    });
    const focus = (again: boolean) => {
      const input = footRef.current?.querySelector<HTMLInputElement>(".add-row input");
      if (!input) return again && requestAnimationFrame(() => focus(false));
      input.scrollIntoView({ block: "nearest" });
      input.focus({ preventScroll: true });
    };
    focus(true);
  };
  const heights = useChromeHeights(tableRef, footRef, showTable && !fixed && !parentRowId && near);
  const fillHeight = useFillHeight(scrollRef, fill, fit.chrome + 3 * fit.rowH);
  // A fixed-height group's header and rows: as wide as the box shows (less the rows' scrollbar, `less`, for the header),
  // the columns, and the board's list less the box's borders and scrollbar, so they scroll exactly as far as the board.
  const fixedGridWidth = (less: number) => `max(100% - ${less}px, ${totalWidth}px, var(--list-w, 0px) - ${FIXED_BORDERS + fit.gutter}px)`;
  // A fixed-height group's rows follow the board's sideways scroll (`followed`: where they were last put, to tell that
  // apart from a scroll of their own).
  const followed = useRef(0);
  useEffect(() => {
    const body = scrollRef.current, board = body?.closest<HTMLElement>(BOARD_SCROLLERS);
    if (!fixed || !body || !board) return;
    const follow = () => {
      body.scrollLeft = board.scrollLeft;
      followed.current = body.scrollLeft;
    };
    follow();
    board.addEventListener("scroll", follow, { passive: true });
    return () => board.removeEventListener("scroll", follow);
  }, [fixed]); // eslint-disable-line react-hooks/exhaustive-deps
  // Sideways wheel and trackpad scrolls over the rows move the board (which they follow). The rows box scrolls only down, so
  // browsers may stop the gesture at it rather than pass it on, and nothing moves.
  useEffect(() => {
    const body = scrollRef.current, board = body?.closest<HTMLElement>(BOARD_SCROLLERS);
    if (!fixed || !body || !board) return;
    const onWheel = (e: WheelEvent) => {
      const dx = e.deltaX || (e.shiftKey ? e.deltaY : 0);
      if (e.defaultPrevented || Math.abs(dx) <= Math.abs(e.shiftKey ? 0 : e.deltaY) || (e.target as HTMLElement).closest(".subitems-wrap")) return;
      e.preventDefault();
      board.scrollLeft += dx * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? board.clientWidth : 1);
    };
    body.addEventListener("wheel", onWheel, { passive: false });
    return () => body.removeEventListener("wheel", onWheel);
  }, [fixed]); // eslint-disable-line react-hooks/exhaustive-deps
  // After a resize, keep the new height until the board data has it; dropping it on release flashed the old height.
  useEffect(() => {
    if (!resizing && dragRows !== null && savedRows === dragRows) setDragRows(null);
  }, [resizing, dragRows, savedRows]);
  const startResize = (e: React.PointerEvent) => {
    if (!savedRows || !setRows) return;
    e.preventDefault();
    const startY = e.clientY, start = savedRows;
    let latest = start;
    setDragRows(start);
    setResizing(true);
    const move = (ev: PointerEvent) => {
      latest = Math.max(1, Math.min(500, Math.round(start + (ev.clientY - startY) / fit.rowH)));
      setDragRows(latest);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      setResizing(false);
      if (latest === start) setDragRows(null);
      else setRows(latest);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };
  const groupDropProps = group ? {
    onDragOver: (e: React.DragEvent) => {
      if (!dnd.drag.state.dragId) return;
      e.preventDefault();
      dnd.hover(groupKey, true);
    },
    onDrop: (e: React.DragEvent) => {
      e.preventDefault();
      dnd.dropOnGroup(group.id);
    },
  } : {};

  const body = (
    <>
      <div ref={rowsRef}>
        <RowList rows={groupRows} expanded={expanded} fixed={fixed} always={!parentRowId} onNear={parentRowId ? undefined : setNear} renderRow={(row, i) => (
          <Fragment key={row.id}>
            <GridRow
              row={row}
              fields={fields}
              widths={widths}
              colWindow={colWindow}
              canNest={depth < 1 && board.kind === "board" && !isPublic()}
              groupId={group?.id ?? null}
              alt={striped && i % 2 === 1}
              expanded={expanded.has(row.id)}
            />
            {expanded.has(row.id) && (
              <SubitemsWrap>
                <SubitemsSection row={row} parentBoard={board} depth={depth + 1} />
              </SubitemsWrap>
            )}
          </Fragment>
        )} />
      </div>
      {light && !fixed ? <div style={{ height: (showAdd ? heights.add : 0) + (groupRows.length > 0 ? heights.sum : 0) }} /> : (
      <div ref={footRef} className={cx(fixed && "group-foot")}>
        {showAdd && (
          <div {...groupDropProps}>
            <AddRow onDone={targets && group ? () => setAdding(false) : undefined} parentRowId={parentRowId} full={ctx.full} primaryWidth={width(fields[0])} targets={targets ?? [{
              board, group_id: valueGroup ? null : group?.id ?? null, primary: fields[0],
              position: groupRows.length ? groupRows[groupRows.length - 1].position + 1 : undefined,
              values: valueGroup && valueGroup.value !== null ? { [groupBy!.id]: valueGroup.value } : undefined,
            }]} />
          </div>
        )}
        {groupRows.length > 0 && <SummaryRow board={board} rows={groupRows} fields={fields} width={width} handleWidth={HANDLE_W} lite={!near} />}
      </div>
      )}
    </>
  );
  return (
    <section className={cx("group", isGroupTarget && "drop-target", groupOver, groupDragging === "self" && "dragging-group")} data-group-id={group?.id}
      // A fixed-height group's box doesn't widen the board, so the section does: the board then scrolls as far as the box's rows.
      style={fixed ? { ...tint, minWidth: `calc(${totalWidth + FIXED_BORDERS + fit.gutter}px + var(--snap-pad, 0px))` } : tint}>
      {group && (
        <GroupHeader board={board} group={group} count={groupRows.length} collapsed={collapsed} setCollapsed={setCollapsed}
          fixedRows={savedRows} setFixedRows={setRows} dropTarget={isGroupTarget} dropProps={groupDropProps} byValue={!!valueGroup}
          onAdd={targets?.length ? goToAdd : undefined} reorderBlocked={props.reorderBlocked} />
      )}
      {/* Every group shows collapsed while one is being dragged, so drop targets stay short. A top-level table doesn't
          scroll sideways itself: the board does, for all its groups together (BoardGrid), so the column header can stick
          to the top of the board and the pinned columns to its left. The masks cover the board's side padding, so columns
          scrolled under the pinned ones don't show beside them, and the table ends where a fixed-height group's box does. Subitem tables scroll sideways on their own. */}
      {showTable && !fixed && (
        <div className={cx("grid-scroll", !parentRowId && "shared-x")}>
          <div className={cx("grid", parentRowId && "subitems-grid")} style={{ minWidth: gridWidth }} onKeyDown={gridKeyNav} onKeyDownCapture={gridTab}>
            {!parentRowId && <><div className="gutter-mask" /><div className="gutter-mask end" /></>}
            <div ref={tableRef} className="grid-frame" style={tint}>
              <div className="frame-corner top" />
              {light ? <div style={{ height: heights.head }} /> : <HeaderRow {...props} lite={false} />}
              {body}
              <div className="frame-corner bottom" />
            </div>
          </div>
        </div>
      )}
      {/* Fixed height: the box stays put while the board scrolls sideways (pinned, as wide as the board's visible area);
          its rows scroll down inside it and follow the board's sideways scroll, and the column header above them, inside
          the same border, follows theirs. */}
      {fixed && (
        <div className="grid-scroll fixed">
          <div ref={headRef} className="fixed-head">
            <div className={cx("grid", parentRowId && "subitems-grid")} style={{ minWidth: fixedGridWidth(fit.gutter) }}>
              <HeaderRow {...props} lite={!near} />
            </div>
            <div style={{ flex: `0 0 ${fit.gutter}px` }} />
          </div>
          <div ref={scrollRef} className="fixed-body" style={{ ...tint, height: maxRows ? fit.chrome + maxRows * fit.rowH : fillHeight }}
            onScroll={(e) => {
              if (headRef.current) headRef.current.scrollLeft = e.currentTarget.scrollLeft;
              // Moved by something inside (focus, a keyboard move) rather than by following the board: take the board along.
              const board = e.currentTarget.closest<HTMLElement>(BOARD_SCROLLERS);
              if (board && Math.abs(e.currentTarget.scrollLeft - followed.current) >= 1) board.scrollLeft = e.currentTarget.scrollLeft;
            }}>
            <div className={cx("grid", parentRowId && "subitems-grid")} style={{ minWidth: fixedGridWidth(0) }} onKeyDown={gridKeyNav} onKeyDownCapture={gridTab}>
              <div className="grid-frame">
                {body}
              </div>
            </div>
          </div>
        </div>
      )}
      {showTable && !!savedRows && !!setRows && (
        <div className={cx("group-resize", resizing && "active")} onPointerDown={startResize} title="Drag to change the height">
          {resizing && dragRows !== null && <span className="group-size">{dragRows} {dragRows === 1 ? "row" : "rows"}</span>}
        </div>
      )}
    </section>
  );
});

/** The "+ Add item" row: typing a name and Enter makes an item. `targets`: the boards it can make it on (several in a
 *  combine widget's group that mixes boards: a picker beside the name chooses). */
function AddRow({ targets, parentRowId, primaryWidth, full, onDone }: {
  targets: AddTarget[]; parentRowId?: string; primaryWidth: number; full?: boolean;
  /** Hides the row: called when the focus leaves it (not for its menu or picker) and on Escape. */
  onDone?: () => void;
}) {
  const [value, setValue] = useState("");
  const [autoFocus] = useState(() => takeAddFocus(parentRowId));
  const [picked, setPicked] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  // Escape: the blur of the row going away must not make the item.
  const cancelled = useRef(false);
  const target = targets.find((t) => t.board.id === picked) ?? targets[0];
  const { board } = target;
  const create = useCreateRow(board.id, parentRowId);
  const presets = usePresetActions(board);
  const kind = parentRowId ? "subitem" : "item";
  /** Without a preset an empty name makes nothing (typing then leaving the box) unless `fallback` names it; with one the
   *  server names it after the preset. `then` gets the item made. */
  const submit = (opts: { fallback?: string; preset?: string; then?: (row: Row) => void } = {}) => {
    if (cancelled.current) return;
    const typed = value.trim();
    const title = typed || opts.fallback;
    if (!title && !opts.preset) return;
    setValue("");
    // A refused create gives the typed name back, unless something new was typed meanwhile.
    create.mutate({ values: { ...target.values, ...(title ? { [target.primary.id]: title } : {}) }, group_id: target.group_id ?? undefined,
      preset_id: opts.preset, position: target.position }, { onError: () => setValue((v) => v || typed), onSuccess: opts.then });
  };
  const menu: MenuEntry[] = [
    { label: `New blank ${kind}`, icon: <PlusIcon />, onSelect: () => submit({ fallback: `New ${kind}` }) },
    { kind: "separator" },
    ...orderedPresets(board).map((p): MenuEntry => ({
      label: p.name, icon: <BookmarkIcon />, onSelect: () => submit({ preset: p.id }),
      hint: p.subitem_count ? `${p.subitem_count} subitem${p.subitem_count === 1 ? "" : "s"}` : undefined,
      actions: [
        { icon: <Pencil1Icon />, label: "Rename", onSelect: () => presets.rename(p) },
        { icon: <TrashIcon />, label: "Delete", onSelect: () => presets.remove(p) },
      ],
    })),
    !board.presets?.length && { label: `No presets: right-click ${kind === "item" ? "an item" : "a subitem"} → Save preset`, icon: <BookmarkIcon />, disabled: true, onSelect: () => {} },
  ];
  return (
    <div className="grid-row add-row" onBlur={onDone && ((e) => {
      const to = e.relatedTarget as HTMLElement | null;
      if (!to || (!e.currentTarget.contains(to) && !to.closest(".menu, .pop-frame"))) onDone();
    })}>
      <div className="cell sticky handle" style={{ width: HANDLE_W, background: "var(--surface)" }}>
        {create.isPending ? <Spinner /> : full ? <PlusIcon /> : (
          <ActionMenu items={menu}>
            <button className="add-row-menu" aria-label={`New ${kind} options`} title={`New ${kind}: blank or from a preset`}><PlusIcon /></button>
          </ActionMenu>
        )}
      </div>
      <div className="cell sticky primary" style={{ width: primaryWidth, left: HANDLE_W, padding: 0 }}>
        <input
          ref={input}
          value={value}
          autoFocus={autoFocus}
          placeholder={full ? "Board is full" : parentRowId ? "+ Add subitem" : "+ Add item"}
          disabled={full}
          title={full ? BOARD_FULL_HINT : undefined}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => {
            if (isEnter(e)) submit();
            else if (e.key === "Tab" && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey && value.trim()) {
              // Tab makes the item and opens its next cell's editor, as Tab does from a name in the table.
              e.preventDefault();
              const near = input.current?.closest("section.group") ?? null;
              submit({ then: (row) => editNewRow(row.id, near) });
            } else if (e.key === "Escape" && onDone) {
              cancelled.current = true;
              onDone();
            }
          }}
          // Not when the + menu takes focus: the typed name goes to what's picked there.
          onBlur={(e) => !(e.relatedTarget as HTMLElement | null)?.closest(".menu, .add-row-menu, .add-row-in") && submit()}
          aria-label="New item name"
          {...nativeContextMenu}
        />
      </div>
      <div className="cell filler">
        {targets.length > 1 && (
          <select className="add-row-in" value={board.id} aria-label="Board of the new item" title="The board the new item goes on"
            onChange={(e) => { setPicked(e.target.value); input.current?.focus(); }}>
            {targets.map((t) => <option key={t.board.id} value={t.board.id}>in {t.board.name}</option>)}
          </select>
        )}
      </div>
    </div>
  );
}
