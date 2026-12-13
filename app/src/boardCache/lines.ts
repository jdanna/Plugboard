/** A whole board's rows as `rows/query {}` gives them, built from what each row stores (board cache plan, Phase 1).
 *
 *  `rowsPayload` computes every column of every row again: formulas, connections, lookups and subitem math, with the
 *  links and linked rows they read. A board whose kept values are current (services/computed.ts `ready`) already holds
 *  each of those values in `row.computed`, so `wholeBoardRows` reads them from there and computes nothing:
 *  - a stored column (`isPlain`): `row.data[column]`, as `DataGraph.value` reads it;
 *  - a system column (`rowColumn`: created time, creator, ID): the row's own column;
 *  - any other column: the kept value. Such a column is kept unless it is volatile, and a board with a volatile column
 *    is not served here.
 *  The output is equal to `rowsPayload`'s for every column type (app/test/boardLines.test.ts). A board cache build
 *  stores these rows as JSON lines, and the delta answer gives changed rows in the same form. */
import { commentCounts, subitemCounts } from "../api/serializers";
import type { Ctx } from "../ctx";
import { FormulaError } from "../formula/values";
import type { Board, Field } from "../models";
import { ready } from "../services/computed";
import { DataGraph, isPlain } from "../services/graph";

/** The row columns the query reads, for system columns (`FieldType.rowColumn`). */
const ROW_ATTRS = new Set(["id", "number", "board_id", "group_id", "parent_row_id", "position", "created_at", "updated_at", "created_by", "updated_by"]);

export interface Column {
  field: Field;
  /** "data": `row.data`; "kept": `row.computed`; anything else: that row column. */
  from: string;
}

export interface StoredRow {
  id: string;
  number: number;
  board_id: string;
  group_id: string | null;
  parent_row_id: string | null;
  position: number;
  created_at: string | null;
  updated_at: string | null;
  created_by: string | null;
  updated_by: string | null;
  data: string | null;
  computed: string | null;
  [k: string]: unknown;
}

/** The board's columns and where each value comes from, or null when the board's values are not all stored or kept
 *  (a volatile column, kept values not current, or a system column this module does not read). */
export function wholeBoardPlan(g: DataGraph, board: Board): Column[] | null {
  g.loadBoards([board.id]);
  g.loadSchema([board.id]);
  const cols: Column[] = [];
  for (const f of g.boardFields(board.id)) {
    const t = g.ftype(f);
    if (!t.hasValue) continue;
    if (isPlain(t)) cols.push({ field: f, from: "data" });
    else if (t.rowColumn !== null) {
      if (!ROW_ATTRS.has(t.rowColumn)) return null;
      cols.push({ field: f, from: t.rowColumn });
    } else if (t.volatile(g)) return null;
    else cols.push({ field: f, from: "kept" });
  }
  return ready(g, board.id) ? cols : null;
}

const ROW_COLS = `r.id, r.number, r.board_id, r.group_id, r.parent_row_id, r.position, r.created_at, r.updated_at,
  r.created_by, r.updated_by, r.data, r.computed`;
const BOARD_ORDER = "ORDER BY bg.position IS NULL, bg.position, r.position, r.number";

/** The live rows of the board, in board order. With `ids`: only those rows. The query starts from the ids then
 *  (CROSS JOIN): from the board's index, SQLite would read every row of the board to test its id. */
export function selectRows(ctx: Ctx, board: Board, ids?: string[]): StoredRow[] {
  if (ids) {
    return ctx.db.raw<StoredRow>(`SELECT ${ROW_COLS}
      FROM json_each(?) j CROSS JOIN "row" r ON r.id = j.value LEFT JOIN board_group bg ON bg.id = r.group_id
      WHERE r.board_id = ? AND r.deleted_at IS NULL ${BOARD_ORDER}`, JSON.stringify(ids), board.id);
  }
  return ctx.db.raw<StoredRow>(`SELECT ${ROW_COLS}
    FROM "row" r LEFT JOIN board_group bg ON bg.id = r.group_id
    WHERE r.board_id = ? AND r.deleted_at IS NULL ${BOARD_ORDER}`, board.id);
}

/** `rowsPayload`'s row for each stored row: `DataGraph.rowDict` plus the subitem and comment counts. */
export function rowsOf(ctx: Ctx, g: DataGraph, board: Board, cols: Column[], stored: StoredRow[]): Record<string, unknown>[] {
  const ids = stored.map((r) => r.id);
  const subitems = subitemCounts(ctx, board, ids), comments = commentCounts(ctx, ids, board.id);
  const prim = g.primaryField(board.id);
  const primType = prim ? g.ftype(prim) : null;
  const primCol = prim ? cols.find((c) => c.field.id === prim.id) ?? null : null;
  return stored.map((r) => {
    const data = (r.data ? JSON.parse(r.data) : {}) as Record<string, unknown>;
    const kept = (r.computed ? JSON.parse(r.computed) : {}) as Record<string, unknown>;
    const values: Record<string, unknown> = {};
    for (const c of cols) {
      const fid = c.field.id;
      values[fid] = (c.from === "data" ? data[fid] : c.from === "kept" ? kept[fid] : r[c.from]) ?? null;
    }
    let title: string;
    if (!prim) title = `#${r.number}`;
    else {
      let text: string;
      try {
        // `DataGraph.text` of a column that has no value (a button) is the text of null.
        text = primType!.text(primCol ? values[prim.id] : null, g);
      } catch (e) {
        if (!(e instanceof FormulaError)) throw e;
        text = "#ERROR";
      }
      title = text || "Untitled";
    }
    return {
      id: r.id,
      number: r.number,
      board_id: r.board_id,
      group_id: r.group_id ?? null,
      parent_row_id: r.parent_row_id ?? null,
      position: r.position,
      title,
      created_at: r.created_at ?? null,
      updated_at: r.updated_at ?? null,
      created_by: r.created_by ?? null,
      updated_by: r.updated_by ?? null,
      values,
      subitem_count: subitems[r.id] ?? 0,
      comment_count: comments[r.id] ?? 0,
    };
  });
}

/** The board's columns as a text: a copy built for other columns must not be used (a column added, removed, moved to
 *  or from the primary place, or changed in where its value comes from). */
export function shapeOf(g: DataGraph, board: Board, cols: Column[]): string {
  return JSON.stringify([g.primaryField(board.id)?.id ?? null, cols.map((c) => [c.field.id, c.field.type, c.from])]);
}

export interface WholeBoard {
  /** Every live row, in board order, as `rows/query {}` gives it. */
  rows: Record<string, unknown>[];
  /** The number of live rows. */
  total: number;
}

/** Every live row of `board` from stored and kept values, or null when the board needs `rowsPayload` (see the module
 *  comment). With `only`: each row's `values` holds only those columns and the primary column (a row query with
 *  `fields`). */
export function wholeBoardRows(ctx: Ctx, board: Board, only?: Set<string>): WholeBoard | null {
  const g = new DataGraph(ctx);
  let cols = wholeBoardPlan(g, board);
  if (!cols) return null;
  if (only) {
    const prim = g.primaryField(board.id)?.id;
    cols = cols.filter((c) => only.has(c.field.id) || c.field.id === prim);
  }
  const rows = rowsOf(ctx, g, board, cols, selectRows(ctx, board));
  return { rows, total: rows.length };
}

/** The live rows of `board` among `rowIds` (the rows a delta answer gives again), in board order, or null as
 *  `wholeBoardRows`. Ids of rows that are gone or on another board are left out. */
export function someBoardRows(ctx: Ctx, board: Board, rowIds: string[]): Record<string, unknown>[] | null {
  const g = new DataGraph(ctx);
  const cols = wholeBoardPlan(g, board);
  if (!cols) return null;
  if (!rowIds.length) return [];
  return rowsOf(ctx, g, board, cols, selectRows(ctx, board, rowIds));
}

export interface BoardLines {
  /** One JSON text per live row, in board order. Each starts with `{"id":"<row id>"`. */
  lines: string[];
  /** The number of live rows. */
  total: number;
}

/** Every live row of `board` as JSON texts, or null as `wholeBoardRows`. */
export function boardLines(ctx: Ctx, board: Board): BoardLines | null {
  const whole = wholeBoardRows(ctx, board);
  if (!whole) return null;
  return { lines: whole.rows.map((r) => JSON.stringify(r)), total: whole.total };
}
