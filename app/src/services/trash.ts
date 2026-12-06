/** The trash (services/trash.py): everything a member could restore (whoever deleted it), newest first, a page at a time.
 *
 *  Pages they can see; rows on live boards they can see, gated like any row list. Rows on a trashed board aren't listed:
 *  restoring the board brings them back (`requireRow` refuses them until then). Subitems trashed with their parent aren't
 *  either: they share its `deleted_at` and come back with it. */
import type { Ctx } from "../ctx";
import { ids } from "../db/sql";
import { type Board, ROW_COLUMNS, type Row, type User, type WorkspaceMember } from "../models";
import { Visibility, rowGate } from "./access";
import type { Actor } from "./actor";
import { Invalid } from "./errors";
import { DataGraph } from "./graph";
import { retention } from "./instance";
import { titleMatcher } from "./search";

export const MAX_LIMIT = 100;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function encodeCursor(deletedAt: string, id: string): string {
  return btoa(`${deletedAt}|${id}`).replaceAll("+", "-").replaceAll("/", "_");
}

export function decodeCursor(cursor: string): [string, string] {
  try {
    const parts = atob(cursor.replaceAll("-", "+").replaceAll("_", "/")).split("|");
    if (parts.length !== 2 || Number.isNaN(Date.parse(parts[0])) || !UUID.test(parts[1])) throw new Error("bad");
    return [parts[0], parts[1].toLowerCase()];
  } catch {
    throw new Invalid("Bad cursor");
  }
}

type Found = { kind: string; id: string; deleted_at: string };

export function trashPage(ctx: Ctx, workspaceId: string, m: WorkspaceMember | null, actor: Actor,
  opts: { q?: string; cursor?: string | null; limit?: number } = {}): Record<string, unknown> {
  const limit = Math.max(1, Math.min(opts.limit ?? 50, MAX_LIMIT));
  const after = opts.cursor ? decodeCursor(opts.cursor) : null;
  const q = (opts.q ?? "").trim();
  const vis = Visibility.load(ctx, workspaceId, m);
  const boards = new Map<string, Board>([...vis.boards.values()].filter((b) => vis.seesBoard(b)).map((b) => [b.id, b]));
  const pageIds: Record<string, string[]> = {
    board: [...boards.values()].filter((b) => b.kind === "board" && b.deleted_at !== null).map((b) => b.id),
    notebook: [...vis.notebooks.values()].filter((n) => n.deleted_at !== null && vis.seesNotebook(n)).map((n) => n.id),
    pane: [...vis.panes.values()].filter((p) => p.deleted_at !== null && vis.seesPane(p)).map((p) => p.id),
  };
  const liveBoards = [...boards.values()].filter((b) => b.deleted_at === null).map((b) => b.id);

  /** One kind's next `limit + 1` entries (each branch sorted and limited on its own, so each can use its index). A name
   *  LIKE can't match (letters outside ASCII) is checked here instead, reading on until the branch has enough. */
  const branch = (kind: string, table: string, column: string, where: string, params: unknown[]): Found[] => {
    const match = q ? titleMatcher(q) : null;
    const conds = [where, "t.deleted_at IS NOT NULL"];
    const args = [...params];
    if (match?.sql) {
      conds.push(match.sql.replace("title", `t.${column}`));
      args.push(...match.params);
    }
    if (after) {
      conds.push("(t.deleted_at < ? OR (t.deleted_at = ? AND t.id < ?))");
      args.push(after[0], after[0], after[1]);
    }
    const sql = `SELECT t.id AS id, t.deleted_at AS deleted_at, t.${column} AS name FROM "${table}" t WHERE ${conds.join(" AND ")}
                 ORDER BY t.deleted_at DESC, t.id DESC LIMIT ? OFFSET ?`;
    if (!match || match.sql) {
      return ctx.db.raw<{ id: string; deleted_at: string }>(sql, ...(args as never[]), limit + 1, 0).map((r) => ({ kind, id: r.id, deleted_at: r.deleted_at }));
    }
    const out: Found[] = [];
    const size = (limit + 1) * 4;
    for (let offset = 0; out.length <= limit; offset += size) {
      const rows = ctx.db.raw<{ id: string; deleted_at: string; name: string | null }>(sql, ...(args as never[]), size, offset);
      for (const r of rows) if (match.test(r.name)) out.push({ kind, id: r.id, deleted_at: r.deleted_at });
      if (rows.length < size) break;
    }
    return out.slice(0, limit + 1);
  };

  let found: Found[] = [];
  for (const [kind, table] of [["board", "board"], ["notebook", "notebook"], ["pane", "pane"]] as const) {
    if (pageIds[kind].length) found.push(...branch(kind, table, "name", "t.id IN (SELECT value FROM json_each(?))", [ids(pageIds[kind])]));
  }
  if (liveBoards.length) {
    found.push(...branch("row", "row", "title",
      `t.board_id IN (SELECT value FROM json_each(?)) AND (t.parent_row_id IS NULL
         OR NOT EXISTS (SELECT 1 FROM "row" p WHERE p.id = t.parent_row_id AND p.deleted_at IS NOT NULL))`, [ids(liveBoards)]));
  }
  found.sort((a, b) => (a.deleted_at === b.deleted_at ? (a.id < b.id ? 1 : a.id > b.id ? -1 : 0) : a.deleted_at < b.deleted_at ? 1 : -1));
  const more = found.length > limit;
  found = found.slice(0, limit);
  const next = more ? encodeCursor(found[found.length - 1].deleted_at, found[found.length - 1].id) : null;

  const byKind: Record<string, string[]> = { board: [], notebook: [], pane: [], row: [] };
  for (const f of found) byKind[f.kind].push(f.id);
  const rows = new Map<string, Row>(byKind.row.length
    ? ctx.db.all<Row>("row", `SELECT ${ROW_COLUMNS} FROM "row" WHERE id IN (SELECT value FROM json_each(?))`, ids(byKind.row)).map((r) => [r.id, r])
    : []);
  // View-restricted members: only rows a granted view shows (a short page then; `next` still moves on).
  const byBoard = new Map<string, Row[]>();
  for (const r of rows.values()) byBoard.set(r.board_id, [...(byBoard.get(r.board_id) ?? []), r]);
  for (const [bid, rs] of byBoard) {
    const gate = rowGate(ctx, boards.get(bid)!, actor);
    if (!gate) continue;
    const ok = gate.allows(ctx, rs, { includeDeleted: true });
    for (const r of rs) if (!ok.has(r.id)) rows.delete(r.id);
  }
  const parentIds = [...new Set([...rows.values()].map((r) => r.parent_row_id).filter((x): x is string => Boolean(x)))];
  const parents = new Map<string, Row>(parentIds.length
    ? ctx.db.all<Row>("row", `SELECT ${ROW_COLUMNS} FROM "row" WHERE id IN (SELECT value FROM json_each(?))`, ids(parentIds)).map((r) => [r.id, r])
    : []);
  const titles = rowTitles(ctx, [...rows.values(), ...parents.values()]);
  const pages = new Map<string, { id: string; name: string; deleted_by: string | null }>(
    [...boards.values()].filter((b) => byKind.board.includes(b.id)).map((b) => [b.id, b]));
  for (const kind of ["notebook", "pane"]) {
    if (!byKind[kind].length) continue;
    for (const p of ctx.db.raw<{ id: string; name: string; deleted_by: string | null }>(
      `SELECT id, name, deleted_by FROM ${kind} WHERE id IN (SELECT value FROM json_each(?))`, ids(byKind[kind]))) pages.set(p.id, p);
  }
  const deleters = new Set([...[...rows.values()].map((r) => r.deleted_by), ...[...pages.values()].map((p) => p.deleted_by)].filter((x): x is string => Boolean(x)));
  const users = new Map(deleters.size
    ? ctx.db.whereIn<User>("user", "id", deleters).map((u) => [u.id, { id: u.id, name: u.name, email: u.email, image: u.image }])
    : []);

  const items: Record<string, unknown>[] = [];
  for (const f of found) {
    const item: Record<string, unknown> = { kind: f.kind, id: f.id, deleted_at: f.deleted_at, board: null, parent: null };
    if (f.kind === "row") {
      const r = rows.get(f.id);
      if (!r) continue;
      const board = boards.get(r.board_id)!;
      const root = board.parent_board_id ? boards.get(board.parent_board_id) ?? board : board;
      const p = r.parent_row_id ? parents.get(r.parent_row_id) : undefined;
      Object.assign(item, {
        name: titles.get(r.id), deleted_by: users.get(r.deleted_by ?? "") ?? null, board: { id: root.id, name: root.name },
        parent: p ? { id: p.id, title: titles.get(p.id) } : null,
      });
    } else {
      const page = pages.get(f.id)!;
      Object.assign(item, { name: page.name, deleted_by: users.get(page.deleted_by ?? "") ?? null });
    }
    items.push(item);
  }
  return { items, next, purge_days: retention(ctx).trash.days ?? null };
}

/** Rows' titles; formula titles aren't stored (`row.title` NULL), so those are computed. */
function rowTitles(ctx: Ctx, rows: Row[]): Map<string, string> {
  const out = new Map<string, string>(rows.filter((r) => r.title).map((r) => [r.id, r.title!]));
  const untitled = rows.filter((r) => !r.title);
  if (untitled.length) {
    const g = new DataGraph(ctx);
    const boardIds = new Set(untitled.map((r) => r.board_id));
    g.loadBoards(boardIds);
    g.load(untitled, [...boardIds].map((b) => g.primaryField(b)?.id).filter((x): x is string => Boolean(x)));
    for (const r of untitled) out.set(r.id, g.title(r));
  }
  return out;
}
