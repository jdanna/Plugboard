/** Boards, groups and views (services/boards.py). */
import { checkFeature } from "./entitlements";
import type { Ctx } from "../ctx";
import { ids, nowIso, uuid } from "../db/sql";
import { FieldType, type ConfigContext, fieldType, typeClass, typesWith } from "../fields";
import type { Board, BoardPreset, Field, Folder, Group, Row, View } from "../models";
import { ROW_COLUMNS, SHARED, isPrivate } from "../models";
import { type Actor, trusted } from "./actor";
import { boardScope, forgetBoard, getBoard, joinFolder, pageFolder, scopeOf, setPageVisibility } from "./access";
import { FIRST_GROUP, FIRST_VIEW, PRIMARY_COLUMN, SUBITEM_COLUMNS, templateColumns } from "./boardDefaults";
import { Forbidden, Invalid, NotFound } from "./errors";
import {
  BOARD_CREATED, BOARD_DELETED, BOARD_RESTORED, BOARD_UPDATED, GROUP_CREATED, GROUP_DELETED, GROUP_UPDATED, ROW_REORDERED,
  VIEW_UPDATED, publishBoardEvent,
} from "./events";
import { FieldService, boardFields } from "./fields";
import { nextNavPosition, nextPosition } from "./positions";
import { isUuid } from "./refs";
import { RowService } from "./rows";
import * as audit from "./audit";
import { wakeBoards } from "../integrations/wake";

/** View layouts the web client can render. */
export const VIEW_TYPES = ["table", "kanban", "calendar", "gantt", "files"];

/** Validate summary-row settings sent by clients. */
function cleanSummary(value: unknown): Record<string, unknown> | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "object" || Array.isArray(value)) throw new Invalid("summary must be an object");
  const v = value as Record<string, any>;
  const fields = v.fields ?? {};
  if (typeof fields !== "object" || Array.isArray(fields) || Object.keys(fields).length > 500) {
    throw new Invalid("summary.fields must map column ids to operations");
  }
  const ops = FieldType.allSummaryOps();
  for (const [fid, op] of Object.entries(fields)) {
    if (!ops.has(op as string)) throw new Invalid(`Unknown summary operation '${op}'`);
    if (!isUuid(fid)) throw new Invalid("summary.fields keys must be column ids");
  }
  return { hidden: Boolean(v.hidden), fields: { ...fields } };
}

/** The subitems boards of these boards (at most one each); trashed ones only when asked for. */
export function subitemsBoardsOf(ctx: Ctx, boardIds: Iterable<string>, includeDeleted = false): Board[] {
  return ctx.db.all<Board>("board",
    `SELECT * FROM board WHERE parent_board_id IN (SELECT value FROM json_each(?))${includeDeleted ? "" : " AND deleted_at IS NULL"}`, ids(boardIds));
}

export function subitemsBoardOf(ctx: Ctx, boardId: string, includeDeleted = false): Board | null {
  return subitemsBoardsOf(ctx, [boardId], includeDeleted)[0] ?? null;
}

/** A subitems board's name, within the 200 characters a name holds. */
export function subitemsName(name: string): string {
  return `${name.slice(0, 189)} · Subitems`;
}

/** Copy a JSON value with every old id replaced by its copy's id. */
export function remapIds<T>(value: T, idMap: Map<string, string>): T {
  let text = JSON.stringify(value ?? null);
  for (const [o, n] of idMap) text = text.replaceAll(o, n);
  return JSON.parse(text);
}

/** Connected boards must share visibility, or links would show private rows to others. `boardIds` are top-level boards
 *  about to have `scope`; their subitem boards come along. */
export function checkScopeLinks(ctx: Ctx, boardIds: Set<string>, scope: string | null): void {
  const subs = subitemsBoardsOf(ctx, boardIds, true);
  const moving = new Set([...boardIds, ...subs.map((b) => b.id)]);
  const conns = ctx.db.all<Field>("field",
    `SELECT * FROM field WHERE type IN (SELECT value FROM json_each(?)) AND (board_id IN (SELECT value FROM json_each(?))
       OR json_extract(config, '$.target_board_id') IN (SELECT value FROM json_each(?)))`, ids(typesWith("linksBoards")), ids(moving), ids(moving));
  const others = new Set<string>();
  for (const f of conns) for (const bid of [f.board_id, ...fieldType(f).linkedBoardIds()]) if (!moving.has(bid)) others.add(bid);
  if (!others.size) return;
  const found = ctx.db.all<Board>("board", "SELECT * FROM board WHERE id IN (SELECT value FROM json_each(?)) AND deleted_at IS NULL", ids(others));
  const parentIds = found.filter((b) => b.kind === "subitems" && b.parent_board_id).map((b) => b.parent_board_id!);
  const parents = new Map(ctx.db.all<Board>("board", "SELECT * FROM board WHERE id IN (SELECT value FROM json_each(?))", ids(parentIds)).map((b) => [b.id, b]));
  for (const other of found) {
    const top = other.kind === "subitems" ? parents.get(other.parent_board_id!) ?? other : other;
    const folder = top.folder_id ? ctx.db.get<Folder>("board_folder", top.folder_id) : null;
    if (scopeOf(top, folder) !== scope) {
      const name = top !== other ? `${top.name} · Subitems` : other.name;
      throw new Invalid(`This is connected to “${name}”, which is visible to different people. `
        + "Connected boards must share visibility; remove the connection first.");
    }
  }
}

/** A layout without a deleted view: board widgets showing it fall back to the board's default. */
export function forgetView(widgets: Record<string, any>[], viewId: string): Record<string, any>[] {
  return widgets.map((w) => (w.type === "board_view" && w.view_id === viewId ? { ...w, view_id: null } : w));
}

/** Delete the public links to these pages and views. */
export function forgetPublicLinks(ctx: Ctx, opts: { boards?: string[]; views?: string[]; panes?: string[]; notebooks?: string[] }): void {
  for (const [col, list] of [["board_id", opts.boards], ["view_id", opts.views], ["pane_id", opts.panes], ["notebook_id", opts.notebooks]] as const) {
    const keep = (list ?? []).filter(Boolean);
    if (keep.length) ctx.db.run(`DELETE FROM public_link WHERE ${col} IN (SELECT value FROM json_each(?))`, ids(keep));
  }
}

export interface BoardCreate {
  description?: string | null;
  color?: string | null;
  icon?: string | null;
  template?: string;
  visibility?: string;
  folderId?: string | null;
}

export class BoardService {
  constructor(readonly ctx: Ctx, readonly actor: Actor) {}

  private get db() {
    return this.ctx.db;
  }

  private newVisibility(visibility: string): string {
    if (isPrivate(visibility) && !this.actor.user_id) throw new Invalid("Private boards need a signed-in owner");
    return visibility;
  }

  private saveBoard(board: Board): void {
    const { id, ...rest } = board;
    this.db.update("board", { ...rest, updated_at: nowIso() }, "id = ?", id);
    forgetBoard(this.ctx, id);
  }

  create(workspaceId: string, name: string, opts: BoardCreate = {}): Board {
    name = (name || "").trim();
    if (!name) throw new Invalid("Board name is required");
    const now = nowIso();
    const board: Board = {
      id: uuid(), workspace_id: workspaceId, name, description: opts.description ?? null, color: opts.color || "teal",
      icon: opts.icon ?? null, kind: "board", parent_board_id: null, position: nextNavPosition(this.ctx, workspaceId),
      folder_id: null, created_by: this.actor.user_id, deleted_at: null, deleted_by: null, default_view_id: null, summary: null,
      visibility: this.newVisibility(opts.visibility ?? SHARED), own_visibility: false, computed_version: 0, created_at: now, updated_at: now,
    };
    if (opts.folderId) {
      board.folder_id = opts.folderId;
      board.visibility = pageFolder(this.ctx, workspaceId, opts.folderId, this.actor).visibility;
    }
    this.db.insert("board", board);
    const fs = new FieldService(this.ctx, this.actor);
    fs.create(board, PRIMARY_COLUMN.name, PRIMARY_COLUMN.type, {}, { isPrimary: true, emit: false });
    for (const spec of templateColumns(opts.template ?? "project")) fs.create(board, spec.name, spec.type, spec.config ?? {}, { emit: false });
    this.db.insert("board_group", { id: uuid(), board_id: board.id, name: FIRST_GROUP.name, color: FIRST_GROUP.color, position: 1, created_at: now, updated_at: now });
    this.db.insert("board_view", { id: uuid(), board_id: board.id, name: FIRST_VIEW.name, type: FIRST_VIEW.type, config: {}, position: 1,
      created_by: this.actor.user_id, created_at: now, updated_at: now });
    publishBoardEvent(this.ctx, board, BOARD_CREATED, this.actor, { visibility: true });
    return board;
  }

  /** New board with the same structure as `source` (columns, groups, views, subitem columns, automations) and no rows. */
  copyLayout(source: Board, name: string, opts: { color?: string | null; description?: string | null; visibility?: string } = {}): Board {
    name = (name || "").trim();
    if (!name) throw new Invalid("Board name is required");
    const now = nowIso();
    const board: Board = {
      ...source, id: uuid(), name, description: opts.description ?? source.description, color: opts.color || source.color,
      kind: "board", parent_board_id: null, position: nextNavPosition(this.ctx, source.workspace_id), created_by: this.actor.user_id,
      visibility: this.newVisibility(opts.visibility ?? SHARED), own_visibility: false, deleted_at: null, deleted_by: null,
      default_view_id: null, summary: null, computed_version: 0, created_at: now, updated_at: now,
    };
    if (source.folder_id) {
      const folder = this.db.get<Folder>("board_folder", source.folder_id);
      if (folder) board.visibility = folder.visibility;
    }
    this.db.insert("board", board);
    const idMap = new Map([[source.id, board.id]]);
    this.copyStructure(source, board, idMap);
    board.summary = remapIds(source.summary, idMap);
    const srcSub = subitemsBoardOf(this.ctx, source.id);
    if (srcSub) {
      const sub: Board = {
        ...board, id: uuid(), name: subitemsName(board.name), kind: "subitems", parent_board_id: board.id, folder_id: null,
        description: null, icon: null, position: 0, default_view_id: null, summary: null, visibility: SHARED,
      };
      this.db.insert("board", sub);
      idMap.set(srcSub.id, sub.id);
      this.copyStructure(srcSub, sub, idMap);
      sub.summary = remapIds(srcSub.summary, idMap);
      this.saveBoard(sub);
    }
    this.saveBoard(board);
    this.copyPresets([source.id, ...(srcSub ? [srcSub.id] : [])], idMap);
    checkScopeLinks(this.ctx, new Set([board.id]), boardScope(this.ctx, board));
    publishBoardEvent(this.ctx, board, BOARD_CREATED, this.actor, { visibility: true, copied_from: source.id });
    return board;
  }

  private copyStructure(source: Board, target: Board, idMap: Map<string, string>): void {
    const fields = boardFields(this.ctx, source.id);
    const groups = this.db.all<Group>("board_group", "SELECT * FROM board_group WHERE board_id = ? ORDER BY position", source.id);
    const views = this.db.all<View>("board_view", "SELECT * FROM board_view WHERE board_id = ? ORDER BY position", source.id);
    const autos = this.db.all<Record<string, any>>("automation", "SELECT * FROM automation WHERE board_id = ?", source.id);
    for (const o of [...fields, ...groups]) idMap.set(o.id, uuid());
    const remap = <T>(v: T) => remapIds(v, idMap);
    const now = nowIso();
    for (const f of fields) {
      const config = fieldType(f).copyConfig(remap(f.config ?? {}));
      this.db.insert("field", { ...f, id: idMap.get(f.id)!, board_id: target.id, config, created_at: now, updated_at: now });
    }
    for (const g of groups) this.db.insert("board_group", { ...g, id: idMap.get(g.id)!, board_id: target.id, created_at: now, updated_at: now });
    const newFields = boardFields(this.ctx, target.id);
    const c: ConfigContext = { ctx: this.ctx, board: target, boardFields: newFields };
    for (const f of fields) {
      const nf = newFields.find((x) => x.id === idMap.get(f.id))!;
      fieldType(nf).onCopied(f.config ?? {}, c);
      this.db.update("field", { config: nf.config }, "id = ?", nf.id);
    }
    for (const v of views) {
      const nid = uuid();
      this.db.insert("board_view", { ...v, id: nid, board_id: target.id, config: remap(v.config ?? {}), created_by: this.actor.user_id, created_at: now, updated_at: now });
      if (source.default_view_id === v.id) target.default_view_id = nid;
    }
    if (!views.length && target.kind === "board") {
      this.db.insert("board_view", { id: uuid(), board_id: target.id, name: FIRST_VIEW.name, type: FIRST_VIEW.type, config: {}, position: 1,
        created_by: this.actor.user_id, created_at: now, updated_at: now });
    }
    for (const a of autos) {
      this.db.insert("automation", {
        id: uuid(), board_id: target.id, name: a.name, enabled: a.enabled, trigger: remap(a.trigger ?? {}), conditions: remap(a.conditions ?? []),
        actions: remap(a.actions ?? []), created_by: this.actor.user_id, run_count: 0, created_at: now, updated_at: now,
      });
    }
    // The copy's record columns and enabled automations use their connections (`wake.ts`).
    wakeBoards(this.ctx, [target.id]);
  }

  update(board: Board, changes: Record<string, any>): Board {
    const oldScope = boardScope(this.ctx, board);
    const oldVisibility = board.visibility;
    const oldFolder = board.folder_id;
    const { visibility, ...rest } = changes;
    if ("default_view_id" in rest) {
      const vid = rest.default_view_id;
      if (vid !== null && vid !== undefined) {
        const v = this.db.get<View>("board_view", vid);
        if (!v || v.board_id !== board.id) throw new Invalid("View not found on this board");
      }
      board.default_view_id = vid ?? null;
    }
    if ("folder_id" in rest) {
      const fid = rest.folder_id ?? null;
      let folder: Folder | undefined;
      if (fid !== null) {
        folder = this.db.get<Folder>("board_folder", fid);
        if (!folder || folder.workspace_id !== board.workspace_id || (isPrivate(folder) && ![null, this.actor.user_id].includes(folder.created_by))) {
          throw new Invalid("Folder not found in this workspace");
        }
      }
      if (fid !== board.folder_id) Object.assign(board, joinFolder(fid !== null ? folder : null));
      board.folder_id = fid;
    }
    if ("summary" in rest) board.summary = cleanSummary(rest.summary);
    if (visibility !== null && visibility !== undefined && visibility !== board.visibility) {
      if (board.kind !== "board") throw new Invalid("Subitem boards follow their parent board's visibility");
      const folder = board.folder_id ? this.db.get<Folder>("board_folder", board.folder_id) : null;
      Object.assign(board, setPageVisibility(folder, this.newVisibility(visibility), "board"));
    }
    for (const key of ["name", "description", "color", "icon", "position"] as const) {
      if (rest[key] !== null && rest[key] !== undefined) (board as any)[key] = key === "name" && typeof rest[key] === "string" ? rest[key].trim() : rest[key];
    }
    if (!board.name) throw new Invalid("Board name is required");
    if (board.kind === "board") audit.visibilityChanged(this.ctx, this.actor, "board", board, oldVisibility);
    forgetBoard(this.ctx, board.id);
    let newScope = boardScope(this.ctx, board);
    if (newScope !== oldScope) {
      // Changing who can see a board (directly or by moving it between folders) is the creator's call.
      if (![null, this.actor.user_id].includes(board.created_by) && !trusted(this.actor)) {
        throw new Forbidden("Only the board's creator can change who can see it");
      }
      if (board.created_by === null) {
        board.created_by = this.actor.user_id;
        newScope = boardScope(this.ctx, board);
      }
      checkScopeLinks(this.ctx, new Set([board.id]), newScope);
    }
    this.saveBoard(board);
    publishBoardEvent(this.ctx, board, BOARD_UPDATED, this.actor, { visibility: newScope !== oldScope || board.folder_id !== oldFolder });
    return board;
  }

  /** Trash the board and its subitems board, with the same `deleted_at`; rows stay as they are. */
  delete(board: Board): void {
    const now = nowIso();
    board.deleted_at = now;
    board.deleted_by = this.actor.user_id;
    this.db.run("UPDATE board SET deleted_at = ?, deleted_by = ? WHERE parent_board_id = ?", now, this.actor.user_id, board.id);
    forgetPublicLinks(this.ctx, { boards: [board.id] });
    this.saveBoard(board);
    publishBoardEvent(this.ctx, board, BOARD_DELETED, this.actor, { visibility: true });
  }

  restore(board: Board): void {
    if (!board.deleted_at) return;
    this.db.run("UPDATE board SET deleted_at = NULL, deleted_by = NULL WHERE parent_board_id = ? AND deleted_at = ?", board.id, board.deleted_at);
    board.deleted_at = null;
    board.deleted_by = null;
    this.saveBoard(board);
    publishBoardEvent(this.ctx, board, BOARD_RESTORED, this.actor, { visibility: true });
  }

  /** The presets of copied boards, onto their copies. */
  private copyPresets(sourceIds: string[], idMap: Map<string, string>): void {
    const now = nowIso();
    for (const p of this.db.all<BoardPreset>("board_preset", "SELECT * FROM board_preset WHERE board_id IN (SELECT value FROM json_each(?))", ids(sourceIds))) {
      this.db.insert("board_preset", { ...p, id: uuid(), board_id: idMap.get(p.board_id)!, values: remapIds(p.values, idMap),
        subitems: remapIds(p.subitems, idMap), created_by: this.actor.user_id, created_at: now, updated_at: now });
    }
  }

  /** The board's subitems board. Subitems nest one level, so subitem boards have none. */
  subitemsBoard(board: Board, create = false): Board | null {
    if (board.kind !== "board") {
      if (create) throw new Invalid("Subitems can't have subitems of their own");
      return null;
    }
    let sub = subitemsBoardOf(this.ctx, board.id, create);
    if (sub && sub.deleted_at) {
      // A board has at most one subitems board; adding subitems brings a trashed one back.
      sub.deleted_at = null;
      this.db.update("board", { deleted_at: null, deleted_by: null }, "id = ?", sub.id);
      forgetBoard(this.ctx, sub.id);
      publishBoardEvent(this.ctx, board, BOARD_UPDATED, this.actor, { visibility: true, subitems_board_id: sub.id });
    }
    if (!sub && create) {
      const now = nowIso();
      sub = {
        id: uuid(), workspace_id: board.workspace_id, name: subitemsName(board.name), description: null, color: board.color, icon: null,
        kind: "subitems", parent_board_id: board.id, position: 0, folder_id: null, created_by: this.actor.user_id, deleted_at: null,
        deleted_by: null, default_view_id: null, summary: null, visibility: SHARED, own_visibility: false, computed_version: 0,
        created_at: now, updated_at: now,
      };
      this.db.insert("board", sub);
      const fs = new FieldService(this.ctx, this.actor);
      fs.create(sub, PRIMARY_COLUMN.name, PRIMARY_COLUMN.type, {}, { isPrimary: true, emit: false });
      for (const spec of SUBITEM_COLUMNS) fs.create(sub, spec.name, spec.type, spec.config ?? {}, { emit: false });
      publishBoardEvent(this.ctx, board, BOARD_UPDATED, this.actor, { visibility: true, subitems_board_id: sub.id });
    }
    return sub;
  }

  // ── groups ──
  createGroup(board: Board, name: string, color?: string | null, position?: number | null): Group {
    const now = nowIso();
    const g: Group = {
      id: uuid(), board_id: board.id, name: (name || "New group").trim(), color: color || "blue",
      position: position ?? nextPosition(this.ctx, "board_group", "board_id = ?", board.id), created_at: now, updated_at: now,
    };
    this.db.insert("board_group", g);
    publishBoardEvent(this.ctx, board, GROUP_CREATED, this.actor, { group_id: g.id });
    return g;
  }

  updateGroup(board: Board, group: Group, changes: Record<string, unknown>): Group {
    for (const key of ["name", "color", "position"] as const) if (changes[key] !== null && changes[key] !== undefined) (group as any)[key] = changes[key];
    this.db.update("board_group", { name: group.name, color: group.color, position: group.position, updated_at: nowIso() }, "id = ?", group.id);
    publishBoardEvent(this.ctx, board, GROUP_UPDATED, this.actor, { group_id: group.id });
    return group;
  }

  /** Trash the group's rows and drop the group. Its rows (trashed ones too) move to the first other group first, so
   *  restoring them puts them back on the board. */
  deleteGroup(board: Board, group: Group): void {
    const home = this.db.one<Group>("board_group", "SELECT * FROM board_group WHERE board_id = ? AND id != ? ORDER BY position LIMIT 1", board.id, group.id);
    if (!home) throw new Invalid("A board needs at least one group");
    const rows = this.db.all<Row>("row", `SELECT ${ROW_COLUMNS} FROM "row" WHERE group_id = ? AND deleted_at IS NULL`, group.id);
    this.db.run('UPDATE "row" SET group_id = ? WHERE group_id = ?', home.id, group.id);
    for (const r of rows) r.group_id = home.id;
    new RowService(this.ctx, this.actor).deleteMany(board, rows, { group: group.name });
    this.db.run("DELETE FROM board_group WHERE id = ?", group.id);
    publishBoardEvent(this.ctx, board, GROUP_DELETED, this.actor, { group_id: group.id });
  }

  /** Rewrite group positions to 1..n in their current order. */
  renumberGroups(board: Board): Record<string, number> {
    const groups = this.db.all<Group>("board_group", "SELECT * FROM board_group WHERE board_id = ? ORDER BY position, id", board.id);
    const out: Record<string, number> = {};
    groups.forEach((g, i) => {
      this.db.update("board_group", { position: i + 1 }, "id = ?", g.id);
      out[g.id] = i + 1;
    });
    publishBoardEvent(this.ctx, board, GROUP_UPDATED, this.actor);
    return out;
  }

  /** Rewrite row positions to 1..n in their current order. Siblings keep their relative order. */
  renumberRows(board: Board): Record<string, number> {
    this.db.run(`UPDATE "row" SET position = (SELECT n FROM (SELECT id, row_number() OVER (ORDER BY position, number) AS n FROM "row" WHERE board_id = ?) r
                  WHERE r.id = "row".id) WHERE board_id = ?`, board.id, board.id);
    const out: Record<string, number> = {};
    for (const r of this.db.raw<{ id: string; position: number }>('SELECT id, position FROM "row" WHERE board_id = ?', board.id)) out[r.id] = r.position;
    publishBoardEvent(this.ctx, board, ROW_REORDERED, this.actor);
    return out;
  }

  // ── views ──
  saveView(board: Board, view: View | null, opts: { name?: string | null; config?: Record<string, unknown> | null; type?: string | null }): View {
    if (opts.type && !VIEW_TYPES.includes(opts.type)) throw new Invalid(`Unknown view type '${opts.type}'`);
    // Views the plan may leave out (entitlements.features): Gantt and Files.
    const gated: Record<string, [string, string]> = { gantt: ["gantt", "The Gantt view"], files: ["files_view", "The Files view"] };
    if (opts.type && gated[opts.type] && opts.type !== view?.type) checkFeature(this.ctx, ...gated[opts.type]);
    const now = nowIso();
    if (!view) {
      view = {
        id: uuid(), board_id: board.id, name: opts.name || "View", type: opts.type || "table", config: opts.config ?? {},
        position: nextPosition(this.ctx, "board_view", "board_id = ?", board.id), created_by: this.actor.user_id, created_at: now, updated_at: now,
      };
      this.db.insert("board_view", view);
    } else {
      if (opts.name) view.name = opts.name;
      if (opts.config !== null && opts.config !== undefined) view.config = opts.config;
      if (opts.type) view.type = opts.type;
      this.db.update("board_view", { name: view.name, config: view.config, type: view.type, updated_at: now }, "id = ?", view.id);
    }
    publishBoardEvent(this.ctx, board, VIEW_UPDATED, this.actor, { view_id: view.id });
    return view;
  }

  /** Renumber views 1..n in the given order. The first view stays first; views left out keep their order after the rest. */
  reorderViews(board: Board, orderedIds: string[]): void {
    const views = this.db.all<View>("board_view", "SELECT * FROM board_view WHERE board_id = ? ORDER BY position, created_at", board.id);
    if (!views.length) return;
    const byId = new Map(views.map((v) => [v.id, v]));
    const rest = [...new Set(orderedIds)].filter((i) => byId.has(i) && i !== views[0].id).map((i) => byId.get(i)!);
    for (const v of views.slice(1)) if (!rest.includes(v)) rest.push(v);
    [views[0], ...rest].forEach((v, i) => this.db.update("board_view", { position: i + 1 }, "id = ?", v.id));
    publishBoardEvent(this.ctx, board, VIEW_UPDATED, this.actor);
  }

  /** Delete a view and every reference to it: the board's default, member grants (a member left with no granted view of
   *  the board loses the board) and home and pane widgets. */
  deleteView(board: Board, view: View): void {
    const count = Number(this.db.value("SELECT count(*) FROM board_view WHERE board_id = ?", board.id));
    if (count <= 1) throw new Invalid("A board needs at least one view");
    if (board.default_view_id === view.id) {
      board.default_view_id = null;
      this.saveBoard(board);
    }
    this.db.run(`UPDATE member_access SET view_ids = (SELECT json_group_array(value) FROM json_each(member_access.view_ids) WHERE value != ?)
                  WHERE page_type = 'board' AND page_id = ? AND view_ids IS NOT NULL`, view.id, board.id);
    this.db.run("DELETE FROM member_access WHERE page_type = 'board' AND page_id = ? AND view_ids IS NOT NULL AND json_array_length(view_ids) = 0", board.id);
    for (const table of ["user_dashboard", "pane"]) {
      for (const d of this.db.raw<{ id: string; widgets: string }>(`SELECT id, widgets FROM ${table} WHERE workspace_id = ?`, board.workspace_id)) {
        const widgets = JSON.parse(d.widgets || "[]");
        const next = forgetView(widgets, view.id);
        if (JSON.stringify(next) !== JSON.stringify(widgets)) this.db.update(table, { widgets: next }, "id = ?", d.id);
      }
    }
    forgetPublicLinks(this.ctx, { views: [view.id] });
    this.db.run("DELETE FROM board_view WHERE id = ?", view.id);
    publishBoardEvent(this.ctx, board, VIEW_UPDATED, this.actor, { view_id: view.id, deleted: true });
  }

  getGroup(board: Board, groupId: string): Group {
    const g = this.db.get<Group>("board_group", groupId);
    if (!g || g.board_id !== board.id) throw new NotFound("Group not found");
    return g;
  }
}

export { getBoard, typeClass };
