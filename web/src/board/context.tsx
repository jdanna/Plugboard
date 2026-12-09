import { createContext, useCallback, useContext, useMemo } from "react";
import { useSearchParams } from "react-router";
import { canEditRole, type Board, type Field, type Group, type Row, type User, type Workspace } from "../lib/types";

export type RowTab = "details" | "subitems" | "comments" | "history";

export interface BoardCtx {
  board: Board;
  /** Top-level board (for subitem tables, the parent). */
  rootBoard: Board;
  workspaceId: string;
  members: User[];
  canEdit: boolean;
  /** Open the item panel, optionally on a tab ("subitems", "comments", …). */
  openRow: (rowId: string, tab?: RowTab) => void;
  /** `board` holds as many items as a board can (`/meta` limits): adding and duplicating are off. */
  full?: boolean;
  /** For a board standing for several (a combine widget's), whose columns each stand for a column of every item's own
   *  board: where a cell's edits go, or null where it can't be edited in place. Unset: cells write to their own column
   *  when `canEdit`. */
  writeAs?: (row: Row, field: Field) => CellTarget | null;
  /** With `writeAs`: each item's own board, and whether those can be edited. Items' subitem tables are on their boards'
   *  subitems boards, and work as they do there (SubitemsSection). */
  own?: { board: (row: Row) => Board | undefined; canEdit: boolean };
  /** With `writeAs`: where a column's new width goes (a combine widget keeps its own). Unset there, its columns don't
   *  resize; unset elsewhere, a width is the person's own for the board's column. */
  setWidth?: (fieldId: string, width: number) => void;
  /** With `writeAs`: where a name typed in a group's add row can make an item (a combine widget's boards). `value`: the
   *  group's value, when the table groups by a column. Set, it replaces `canEdit` for the add rows; empty: no add row. */
  addTargets?: (group: Group | null, value?: { field: Field; value: unknown }) => AddTarget[];
}

/** A board a group's add row makes items on: in `group_id` (null: the server's choice), named in `primary`, with `values`. */
export interface AddTarget {
  board: Board;
  group_id: string | null;
  primary: Field;
  values?: Record<string, unknown>;
  position?: number;
}

/** A cell's edits go to `field`, as `value(v)`. */
export interface CellTarget { field: Field; value: (v: unknown) => unknown }

/** Title text on the controls a full board turns off. */
export const BOARD_FULL_HINT = "This board is full. Delete items or split the board to add more.";

export const BoardContext = createContext<BoardCtx | null>(null);

export function useBoardCtx(): BoardCtx {
  const ctx = useContext(BoardContext);
  if (!ctx) throw new Error("BoardContext missing");
  return ctx;
}

/** The context for a top-level board (the board page, home widgets); null until the board and workspace load.
 *  Keep `openRow` stable (useCallback) or the context, and every cell under it, changes each render. */
export function useBoardCtxValue(board: Board | undefined, ws: Workspace | undefined, members: User[] | undefined,
  openRow: BoardCtx["openRow"], full = false): BoardCtx | null {
  return useMemo(() => boardCtxValue(board, ws, members, openRow, full), [board, ws, members, openRow, full]);
}

/** `useBoardCtxValue` outside a hook, for widgets holding several boards' contexts at once. */
export const boardCtxValue = (board: Board | undefined, ws: Workspace | undefined, members: User[] | undefined,
  openRow: BoardCtx["openRow"], full = false): BoardCtx | null => (board && ws ? {
  board, rootBoard: board, workspaceId: ws.id, members: members ?? [], canEdit: canEditRole(ws.role), openRow, full,
} : null);

/** The item panel's state in the URL (`?row=<id>&rowtab=<tab>`, and `comment=<id>` to scroll to one comment), so the open
 *  item survives reloads and the back button. Pages that show rows from boards (board, home, notebook) open them over
 *  themselves with this. */
export function useRowParam() {
  const [params, setParams] = useSearchParams();
  const openRow = useCallback((id: string, tab?: RowTab) => setParams((p) => {
    p.set("row", id);
    p.delete("comment");
    if (tab && tab !== "details") p.set("rowtab", tab); else p.delete("rowtab");
    return p;
  }), [setParams]);
  const close = useCallback(() => setParams((p) => { p.delete("row"); p.delete("rowtab"); p.delete("comment"); return p; }), [setParams]);
  return { rowId: params.get("row"), tab: params.get("rowtab") as RowTab | null, openRow, close };
}

/** Find a field on this board, its subitems board or any connected board. */
export function findField(ctx: BoardCtx, id: string | undefined): Field | undefined {
  if (!id) return undefined;
  let byRoot = fieldIndexes.get(ctx.board);
  if (!byRoot) fieldIndexes.set(ctx.board, (byRoot = new WeakMap()));
  let index = byRoot.get(ctx.rootBoard);
  if (!index) {
    // Cells ask per render: one map per board pair, first board first (boards are replaced, never changed, on refetch).
    index = new Map();
    const pools = [ctx.board, ctx.rootBoard, ctx.board.subitems_board, ...ctx.board.linked_boards, ...ctx.rootBoard.linked_boards];
    for (const b of pools) for (const f of b?.fields ?? []) if (!index.has(f.id)) index.set(f.id, f);
    byRoot.set(ctx.rootBoard, index);
  }
  return index.get(id);
}
const fieldIndexes = new WeakMap<Board, WeakMap<Board, Map<string, Field>>>();
