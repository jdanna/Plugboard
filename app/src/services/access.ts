/** Workspace membership, role checks, board, notebook and pane visibility and per-member access grants
 *  (services/access.py). Every check is synchronous: the database is local. */
import type { Ctx } from "../ctx";
import { uuid } from "../db/sql";
import { type Board, type Folder, type MemberAccess, type Notebook, type Pane, type Row, type View, type WorkspaceMember, isPrivate } from "../models";
import { type Actor, trusted } from "./actor";
import { Forbidden, Invalid, NotFound } from "./errors";
import { ROLE_RANK } from "./instance";
import { forgetMemberships, getMembership, withGrants } from "./memberships";
import { compileFilters } from "./filters";
import { DataGraph } from "./graph";

/** Refuse an account that an owner deactivated, for work that runs in a job after the request (an import): the
 *  sign-in check of the request (api/deps.ts) does not cover its later slices. Each database has the account settings
 *  (a hosted cell holds a copy). */
export function requireActive(ctx: Ctx, userId: string | null | undefined): void {
  if (userId && ctx.db.value("SELECT deactivated_at FROM user_setting WHERE user_id = ? AND deactivated_at IS NOT NULL", userId) !== undefined) {
    throw new Forbidden("The account that started the import is deactivated");
  }
}

export function requireWorkspace(ctx: Ctx, workspaceId: string, actor: Actor, role = "viewer"): WorkspaceMember | null {
  if (trusted(actor)) return null;
  if (actor.workspace_scope && actor.workspace_scope !== workspaceId) throw new NotFound("Workspace not found");
  const m = getMembership(ctx, workspaceId, actor.user_id);
  if (!m) throw new NotFound("Workspace not found");
  if ((ROLE_RANK[m.role] ?? 0) < ROLE_RANK[role]) throw new Forbidden(`Requires ${role} access`);
  return m;
}

export function getBoard(ctx: Ctx, id: string | null | undefined): Board | undefined {
  if (!id) return undefined;
  return ctx.memo(`board:${id}`, () => ctx.db.get<Board>("board", id));
}

/** Forget cached boards (after changing one). */
export function forgetBoard(ctx: Ctx, id?: string): void {
  if (id) ctx.info.delete(`board:${id}`);
  else for (const k of [...ctx.info.keys()]) if (k.startsWith("board:")) ctx.info.delete(k);
  for (const k of [...ctx.info.keys()]) if (k.startsWith("vis:")) ctx.info.delete(k);
}

export function getFolder(ctx: Ctx, id: string | null | undefined): Folder | undefined {
  if (!id) return undefined;
  return ctx.db.get<Folder>("board_folder", id);
}

/** `includeDeleted`: trashed boards too (restoring one). */
export function requireBoard(ctx: Ctx, boardId: string, actor: Actor, opts: { write?: boolean; admin?: boolean; includeDeleted?: boolean } = {}): Board {
  const board = getBoard(ctx, boardId);
  if (!board || (board.deleted_at !== null && !opts.includeDeleted) || !nestingOk(ctx, board)) throw new NotFound("Board not found");
  const m = requireWorkspace(ctx, board.workspace_id, actor, opts.admin ? "admin" : opts.write ? "member" : "viewer");
  if (m && !canSeeBoard(ctx, board, m)) throw new NotFound("Board not found");
  return board;
}

// ── access grants ──
// A restricted member sees only the pages granted to them (member_access rows, loaded with the member as `grant_rows`),
// on top of board visibility. The API's shape (`memberAccess`):
//   null                                     every board (the default for admins, members and viewers)
//   {boards: {board_id: {views: null}}}       only these boards, with all their views
//   {boards: {board_id: {views: [ids]}}}      only these views; rows are limited to those matching a granted view's filters
// plus "notebooks": [ids] and "panes": [ids]. Admins are never restricted. Subitem boards follow their parent's grant.

export interface Grant {
  views: Set<string> | null;
}
export const FULL: Grant = { views: null };

export function isRestricted(m: WorkspaceMember | null | undefined): boolean {
  return !!m && m.role !== "admin" && m.restricted;
}

/** The grants in the API's shape: null (unrestricted), or {"boards": {...}} plus notebooks and panes when any. */
export function memberAccess(m: WorkspaceMember): Record<string, any> | null {
  if (!m.restricted) return null;
  const out: Record<string, any> = { boards: {} };
  for (const g of m.grant_rows) {
    if (g.page_type === "board") out.boards[g.page_id] = { views: g.view_ids === null ? null : g.view_ids.map(String) };
    else (out[g.page_type + "s"] ??= []).push(g.page_id);
  }
  return out;
}

export function grants(m: WorkspaceMember | null | undefined): Record<string, any> | null {
  return isRestricted(m) ? (memberAccess(m!) ?? {}).boards : null;
}

function granted(m: WorkspaceMember, pageType: string, pageId: string): MemberAccess | undefined {
  return m.grant_rows.find((g) => g.page_type === pageType && g.page_id === pageId);
}

/** What the member may see of a top-level board: FULL, some views, or null (nothing). */
export function boardGrant(m: WorkspaceMember | null | undefined, rootBoardId: string): Grant | null {
  if (!isRestricted(m)) return FULL;
  const g = granted(m!, "board", rootBoardId);
  if (!g) return null;
  return g.view_ids === null ? FULL : { views: new Set(g.view_ids.map(String)) };
}

export function rootBoardId(board: Board): string {
  return board.kind === "subitems" && board.parent_board_id ? board.parent_board_id : board.id;
}

const MAX_PARENT_HOPS = 8;

/** Subitems nest one level: a subitems board's parent is always a top-level board. */
export function nestingOk(ctx: Ctx, board: Board): boolean {
  if (board.kind !== "subitems") return true;
  const parent = getBoard(ctx, board.parent_board_id);
  return !!parent && parent.kind === "board";
}

export function notebookGranted(m: WorkspaceMember | null | undefined, notebookId: string): boolean {
  return !isRestricted(m) || granted(m!, "notebook", notebookId) !== undefined;
}

export function paneGranted(m: WorkspaceMember | null | undefined, paneId: string): boolean {
  return !isRestricted(m) || granted(m!, "pane", paneId) !== undefined;
}

/** Store `access` (as `normalizeAccess` returns it; null = unrestricted) as the member's grants. */
export function setAccess(ctx: Ctx, m: WorkspaceMember, access: Record<string, any> | null): void {
  ctx.db.run("UPDATE workspace_member SET restricted = ? WHERE id = ?", access !== null, m.id);
  const want = new Map<string, { type: string; id: string; views: string[] | null }>();
  for (const [bid, entry] of Object.entries((access?.boards ?? {}) as Record<string, any>)) {
    const views = entry?.views;
    want.set(`board:${bid}`, { type: "board", id: bid, views: views === null || views === undefined ? null : views.map(String) });
  }
  for (const t of ["notebook", "pane"]) for (const p of (access?.[t + "s"] ?? []) as string[]) want.set(`${t}:${p}`, { type: t, id: String(p), views: null });
  const have = new Map(m.grant_rows.map((g) => [`${g.page_type}:${g.page_id}`, g]));
  for (const [key, g] of have) {
    const w = want.get(key);
    if (!w) ctx.db.run("DELETE FROM member_access WHERE member_id = ? AND page_type = ? AND page_id = ?", m.id, g.page_type, g.page_id);
    else if (JSON.stringify(g.view_ids) !== JSON.stringify(w.views)) {
      ctx.db.run("UPDATE member_access SET view_ids = ? WHERE member_id = ? AND page_type = ? AND page_id = ?", w.views, m.id, g.page_type, g.page_id);
    }
  }
  for (const [key, w] of want) {
    if (!have.has(key)) ctx.db.insert("member_access", { member_id: m.id, page_type: w.type, page_id: w.id, view_ids: w.views });
  }
  forgetMemberships(ctx);
  const fresh = withGrants(ctx, [{ ...m }])[0];
  m.grant_rows = fresh.grant_rows;
  m.restricted = access !== null;
}

/** Validate an access payload against the workspace's boards. `boardViews` maps board id → view ids; `notebookIds` and
 *  `paneIds` are the grantable notebooks and panes (null keeps the payload's as they are). */
export function normalizeAccess(raw: Record<string, any> | null | undefined, boardViews: Map<string, Set<string>>,
  notebookIds: Set<string> | null = null, paneIds: Set<string> | null = null): Record<string, any> | null {
  if (raw === null || raw === undefined) return null;
  const pages = (key: string, allowed: Set<string> | null) => {
    const list = [...new Set(((raw?.[key] ?? []) as unknown[]).map(String))];
    return allowed === null ? list : list.filter((n) => allowed.has(n));
  };
  const notebooks = pages("notebooks", notebookIds);
  const panes = pages("panes", paneIds);
  const out: Record<string, any> = {};
  for (const [bidRaw, entry] of Object.entries((raw?.boards ?? {}) as Record<string, any>)) {
    const bid = String(bidRaw);
    if (!boardViews.has(bid)) continue;
    const views = entry?.views;
    if (views === null || views === undefined) out[bid] = { views: null };
    else {
      const kept = (views as unknown[]).map(String).filter((v) => boardViews.get(bid)!.has(v));
      if (kept.length) out[bid] = { views: kept };
    }
  }
  return { boards: out, ...(notebooks.length ? { notebooks } : {}), ...(panes.length ? { panes } : {}) };
}

// ── visibility ──
// A page is shared with its whole workspace or private to one user. Pages in a folder take the folder's setting (and its
// owner) unless made private on their own (`own_visibility`, only in a shared folder); subitem boards follow their
// parent board. A scope is null for shared, otherwise the id of the only user who can see it.

type Scoped = { visibility: string; own_visibility?: boolean; created_by: string | null };

export function scopeOf(page: Scoped, folder: Folder | null | undefined): string | null {
  const src: Scoped = folder && !page.own_visibility ? folder : page;
  if (!isPrivate(src)) return null;
  return src.created_by ?? "";
}

/** A page's own choice of who sees it. Returns the columns to write. */
export function setPageVisibility(folder: Folder | null | undefined, visibility: string, noun: string): { visibility?: string; own_visibility: boolean } {
  if (!folder) return { visibility, own_visibility: false };
  if (isPrivate(folder)) {
    if (!isPrivate(visibility)) throw new Invalid(`Pages in a private folder stay private; share the folder or move the ${noun} out`);
    return { own_visibility: false };
  }
  return { visibility, own_visibility: isPrivate(visibility) };
}

/** A page moved into `folder` (null: out of its folder) takes the folder's visibility, and keeps it if it leaves. */
export function joinFolder(folder: Folder | null | undefined): { visibility?: string; own_visibility: boolean } {
  return folder ? { visibility: folder.visibility, own_visibility: false } : { own_visibility: false };
}

export function boardScope(ctx: Ctx, board: Board): string | null {
  for (let i = 0; i < MAX_PARENT_HOPS; i++) {
    if (board.kind !== "subitems" || !board.parent_board_id) break;
    const parent = getBoard(ctx, board.parent_board_id);
    if (!parent) break;
    board = parent;
  }
  return scopeOf(board, getFolder(ctx, board.folder_id));
}

/** Private boards whose owner has left the workspace stay reachable for its admins. `present`: the members who have
 *  not left (`presentIds`). A deactivated member counts as left: their private pages, and the links, feeds and hooks
 *  on them that an owner took over (services/handOver.ts), stay reachable. */
export function canSee(scope: string | null, userId: string | null, role: string, present: Set<string>): boolean {
  if (scope === null || scope === userId) return true;
  return (ROLE_RANK[role] ?? 0) >= ROLE_RANK.admin && !present.has(scope);
}

export function memberIds(ctx: Ctx, workspaceId: string): Set<string> {
  return ctx.memo(`members:${workspaceId}`, () =>
    new Set(ctx.db.raw<{ user_id: string }>("SELECT user_id FROM workspace_member WHERE workspace_id = ?", workspaceId).map((r) => r.user_id)));
}

/** The members of the workspace who are not deactivated: the set that `canSee` reads. */
export function presentIds(ctx: Ctx, workspaceId: string): Set<string> {
  return ctx.memo(`present:${workspaceId}`, () => new Set(ctx.db.raw<{ user_id: string }>(
    `SELECT m.user_id FROM workspace_member m LEFT JOIN user_setting s ON s.user_id = m.user_id
     WHERE m.workspace_id = ? AND s.deactivated_at IS NULL`, workspaceId).map((r) => r.user_id)));
}

export function canSeeBoard(ctx: Ctx, board: Board, m: WorkspaceMember): boolean {
  if (boardGrant(m, rootBoardId(board)) === null || !nestingOk(ctx, board)) return false;
  const scope = boardScope(ctx, board);
  if (scope === null || scope === m.user_id) return true;
  return canSee(scope, m.user_id, m.role, presentIds(ctx, board.workspace_id));
}

export function notebookScope(ctx: Ctx, nb: Notebook): string | null {
  return scopeOf(nb, getFolder(ctx, nb.folder_id));
}

export function canSeeNotebook(ctx: Ctx, nb: Notebook, m: WorkspaceMember): boolean {
  if (!notebookGranted(m, nb.id)) return false;
  const scope = notebookScope(ctx, nb);
  if (scope === null || scope === m.user_id) return true;
  return canSee(scope, m.user_id, m.role, presentIds(ctx, nb.workspace_id));
}

export function requireNotebook(ctx: Ctx, notebookId: string, actor: Actor, opts: { write?: boolean; includeDeleted?: boolean } = {}): Notebook {
  const nb = ctx.db.get<Notebook>("notebook", notebookId);
  if (!nb || (nb.deleted_at !== null && !opts.includeDeleted)) throw new NotFound("Notebook not found");
  const m = requireWorkspace(ctx, nb.workspace_id, actor, opts.write ? "member" : "viewer");
  if (m && !canSeeNotebook(ctx, nb, m)) throw new NotFound("Notebook not found");
  return nb;
}

/** A folder a notebook or pane may be put in: in the workspace, and not someone else's private folder. */
export function pageFolder(ctx: Ctx, workspaceId: string, folderId: string, actor: Actor): Folder {
  const folder = getFolder(ctx, folderId);
  if (!folder || folder.workspace_id !== workspaceId || (isPrivate(folder) && folder.created_by !== null && folder.created_by !== actor.user_id)) {
    throw new Invalid("Folder not found in this workspace");
  }
  return folder;
}

export function canSeePane(ctx: Ctx, pane: Pane, m: WorkspaceMember): boolean {
  if (!paneGranted(m, pane.id)) return false;
  const scope = scopeOf(pane, getFolder(ctx, pane.folder_id));
  if (scope === null || scope === m.user_id) return true;
  return canSee(scope, m.user_id, m.role, presentIds(ctx, pane.workspace_id));
}

/** The pane itself only; its widgets are filtered per reader (`layouts.visibleWidgets`). */
export function requirePane(ctx: Ctx, paneId: string, actor: Actor, opts: { write?: boolean; includeDeleted?: boolean } = {}): Pane {
  const pane = ctx.db.get<Pane>("pane", paneId);
  if (!pane || (pane.deleted_at !== null && !opts.includeDeleted)) throw new NotFound("Pane not found");
  const m = requireWorkspace(ctx, pane.workspace_id, actor, opts.write ? "member" : "viewer");
  if (m && !canSeePane(ctx, pane, m)) throw new NotFound("Pane not found");
  return pane;
}

type PageRow = { id: string; folder_id: string | null; visibility: string; own_visibility: boolean; created_by: string | null; deleted_at: string | null };

/** Batch visibility checks for listing a workspace's boards, notebooks, panes and folders. */
export class Visibility {
  constructor(
    readonly folders: Map<string, Folder>,
    readonly boards: Map<string, Board>,
    readonly m: WorkspaceMember | null,
    readonly members: Set<string>,
    readonly notebooks: Map<string, PageRow> = new Map(),
    readonly panes: Map<string, PageRow> = new Map(),
  ) {}

  static load(ctx: Ctx, workspaceId: string, m: WorkspaceMember | null, members?: Set<string>): Visibility {
    const folders = new Map(ctx.db.all<Folder>("board_folder", "SELECT * FROM board_folder WHERE workspace_id = ?", workspaceId).map((f) => [f.id, f]));
    const boards = new Map(ctx.db.all<Board>("board", "SELECT * FROM board WHERE workspace_id = ?", workspaceId).map((b) => [b.id, b]));
    const rows = (t: string) => new Map(ctx.db.all<PageRow>(t,
      `SELECT id, folder_id, visibility, own_visibility, created_by, deleted_at FROM ${t} WHERE workspace_id = ?`, workspaceId).map((r) => [r.id, r]));
    return new Visibility(folders, boards, m, members ?? presentIds(ctx, workspaceId), rows("notebook"), rows("pane"));
  }

  asMember(m: WorkspaceMember | null): Visibility {
    return new Visibility(this.folders, this.boards, m, this.members, this.notebooks, this.panes);
  }

  /** Ids of every board (subitem boards and trashed ones included), notebook and pane this member can see. */
  visibleIds(): Set<string> {
    const out = new Set<string>();
    for (const b of this.boards.values()) if (this.seesBoard(b)) out.add(b.id);
    for (const n of this.notebooks.values()) if (this.seesNotebook(n)) out.add(n.id);
    for (const p of this.panes.values()) if (this.seesPane(p)) out.add(p.id);
    return out;
  }

  boardScope(board: Board): string | null {
    for (let i = 0; i < MAX_PARENT_HOPS; i++) {
      if (board.kind !== "subitems" || !board.parent_board_id || !this.boards.has(board.parent_board_id)) break;
      board = this.boards.get(board.parent_board_id)!;
    }
    return scopeOf(board, board.folder_id ? this.folders.get(board.folder_id) : null);
  }

  sees(scope: string | null): boolean {
    return this.m === null || canSee(scope, this.m.user_id, this.m.role, this.members);
  }

  nestingOk(board: Board): boolean {
    if (board.kind !== "subitems") return true;
    const parent = board.parent_board_id ? this.boards.get(board.parent_board_id) : undefined;
    return !!parent && parent.kind === "board";
  }

  seesBoard(board: Board): boolean {
    return boardGrant(this.m, rootBoardId(board)) !== null && this.nestingOk(board) && this.sees(this.boardScope(board));
  }

  seesNotebook(nb: PageRow): boolean {
    const folder = nb.folder_id ? this.folders.get(nb.folder_id) : null;
    return notebookGranted(this.m, nb.id) && this.sees(scopeOf(nb, folder));
  }

  seesPane(p: PageRow): boolean {
    const folder = p.folder_id ? this.folders.get(p.folder_id) : null;
    return paneGranted(this.m, p.id) && this.sees(scopeOf(p, folder));
  }

  seesFolder(folder: Folder): boolean {
    if (!this.sees(isPrivate(folder) ? folder.created_by ?? "" : null)) return false;
    if (isRestricted(this.m)) {
      // Restricted members only see folders holding something they were granted.
      return [...this.boards.values()].some((b) => b.folder_id === folder.id && b.kind === "board" && b.deleted_at === null && this.seesBoard(b))
        || [...this.notebooks.values()].some((n) => n.folder_id === folder.id && n.deleted_at === null && this.seesNotebook(n))
        || [...this.panes.values()].some((p) => p.folder_id === folder.id && p.deleted_at === null && this.seesPane(p));
    }
    return true;
  }
}

/** Workspace id → ids of every board, notebook and pane the user can see (the live feed relays events for these only). */
export function visibleBoards(ctx: Ctx, userId: string): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  const ms = withGrants(ctx, ctx.db.all("workspace_member", "SELECT * FROM workspace_member WHERE user_id = ?", userId));
  for (const m of ms) out.set(m.workspace_id, Visibility.load(ctx, m.workspace_id, m).visibleIds());
  return out;
}

/** Member id → what `visibleBoards` gives them in this one workspace: one snapshot, checked per member. */
export function workspaceVisibility(ctx: Ctx, workspaceId: string): Map<string, Set<string>> {
  const ms = withGrants(ctx, ctx.db.all("workspace_member", "SELECT * FROM workspace_member WHERE workspace_id = ?", workspaceId));
  const vis = Visibility.load(ctx, workspaceId, null, presentIds(ctx, workspaceId));
  return new Map(ms.map((m) => [m.user_id, vis.asMember(m).visibleIds()]));
}

// ── row-level access (view grants) ──

/** Rows a view-restricted member may see on one board: those matching any granted view's filters. */
export class RowGate {
  constructor(readonly root: Board, readonly viewFilters: Record<string, any>[][], readonly isSubitems: boolean) {}

  /** Ids of the given rows that are visible (subitems: those whose parent row is visible). */
  allows(ctx: Ctx, rows: Row[], opts: { includeDeleted?: boolean } = {}): Set<string> {
    let targets = rows;
    if (this.isSubitems) {
      const parentIds = [...new Set(rows.map((r) => r.parent_row_id).filter((x): x is string => !!x))];
      targets = parentIds.length ? ctx.db.whereIn<Row>("row", "id", parentIds) : [];
    }
    targets = targets.filter((r) => r.board_id === this.root.id && (opts.includeDeleted || r.deleted_at === null));
    if (!targets.length || !this.viewFilters.length) return new Set();
    const g = new DataGraph(ctx);
    g.load(targets);
    // A filter on a column that no longer exists matches nothing, so a grant never widens by accident.
    const preds = this.viewFilters.map((fs) => compileFilters(g, this.root, fs, { unknownMatches: false }));
    const visible = new Set(targets.filter((r) => preds.some((p) => p === null || p(r))).map((r) => r.id));
    if (this.isSubitems) return new Set(rows.filter((r) => r.parent_row_id && visible.has(r.parent_row_id)).map((r) => r.id));
    return visible;
  }

  filter<R extends Row>(ctx: Ctx, rows: R[]): R[] {
    const ok = this.allows(ctx, rows);
    return rows.filter((r) => ok.has(r.id));
  }
}

export function rowGate(ctx: Ctx, board: Board, actor: Actor): RowGate | null {
  if (trusted(actor)) return null;
  const m = getMembership(ctx, board.workspace_id, actor.user_id);
  const grant = m ? boardGrant(m, rootBoardId(board)) : FULL;
  if (grant === null) return new RowGate(board, [], board.kind === "subitems");
  if (grant.views === null) return null;
  const root = board.kind === "subitems" ? getBoard(ctx, rootBoardId(board))! : board;
  const views = ctx.db.all<View>("board_view", "SELECT * FROM board_view WHERE board_id = ?", root.id);
  const filters = views.filter((v) => grant.views!.has(v.id)).map((v) => [...((v.config ?? {}).filters ?? [])]);
  return new RowGate(root, filters, board.kind === "subitems");
}

/** View ids the actor may see on a board (null = all). */
export function visibleViews(ctx: Ctx, board: Board, actor: Actor): Set<string> | null {
  if (trusted(actor)) return null;
  const m = getMembership(ctx, board.workspace_id, actor.user_id);
  const grant = m ? boardGrant(m, rootBoardId(board)) : FULL;
  return grant === null ? new Set() : grant.views;
}

export function requireRow(ctx: Ctx, rowId: string, actor: Actor, opts: { write?: boolean; includeDeleted?: boolean } = {}): [Row, Board] {
  const row = ctx.db.get<Row>("row", rowId);
  if (!row || (row.deleted_at !== null && !opts.includeDeleted)) throw new NotFound("Row not found");
  const board = requireBoard(ctx, row.board_id, actor, { write: opts.write });
  const gate = rowGate(ctx, board, actor);
  if (gate && !gate.allows(ctx, [row], { includeDeleted: true }).has(row.id)) throw new NotFound("Row not found");
  return [row, board];
}

export { uuid };
