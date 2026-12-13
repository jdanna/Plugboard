/** Notebooks: Markdown documents that sit beside boards and reference their rows (services/notebooks.py).
 *
 *  The body is plain Markdown plus inline tokens: `{{row:<id>}}`, `{{board:<id>}}`, `{{notebook:<id>}}`, `{{pane:<id>}}`,
 *  `{{file:<id>}}` (an attachment) and `{{user:<id>}}` (a person, as in comments: services/mentions.ts). Images are
 *  ordinary Markdown images whose URL is `/api/v1/files/<id>`. Tokens carry ids only, never titles: each reader gets
 *  titles resolved for what *they* can see (`resolveRefs`), so a reference never shows a row or page to someone without
 *  access. */
import { createHash } from "node:crypto";
import type { Ctx } from "../ctx";
import { ids, nowIso, uuid } from "../db/sql";
import { type Notebook, type Row, type StoredFile, ROW_COLUMNS, SHARED, isPrivate } from "../models";
import { Visibility, getFolder, joinFolder, notebookScope, pageFolder, rowGate, setPageVisibility } from "./access";
import { type Actor, trusted } from "./actor";
import { Conflict, Forbidden, Invalid } from "./errors";
import { NOTEBOOK_CREATED, NOTEBOOK_DELETED, NOTEBOOK_EDITED, NOTEBOOK_RESTORED, NOTEBOOK_UPDATED, domainEvent, enqueue, eventToDict, publish } from "./events";
import { canReadFile, fileRef, markForCheck, markHeld } from "./files";
import { DataGraph } from "./graph";
import { getMembership } from "./memberships";
import * as mentions from "./mentions";
import { nextNavPosition } from "./positions";
import { forget } from "./publicLinks";
import { type RefKind, tokens } from "./refs";
import * as audit from "./audit";

export const MAX_BODY = 500_000; // characters
export const MAX_REFS = 500; // resolved per kind and read
export const MENTION_DELAY = 30.0; // seconds before someone mentioned hears of it: saves come as people type, so the line gets finished first

export { tokens };

export function notebookSummary(nb: Notebook): Record<string, any> {
  return {
    id: nb.id, workspace_id: nb.workspace_id, name: nb.name, color: nb.color, position: nb.position,
    folder_id: nb.folder_id ?? null, visibility: nb.visibility, created_by: nb.created_by, updated_by: nb.updated_by,
    created_at: nb.created_at ?? null, updated_at: nb.updated_at ?? null,
  };
}

/** What the notebook's tokens point at, as far as `actor` may see: rows (title, board), boards, notebooks and panes
 *  (name, color), files (name, size, type) and the workspace's members (name). Ids the actor can't see, or that are gone,
 *  are left out; clients show them as unavailable. */
export function resolveRefs(ctx: Ctx, nb: Notebook, actor: Actor): Record<string, Record<string, any>> {
  return resolveIds(ctx, nb.workspace_id, actor, tokens(nb.body));
}

type PageHit = { id: string; name: string; color: string | null; folder_id: string | null; visibility: string; own_visibility: boolean;
  created_by: string | null; deleted_at: string | null };

/** `resolveRefs` for ids gathered by `tokens` (from one or several notebooks of the workspace). */
export function resolveIds(ctx: Ctx, workspaceId: string, actor: Actor, found: Record<RefKind, string[]>): Record<string, Record<string, any>> {
  const m = trusted(actor) ? null : getMembership(ctx, workspaceId, actor.user_id) ?? null;
  const vis = Visibility.load(ctx, workspaceId, m);
  const visible = (boardId: string | null | undefined) => {
    const b = boardId ? vis.boards.get(boardId) : undefined;
    return b && b.deleted_at === null && vis.seesBoard(b) ? b : undefined;
  };
  const boardsOut: Record<string, any> = {};
  for (const bid of found.board.slice(0, MAX_REFS)) {
    const b = visible(bid);
    if (b && b.kind === "board") boardsOut[bid] = { name: b.name, color: b.color };
  }

  const pages = (table: "notebook" | "pane", wanted: string[], sees: (p: PageHit) => boolean) => {
    const list = wanted.slice(0, MAX_REFS);
    const hits = list.length ? ctx.db.all<PageHit>(table,
      `SELECT id, name, color, folder_id, visibility, own_visibility, created_by, deleted_at FROM ${table}
        WHERE id IN (SELECT value FROM json_each(?)) AND workspace_id = ? AND deleted_at IS NULL`, ids(list), workspaceId) : [];
    return Object.fromEntries(hits.filter(sees).map((p) => [p.id, { name: p.name, color: p.color }]));
  };
  const notebooksOut = pages("notebook", found.notebook, (p) => vis.seesNotebook(p));
  const panesOut = pages("pane", found.pane, (p) => vis.seesPane(p));

  const rowsOut: Record<string, any> = {};
  const rowIds = found.row.slice(0, MAX_REFS);
  let rows = rowIds.length ? ctx.db.all<Row>("row",
    `SELECT ${ROW_COLUMNS} FROM "row" WHERE id IN (SELECT value FROM json_each(?)) AND deleted_at IS NULL`, ids(rowIds)) : [];
  rows = rows.filter((r) => visible(r.board_id) !== undefined);
  for (const bid of new Set(rows.map((r) => r.board_id))) {
    const gate = rowGate(ctx, vis.boards.get(bid)!, actor);
    if (gate !== null) {
      const ok = gate.allows(ctx, rows.filter((r) => r.board_id === bid));
      rows = rows.filter((r) => r.board_id !== bid || ok.has(r.id));
    }
  }
  if (rows.length) {
    const g = new DataGraph(ctx);
    const boardIds = new Set(rows.map((r) => r.board_id));
    g.loadBoards(boardIds);
    const prims = [...boardIds].map((bid) => g.primaryField(bid)?.id).filter((x): x is string => !!x);
    g.load(rows, prims);
    for (const r of rows) {
      const b = vis.boards.get(r.board_id)!;
      const top = b.kind === "subitems" && b.parent_board_id ? vis.boards.get(b.parent_board_id) ?? b : b;
      rowsOut[r.id] = { title: g.title(r), number: r.number, board_id: top.id, board_name: top.name, board_color: top.color,
        subitem: b.kind === "subitems" };
    }
  }

  const fileIds = found.file.slice(0, MAX_REFS);
  const files = fileIds.length ? ctx.db.all<StoredFile>("stored_file",
    "SELECT * FROM stored_file WHERE id IN (SELECT value FROM json_each(?)) AND workspace_id = ?", ids(fileIds), workspaceId) : [];
  const filesOut = Object.fromEntries(files.map((f) => [f.id, fileRef(f)]));

  const userIds = found.user.slice(0, MAX_REFS);
  const usersOut = userIds.length ? Object.fromEntries(ctx.db.raw<{ id: string; name: string }>(
    `SELECT u.id, u.name FROM "user" u JOIN workspace_member m ON m.user_id = u.id
      WHERE u.id IN (SELECT value FROM json_each(?)) AND m.workspace_id = ?`, ids(userIds), workspaceId).map((u) => [u.id, { name: u.name }])) : {};
  return { rows: rowsOut, boards: boardsOut, notebooks: notebooksOut, panes: panesOut, files: filesOut, users: usersOut };
}

export function lineKey(line: string): string {
  return createHash("sha256").update(line).digest("hex").slice(0, 16);
}

export function notebookDetail(ctx: Ctx, nb: Notebook, actor: Actor): Record<string, any> {
  return { ...notebookSummary(nb), body: nb.body, version: nb.version, refs: resolveRefs(ctx, nb, actor) };
}

const COLUMNS = ["name", "color", "body", "version", "file_ids", "position", "folder_id", "visibility", "own_visibility", "created_by",
  "updated_by", "deleted_at", "deleted_by", "updated_at"] as const;

export class NotebookService {
  constructor(readonly ctx: Ctx, readonly actor: Actor) {}

  private save(nb: Notebook): void {
    nb.updated_at = nowIso();
    this.ctx.db.update("notebook", Object.fromEntries(COLUMNS.map((k) => [k, nb[k] ?? null])), "id = ?", nb.id);
  }

  private event(nb: Notebook, type: string, visibility = false): void {
    // Notebook ids travel in the event's board slot, so the live feed's visibility filter covers them like boards.
    publish(this.ctx, domainEvent({ type, workspace_id: nb.workspace_id, board_id: nb.id, actor: this.actor, visibility }));
  }

  private visibility(visibility: string): string {
    if (isPrivate(visibility) && !this.actor.user_id) throw new Invalid("Private notebooks need a signed-in owner");
    return visibility;
  }

  create(workspaceId: string, name: string, opts: { color?: string | null; folderId?: string | null; visibility?: string; body?: string } = {}): Notebook {
    name = (name ?? "").trim();
    if (!name) throw new Invalid("Notebook name is required");
    const now = nowIso();
    const nb: Notebook = {
      id: uuid(), workspace_id: workspaceId, name, color: opts.color || "violet", body: "", file_ids: [], version: 1,
      position: nextNavPosition(this.ctx, workspaceId), folder_id: null, visibility: this.visibility(opts.visibility ?? SHARED),
      own_visibility: false, created_by: this.actor.user_id, updated_by: this.actor.user_id, deleted_at: null, deleted_by: null,
      created_at: now, updated_at: now,
    };
    if (opts.folderId) {
      nb.folder_id = opts.folderId;
      nb.visibility = pageFolder(this.ctx, workspaceId, opts.folderId, this.actor).visibility;
    }
    if (opts.body) this.setBody(nb, opts.body);
    this.ctx.db.insert("notebook", nb);
    this.event(nb, NOTEBOOK_CREATED, true);
    this.tellMentioned(nb, "");
    return nb;
  }

  /** Body edits pass the `version` they started from; a stale one raises Conflict instead of overwriting. `changes`: only
   *  the keys the caller sent. */
  update(nb: Notebook, changes: Record<string, any>): Notebook {
    changes = { ...changes };
    const onlyBody = Object.keys(changes).every((k) => k === "body" || k === "version");
    const hasBody = changes.body !== null && changes.body !== undefined;
    if (hasBody && changes.version !== null && changes.version !== undefined && changes.version !== nb.version) {
      throw new Conflict("Someone else changed this notebook while you were editing", { details: { version: nb.version } });
    }
    const oldBody = nb.body;
    const oldScope = notebookScope(this.ctx, nb), oldFolder = nb.folder_id, oldVisibility = nb.visibility;
    if ("folder_id" in changes) {
      const fid = (changes.folder_id ?? null) as string | null;
      delete changes.folder_id;
      const folder = fid !== null ? pageFolder(this.ctx, nb.workspace_id, fid, this.actor) : null;
      if (fid !== nb.folder_id) Object.assign(nb, joinFolder(folder));
      nb.folder_id = fid;
    }
    const visibility = changes.visibility ?? null;
    delete changes.visibility;
    if (visibility !== null && visibility !== nb.visibility) {
      Object.assign(nb, setPageVisibility(getFolder(this.ctx, nb.folder_id), this.visibility(visibility), "notebook"));
    }
    for (const key of ["name", "color", "position"] as const) {
      if (changes[key] !== null && changes[key] !== undefined) (nb as Record<string, any>)[key] = key === "name" ? String(changes[key]).trim() : changes[key];
    }
    if (!nb.name) throw new Invalid("Notebook name is required");
    const moved = notebookScope(this.ctx, nb) !== oldScope;
    if (moved) {
      if (nb.created_by !== null && nb.created_by !== this.actor.user_id && !trusted(this.actor)) {
        throw new Forbidden("Only the notebook's creator can change who can see it");
      }
      nb.created_by = nb.created_by || this.actor.user_id;
    }
    if (hasBody && changes.body !== nb.body) {
      this.setBody(nb, changes.body);
      nb.version += 1;
    }
    nb.updated_by = this.actor.user_id;
    this.save(nb);
    audit.visibilityChanged(this.ctx, this.actor, "notebook", nb, oldVisibility);
    // Content edits don't change who sees what, so the live feed relays them without re-checking visibility.
    this.event(nb, onlyBody ? NOTEBOOK_EDITED : NOTEBOOK_UPDATED, moved || nb.folder_id !== oldFolder);
    this.tellMentioned(nb, oldBody);
    return nb;
  }

  /** A `notify` job for the people the body newly mentions, with what the lines already mentioning them looked like, so
   *  it can quote the new one as it reads by then. */
  private tellMentioned(nb: Notebook, old: string): void {
    const added = mentions.newlyMentioned(old, nb.body).filter((u) => u !== this.actor.user_id);
    if (!added.length) return;
    // Keyed rather than quoted: a long document's lines don't belong in a job.
    const seen = added.flatMap((u) => mentions.linesMentioning(old, u).map(lineKey));
    const event = domainEvent({ type: NOTEBOOK_EDITED, workspace_id: nb.workspace_id, board_id: nb.id, actor: this.actor,
      data: { mentions_added: added, seen } });
    enqueue(this.ctx, "notify", { event: eventToDict(event) }, { delay: MENTION_DELAY });
  }

  private setBody(nb: Notebook, body: string): void {
    body = body.replaceAll("\r\n", "\n");
    if (body.length > MAX_BODY) throw new Invalid(`Notebooks are limited to ${MAX_BODY.toLocaleString("en-US")} characters`);
    const files = tokens(body).file;
    const had = new Set(nb.file_ids ?? []);
    const added = files.filter((f) => !had.has(f));
    if (added.length) {
      // A file can only be added by someone who can already read it, or a notebook would open files up to its readers.
      const stored = new Map(this.ctx.db.all<StoredFile>("stored_file",
        "SELECT * FROM stored_file WHERE id IN (SELECT value FROM json_each(?)) AND workspace_id = ?", ids(added), nb.workspace_id).map((f) => [f.id, f]));
      for (const fid of added) {
        const f = stored.get(fid);
        if (!f || !canReadFile(this.ctx, f, this.actor)) throw new Invalid(`Unknown file ${fid}`);
      }
    }
    nb.body = body;
    const kept = new Set(files);
    const dropped = [...had].filter((f) => !kept.has(f));
    if (dropped.length) markForCheck(this.ctx, dropped);
    markHeld(this.ctx, nb.workspace_id, added);
    nb.file_ids = files;
  }

  delete(nb: Notebook): void {
    nb.deleted_at = nowIso();
    nb.deleted_by = this.actor.user_id;
    forget(this.ctx, { notebooks: [nb.id] });
    this.save(nb);
    this.event(nb, NOTEBOOK_DELETED, true);
  }

  restore(nb: Notebook): void {
    nb.deleted_at = nb.deleted_by = null;
    this.save(nb);
    this.event(nb, NOTEBOOK_RESTORED, true);
  }
}
