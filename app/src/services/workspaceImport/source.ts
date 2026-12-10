/** The source side of Import → Another workspace (importer.ts): what a person can copy out of a workspace, and the copy
 *  of one board or one page, written to storage for the import to read.
 *
 *  The database that holds the source workspace answers. That is the same database as the import's own in a self-hosted
 *  server and in most hosted customers. A hosted customer with one database per workspace (src/saas/cells/) can hold
 *  the source in another one: `edition.workspaceSource` then sends each request there. Every request carries who asks
 *  (`SourceCaller`), and the source checks that person's access in its own database each time: the membership, the
 *  role, the access grants of a restricted member, private pages, and the workspace of an API key.
 *
 *  What a board copy holds, under the import's storage prefix (`opts.prefix`, the customer's bucket):
 *    structure.json   the board and its subitems board: columns, groups, views, presets, automations (when the person may
 *                     manage them), and the records of the files that the items use
 *    rows.json        the ids of the items and subitems in the copy
 *    items-<n>.json   PAGE_ROWS items (the board's items first, then the subitems), with their comments
 *    links.json       the connections of the items
 *  The answer (`StagedBoard`) holds the counts, the ids of the board's parts, and for each column and automation the
 *  ids of the workspace's things that it names (`refs`). Only live items that the person can see are in it. Trashed items, activity, public links, forms, webhooks, inbound
 *  hooks and connections to services are never in it. */
import { boardExport } from "../../backups/export";
import type { Ctx } from "../../ctx";
import { ids } from "../../db/sql";
import { edition } from "../../edition";
import { fieldType } from "../../fields";
import type { Board, Field, Notebook, Pane, Row, StoredFile, Workspace } from "../../models";
import {
  Visibility, isRestricted, requireBoard, requireNotebook, requirePane, requireWorkspace, rowGate, scopeOf, visibleViews,
} from "../access";
import { type Actor, actor as makeActor } from "../actor";
import { Forbidden, HttpError, NotFound, ServiceError } from "../errors";
import { objectKey } from "../files";
import { visibleWidgets } from "../layouts";

type Rec = Record<string, any>;

/** Items per stored page of a board copy: one page is one slice of the import. */
export const PAGE_ROWS = 1000;

/** Who asks. The import takes it from the signed-in person or API key that started it, never from a request body. */
export interface SourceCaller {
  user_id: string;
  type: "user" | "api";
  label: string;
  /** An API key limited to one workspace: it reaches no other workspace. */
  workspace_scope: string | null;
}

export interface SourceBoard {
  id: string;
  name: string;
  folder_id: string | null;
  items: number;
  subitems: number;
  /** The person sees only some views of the board, and only the items they show. */
  partial: boolean;
  /** Only one person sees it (the board, or its folder, is private). */
  private: boolean;
}

export interface SourcePage {
  id: string;
  name: string;
  folder_id: string | null;
  private: boolean;
}

export interface SourceFolder {
  id: string;
  name: string;
  color: string | null;
  visibility: string;
}

/** What a person can copy out of a workspace. */
export interface SourcePages {
  workspace: { id: string; name: string };
  folders: SourceFolder[];
  boards: SourceBoard[];
  notebooks: SourcePage[];
  panes: SourcePage[];
}

export interface StageOpts {
  /** Where the copy goes, under the customer's prefix of the bucket. Ends with "/". */
  prefix: string;
  comments: boolean;
  files: boolean;
  automations: boolean;
}

/** What the import keeps of a board copy (the copy itself is in storage). */
export interface StagedBoard {
  id: string;
  name: string;
  sub: string | null;
  items: number;
  subitems: number;
  comments: number;
  links: number;
  files: number;
  file_bytes: number;
  /** Stored item pages (items-<n>.json). */
  pages: number;
  /** The ids of the board's parts: the two boards, columns, groups, views, presets and automations. */
  ids: string[];
  /** Column or automation id → the ids of the source workspace's things that it names (only those that name any). */
  refs: Record<string, string[]>;
  notes: string[];
}

export interface StagedPage {
  id: string;
  name: string;
  kind: "notebook" | "pane";
  files: number;
  file_bytes: number;
  notes: string[];
}

/** One side of a board copy (the board, or its subitems board), without its items. */
export interface BoardPart {
  board: Board;
  fields: Field[];
  groups: Rec[];
  views: Rec[];
  presets: Rec[];
  automations: Rec[];
}

/** structure.json of a board copy. */
export interface BoardStructure {
  main: BoardPart;
  sub: BoardPart | null;
  files: StoredFile[];
}

/** items-<n>.json of a board copy. `sub`: the item is a subitem. */
export interface ItemsPage {
  items: (Rec & { sub: boolean })[];
  comments: Rec[];
}

/** page.json of a notebook or pane copy. `refs`: widget id → the ids of the source workspace's things that it names. */
export interface PageCopy {
  kind: "notebook" | "pane";
  page: Notebook | Pane;
  files: StoredFile[];
  refs: Record<string, string[]>;
}

export interface WorkspaceSource {
  pages(who: SourceCaller): Promise<SourcePages>;
  stageBoard(who: SourceCaller, boardId: string, opts: StageOpts): Promise<StagedBoard>;
  stagePage(who: SourceCaller, kind: "notebook" | "pane", id: string, opts: StageOpts): Promise<StagedPage>;
}

/** A request to the database that holds the source, as one object of a hosted customer sends it to another. */
export type SourceRequest = { workspace: string; who: SourceCaller } & (
  | { op: "pages" }
  | { op: "board"; board: string; opts: StageOpts }
  | { op: "page"; kind: "notebook" | "pane"; id: string; opts: StageOpts }
);

/** The answer, as plain data: a refusal keeps its status across the call. */
export type SourceAnswer = { value: unknown } | { error: { status: number; message: string } };

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

export function callerOf(act: Actor): SourceCaller {
  if ((act.type !== "user" && act.type !== "api") || !act.user_id) throw new Forbidden("Only a person or an API key can import");
  return { user_id: act.user_id, type: act.type, label: act.label, workspace_scope: act.workspace_scope ?? null };
}

/** Refuse an account that an owner deactivated. The import runs in a job after the request, so the sign-in check of
 *  the request (api/deps.ts) does not cover its later slices. Each database has the account settings (a hosted cell
 *  holds a copy). */
export function requireActive(ctx: Ctx, userId: string): void {
  if (ctx.db.value("SELECT deactivated_at FROM user_setting WHERE user_id = ? AND deactivated_at IS NOT NULL", userId) !== undefined) {
    throw new Forbidden("The account that started the import is deactivated");
  }
}

function actorOf(ctx: Ctx, who: SourceCaller): Actor {
  // Never a trusted actor: the source checks this person's access.
  if ((who.type !== "user" && who.type !== "api") || !who.user_id) throw new Forbidden("Only a person or an API key can import");
  requireActive(ctx, who.user_id);
  return makeActor({ type: who.type, user_id: who.user_id, label: who.label, workspace_scope: who.workspace_scope });
}

/** The uuids in a JSON value (lower case). */
export function uuidsIn(value: unknown): string[] {
  return [...new Set((JSON.stringify(value ?? null).match(UUID) ?? []).map((u) => u.toLowerCase()))];
}

/** Of `list`, the ids of things that belong to the workspace: pages, folders, columns, groups, views, presets,
 *  automations, files, connections to services, hooks and public links. Items are not looked for: a copy keeps an id
 *  of an item in a setting as it is. */
export function workspaceIds(ctx: Ctx, workspaceId: string, list: string[]): Set<string> {
  if (!list.length) return new Set();
  const own = (table: string) => `SELECT t.id FROM "${table}" t WHERE t.workspace_id = ? AND t.id IN (SELECT value FROM json_each(?))`;
  const onBoard = (table: string) => `SELECT t.id FROM "${table}" t JOIN board b ON b.id = t.board_id WHERE b.workspace_id = ? AND t.id IN (SELECT value FROM json_each(?))`;
  const parts = [
    ...["board", "notebook", "pane", "board_folder", "stored_file", "integration_connection", "webhook_subscription", "public_link"].map(own),
    ...["field", "board_group", "board_view", "board_preset", "automation", "inbound_hook"].map(onBoard),
  ];
  const json = ids(list);
  // One statement per table: a Durable Object's SQLite allows only a few terms in a compound SELECT.
  return new Set(parts.flatMap((q) => ctx.db.raw<{ id: string }>(q, workspaceId, json).map((r) => r.id)));
}

// ── what a person can copy ──

export function sourcePages(ctx: Ctx, workspaceId: string, who: SourceCaller): SourcePages {
  const act = actorOf(ctx, who);
  const m = requireWorkspace(ctx, workspaceId, act, "viewer");
  const ws = ctx.db.get<Workspace>("workspace", workspaceId);
  if (!m || !ws) throw new NotFound("Workspace not found");
  const vis = Visibility.load(ctx, workspaceId, m);
  const boards = [...vis.boards.values()].filter((b) => b.kind === "board" && b.deleted_at === null && vis.seesBoard(b))
    .sort((a, b) => a.position - b.position || (a.name < b.name ? -1 : 1));
  const subs = new Map([...vis.boards.values()].filter((b) => b.kind === "subitems" && b.parent_board_id).map((b) => [b.parent_board_id!, b.id]));
  const counts = new Map(ctx.db.raw<{ id: string; n: number }>(
    `SELECT board_id AS id, COUNT(*) AS n FROM "row" WHERE deleted_at IS NULL AND board_id IN (SELECT value FROM json_each(?)) GROUP BY board_id`,
    ids([...boards.map((b) => b.id), ...boards.map((b) => subs.get(b.id)).filter((x): x is string => !!x)])).map((r) => [r.id, Number(r.n)]));
  const folderOf = (id: string | null) => (id ? vis.folders.get(id) ?? null : null);
  const pages = (table: "notebook" | "pane", sees: (p: Rec) => boolean): SourcePage[] =>
    ctx.db.raw<Rec>(`SELECT id, name, folder_id, visibility, own_visibility, created_by, deleted_at, position FROM ${table}
                     WHERE workspace_id = ? AND deleted_at IS NULL ORDER BY position, name`, workspaceId)
      .map((p): Rec => ({ ...p, own_visibility: Boolean(p.own_visibility) }))
      .filter((p) => sees(p))
      .map((p) => ({ id: String(p.id), name: String(p.name), folder_id: (p.folder_id as string | null) ?? null,
        private: scopeOf(p as never, folderOf(p.folder_id as string | null)) !== null }));
  const notebooks = pages("notebook", (p) => vis.seesNotebook(p as never));
  const panes = pages("pane", (p) => vis.seesPane(p as never));
  const used = new Set([...boards, ...notebooks, ...panes].map((p) => p.folder_id).filter((f): f is string => !!f));
  const folders = [...vis.folders.values()].filter((f) => used.has(f.id) && vis.seesFolder(f)).sort((a, b) => a.position - b.position)
    .map((f) => ({ id: f.id, name: f.name, color: f.color, visibility: f.visibility }));
  const shownFolders = new Set(folders.map((f) => f.id));
  const inFolder = (id: string | null) => (id && shownFolders.has(id) ? id : null);
  return {
    workspace: { id: ws.id, name: ws.name },
    folders,
    boards: boards.map((b) => ({
      id: b.id, name: b.name, folder_id: inFolder(b.folder_id), items: counts.get(b.id) ?? 0, subitems: counts.get(subs.get(b.id) ?? "") ?? 0,
      partial: visibleViews(ctx, b, act) !== null, private: vis.boardScope(b) !== null,
    })),
    notebooks: notebooks.map((p) => ({ ...p, folder_id: inFolder(p.folder_id) })),
    panes: panes.map((p) => ({ ...p, folder_id: inFolder(p.folder_id) })),
  };
}

// ── the copy of one board ──

/** The columns whose stored values list stored files, and those whose Markdown can show them. */
function fileColumns(fields: Field[]): { lists: Field[]; texts: Field[] } {
  return {
    lists: fields.filter((f) => fieldType(f).cls.acceptsUploads),
    texts: fields.filter((f) => fieldType(f).cls.markdown),
  };
}

/** The config of a column as its copy gets it, and what the copy says about it. A record column loses its connection
 *  (the copy shows its records again when someone connects the same account in the new workspace: connections.ts
 *  `adopt`). A Files column keeps new files in Plugboard. */
function copiedField(f: Field, notes: string[]): Field {
  const cfg: Rec = { ...(f.config ?? {}) };
  const cls = fieldType(f).cls;
  if (cls.linksRecords && cfg.connection_id) {
    cfg.connection_id = null;
    notes.push(`'${f.name}' links records of a service that is connected in the other workspace. It shows them again when someone connects the same account in this workspace.`);
  }
  if (cls.acceptsUploads && cfg.storage) {
    delete cfg.storage;
    notes.push(`'${f.name}' kept its new files in a connected service. In the copy, Plugboard keeps them.`);
  }
  return { ...f, config: cfg };
}

/** Whether the person may change the board's automations (src/api/routes/automations.ts `manages`): automations can
 *  hold secrets (webhook addresses and headers), so only such a person copies them. */
function managesAutomations(ctx: Ctx, board: Board, act: Actor): boolean {
  try {
    const m = requireWorkspace(ctx, board.workspace_id, act, "member");
    requireBoard(ctx, board.id, act, { write: true });
    return !isRestricted(m) && visibleViews(ctx, board, act) === null;
  } catch (e) {
    if (e instanceof ServiceError) return false;
    throw e;
  }
}

async function put(ctx: Ctx, key: string, value: unknown): Promise<void> {
  await ctx.env.FILES.put(objectKey(ctx, key), JSON.stringify(value), { httpMetadata: { contentType: "application/json" } });
}

export async function stageBoard(ctx: Ctx, workspaceId: string, who: SourceCaller, boardId: string, opts: StageOpts): Promise<StagedBoard> {
  const act = actorOf(ctx, who);
  requireWorkspace(ctx, workspaceId, act, "viewer");
  const board = requireBoard(ctx, boardId, act);
  if (board.workspace_id !== workspaceId || board.kind !== "board") throw new NotFound("Board not found");
  const sub = ctx.db.one<Board>("board", "SELECT * FROM board WHERE parent_board_id = ? AND kind = 'subitems'", board.id) ?? null;
  const notes: string[] = [];
  const raw = boardExport(ctx, board, { named: false }) as Rec;
  const rawSub = sub ? (boardExport(ctx, sub, { named: false }) as Rec) : null;

  // The items the person can see: live ones, and with a grant of some views only those that the views show.
  let items = (raw.items as Rec[]).filter((i) => !i.deleted_at);
  const gate = rowGate(ctx, board, act);
  if (gate) {
    const seen = gate.allows(ctx, ctx.db.all<Row>("row", 'SELECT * FROM "row" WHERE board_id = ? AND deleted_at IS NULL', board.id));
    items = items.filter((i) => seen.has(String(i.id)));
  }
  const kept = new Set(items.map((i) => String(i.id)));
  const subItems = rawSub ? (rawSub.items as Rec[]).filter((i) => !i.deleted_at && kept.has(String(i.parent_row_id))) : [];
  for (const i of subItems) kept.add(String(i.id));
  const views = visibleViews(ctx, board, act);
  if (views !== null) notes.push("You see only some views of this board, so the copy holds only those views and the items they show.");
  const automations = opts.automations && managesAutomations(ctx, board, act);
  const hadAutomations = (raw.automations as Rec[]).length + (rawSub ? (rawSub.automations as Rec[]).length : 0);
  if (opts.automations && !automations && hadAutomations) notes.push("Its automations were not copied: you can't manage the automations of this board.");

  const part = (x: Rec, own: Board, isSub: boolean): BoardPart => ({
    board: own,
    fields: (x.fields as Field[]).map((f) => copiedField(f, notes)),
    groups: x.groups as Rec[],
    views: (x.views as Rec[]).filter((v) => isSub || views === null || views.has(String(v.id))),
    presets: x.presets as Rec[],
    automations: automations ? (x.automations as Rec[]) : [],
  });
  const main = part(raw, board, false);
  const subPart = rawSub && sub ? part(rawSub, sub, true) : null;

  // The files that the items show, from the workspace's own records. A file kept in a connected service stays there.
  const fileIds = new Set<string>();
  for (const [p, list] of [[main, items], [subPart, subItems]] as [BoardPart | null, Rec[]][]) {
    if (!p) continue;
    const cols = fileColumns(p.fields);
    for (const i of list) {
      const values = (i.values ?? {}) as Rec;
      for (const f of cols.lists) for (const ref of Array.isArray(values[f.id]) ? values[f.id] : []) if (ref && typeof ref.id === "string") fileIds.add(ref.id.toLowerCase());
      for (const f of cols.texts) if (typeof values[f.id] === "string") for (const u of uuidsIn(values[f.id])) fileIds.add(u);
    }
  }
  let files: StoredFile[] = [];
  if (opts.files && fileIds.size) {
    files = ctx.db.all<StoredFile>("stored_file", "SELECT * FROM stored_file WHERE workspace_id = ? AND id IN (SELECT value FROM json_each(?))", workspaceId, ids(fileIds));
    const remote = files.filter((f) => f.remote).length;
    if (remote) notes.push(`${remote} ${remote === 1 ? "file is" : "files are"} kept in a connected service, so ${remote === 1 ? "it was" : "they were"} not copied.`);
    files = files.filter((f) => !f.remote);
  }

  // What each column and automation names in the workspace: the import leaves out those that name something it does not copy.
  const refs: Record<string, string[]> = {};
  const partIds: string[] = [];
  const named = new Map<string, string[]>();
  for (const p of [main, subPart]) {
    if (!p) continue;
    partIds.push(p.board.id, ...[...p.fields, ...p.groups, ...p.views, ...p.presets, ...p.automations].map((x) => String(x.id).toLowerCase()));
    for (const f of p.fields) named.set(f.id, uuidsIn(f.config).filter((u) => u !== f.id));
    for (const a of p.automations) named.set(String(a.id), uuidsIn([a.trigger, a.conditions, a.actions]).filter((u) => u !== String(a.id)));
  }
  const own = workspaceIds(ctx, workspaceId, [...new Set([...named.values()].flat())]);
  for (const [id, list] of named) {
    const r = list.filter((u) => own.has(u));
    if (r.length) refs[id] = r;
  }

  const comments = opts.comments ? [...(raw.comments as Rec[]), ...(rawSub ? (rawSub.comments as Rec[]) : [])].filter((c) => kept.has(String(c.row_id))) : [];
  const byRow = new Map<string, Rec[]>();
  for (const c of comments) byRow.set(String(c.row_id), [...(byRow.get(String(c.row_id)) ?? []), c]);
  const all: (Rec & { sub: boolean })[] = [...items.map((i) => ({ ...i, sub: false })), ...subItems.map((i) => ({ ...i, sub: true }))];
  const links = [...(raw.links as Rec[]), ...(rawSub ? (rawSub.links as Rec[]) : [])].filter((l) => kept.has(String(l.source_row_id)))
    .map((l) => ({ field_id: l.field_id, source_row_id: l.source_row_id, target_row_id: l.target_row_id, position: l.position ?? 0 }));

  const structure: BoardStructure = { main, sub: subPart, files };
  await put(ctx, `${opts.prefix}structure.json`, structure);
  await put(ctx, `${opts.prefix}rows.json`, [...kept]);
  let pages = 0;
  for (let at = 0; at < all.length; at += PAGE_ROWS) {
    const slice = all.slice(at, at + PAGE_ROWS);
    const page: ItemsPage = { items: slice, comments: slice.flatMap((i) => byRow.get(String(i.id)) ?? []) };
    await put(ctx, `${opts.prefix}items-${pages}.json`, page);
    pages++;
  }
  await put(ctx, `${opts.prefix}links.json`, links);
  return {
    id: board.id, name: board.name, sub: sub?.id ?? null, items: items.length, subitems: subItems.length, comments: comments.length,
    links: links.length, files: files.length, file_bytes: files.reduce((n, f) => n + Number(f.size || 0), 0), pages, ids: partIds, refs,
    notes: [...new Set(notes)],
  };
}

// ── the copy of one notebook or pane ──

export async function stagePage(ctx: Ctx, workspaceId: string, who: SourceCaller, kind: "notebook" | "pane", id: string, opts: StageOpts): Promise<StagedPage> {
  const act = actorOf(ctx, who);
  const m = requireWorkspace(ctx, workspaceId, act, "viewer");
  const notes: string[] = [];
  let copy: PageCopy;
  if (kind === "notebook") {
    const nb = requireNotebook(ctx, id, act);
    if (nb.workspace_id !== workspaceId) throw new NotFound("Notebook not found");
    let files: StoredFile[] = [];
    const listed = (nb.file_ids ?? []).map((f) => String(f).toLowerCase());
    if (opts.files && listed.length) {
      files = ctx.db.all<StoredFile>("stored_file", "SELECT * FROM stored_file WHERE workspace_id = ? AND id IN (SELECT value FROM json_each(?))", workspaceId, ids(listed));
      const remote = files.filter((f) => f.remote).length;
      if (remote) notes.push(`${remote} ${remote === 1 ? "file is" : "files are"} kept in a connected service, so ${remote === 1 ? "it was" : "they were"} not copied.`);
      files = files.filter((f) => !f.remote);
    }
    copy = { kind, page: nb, files, refs: {} };
  } else {
    const pane = requirePane(ctx, id, act);
    if (pane.workspace_id !== workspaceId) throw new NotFound("Pane not found");
    // Only the widgets that the person sees.
    const widgets = visibleWidgets(Visibility.load(ctx, workspaceId, m), (pane.widgets ?? []) as never) as Rec[];
    const own = workspaceIds(ctx, workspaceId, uuidsIn(widgets));
    const refs: Record<string, string[]> = {};
    for (const w of widgets) refs[String(w.id)] = uuidsIn(w).filter((u) => u !== String(w.id) && own.has(u));
    copy = { kind, page: { ...pane, widgets }, files: [], refs };
  }
  await put(ctx, `${opts.prefix}page.json`, copy);
  return {
    id: copy.page.id, name: copy.page.name, kind, files: copy.files.length, file_bytes: copy.files.reduce((n, f) => n + Number(f.size || 0), 0), notes,
  };
}

// ── requests between databases ──

/** Answer a request in the database that holds the source workspace. A refusal is an answer, not a throw: it must keep
 *  its status across a call between two objects. */
export async function answerSourceRequest(ctx: Ctx, req: SourceRequest): Promise<SourceAnswer> {
  try {
    if (req.op === "pages") return { value: sourcePages(ctx, req.workspace, req.who) };
    if (req.op === "board") return { value: await stageBoard(ctx, req.workspace, req.who, req.board, req.opts) };
    if (req.op === "page") return { value: await stagePage(ctx, req.workspace, req.who, req.kind, req.id, req.opts) };
    return { error: { status: 422, message: "Unknown request" } };
  } catch (e) {
    if (e instanceof ServiceError) return { error: { status: e.status, message: e.message } };
    throw e;
  }
}

export function unwire<T>(answer: SourceAnswer): T {
  if ("error" in answer) throw new HttpError(answer.error.status, answer.error.message);
  return answer.value as T;
}

/** A source that sends each request through `send`. */
export function wiredSource(workspaceId: string, send: (req: SourceRequest) => Promise<SourceAnswer>): WorkspaceSource {
  return {
    pages: async (who) => unwire<SourcePages>(await send({ op: "pages", workspace: workspaceId, who })),
    stageBoard: async (who, board, opts) => unwire<StagedBoard>(await send({ op: "board", workspace: workspaceId, who, board, opts })),
    stagePage: async (who, kind, id, opts) => unwire<StagedPage>(await send({ op: "page", workspace: workspaceId, who, kind, id, opts })),
  };
}

/** The source workspace in this database. */
export function localSource(ctx: Ctx, workspaceId: string): WorkspaceSource {
  return {
    pages: async (who) => sourcePages(ctx, workspaceId, who),
    stageBoard: (who, board, opts) => stageBoard(ctx, workspaceId, who, board, opts),
    stagePage: (who, kind, id, opts) => stagePage(ctx, workspaceId, who, kind, id, opts),
  };
}

/** The source workspace, wherever its database is. */
export function sourceFor(ctx: Ctx, workspaceId: string): WorkspaceSource {
  return edition.workspaceSource?.(ctx, workspaceId) ?? localSource(ctx, workspaceId);
}

/** The other workspaces that a person is a member of: where they can import from. An API key that is limited to one
 *  workspace has none. Read in the database that holds every member (a hosted customer's home: src/saas/cells/). */
export function sourceWorkspaces(ctx: Ctx, targetId: string, act: Actor): { id: string; name: string; role: string }[] {
  if (act.workspace_scope || !act.user_id) return [];
  return ctx.db.raw<{ id: string; name: string; role: string }>(
    `SELECT w.id, w.name, m.role FROM workspace_member m JOIN workspace w ON w.id = m.workspace_id
      WHERE m.user_id = ? AND w.id != ? ORDER BY lower(w.name), w.id`, act.user_id, targetId);
}
