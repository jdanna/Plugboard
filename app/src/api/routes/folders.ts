/** api/routes/folders.py, mounted at /api/v1: sidebar folders and each person's own sidebar order. */
import { Hono } from "hono";
import { z } from "zod";
import type { Ctx } from "../../ctx";
import { nowIso, uuid } from "../../db/sql";
import { type Board, type Folder, isPrivate } from "../../models";
import { Visibility, forgetBoard, requireWorkspace, scopeOf } from "../../services/access";
import type { Actor } from "../../services/actor";
import { checkScopeLinks } from "../../services/boards";
import { Forbidden, Invalid, NotFound } from "../../services/errors";
import { BOARD_FOLDERS, BOARD_UPDATED, NOTEBOOK_UPDATED, PANE_UPDATED, domainEvent, publish, publishBoardEvent } from "../../services/events";
import * as nav from "../../services/nav";
import { nextNavPosition } from "../../services/positions";
import type { HonoEnv } from "../app";
import { actorOf } from "../deps";
import { body, uuidParam } from "../validate";
import * as audit from "../../services/audit";

export const router = new Hono<HonoEnv>();

function out(f: Folder): Record<string, any> {
  return { id: f.id, workspace_id: f.workspace_id, name: f.name, color: f.color, position: f.position, visibility: f.visibility, created_by: f.created_by };
}

/** `visibility`: the folder was deleted or made private or shared, which the live feed re-checks. */
function changed(ctx: Ctx, f: Folder, act: Actor, visibility = false): void {
  publish(ctx, domainEvent({ type: BOARD_FOLDERS, workspace_id: f.workspace_id, board_id: null, actor: act, visibility }));
}

router.get("/workspaces/:workspace_id/folders", (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const wsId = uuidParam(c, "workspace_id");
  const m = requireWorkspace(ctx, wsId, act);
  const vis = Visibility.load(ctx, wsId, m);
  const folders = [...vis.folders.values()]
    .sort((a, b) => a.position - b.position || (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0))
    .filter((f) => vis.seesFolder(f)).map(out);
  return c.json(nav.ordered(folders, nav.mine(ctx, wsId, act)));
});

const VisibilityIn = z.enum(["workspace", "private"]);
const FolderIn = z.object({
  name: z.string().default("New folder"),
  color: z.string().nullable().optional(),
  position: z.number().nullable().optional(),
  visibility: VisibilityIn.default("workspace"),
});

router.post("/workspaces/:workspace_id/folders", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const wsId = uuidParam(c, "workspace_id");
  const b = await body(c, FolderIn);
  const f = ctx.db.tx(() => {
    requireWorkspace(ctx, wsId, act, "member");
    if (!b.name.trim()) throw new Invalid("Folder name is required");
    const pos = b.position ?? nextNavPosition(ctx, wsId);
    if (isPrivate(b.visibility) && !act.user_id) throw new Invalid("Private folders need a signed-in owner");
    const now = nowIso();
    const folder: Folder = {
      id: uuid(), workspace_id: wsId, name: b.name.trim(), color: b.color || "slate", position: pos, visibility: b.visibility,
      created_by: act.user_id, created_at: now, updated_at: now,
    };
    ctx.db.insert("board_folder", folder);
    changed(ctx, folder, act);
    return folder;
  });
  return c.json(out(f), 201);
});

function getFolder(ctx: Ctx, folderId: string, act: Actor): Folder {
  const f = ctx.db.get<Folder>("board_folder", folderId);
  if (!f) throw new NotFound("Folder not found");
  const m = requireWorkspace(ctx, f.workspace_id, act, "member");
  if (m && !Visibility.load(ctx, f.workspace_id, m).seesFolder(f)) throw new NotFound("Folder not found");
  return f;
}

const FolderPatch = z.object({
  name: z.string().nullable().optional(),
  color: z.string().nullable().optional(),
  position: z.number().nullable().optional(),
  visibility: VisibilityIn.nullable().optional(),
});

/** `position` is the folder's place in the caller's own sidebar (services/nav.ts). */
router.patch("/folders/:folder_id", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const folderId = uuidParam(c, "folder_id");
  const b = await body(c, FolderPatch);
  const data = Object.fromEntries(Object.entries(b).filter(([, v]) => v !== undefined)) as typeof b;
  const result = ctx.db.tx(() => {
    const f = getFolder(ctx, folderId, act);
    const { position, visibility, ...rest } = data;
    if (position !== null && position !== undefined) {
      nav.place(ctx, act, "folder", f, position);
      if (!("visibility" in data) && !Object.keys(rest).length) return nav.own(ctx, act, out(f));
    }
    const vchanged = Boolean(visibility) && visibility !== f.visibility;
    const was = f.visibility;
    if (vchanged) changeVisibility(ctx, f, visibility!, act);
    if (rest.name !== null && rest.name !== undefined) f.name = rest.name.trim();
    if (rest.color !== null && rest.color !== undefined) f.color = rest.color;
    ctx.db.update("board_folder", { name: f.name, color: f.color, updated_at: nowIso() }, "id = ?", f.id);
    changed(ctx, f, act, vchanged);
    audit.visibilityChanged(ctx, act, "folder", f, was);
    return nav.own(ctx, act, out(f));
  });
  return c.json(result);
});

type Page = { id: string; workspace_id: string; name: string; folder_id: string | null; visibility: string; own_visibility: boolean; created_by: string | null };
const PAGE_TABLES = ["board", "notebook", "pane"] as const;

/** Only the folder's creator decides who sees it. Making it private can't take pages away from the people who made them,
 *  so everything inside that follows it must be the creator's own. Pages made private on their own keep that; other
 *  people's move to the top level when the folder goes private, so nobody keeps a page in a folder hidden from them (and
 *  the folder's creator never sees their names). */
function changeVisibility(ctx: Ctx, f: Folder, visibility: string, act: Actor): void {
  if (f.created_by !== null && f.created_by !== act.user_id) throw new Forbidden("Only the folder's creator can change who can see it");
  if (!act.user_id) throw new Invalid("Private folders need a signed-in owner");
  const others = (x: Page) => x.created_by !== null && x.created_by !== act.user_id;
  const pages = new Map<string, Page[]>(PAGE_TABLES.map((t) => [t, ctx.db.all<Page>(t,
    `SELECT id, workspace_id, name, folder_id, visibility, own_visibility, created_by FROM ${t} WHERE folder_id = ? AND deleted_at IS NULL`, f.id)]));
  const following = new Map(PAGE_TABLES.map((t) => [t, pages.get(t)!.filter((x) => !x.own_visibility)]));
  let leaving = new Map<string, Page[]>(PAGE_TABLES.map((t) => [t, []]));
  if (isPrivate(visibility)) {
    const names = [...following.values()].flat().filter(others).map((x) => x.name);
    if (names.length) throw new Invalid(`Other people created pages in this folder (${names.slice(0, 3).join(", ")}); move them out first`);
    leaving = new Map(PAGE_TABLES.map((t) => [t, pages.get(t)!.filter((x) => x.own_visibility && others(x))]));
  }
  f.created_by = f.created_by ?? act.user_id;
  f.visibility = visibility;
  ctx.db.update("board_folder", { created_by: f.created_by, visibility }, "id = ?", f.id);
  for (const t of PAGE_TABLES) {
    for (const x of following.get(t)!) {
      // So they keep it if they leave or the folder is deleted.
      x.visibility = visibility;
      x.created_by = x.created_by ?? act.user_id;
      ctx.db.update(t, { visibility, created_by: x.created_by }, "id = ?", x.id);
    }
    for (const x of leaving.get(t)!) {
      x.folder_id = null;
      x.own_visibility = false;
      ctx.db.run(`UPDATE ${t} SET folder_id = NULL, own_visibility = 0 WHERE id = ?`, x.id);
    }
  }
  forgetBoard(ctx);
  const boards = following.get("board")!;
  if (boards.length) checkScopeLinks(ctx, new Set(boards.map((b) => b.id)), scopeOf(boards[0], f));
  for (const b of [...boards, ...leaving.get("board")!]) publishBoardEvent(ctx, b as unknown as Board, BOARD_UPDATED, act, { visibility: true });
  for (const [t, type] of [["notebook", NOTEBOOK_UPDATED], ["pane", PANE_UPDATED]] as const) {
    for (const p of [...following.get(t)!, ...leaving.get(t)!]) {
      publish(ctx, domainEvent({ type, workspace_id: p.workspace_id, board_id: p.id, actor: act, visibility: true }));
    }
  }
}

/** Deletes the folder; its pages move back to the top level. */
router.delete("/folders/:folder_id", (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const folderId = uuidParam(c, "folder_id");
  ctx.db.tx(() => {
    const f = getFolder(ctx, folderId, act);
    for (const t of PAGE_TABLES) ctx.db.run(`UPDATE ${t} SET folder_id = NULL WHERE folder_id = ?`, f.id);
    forgetBoard(ctx);
    changed(ctx, f, act, true);
    nav.forget(ctx, [f.id]);
    ctx.db.run("DELETE FROM board_folder WHERE id = ?", f.id);
  });
  return c.json({ ok: true });
});

const NavPositionIn = z.object({ position: z.number() });
type NavItem = { id: string; workspace_id: string; position: number; deleted_at?: string | null; kind?: string } & Record<string, any>;

/** Put a folder or page at `position` in the caller's own sidebar. Anyone who sees it may: the order is theirs alone
 *  (moving a page into another folder is a PATCH of its `folder_id`, for editors). */
router.put("/sidebar/:kind/:item_id", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const kind = c.req.param("kind") as nav.NavKind;
  if (!nav.KINDS.includes(kind)) throw new Invalid("Input should be 'board', 'notebook', 'pane' or 'folder'");
  const itemId = uuidParam(c, "item_id");
  const b = await body(c, NavPositionIn);
  // Not a notebook's body: only what the checks need.
  const item = ctx.db.one<NavItem>(nav.NAV_TABLES[kind], kind === "notebook"
    ? "SELECT id, workspace_id, position, folder_id, visibility, own_visibility, created_by, deleted_at FROM notebook WHERE id = ?"
    : `SELECT * FROM ${nav.NAV_TABLES[kind]} WHERE id = ?`, itemId);
  if (!item || (item.deleted_at ?? null) !== null || (item.kind ?? "board") !== "board") throw new NotFound("Not found");
  const m = requireWorkspace(ctx, item.workspace_id, act);
  if (!act.user_id) throw new Invalid("Sidebar order needs a signed-in user");
  if (m) {
    const vis = Visibility.load(ctx, item.workspace_id, m);
    const sees = kind === "board" ? vis.seesBoard(item as unknown as Board) : kind === "notebook" ? vis.seesNotebook(item as never)
      : kind === "pane" ? vis.seesPane(item as never) : vis.seesFolder(item as unknown as Folder);
    if (!sees) throw new NotFound("Not found");
  }
  ctx.db.tx(() => nav.place(ctx, act, kind, item, b.position));
  return c.json({ kind, id: item.id, position: b.position });
});
