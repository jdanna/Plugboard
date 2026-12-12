/** Finding rows by title: connection pickers and the workspace search (services/search.py). Stored titles (`row.title`)
 *  are matched in SQL; computed ones (formula titles, not stored) are computed for the board's rows (at most 5,000) and
 *  checked one by one. View-restricted members' gates apply before the limit, so they get as many matches as anyone.
 *
 *  Differences from the original: a gate has no SQL form here (port rule: filters run in JS), and SQLite's LIKE folds case
 *  for ASCII only, so a query with other letters is matched in JS (`titleMatcher`). */
import type { Ctx } from "../ctx";
import { ids } from "../db/sql";
import { type Board, ROW_COLUMNS, type Row } from "../models";
import { type RowGate, rowGate } from "./access";
import type { Actor } from "./actor";
import type { DataGraph } from "./graph";
import { containsSql } from "./validation";

/** Pages of SQL matches read while gates turn them down, at most. */
export const PAGES = 10;

/** How to find titles containing `q` in any case: a SQL condition when LIKE can do it (ASCII), and always a JS check. */
export function titleMatcher(q: string): { sql: string | null; params: string[]; test: (title: string | null | undefined) => boolean } {
  const needle = q.toLowerCase();
  const test = (title: string | null | undefined) => typeof title === "string" && title.toLowerCase().includes(needle);
  // eslint-disable-next-line no-control-regex
  if (/^[\x00-\x7f]*$/.test(q)) {
    const [sql, param] = containsSql("title", q);
    return { sql, params: [param], test };
  }
  return { sql: null, params: [], test };
}

/** Up to `limit` live rows of `board` the gate lets through whose title contains `q` (any case; all rows for an empty
 *  `q`), in `order` (a SQL ORDER BY term; board order when not given), with their titles loaded on `g`. */
export function titledRows(ctx: Ctx, g: DataGraph, board: Board, q: string, gate: RowGate | null, limit: number,
  opts: { order?: string } = {}): Row[] {
  const prim = g.primaryField(board.id);
  const stored = !prim || !g.ftype(prim).computed;
  const byTitle = Boolean(q) && !stored;
  const match = q && stored ? titleMatcher(q) : null;
  const where = `board_id = ? AND deleted_at IS NULL${match?.sql ? ` AND ${match.sql}` : ""}`;
  const params = [board.id, ...(match?.sql ? match.params : [])];
  const order = `${opts.order ? `${opts.order}, ` : ""}position, number`;
  // Rows JS turns down (the gate, titles) are read in larger pages, until enough are found.
  const sifted = gate !== null || byTitle || (match !== null && match.sql === null);
  const size = sifted ? limit * 4 : limit;
  const out: Row[] = [];
  const needle = q.toLowerCase();
  for (let page = 0; page < (sifted ? PAGES : 1); page++) {
    let rows = ctx.db.all<Row>("row", `SELECT ${ROW_COLUMNS} FROM "row" WHERE ${where} ORDER BY ${order} LIMIT ? OFFSET ?`, ...params, size, page * size);
    const fetched = rows.length;
    if (match && match.sql === null) rows = rows.filter((r) => match.test(r.title));
    if (gate) rows = gate.filter(ctx, rows);
    g.load(rows, prim ? [prim.id] : []);
    if (byTitle) rows = rows.filter((r) => g.title(r).toLowerCase().includes(needle));
    out.push(...rows.slice(0, limit - out.length));
    if (out.length >= limit || fetched < size) break;
  }
  return out;
}

/** Rows of these boards (visible to `actor`) whose title contains `q`, at most `limit`: stored titles in one query
 *  across boards, then boards with computed titles one by one. */
export function searchTitles(ctx: Ctx, g: DataGraph, boards: Map<string, Board>, q: string, actor: Actor, limit: number): Row[] {
  if (!q) return [];
  const stored = [...boards.keys()].filter((b) => {
    const p = g.primaryField(b);
    return !p || !g.ftype(p).computed;
  });
  const storedSet = new Set(stored);
  const gates = new Map<string, RowGate | null>();
  const out: Row[] = [];
  const match = titleMatcher(q);
  const size = match.sql ? limit : limit * 4;
  for (let page = 0; page < (stored.length ? PAGES : 0); page++) {
    let found = ctx.db.all<Row>("row",
      `SELECT ${ROW_COLUMNS} FROM "row" WHERE deleted_at IS NULL AND board_id IN (SELECT value FROM json_each(?))
         AND ${match.sql ?? "title IS NOT NULL"} ORDER BY number LIMIT ? OFFSET ?`,
      ids(stored), ...match.params, size, page * size);
    const fetched = found.length;
    if (!match.sql) found = found.filter((r) => match.test(r.title));
    for (const bid of new Set(found.map((r) => r.board_id))) {
      if (!gates.has(bid)) gates.set(bid, rowGate(ctx, boards.get(bid)!, actor));
      const gate = gates.get(bid);
      if (gate) {
        const ok = gate.allows(ctx, found.filter((r) => r.board_id === bid));
        found = found.filter((r) => r.board_id !== bid || ok.has(r.id));
      }
    }
    out.push(...found.slice(0, limit - out.length));
    if (out.length >= limit || fetched < size) break;
  }
  for (const [bid, board] of boards) {
    if (out.length >= limit) break;
    if (storedSet.has(bid)) continue;
    g.loadBoards([bid]);
    out.push(...titledRows(ctx, g, board, q, rowGate(ctx, board, actor), limit - out.length));
  }
  return out;
}
