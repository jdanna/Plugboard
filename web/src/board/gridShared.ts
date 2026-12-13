/** State and helpers shared by the table view's parts: Grid.tsx (BoardGrid) and the sections, rows and headers it renders. */
import { createContext, useCallback, useRef, useState, useSyncExternalStore } from "react";
import { textWidth } from "../fields/measure";
import { api } from "../lib/api";
import { readLocal, writeLocal } from "../lib/storage";
import type { Board, Field, Group, Row } from "../lib/types";
import type { MenuEntry } from "../components/ui/menu";
import { crowded, spread } from "../lib/util";

export const HANDLE_W = 56;
/** `.add-col` in board.css. */
export const ADD_COL_W = 40;
/** Space between a subitem table and the parent table's right edge, when the subitem table is narrower. */
export const SUBITEMS_GAP = 12;
export const ROW_H = 38;
/** Subitem tables larger than this render only the rows near the viewport (top-level groups always do). */
export const VIRTUALIZE_AT = 80;
/** Top-level tables with more columns than this render only the columns near the viewport (and the name column). */
export const COLUMN_VIRTUALIZE_AT = 30;
export const DEFAULT_MAX_ROWS = 10;

/** `n` positions in order between two neighbors. When there's no room left between them, the board's positions are
 *  renumbered 1..n first (order kept) and the neighbors' new positions used. */
export async function placeManyBetween(boardId: string, kind: "rows" | "groups", prev: { id: string; position: number } | undefined,
  next: { id: string; position: number } | undefined, n: number): Promise<number[]> {
  const ps = spread(prev?.position, next?.position, n);
  if (!ps.some((p, i) => crowded(p, i ? ps[i - 1] : prev?.position, i < n - 1 ? ps[i + 1] : next?.position))) return ps;
  const { positions } = await api.post<{ positions: Record<string, number> }>(`/boards/${boardId}/${kind}/renumber`);
  return spread(prev && positions[prev.id], next && positions[next.id], n);
}

/** A position between two neighbors (renumbering first when there's no room, as `placeManyBetween`). */
export async function placeBetween(boardId: string, kind: "rows" | "groups", prev?: { id: string; position: number },
  next?: { id: string; position: number }): Promise<number> {
  return (await placeManyBetween(boardId, kind, prev, next, 1))[0];
}

/** Room one row's name cell needs besides the name: its subitem chevron and whichever count badges it shows (each is its
 *  number plus icon and padding, after the cell's 6px gap). The Open button only shows on hover, when the name gives way. */
export function primaryChrome(row: Row, nests: boolean): number {
  const badge = (n?: number) => (n ? textWidth(String(n), 700, 12) + 36 : 0);
  return (nests ? 28 : 0) + badge(row.comment_count) + badge(nests ? row.subitem_count : 0) + 4;
}

/** The board's presets in the order its menus list them. */
export const orderedPresets = (board: Board) => [...(board.presets ?? [])].sort((a, b) => a.position - b.position);

export function orderedFields(board: Board, hidden: string[] = []): Field[] {
  const fields = [...board.fields].sort((a, b) => a.position - b.position);
  const primary = fields.find((f) => f.is_primary) ?? fields[0];
  return [primary, ...fields.filter((f) => f !== primary && !hidden.includes(f.id))].filter(Boolean);
}

// ── small stores: components subscribe to the slice they show, so a change re-renders only the rows it concerns ──
export class Store<T> {
  private listeners = new Set<() => void>();
  constructor(public state: T) {}
  set = (next: T | ((s: T) => T)) => {
    const value = typeof next === "function" ? (next as (s: T) => T)(this.state) : next;
    if (value === this.state) return;
    this.state = value;
    for (const l of this.listeners) l();
  };
  subscribe = (l: () => void) => {
    this.listeners.add(l);
    return () => { this.listeners.delete(l); };
  };
}

/** A slice of a store; `select` must return a primitive or an object that's the same while the slice is. */
export function useStore<T, S>(store: Store<T>, select: (s: T) => S): S {
  return useSyncExternalStore(store.subscribe, () => select(store.state));
}

/** A function that keeps its identity across renders and always calls the latest `fn`: for props of memoized rows. */
export function useStableFn<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  const ref = useRef(fn);
  ref.current = fn;
  return useCallback((...args: A) => ref.current(...args), []);
}

// ── drag & drop shared across all groups of a board ─────────────────────────
export interface DragState {
  dragId: string | null;
  /** Every row the drag moves, in the order they show: the selected rows of its table when it started on one of them
   *  (with others selected), else just `dragId`. */
  dragIds?: string[];
  over: { key: string; after: boolean } | null;
  /** Group reordering (separate from row drags). */
  groupDrag: string | null;
  groupOver: { id: string; after: boolean } | null;
  /** A dragged subitem's parent row: dropped among another parent's subitems (or on that row), it moves there. */
  dragParent?: string | null;
}
export const NO_DRAG: DragState = { dragId: null, over: null, groupDrag: null, groupOver: null };
/** One drag store for every subitem table under a board's grid (provided by the top-level grid), so subitems can be
 *  dragged from one parent's table to another's, or onto a parent row. Hover keys `into:<row id>` mean the parent row. */
export const SubitemDragContext = createContext<Store<DragState> | null>(null);
export const intoKey = (rowId: string) => `into:${rowId}`;

/** A table view's subitem order (`ViewConfig.subitem_sort`), provided by its top-level grid for every subitem table in it. */
export interface SubitemSort {
  sort: { field_id: string; dir: "asc" | "desc" }[];
  set: (sort: { field_id: string; dir: "asc" | "desc" }[]) => void;
}
export const SubitemSortContext = createContext<SubitemSort | null>(null);

/** The item whose first subitem FirstSubitem just sent. Creating it makes the board's subitems board, so a subitem table or
 *  tree replaces that box; its add box takes focus on mount (`takeAddFocus`), so Enter keeps adding, as it does elsewhere. */
let addFocusFor: string | null = null;
export const focusAddOnMount = (rowId: string | null) => { addFocusFor = rowId; };
export function takeAddFocus(rowId?: string): boolean {
  if (!rowId || addFocusFor !== rowId) return false;
  addFocusFor = null;
  return true;
}

/** Actions keep their identity for the grid's life; what's being dragged is in `drag`. */
export interface Dnd {
  drag: Store<DragState>;
  /** `groupId`: the group it was dragged out of. */
  start: (id: string, groupId?: string | null) => void;
  hover: (key: string, after: boolean) => void;
  end: () => void;
  dropOnRow: (target: Row, after: boolean, groupId: string | null) => void;
  /** Move rows beside `target` in group `groupId` without a drag: the item menu's Move up and Move down. */
  moveRows: (ids: string[], target: Row, after: boolean, groupId: string | null, dragParent?: string | null) => void;
  dropOnGroup: (groupId: string) => void;
  startGroup: (id: string) => void;
  hoverGroup: (id: string, after: boolean) => void;
  endGroup: () => void;
  dropGroup: () => void;
  moveGroup: (id: string, targetId: string, after: boolean) => void;
}
export const DndContext = createContext<Dnd | null>(null);

/** The drag image for several rows at once: "3 items" in place of the one row's grip. */
export function setDragCount(e: React.DragEvent, n: number) {
  const el = document.createElement("div");
  el.className = "drag-count";
  el.textContent = `${n} items`;
  document.body.appendChild(el);
  e.dataTransfer.setDragImage(el, -10, -10);
  setTimeout(() => el.remove(), 0);
}

// ── multi-select (checkboxes); subitem grids share their parent grid's selection ──
/** The selected rows, in a store: rows subscribe to their own state (`useIsSelected`), the bulk bar and headers to the set. */
export class Selection {
  private store = new Store<Map<string, Row>>(new Map());
  private anchor: string | null = null;
  subscribe = this.store.subscribe;
  get rows(): Map<string, Row> {
    return this.store.state;
  }
  has = (id: string) => this.store.state.has(id);
  /** Toggle one row; with shift, apply the same state to the range from the last clicked row in `list`. */
  toggle = (row: Row, shift: boolean, list: Row[]) => {
    const from = shift && this.anchor ? list.findIndex((r) => r.id === this.anchor) : -1;
    const to = list.findIndex((r) => r.id === row.id);
    this.anchor = row.id;
    this.apply(from >= 0 && to >= 0 ? list.slice(Math.min(from, to), Math.max(from, to) + 1) : [row], !this.has(row.id));
  };
  setMany = (list: Row[], on: boolean) => this.apply(list, on);
  clear = () => {
    this.anchor = null;
    if (this.store.state.size) this.store.set(new Map());
  };
  private apply(list: Row[], on: boolean) {
    const next = new Map(this.store.state);
    for (const r of list) if (on) next.set(r.id, r); else next.delete(r.id);
    this.store.set(next);
  }
}
export const SelectionContext = createContext<Selection | null>(null);

export function useSelectionState(): Selection {
  return useState(() => new Selection())[0];
}
/** The selected rows, re-rendering when they change. */
export const useSelectedRows = (sel: Selection) => useSyncExternalStore(sel.subscribe, () => sel.rows);
/** Whether one row is selected, re-rendering only when that changes. */
export const useIsSelected = (sel: Selection, id: string) => useSyncExternalStore(sel.subscribe, () => sel.has(id));

/** What a grid's rows and cells share, created once per grid so each row needs no hooks or closures of its own. */
export interface GridActions {
  /** Show or hide a row's subitems (with every selected row, when it's one of them). */
  toggleExpanded: (row: Row) => void;
  /** A group's rows as shown now (shift-click ranges). */
  rowsIn: (groupId: string | null) => Row[];
  /** The row context menu (`useRowActions(...).menu`). */
  rowMenu: (row: Row, canEdit: boolean) => MenuEntry[];
}
export const GridActionsContext = createContext<GridActions | null>(null);

/** The columns a top-level table renders on a wide board: `fields[from..to]` besides the name column, with the widths of
 *  the columns left out before and after them. */
export interface ColWindow { from: number; to: number; before: number; after: number }

/** Props of a GroupSection. They keep their identity across renders while what they show is unchanged (BoardGrid makes
 *  callbacks stable and reuses unchanged group lists), so sections other than the one an edit touched skip rendering. */
export interface SectionProps {
  board: Board;
  group: Group | null;
  /** Every row of the grid, as they are now (fitting a column's width). */
  allRows: () => Row[];
  groupRows: Row[];
  fields: Field[];
  width: (f: Field) => number;
  /** `width` of each field, for rows. */
  widths: Record<string, number>;
  colWindow: ColWindow | null;
  setWidths: React.Dispatch<React.SetStateAction<Record<string, number>>>;
  parentRowId?: string;
  depth: number;
  sortable: boolean;
  onSort?: (fieldId: string, dir: "asc" | "desc") => void;
  /** The column and direction the rows are sorted by, when the header's menu offers to clear it (subitem tables). */
  sorted?: { field_id: string; dir: "asc" | "desc" } | null;
  onClearSort?: () => void;
  onHide?: (fieldId: string) => void;
  openField: (f: Field | null) => void;
  expanded: Set<string>;
  collapsedGroups?: string[];
  setGroupCollapsed?: (groupId: string, collapsed: boolean) => void;
  groupHeights?: Record<string, number>;
  setGroupHeight?: (groupId: string, rows: number | null) => void;
  /** A flattened list's box fills the window (or widget) below it, rather than a fixed number of rows. */
  fill?: boolean;
  /** The column the view groups rows by, when it does; `group` is then one of its value groups. */
  groupBy?: Field | null;
  /** Shade every other row. */
  striped?: boolean;
  /** Why groups cannot move now (a search hides some of them), or null when they can. */
  reorderBlocked?: string | null;
}

export const storedCollapsed = (key: string) => readLocal(`collapsed:${key}`) === "1";

/** Per-browser collapse memory: subitem tables, and views that don't control it. */
export function useCollapsed(key: string): [boolean, (v: boolean) => void] {
  const [v, setV] = useState(() => storedCollapsed(key));
  return [v, (nv) => {
    setV(nv);
    writeLocal(`collapsed:${key}`, nv ? "1" : "0");
  }];
}
