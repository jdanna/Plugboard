/** Restore one board from a snapshot (an export archive, src/backups/export.ts): as a copy beside the board, or in place.
 *
 *  `readBoard` awaits (it reads the archive); `applyBoard` is synchronous and runs in one `ctx.db.tx`.
 *
 *  As a copy: a new board with new ids for everything in it. Its automations start off. Links to items of other boards
 *  stay when those items still exist.
 *
 *  In place: the board goes back to the snapshot, an item at a time. An item of the snapshot is put back or changed back
 *  (so its activity and the links other boards hold to it stay). An item made since goes to the trash, where it can be
 *  taken back out. Columns, groups, views, presets and automations made since are deleted. Comments made since are
 *  deleted. A board that was deleted for good comes back with the ids it had, with the history of its items, its inbound
 *  hooks and its public links (when the snapshot holds them). Its board-level webhooks and column widths do not come back. An item that was moved to another board
 *  since the snapshot stays there with its values, subitems, comments and links: it is left out and counted
 *  (`items_elsewhere`). The copy saved before the restore holds only this board, so taking the item back would lose what
 *  it got on the other board.
 *
 *  Both: a user that no longer exists is left out of "created by". A link to an item that no longer exists is dropped.
 *  A column that connects to a board that no longer exists is dropped. A file is kept only while its record still exists:
 *  a hosted nightly export holds the file list, not the files, so a file that was deleted for good (no item used it for
 *  longer than the file retention) cannot come back; its reference is removed and counted (`files_missing`). */
import { dropBoardCache } from "../boardCache/index";
import type { Ctx } from "../ctx";
import { BOOL_COLUMNS, JSON_COLUMNS } from "../db/schema";
import { nowIso, uuid } from "../db/sql";
import { type ConfigContext, fieldType, typesWith } from "../fields";
import type { Board, Field } from "../models";
import { PRIVATE, SHARED, isPrivate } from "../models";
import { adoptOnBoards, wakeBoards } from "../integrations/wake";
import { forgetBoard } from "../services/access";
import type { Actor } from "../services/actor";
import { subitemsName } from "../services/boards";
import { invalidateBoards } from "../services/computed";
import { checkDbRoom } from "../services/entitlements";
import { Invalid, NotFound } from "../services/errors";
import { BOARD_CREATED, WORKSPACE_RESTORED, domainEvent, publish, publishBoardEvent } from "../services/events";
import { boardFields } from "../services/fields";
import { markForCheck } from "../services/files";
import { nextNavPosition } from "../services/positions";
import type { ArchiveReader } from "./archive";

type Rec = Record<string, any>;

/** `workspaces/<id>/boards/<board id>.json` of an archive. */
export interface BoardFile {
  board: Board;
  fields: Field[];
  groups: Rec[];
  views: Rec[];
  presets: Rec[];
  automations: Rec[];
  items: Rec[];
  links: Rec[];
  comments: Rec[];
  /** Since the export of history, hooks and links. An older archive has none. */
  inbound_hooks?: Rec[];
  public_links?: Rec[];
}

export interface BoardSnapshot {
  /** When the snapshot was made (ISO). */
  time: string;
  main: BoardFile;
  sub: BoardFile | null;
  /** The history of the items of both boards (`row_activity`), when `readBoard` was asked for it and the archive has it. */
  activity?: Rec[];
}

/** A board as a snapshot lists it (`workspace.json` `boards`; format version 1: read from each board's file). */
export interface ListedBoard {
  id: string;
  name: string;
  kind: string;
  parent_board_id: string | null;
  folder_id: string | null;
  visibility: string;
  created_by: string | null;
  deleted_at: string | null;
  items: number;
}

export interface RestoreResult {
  board_id: string;
  name: string;
  copy: boolean;
  snapshot_time: string;
  counts: { items: number; subitems: number; columns: number; comments: number; links: number };
  /** In place: items made since the snapshot, now in the trash. */
  items_trashed: number;
  /** In place: items of the snapshot that are on another board now (moved). They stay where they are. */
  items_elsewhere: number;
  links_dropped: number;
  columns_dropped: number;
  files_missing: number;
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/** A JSON value with every id of the map replaced, in one pass over its text (keys, values, ids inside text). */
export function remapUuids<T>(value: T, map: Map<string, string>): T {
  if (!map.size) return value;
  return JSON.parse(JSON.stringify(value ?? null).replace(UUID, (m) => map.get(m.toLowerCase()) ?? m));
}

/** The boards of one workspace in a snapshot, subitems boards and trashed ones included. */
export async function listBoards(archive: ArchiveReader, workspaceId: string): Promise<ListedBoard[]> {
  const ws = await archive.json<{ boards?: ListedBoard[] }>(`workspaces/${workspaceId}/workspace.json`);
  if (!ws) return [];
  if (ws.boards) return ws.boards;
  const out: ListedBoard[] = [];
  for (const name of archive.names(`workspaces/${workspaceId}/boards/`)) {
    const f = await archive.json<BoardFile>(name);
    if (!f) continue;
    const b = f.board;
    out.push({ id: b.id, name: b.name, kind: b.kind, parent_board_id: b.parent_board_id, folder_id: b.folder_id, visibility: b.visibility,
      created_by: b.created_by, deleted_at: b.deleted_at, items: f.items.filter((i) => !i.deleted_at).length });
  }
  return out;
}

/** One board and its subitems board, read from a snapshot. Await it before the transaction. `history`: also the history
 *  of their items, which only a board that was deleted for good gets back (it can be large). */
export async function readBoard(archive: ArchiveReader, workspaceId: string, boardId: string, opts: { history?: boolean } = {}): Promise<BoardSnapshot> {
  const base = `workspaces/${workspaceId}/boards/`;
  const main = await archive.json<BoardFile>(`${base}${boardId}.json`);
  if (!main || main.board.kind !== "board") throw new NotFound("That board isn't in this backup");
  const listed = await listBoards(archive, workspaceId);
  const subId = listed.find((b) => b.parent_board_id === boardId)?.id;
  const sub = subId ? await archive.json<BoardFile>(`${base}${subId}.json`) : null;
  const out: BoardSnapshot = { time: archive.manifest.created_at, main, sub };
  if (opts.history) {
    out.activity = [];
    for (const id of [boardId, ...(subId ? [subId] : [])]) {
      const pages = archive.names(`workspaces/${workspaceId}/activity/${id}/`)
        .sort((a, b) => Number(a.split("/").pop()!.replace(".json", "")) - Number(b.split("/").pop()!.replace(".json", "")));
      for (const name of pages) out.activity.push(...((await archive.json<Rec[]>(name)) ?? []));
    }
  }
  return out;
}

/** The columns of a table, to leave out what a snapshot of another schema version names. */
function columns(ctx: Ctx, table: string): Set<string> {
  return ctx.memo(`restore-cols:${table}`, () => new Set(ctx.db.raw<{ name: string }>(`PRAGMA table_info("${table}")`).map((c) => c.name)));
}

function fit(ctx: Ctx, table: string, rec: Rec): Rec {
  const cols = columns(ctx, table);
  return Object.fromEntries(Object.entries(rec).filter(([k]) => cols.has(k)));
}

function idsOf(ctx: Ctx, query: string, ...params: string[]): Set<string> {
  return new Set(ctx.db.raw<{ id: string }>(query, ...params).map((r) => r.id));
}

const json = (list: Iterable<string>) => JSON.stringify([...list]);

interface Work {
  ctx: Ctx;
  actor: Actor;
  users: Set<string>;
  result: RestoreResult;
  /** Types whose columns point at another board. */
  linking: Set<string>;
  /** Types whose values list stored files. */
  fileTypes: Set<string>;
}

function user(w: Work, id: unknown): string | null {
  return typeof id === "string" && w.users.has(id) ? id : null;
}

/** The snapshot's columns that can exist now: not those that connect to a board that is gone. */
function keptFields(w: Work, file: BoardFile): Field[] {
  return file.fields.filter((f) => {
    if (!w.linking.has(f.type)) return true;
    const target = (f.config as Rec | null)?.target_board_id;
    if (target && w.ctx.db.value("SELECT 1 FROM board WHERE id = ?", String(target))) return true;
    w.result.columns_dropped++;
    return false;
  });
}

/** An item's stored values without the columns that were dropped, and without files whose records are gone. */
function values(w: Work, item: Rec, fields: Field[], dropped: Set<string>, fileIds: Set<string>, used: Set<string>): Rec {
  const data: Rec = { ...(item.values ?? {}) };
  for (const fid of dropped) delete data[fid];
  for (const f of fields) {
    if (!w.fileTypes.has(f.type) || !Array.isArray(data[f.id])) continue;
    data[f.id] = (data[f.id] as Rec[]).filter((ref) => {
      if (!ref || typeof ref.id !== "string") return true;
      if (fileIds.has(ref.id)) {
        used.add(ref.id);
        return true;
      }
      w.result.files_missing++;
      return false;
    });
  }
  return data;
}

function rowRecord(w: Work, item: Rec, boardId: string, data: Rec): Rec {
  return fit(w.ctx, "row", {
    id: item.id, board_id: boardId, group_id: item.group_id ?? null, parent_row_id: item.parent_row_id ?? null, position: item.position ?? 0,
    title: item.title ?? null, data, created_by: user(w, item.created_by), updated_by: user(w, item.updated_by), created_at: item.created_at,
    updated_at: item.updated_at, deleted_at: item.deleted_at ?? null, deleted_by: item.deleted_at ? user(w, item.deleted_by) : null,
  });
}

/** Insert the snapshot's links whose column was kept and whose two items exist. A link to an item in `skip` (moved to
 *  another board since the snapshot) is dropped. */
function putLinks(w: Work, files: BoardFile[], fieldIds: Set<string>, newIds: boolean, skip: Set<string> = new Set()): void {
  const db = w.ctx.db;
  const seen = new Set<string>();
  for (const file of files) {
    for (const l of file.links) {
      const key = `${l.field_id}|${l.source_row_id}|${l.target_row_id}`;
      const ok = fieldIds.has(l.field_id) && !seen.has(key) && !skip.has(l.source_row_id) && !skip.has(l.target_row_id)
        && db.value('SELECT COUNT(*) FROM "row" WHERE id IN (?, ?)', l.source_row_id, l.target_row_id) === (l.source_row_id === l.target_row_id ? 1 : 2);
      if (!ok) {
        w.result.links_dropped++;
        continue;
      }
      seen.add(key);
      db.insert("row_link", { id: newIds || !l.id ? uuid() : l.id, field_id: l.field_id, source_row_id: l.source_row_id, target_row_id: l.target_row_id,
        position: l.position ?? 0, created_at: l.created_at ?? nowIso() });
      w.result.counts.links++;
    }
  }
}

/** A row as it was, unless a row with its key exists (a token that another hook took since, an id that is in use). */
function insertKept(w: Work, table: string, rec: Rec): boolean {
  const row = fit(w.ctx, table, rec);
  const keys = Object.keys(row);
  const json = new Set(JSON_COLUMNS[table] ?? []);
  const bools = new Set(BOOL_COLUMNS[table] ?? []);
  const params = keys.map((k) => {
    const v = row[k];
    if (v === null || v === undefined) return null;
    // The archive holds decoded values: a JSON column's text value (a history entry's "before") is encoded too.
    if (json.has(k)) return JSON.stringify(v);
    if (bools.has(k) || typeof v === "boolean") return v ? 1 : 0;
    return typeof v === "object" ? JSON.stringify(v) : (v as string | number);
  });
  return w.ctx.db.run(`INSERT OR IGNORE INTO "${table}" (${keys.map((k) => `"${k}"`).join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`, ...params) > 0;
}

/** What a board that was deleted for good gets back besides its content: the history of its items, its inbound hooks and
 *  its public links (an archive made before they were exported has none). A row that names something gone is left out. */
function putBack(w: Work, files: BoardFile[], activity: Rec[], rowIds: Set<string>): void {
  const db = w.ctx.db;
  // The history: the rows of the items that came back. `id` keeps its old value; no new row takes an old id.
  for (const a of activity) {
    if (!rowIds.has(a.row_id)) continue;
    insertKept(w, "row_activity", a);
  }
  for (const file of files) {
    for (const h of file.inbound_hooks ?? []) insertKept(w, "inbound_hook", { ...h, board_id: file.board.id, created_by: user(w, h.created_by) });
    for (const l of file.public_links ?? []) {
      // A link belongs to who made it: without that account it has no owner, and it stays gone.
      if (!user(w, l.created_by)) continue;
      if (l.view_id && !db.value("SELECT 1 FROM board_view WHERE id = ?", String(l.view_id))) continue;
      insertKept(w, "public_link", { ...l, board_id: file.board.id, pane_id: null, notebook_id: null });
    }
  }
}

function putComments(w: Work, file: BoardFile, rowIds: Set<string>): void {
  const db = w.ctx.db;
  const ids = new Set(file.comments.map((c) => c.id as string));
  const have = idsOf(w.ctx, "SELECT id FROM row_comment WHERE id IN (SELECT value FROM json_each(?))", json(ids));
  // Parents first: a reply names its parent.
  const ordered = [...file.comments].sort((a, b) => Number(Boolean(a.parent_id)) - Number(Boolean(b.parent_id)));
  for (const c of ordered) {
    if (!rowIds.has(c.row_id)) continue;
    const rec = fit(w.ctx, "row_comment", { id: c.id, row_id: c.row_id, parent_id: c.parent_id && ids.has(c.parent_id) ? c.parent_id : null,
      author_id: user(w, c.author_id), author_label: c.author_label ?? null, body: c.body, created_at: c.created_at, updated_at: c.updated_at, deleted_at: null });
    if (have.has(c.id)) db.update("row_comment", rec, "id = ?", c.id);
    else db.insert("row_comment", rec);
    w.result.counts.comments++;
  }
}

/** After the columns of a copy exist: what `copyConfig` left out (a two-way connection gets a new mirror column). */
function finishCopiedFields(w: Work, target: Board, sources: Field[], map: Map<string, string>): void {
  const now = boardFields(w.ctx, target.id);
  const c: ConfigContext = { ctx: w.ctx, board: target, boardFields: now, actor: null };
  for (const f of sources) {
    const nf = now.find((x) => x.id === map.get(f.id));
    if (!nf) continue;
    fieldType(nf).onCopied(f.config ?? {}, c);
    w.ctx.db.update("field", { config: nf.config }, "id = ?", nf.id);
  }
}

function copy(w: Work, workspaceId: string, snap: BoardSnapshot, name: string | undefined, fileIds: Set<string>, used: Set<string>): Board {
  const db = w.ctx.db;
  const now = nowIso();
  const files = [snap.main, ...(snap.sub ? [snap.sub] : [])];
  const map = new Map<string, string>();
  for (const f of files) {
    map.set(f.board.id, uuid());
    for (const list of [f.fields, f.groups, f.views, f.presets, f.automations, f.items, f.comments]) for (const o of list) map.set(String(o.id).toLowerCase(), uuid());
  }
  const R = <T>(v: T) => remapUuids(v, map);
  const wasPrivate = isPrivate(snap.main.board);
  const title = (name || "").trim() || `${snap.main.board.name} (restored ${snap.time.slice(0, 10)})`.slice(0, 200);
  const main = fit(w.ctx, "board", { ...R(snap.main.board), name: title, workspace_id: workspaceId, folder_id: null, parent_board_id: null,
    position: nextNavPosition(w.ctx, workspaceId), created_by: w.actor.user_id, visibility: wasPrivate ? PRIVATE : SHARED, own_visibility: wasPrivate,
    deleted_at: null, deleted_by: null, computed_version: 0, created_at: now, updated_at: now }) as Board;
  db.insert("board", main);
  const boards: Board[] = [main];
  if (snap.sub) {
    const sub = fit(w.ctx, "board", { ...R(snap.sub.board), name: subitemsName(title), workspace_id: workspaceId, folder_id: null, parent_board_id: main.id,
      created_by: w.actor.user_id, visibility: SHARED, own_visibility: false, deleted_at: null, deleted_by: null, computed_version: 0,
      created_at: now, updated_at: now }) as Board;
    db.insert("board", sub);
    boards.push(sub);
  }
  const fieldIds = new Set<string>();
  const rowIds = new Set<string>();
  const keptOf: Field[][] = [];
  files.forEach((file, i) => {
    const board = boards[i];
    const kept = keptFields(w, file);
    keptOf.push(kept);
    const dropped = new Set(file.fields.filter((f) => !kept.includes(f)).map((f) => f.id));
    for (const f of kept) {
      const rec = R(f) as Field;
      db.insert("field", fit(w.ctx, "field", { ...rec, board_id: board.id, config: fieldType(rec).copyConfig(rec.config ?? {}), created_at: now, updated_at: now }));
      fieldIds.add(rec.id);
      w.result.counts.columns++;
    }
    for (const g of file.groups) db.insert("board_group", fit(w.ctx, "board_group", { ...R(g), board_id: board.id }));
    for (const v of file.views) db.insert("board_view", fit(w.ctx, "board_view", { ...R(v), board_id: board.id, created_by: user(w, v.created_by) }));
    for (const p of file.presets) db.insert("board_preset", fit(w.ctx, "board_preset", { ...R(p), board_id: board.id, created_by: user(w, p.created_by) }));
    // A copy's automations start off: two boards must not both act on the same events without someone deciding so.
    for (const a of file.automations) {
      db.insert("automation", fit(w.ctx, "automation", { ...R(a), board_id: board.id, enabled: false, next_run_at: null, run_count: 0,
        created_by: user(w, a.created_by), created_at: now, updated_at: now }));
    }
    for (const item of file.items) {
      const data = values(w, item, kept, dropped, fileIds, used);
      const rec = rowRecord(w, R({ ...item, values: data }), board.id, R(data));
      db.insert("row", { ...rec, number: db.next("row_number") });
      rowIds.add(rec.id);
      if (!item.deleted_at) w.result.counts[i ? "subitems" : "items"]++;
    }
  });
  boards.forEach((board, i) => finishCopiedFields(w, board, keptOf[i], map));
  putLinks(w, files.map((f) => ({ ...f, links: R(f.links) })), fieldIds, true);
  for (const file of files) putComments(w, { ...file, comments: R(file.comments) }, rowIds);
  return main;
}

function replace(w: Work, workspaceId: string, snap: BoardSnapshot, fileIds: Set<string>, used: Set<string>): Board {
  const db = w.ctx.db;
  const now = nowIso();
  const files = [snap.main, ...(snap.sub ? [snap.sub] : [])];

  // The boards: changed back, taken out of the trash, or put back with the ids they had.
  const wasLive = new Set<string>();
  const boards: Board[] = files.map((file) => {
    const b = file.board;
    const live = db.get<Board>("board", b.id);
    if (live) wasLive.add(b.id);
    if (live && live.workspace_id !== workspaceId) throw new Invalid("That board is in another workspace now: restore it as a copy");
    if (live) {
      db.update("board", { name: b.name, description: b.description, color: b.color, icon: b.icon, summary: b.summary, default_view_id: b.default_view_id,
        deleted_at: null, deleted_by: null, updated_at: now }, "id = ?", b.id);
    } else {
      const folder = b.folder_id && db.value("SELECT 1 FROM board_folder WHERE id = ? AND workspace_id = ?", b.folder_id, workspaceId) ? b.folder_id : null;
      db.insert("board", fit(w.ctx, "board", { ...b, workspace_id: workspaceId, folder_id: folder, created_by: user(w, b.created_by), deleted_at: null,
        deleted_by: null, computed_version: 0, updated_at: now }));
    }
    forgetBoard(w.ctx, b.id);
    return db.get<Board>("board", b.id)!;
  });
  /** The boards that were deleted for good: they get back their history, hooks and links. */
  const gone = new Set(files.filter((f) => !wasLive.has(f.board.id)).map((f) => f.board.id));
  // A subitems board made since the snapshot stays, and its items go to the trash with the others.
  const boardIds = new Set(boards.map((b) => b.id));
  for (const b of db.all<Board>("board", "SELECT * FROM board WHERE parent_board_id = ?", snap.main.board.id)) boardIds.add(b.id);

  const fieldIds = new Set<string>();
  const rowIds = new Set<string>();
  /** Items of the snapshot that are on another board now. */
  const elsewhere = new Set<string>();
  files.forEach((file, i) => {
    const board = boards[i];
    const kept = keptFields(w, file);
    const keptIds = new Set(kept.map((f) => f.id));
    const dropped = new Set(file.fields.filter((f) => !keptIds.has(f.id)).map((f) => f.id));
    // Columns made since the snapshot go, as when someone deletes them (a mirror column on another board becomes one-way).
    const liveFields = boardFields(w.ctx, board.id);
    for (const f of liveFields) {
      if (keptIds.has(f.id)) continue;
      fieldType(f).onDeleted({ ctx: w.ctx, board, boardFields: liveFields, actor: null });
      db.run("DELETE FROM field WHERE id = ?", f.id);
    }
    const liveIds = new Set(liveFields.map((f) => f.id));
    for (const f of kept) {
      const config: Rec = { ...(f.config ?? {}) };
      // The other side of a two-way connection, as it is now: gone, or one-way since this column was deleted.
      if (config.inverse_field_id) {
        const inverse = db.get<Field>("field", String(config.inverse_field_id));
        if (!inverse) Object.assign(config, { inverse_field_id: null, two_way: false });
        else db.update("field", { config: { ...(inverse.config ?? {}), inverse_field_id: f.id, two_way: true } }, "id = ?", inverse.id);
      }
      const rec = fit(w.ctx, "field", { ...f, board_id: board.id, config });
      if (liveIds.has(f.id)) db.update("field", rec, "id = ?", f.id);
      else db.insert("field", rec);
      fieldIds.add(f.id);
      w.result.counts.columns++;
    }
    const sets: [string, Rec[], (r: Rec) => Rec][] = [
      ["board_group", file.groups, (g) => g],
      ["board_view", file.views, (v) => ({ ...v, created_by: user(w, v.created_by) })],
      ["board_preset", file.presets, (p) => ({ ...p, created_by: user(w, p.created_by) })],
      // The schedule pass gives a scheduled automation its next time again.
      ["automation", file.automations, (a) => ({ ...a, next_run_at: null, created_by: user(w, a.created_by) })],
    ];
    for (const [table, list, shape] of sets) {
      const want = new Set(list.map((o) => o.id as string));
      const have = idsOf(w.ctx, `SELECT id FROM ${table} WHERE board_id = ?`, board.id);
      for (const id of have) if (!want.has(id)) db.run(`DELETE FROM ${table} WHERE id = ?`, id);
      for (const o of list) {
        const rec = fit(w.ctx, table, { ...shape(o), board_id: board.id });
        if (have.has(o.id)) db.update(table, rec, "id = ?", o.id);
        else db.insert(table, rec);
      }
    }
    const groups = new Set(file.groups.map((g) => g.id as string));
    for (const item of file.items) {
      const rec = rowRecord(w, { ...item, group_id: groups.has(item.group_id) ? item.group_id : null }, board.id, values(w, item, kept, dropped, fileIds, used));
      // A subitem whose parent the snapshot does not hold has no place.
      if (rec.parent_row_id && !rowIds.has(rec.parent_row_id)) continue;
      const at = db.value<string>('SELECT board_id FROM "row" WHERE id = ?', item.id);
      // Moved to another board since the snapshot (a move keeps the id): it stays there, with what it got there.
      if (at !== undefined && !boardIds.has(at)) {
        elsewhere.add(item.id);
        if (!item.deleted_at) w.result.items_elsewhere++;
        continue;
      }
      if (at !== undefined) db.update("row", rec, "id = ?", item.id);
      else {
        const free = Number.isInteger(item.number) && !db.value('SELECT 1 FROM "row" WHERE number = ?', item.number);
        db.insert("row", { ...rec, number: free ? item.number : db.next("row_number") });
      }
      rowIds.add(item.id);
      if (!item.deleted_at) w.result.counts[i ? "subitems" : "items"]++;
    }
  });

  // Items made since the snapshot: to the trash, where a person can take them back out.
  w.result.items_trashed = db.run(
    `UPDATE "row" SET deleted_at = ?, deleted_by = ? WHERE deleted_at IS NULL AND board_id IN (SELECT value FROM json_each(?))
       AND id NOT IN (SELECT value FROM json_each(?))`, now, w.actor.user_id, json(boardIds), json(rowIds));

  db.run("DELETE FROM row_link WHERE field_id IN (SELECT value FROM json_each(?))", json(fieldIds));
  putLinks(w, files, fieldIds, false, elsewhere);
  db.run(`DELETE FROM row_comment WHERE created_at > ? AND row_id IN (SELECT value FROM json_each(?))`, snap.time, json(rowIds));
  for (const file of files) putComments(w, file, rowIds);
  if (gone.size) putBack(w, files.filter((f) => gone.has(f.board.id)), snap.activity ?? [], rowIds);
  return boards[0];
}

/** Put a snapshot's board into the database. Call it inside one `ctx.db.tx`, after `readBoard`.
 *  `mode` "copy": a new board; "replace": the board itself, as it was. */
export function applyBoard(ctx: Ctx, actor: Actor, workspaceId: string, snap: BoardSnapshot, mode: "copy" | "replace", opts: { name?: string } = {}): RestoreResult {
  if (!ctx.db.value("SELECT 1 FROM workspace WHERE id = ?", workspaceId)) throw new NotFound("Workspace not found");
  if (mode === "copy") checkDbRoom(ctx); // a copy adds a whole board; in place the board takes its old place again
  const result: RestoreResult = { board_id: "", name: "", copy: mode === "copy", snapshot_time: snap.time,
    counts: { items: 0, subitems: 0, columns: 0, comments: 0, links: 0 }, items_trashed: 0, items_elsewhere: 0, links_dropped: 0, columns_dropped: 0, files_missing: 0 };
  const w: Work = { ctx, actor, result, users: idsOf(ctx, 'SELECT id FROM "user"'), linking: new Set(typesWith("linksBoards")),
    fileTypes: new Set(typesWith("acceptsUploads")) };
  const fileIds = idsOf(ctx, "SELECT id FROM stored_file WHERE workspace_id = ?", workspaceId);
  const used = new Set<string>();
  const board = mode === "copy" ? copy(w, workspaceId, snap, opts.name, fileIds, used) : replace(w, workspaceId, snap, fileIds, used);
  // Files the board uses again are no longer on their way out; the sweep looks at the others again.
  markForCheck(ctx, [...used]);
  const touched = ctx.db.raw<{ id: string }>("SELECT id FROM board WHERE id = ? OR parent_board_id = ?", board.id, board.id).map((r) => r.id);
  // A record column whose connection was removed, and made again before the restore, links through the new one.
  adoptOnBoards(ctx, touched, typesWith("linksRecords"));
  for (const id of touched) forgetBoard(ctx, id);
  invalidateBoards(ctx, touched);
  dropBoardCache(ctx, touched);
  // A record column or an enabled automation that came back uses its connection again (`wake.ts`).
  wakeBoards(ctx, touched);
  const saved = ctx.db.get<Board>("board", board.id)!;
  result.board_id = saved.id;
  result.name = saved.name;
  if (mode === "copy") publishBoardEvent(ctx, saved, BOARD_CREATED, actor, { visibility: true, restored_from: snap.main.board.id });
  // In place, anything on the board may have changed: every page of the workspace reads its data again.
  else publish(ctx, domainEvent({ type: WORKSPACE_RESTORED, workspace_id: workspaceId, board_id: saved.id, actor, data: { board_id: saved.id }, visibility: true }));
  return result;
}
