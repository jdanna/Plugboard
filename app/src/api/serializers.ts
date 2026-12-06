/** Response shapes shared by several route modules (api/serializers.py). Board detail, counts and members are added by the
 *  modules that port them. */
import type { Ctx } from "../ctx";
import { ids } from "../db/sql";
import { fieldType, registeredTypes } from "../fields/base";
import type { Board, Field, Group, User, View, Workspace, WorkspaceMember } from "../models";
import { canSeeBoard } from "../services/access";
import type { Actor } from "../services/actor";
import { subitemsBoardOf } from "../services/boards";
import { boardFields, serializeField } from "../services/fields";
import { presetsByBoard } from "../services/presets";
import * as widths from "../services/widths";

export function userDict(u: Pick<User, "id" | "name" | "email" | "image">, role?: string | null): Record<string, unknown> {
  const d: Record<string, unknown> = { id: u.id, name: u.name, email: u.email, image: u.image };
  if (role) d.role = role;
  return d;
}

export function workspaceOut(ws: Workspace): Record<string, unknown> {
  return { id: ws.id, name: ws.name, image: ws.image, link_previews: Boolean(ws.link_previews) };
}

// ── boards (added by agent "core-pages") ──

export function boardSummary(b: Board): Record<string, any> {
  return {
    id: b.id, workspace_id: b.workspace_id, name: b.name, description: b.description,
    color: b.color, icon: b.icon, kind: b.kind, position: b.position,
    folder_id: b.folder_id ?? null,
    default_view_id: b.default_view_id ?? null,
    parent_board_id: b.parent_board_id ?? null,
    summary: b.summary || {},
    visibility: b.visibility,
    created_by: b.created_by,
    created_at: b.created_at ?? null,
    updated_at: b.updated_at ?? null,
  };
}

export function groupDict(g: Group): Record<string, unknown> {
  return { id: g.id, name: g.name, color: g.color, position: g.position };
}

export function viewDict(v: View): Record<string, unknown> {
  return { id: v.id, name: v.name, type: v.type, config: v.config, position: v.position };
}

/** `visibleViews` limits the views listed (a view-restricted member); null lists them all.
 *  `viewer` drops connected boards that member can't see (their columns would leak otherwise).
 *  `act`: whose column widths the board's and its subitems board's columns show (services/widths.ts); null, the defaults. */
export function boardDetail(ctx: Ctx, board: Board, visibleViews: Set<string> | null = null,
  viewer: WorkspaceMember | null | undefined = null, act: Actor | null = null): Record<string, any> {
  const fields = boardFields(ctx, board.id);
  const groups = ctx.db.all<Group>("board_group", "SELECT * FROM board_group WHERE board_id = ? ORDER BY position", board.id);
  let views = ctx.db.all<View>("board_view", "SELECT * FROM board_view WHERE board_id = ? ORDER BY position", board.id);
  if (visibleViews !== null) views = views.filter((v) => visibleViews.has(v.id));
  const sub = subitemsBoardOf(ctx, board.id);

  // Boards reachable through connections, so clients can render references and pick columns; then the boards further
  // away whose columns those references show (a reference to a reference: `FieldType.shownBoards`), a hop at a time.
  const types = registeredTypes();
  const known = new Map<string, Field>(fields.map((f) => [f.id, f]));
  let want = new Set<string>();
  for (const f of fields) for (const b of types.get(f.type)?.linkedBoardIds(f.config) ?? []) want.add(b);
  const tried = new Set<string>([board.id]);
  const shown: Board[] = [];
  const linkedFields = new Map<string, Field[]>();
  for (let hop = 0; hop < 4; hop++) {
    const fresh = [...want].filter((b) => !tried.has(b));
    if (!fresh.length) break;
    for (const b of fresh) tried.add(b);
    const found = ctx.db.all<Board>("board", "SELECT * FROM board WHERE id IN (SELECT value FROM json_each(?)) AND deleted_at IS NULL", ids(fresh))
      .filter((lb) => !viewer || canSeeBoard(ctx, lb, viewer));
    if (!found.length) break;
    shown.push(...found);
    for (const lb of found) linkedFields.set(lb.id, []);
    for (const f of boardFields(ctx, ...found.map((lb) => lb.id))) {
      linkedFields.get(f.board_id)!.push(f);
      known.set(f.id, f);
    }
    want = new Set<string>();
    for (const f of known.values()) {
      if (!types.has(f.type)) continue;
      for (const b of fieldType(f).shownBoards((i) => known.get(String(i)))) want.add(b);
    }
  }
  const linked = shown.map((lb) => {
    const lf = linkedFields.get(lb.id)!;
    return { ...boardSummary(lb), fields: lf.map((f) => serializeField(f, lf)) };
  });

  const automations = Number(ctx.db.value("SELECT count(*) FROM automation WHERE board_id = ?", board.id) ?? 0);
  const out: Record<string, any> = {
    ...boardSummary(board),
    fields: fields.map((f) => serializeField(f, fields)),
    groups: groups.map(groupDict),
    views: views.map(viewDict),
    // True when the member only has some views: they can't create, edit or delete views.
    views_locked: visibleViews !== null,
    subitems_board: null,
    linked_boards: linked,
    automation_count: automations,
  };
  if (visibleViews !== null && !views.some((v) => v.id === out.default_view_id)) out.default_view_id = views.length ? views[0].id : null;
  const presets = presetsByBoard(ctx, [board.id, ...(sub ? [sub.id] : [])]);
  out.presets = presets.get(board.id) ?? [];
  if (sub) {
    const sf = boardFields(ctx, sub.id);
    out.subitems_board = { ...boardSummary(sub), fields: sf.map((f) => serializeField(f, sf)), presets: presets.get(sub.id) ?? [] };
  }
  widths.apply(ctx, act, out.fields, sub ? out.subitems_board.fields : []);
  return out;
}

/** Past this many rows, counts are taken for the whole board and kept for the rows asked about (one statement either
 *  way; the list of ids goes in as one JSON parameter). */
export const COUNT_BY_BOARD = 500;

export function subitemCounts(ctx: Ctx, board: Board, rowIds: string[]): Record<string, number> {
  const sub = rowIds.length ? subitemsBoardOf(ctx, board.id) : null;
  if (!sub) return {};
  const many = rowIds.length > COUNT_BY_BOARD;
  const found = ctx.db.raw<{ id: string; n: number }>(
    `SELECT parent_row_id AS id, count(*) AS n FROM "row" WHERE board_id = ? AND deleted_at IS NULL
     ${many ? "" : "AND parent_row_id IN (SELECT value FROM json_each(?))"} GROUP BY parent_row_id`,
    ...(many ? [sub.id] : [sub.id, ids(rowIds)]));
  return kept(found, rowIds, many);
}

/** `boardId`: the board all of `rowIds` are on, which lets a long list be counted by board. */
export function commentCounts(ctx: Ctx, rowIds: string[], boardId: string | null = null): Record<string, number> {
  if (!rowIds.length) return {};
  const many = boardId !== null && rowIds.length > COUNT_BY_BOARD;
  const found = many
    ? ctx.db.raw<{ id: string; n: number }>(
      `SELECT c.row_id AS id, count(*) AS n FROM row_comment c JOIN "row" r ON r.id = c.row_id
       WHERE c.deleted_at IS NULL AND r.board_id = ? GROUP BY c.row_id`, boardId)
    : ctx.db.raw<{ id: string; n: number }>(
      "SELECT row_id AS id, count(*) AS n FROM row_comment WHERE deleted_at IS NULL AND row_id IN (SELECT value FROM json_each(?)) GROUP BY row_id",
      ids(rowIds));
  return kept(found, rowIds, many);
}

function kept(counts: { id: string | null; n: number }[], rowIds: string[], many: boolean): Record<string, number> {
  const wanted = many ? new Set(rowIds) : null;
  const out: Record<string, number> = {};
  for (const c of counts) if (c.id !== null && (!wanted || wanted.has(c.id))) out[c.id] = Number(c.n);
  return out;
}

export function members(ctx: Ctx, workspaceId: string): Record<string, unknown>[] {
  const found = ctx.db.raw<{ id: string; name: string; email: string; image: string | null; role: string; restricted: number; off: string | null }>(
    `SELECT u.id, u.name, u.email, u.image, m.role, m.restricted, us.deactivated_at AS off
     FROM "user" u JOIN workspace_member m ON m.user_id = u.id LEFT JOIN user_setting us ON us.user_id = u.id
     WHERE m.workspace_id = ? ORDER BY u.name`, workspaceId);
  // `isRestricted`: admins never are.
  return found.map((r) => ({ ...userDict(r, r.role), restricted: r.role !== "admin" && r.restricted === 1, deactivated: r.off !== null }));
}
