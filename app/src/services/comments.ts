/** Comments on rows (services/comments.py). */
import type { Ctx } from "../ctx";
import { ids, nowIso, uuid } from "../db/sql";
import type { Comment, Row, User } from "../models";
import { getBoard, requireRow } from "./access";
import * as activity from "./activity";
import type { Actor } from "./actor";
import { Forbidden, Invalid, NotFound } from "./errors";
import { COMMENT_CREATED, COMMENT_UPDATED, type DomainEvent, domainEvent, enqueue, eventToDict, publish } from "./events";
import * as mentions from "./mentions";

export class CommentService {
  constructor(readonly ctx: Ctx, readonly actor: Actor) {}

  list(row: Row): Comment[] {
    return this.ctx.db.all<Comment>("row_comment", "SELECT * FROM row_comment WHERE row_id = ? ORDER BY created_at, rowid", row.id);
  }

  /** `imported` (brought in from elsewhere): the event says so, and nobody is emailed about it. */
  create(row: Row, body: string, parentId: string | null = null, opts: { imported?: boolean } = {}): Comment {
    body = (body || "").trim();
    if (!body) throw new Invalid("Comment cannot be empty");
    if (parentId) {
      const parent = this.ctx.db.get<Comment>("row_comment", parentId);
      if (!parent || parent.row_id !== row.id) throw new Invalid("Reply target not found");
    }
    const now = nowIso();
    const c: Comment = {
      id: uuid(), row_id: row.id, parent_id: parentId || null, author_id: this.actor.user_id, author_label: this.actor.label,
      body: body.slice(0, 20000), deleted_at: null, created_at: now, updated_at: now,
    };
    this.ctx.db.insert("row_comment", c);
    const text = mentions.asText(this.ctx, c.body);
    activity.log(this.ctx, row, this.actor, "commented", { newText: text.slice(0, 280), meta: { comment_id: c.id } });
    const board = getBoard(this.ctx, row.board_id);
    if (!board) throw new NotFound("Board not found");
    publish(this.ctx, domainEvent({
      type: COMMENT_CREATED, workspace_id: board.workspace_id, board_id: board.id, row_id: row.id, actor: this.actor,
      data: { comment_id: c.id, body: c.body, parent_id: parentId || null, ...(opts.imported ? { imported: true } : {}) },
    }));
    return c;
  }

  private own(commentId: string): Comment {
    const c = this.ctx.db.get<Comment>("row_comment", commentId);
    if (!c || c.deleted_at !== null) throw new NotFound("Comment not found");
    requireRow(this.ctx, c.row_id, this.actor, { write: true });
    if (c.author_id !== this.actor.user_id) throw new Forbidden("You can only change your own comments");
    return c;
  }

  /** People newly mentioned are notified (a `notify` job of its own: `comment.updated` isn't public). */
  edit(commentId: string, body: string): Comment {
    const c = this.own(commentId);
    if (!body.trim()) throw new Invalid("Comment cannot be empty");
    const before = new Set(mentions.mentionedIds(c.body));
    c.body = body.trim().slice(0, 20000);
    c.updated_at = nowIso();
    this.ctx.db.update("row_comment", { body: c.body, updated_at: c.updated_at }, "id = ?", c.id);
    const event = this.touch(c);
    const added = mentions.mentionedIds(c.body).filter((u) => !before.has(u));
    if (event && added.length) {
      event.data = { comment_id: c.id, body: c.body, mentions_added: added };
      enqueue(this.ctx, "notify", { event: eventToDict(event) });
    }
    return c;
  }

  delete(commentId: string): void {
    const c = this.own(commentId);
    c.deleted_at = nowIso();
    c.body = "";
    c.updated_at = c.deleted_at;
    this.ctx.db.update("row_comment", { deleted_at: c.deleted_at, body: "", updated_at: c.updated_at }, "id = ?", c.id);
    this.touch(c);
  }

  private touch(c: Comment): DomainEvent | null {
    const row = this.ctx.db.one<{ id: string; board_id: string }>("row", 'SELECT id, board_id FROM "row" WHERE id = ?', c.row_id);
    const board = row ? getBoard(this.ctx, row.board_id) : undefined;
    if (!board || !row) return null;
    const event = domainEvent({ type: COMMENT_UPDATED, workspace_id: board.workspace_id, board_id: board.id, row_id: row.id, actor: this.actor });
    publish(this.ctx, event);
    return event;
  }
}

type CommentUser = Pick<User, "id" | "name" | "image">;

/** `users`: id → user, holding the author and everyone the body mentions (`commentUsers`). */
export function serializeComment(c: Comment, users: Map<string, CommentUser>): Record<string, unknown> {
  const u = users.get(c.author_id ?? "");
  return {
    id: c.id,
    row_id: c.row_id,
    parent_id: c.parent_id || null,
    author: { id: c.author_id, name: u?.name || c.author_label || "Unknown", image: u ? u.image : null },
    body: c.body,
    mentions: mentions.mentionedIds(c.body).map((m) => ({ id: m, name: users.get(m)?.name ?? null })),
    deleted: c.deleted_at !== null,
    edited: Boolean(c.updated_at && c.created_at) && Date.parse(c.updated_at) - Date.parse(c.created_at) > 2000,
    created_at: c.created_at ?? null,
  };
}

/** What `serializeComment` needs: the authors and the people mentioned, by id. */
export function commentUsers(ctx: Ctx, comments: Comment[]): Map<string, CommentUser> {
  const want = new Set<string>();
  for (const c of comments) {
    if (c.author_id) want.add(c.author_id);
    for (const m of mentions.mentionedIds(c.body)) want.add(m);
  }
  if (!want.size) return new Map();
  return new Map(ctx.db.raw<CommentUser>('SELECT id, name, image FROM "user" WHERE id IN (SELECT value FROM json_each(?))', ids(want)).map((u) => [u.id, u]));
}
