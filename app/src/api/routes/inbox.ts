/** api/routes/inbox.py, mounted at /api/v1. The bell: a person's in-app notifications (services/notifications.ts writes
 *  them). Each page is checked against what the reader can see now, so an item on a row or notebook they've lost access to
 *  (or one in the trash) drops out. Product updates (`update_notice`, services/updates.ts) belong to no workspace: they
 *  are in the same list, newest first, and every one of the reader's own shows. They are for the person in the app: a
 *  request with an API key does not see them, count them or mark them read (`seesUpdates`). */
import { Hono } from "hono";
import { z } from "zod";
import type { Ctx } from "../../ctx";
import { ids, nowIso } from "../../db/sql";
import type { Board, Notebook, Notification, Row, UpdateNotice, User, Workspace } from "../../models";
import { requireBoard, requireNotebook, rowGate } from "../../services/access";
import type { Actor } from "../../services/actor";
import { NotFound } from "../../services/errors";
import { notifyUser } from "../../services/events";
import { DataGraph } from "../../services/graph";
import { UPDATE_KIND } from "../../services/updates";
import type { HonoEnv } from "../app";
import { accountUser } from "../deps";
import { body, query } from "../validate";

export const router = new Hono<HonoEnv>();

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const Uuid = z.string().regex(UUID, "Input should be a valid UUID").transform((s) => s.toLowerCase());
/** `before`: the id of the last notification of the page before, as `next` gave it. It can also be a place that is
 *  not a row here, `<created_at>~<id>`: the hosted service gives that when it merges the inboxes of several databases. */
const PLACE = /^\d{4}-\d{2}-\d{2}T[\d:.]{8,15}Z~[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const InboxQuery = z.object({ before: z.union([Uuid, z.string().regex(PLACE)]).optional(), limit: z.coerce.number().int().min(1).max(100).default(30) });
const InboxReadIn = z.object({ ids: z.array(Uuid).max(500).default([]), all: z.boolean().default(false) });

/** How many unread notifications the reader checks against what they can see now. Older unread ones count without
 *  the check, so the cost stays bounded. */
export const UNREAD_CHECKED = 200;

/** Whether the caller gets product updates: a person signed in, not an API key. */
export function seesUpdates(actor: Actor): boolean {
  return actor.type === "user";
}

/** The unread count: the unread notifications on a live row or notebook that the reader can open now. Only the newest
 *  `UNREAD_CHECKED` get the access check (the same check as the list); the rest count as they are. */
function unread(ctx: Ctx, userId: string, actor: Actor): number {
  const live = `FROM notification n LEFT JOIN "row" r ON r.id = n.row_id LEFT JOIN notebook nb ON nb.id = n.notebook_id
     WHERE n.user_id = ? AND n.read_at IS NULL AND (r.id IS NOT NULL OR nb.id IS NOT NULL) AND r.deleted_at IS NULL AND nb.deleted_at IS NULL`;
  const newest = ctx.db.all<Notification>("notification", `SELECT n.* ${live} ORDER BY n.created_at DESC, n.id DESC LIMIT ?`, userId, UNREAD_CHECKED);
  const [rows] = visible(ctx, actor, newest);
  const notebooks = visibleNotebooks(ctx, actor, newest);
  const seen = newest.filter((n) => (n.row_id && rows.has(n.row_id)) || (n.notebook_id && notebooks.has(n.notebook_id))).length;
  const updates = seesUpdates(actor) ? Number(ctx.db.value("SELECT count(*) FROM update_notice WHERE user_id = ? AND read_at IS NULL", userId)) : 0;
  if (newest.length < UNREAD_CHECKED) return seen + updates;
  return seen + updates + Math.max(0, Number(ctx.db.value(`SELECT count(*) ${live}`, userId)) - UNREAD_CHECKED);
}

/** Newest first, as the list shows them. The hosted service's merge of several objects' inboxes sorts with it too
 *  (src/saas/cells/forward.ts `mergeInbox`). */
export const newestFirst = (a: { created_at: string; id: string }, b: { created_at: string; id: string }): number =>
  a.created_at === b.created_at ? (a.id < b.id ? 1 : a.id > b.id ? -1 : 0) : a.created_at < b.created_at ? 1 : -1;

/** The rows (and their boards) of `items` the reader can open now: live rows on boards they see, through the row gate. */
function visible(ctx: Ctx, actor: Actor, items: Notification[]): [Map<string, Row>, Map<string, Board>] {
  const rowIds = [...new Set(items.map((n) => n.row_id).filter((x): x is string => !!x))];
  const rows = rowIds.length ? ctx.db.whereIn<Row>("row", "id", rowIds, "AND deleted_at IS NULL") : [];
  const boards = new Map<string, Board>();
  const byBoard = new Map<string, Row[]>();
  for (const r of rows) {
    if (!byBoard.has(r.board_id)) byBoard.set(r.board_id, []);
    byBoard.get(r.board_id)!.push(r);
  }
  const allowed = new Map<string, Row>();
  for (const [boardId, boardRows] of byBoard) {
    let board: Board;
    try {
      board = requireBoard(ctx, boardId, actor);
    } catch (e) {
      if (e instanceof NotFound) continue;
      throw e;
    }
    boards.set(boardId, board);
    const gate = rowGate(ctx, board, actor);
    const ok = gate === null ? null : gate.allows(ctx, boardRows);
    for (const r of boardRows) if (ok === null || ok.has(r.id)) allowed.set(r.id, r);
  }
  return [allowed, boards];
}

function visibleNotebooks(ctx: Ctx, actor: Actor, items: Notification[]): Map<string, Notebook> {
  const out = new Map<string, Notebook>();
  for (const nid of new Set(items.map((n) => n.notebook_id).filter((x): x is string => !!x))) {
    try {
      out.set(nid, requireNotebook(ctx, nid, actor));
    } catch (e) {
      if (!(e instanceof NotFound)) throw e;
    }
  }
  return out;
}

/** Newest first; `next` is the `before` for the following page (null at the end). */
router.get("/me/inbox", (c) => {
  const ctx = c.get("ctx");
  const { user, actor } = accountUser(c);
  const { before, limit } = query(c, InboxQuery);
  let where = "user_id = ?";
  const params: (string | number)[] = [user.id];
  if (before) {
    const [at, id] = before.includes("~") ? before.split("~") : [null, before];
    const mark = at ? { created_at: at, id, user_id: user.id } : ctx.db.get<Notification>("notification", id) ?? ctx.db.get<UpdateNotice>("update_notice", id);
    if (mark && mark.user_id === user.id) {
      where += " AND (created_at < ? OR (created_at = ? AND id < ?))";
      params.push(mark.created_at, mark.created_at, mark.id);
    }
  }
  const fetched = ctx.db.all<Notification>("notification", `SELECT * FROM notification WHERE ${where} ORDER BY created_at DESC, id DESC LIMIT ?`, ...params, limit);
  const notes = seesUpdates(actor)
    ? ctx.db.all<UpdateNotice>("update_notice", `SELECT * FROM update_notice WHERE ${where} ORDER BY created_at DESC, id DESC LIMIT ?`, ...params, limit)
    : [];
  // The two lists as one: the newest `limit` of both. Either table can hold more when its own list is full.
  const merged = [...fetched.map((n) => ({ n, u: null })), ...notes.map((u) => ({ n: null, u }))]
    .sort((a, b) => newestFirst((a.n ?? a.u)!, (b.n ?? b.u)!));
  const listed = merged.slice(0, limit);
  const more = merged.length > limit || fetched.length === limit || notes.length === limit;
  const page = listed.flatMap((x) => (x.n ? [x.n] : []));
  const [rows, boards] = visible(ctx, actor, page);
  const notebooks = visibleNotebooks(ctx, actor, page);
  const g = new DataGraph(ctx);
  g.load(rows.values());
  const byId = <T extends { id: string }>(table: string, list: Iterable<string | null | undefined>): Map<string, T> => {
    const wanted = [...new Set([...list].filter((x): x is string => !!x))];
    if (!wanted.length) return new Map();
    return new Map(ctx.db.all<T>(table, `SELECT * FROM "${table}" WHERE id IN (SELECT value FROM json_each(?))`, ids(wanted)).map((x) => [x.id, x]));
  };
  const parents = byId<Board>("board", [...boards.values()].filter((b) => b.kind === "subitems").map((b) => b.parent_board_id));
  const workspaces = byId<Workspace>("workspace", page.map((n) => n.workspace_id));
  const actors = byId<User>("user", page.map((n) => n.actor_id));
  const items: Record<string, unknown>[] = [];
  for (const { n: found, u } of listed) {
    if (u) {
      items.push({
        id: u.id, kind: UPDATE_KIND, read: u.read_at !== null, created_at: u.created_at, excerpt: null, comment_id: null, row: null, notebook: null,
        workspace: null, actor: { id: null, name: "Plugboard", image: null }, update: { title: u.title, body: u.body },
      });
      continue;
    }
    const n = found!;
    const row = n.row_id ? rows.get(n.row_id) : undefined;
    const nb = n.notebook_id ? notebooks.get(n.notebook_id) : undefined;
    if (!row && !nb) continue;
    const board = row ? boards.get(row.board_id) : undefined;
    const shown = (board && board.kind === "subitems" && board.parent_board_id ? parents.get(board.parent_board_id) : undefined) ?? board;
    const ws = workspaces.get(n.workspace_id);
    const a = n.actor_id ? actors.get(n.actor_id) : undefined;
    items.push({
      id: n.id, kind: n.kind, read: n.read_at !== null, created_at: n.created_at, excerpt: n.excerpt, comment_id: n.comment_id ?? null,
      row: row && shown ? { id: row.id, title: g.title(row), board_id: shown.id, board_name: shown.name } : null,
      notebook: nb ? { id: nb.id, name: nb.name } : null,
      workspace: { id: n.workspace_id, name: ws ? ws.name : "" },
      actor: { id: n.actor_id, name: a?.name || n.actor_label || "Someone", image: a ? a.image : null }, update: null,
    });
  }
  return c.json({ unread: unread(ctx, user.id, actor), items, next: more && listed.length ? (listed[listed.length - 1].n ?? listed[listed.length - 1].u)!.id : null });
});

/** Mark notifications read: `ids`, or every one (`all`). */
router.post("/me/inbox/read", async (c) => {
  const ctx = c.get("ctx");
  const { user, actor } = accountUser(c);
  const b = await body(c, InboxReadIn);
  if (b.all || b.ids.length) {
    ctx.db.tx(() => {
      let n = 0;
      for (const table of seesUpdates(actor) ? ["notification", "update_notice"] : ["notification"]) {
        n += b.all
          ? ctx.db.run(`UPDATE ${table} SET read_at = ? WHERE user_id = ? AND read_at IS NULL`, nowIso(), user.id)
          : ctx.db.run(`UPDATE ${table} SET read_at = ? WHERE user_id = ? AND read_at IS NULL AND id IN (SELECT value FROM json_each(?))`, nowIso(), user.id, ids(b.ids));
      }
      if (n) notifyUser(ctx, user.id);
    });
  }
  return c.json({ unread: unread(ctx, user.id, actor) });
});
