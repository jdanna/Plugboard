/** Row (item) operations (services/rows.py). All writes go through here so history, side effects (connections), live
 *  updates and automation events stay consistent. The original's derived-value propagation (`_settles`,
 *  services/computed.py) has no counterpart: values are computed on read. */
import type { Ctx } from "../ctx";
import { ids, nowIso, uuid } from "../db/sql";
import { type Change, FieldValueError, type WriteContext, fieldType, typeClass } from "../fields";
import { isBlank } from "../formula/values";
import type { Board, BoardPreset, Field, Group, Row } from "../models";
import { ROW_COLUMNS } from "../models";
import * as activity from "./activity";
import { noteItemsWritten } from "../apiUsage";
import type { Actor } from "./actor";
import { getBoard } from "./access";
import { BoardService } from "./boards";
import { Invalid, NotFound } from "./errors";
import {
  BUTTON_CLICKED, LINKS_CHANGED, ROWS_BULK, ROW_CREATED, ROW_DELETED, ROW_MOVED, ROW_REORDERED, ROW_RESTORED, ROW_UPDATED,
  SUBITEMS_CHANGED, type DomainEvent, domainEvent, publish,
} from "./events";
import { GROUP_TOKEN } from "./filters";
import { noteWritten } from "./computed";
import { DataGraph } from "./graph";
import { checkDbRoom } from "./entitlements";
import { BOARD_FULL, checkItemSize, MAX_BOARD_ROWS } from "./limits";
import { nextPosition } from "./positions";

export { GROUP_TOKEN, groupMatches } from "./filters";

/** What `row.title` stores: the primary column's text, unless it's computed (a formula, so not stored). */
export function rowTitle(graph: DataGraph, row: Row): string | null {
  const prim = graph.primaryField(row.board_id);
  const v = prim && !graph.ftype(prim).computed ? (row.data ?? {})[prim.id] : null;
  return typeof v === "string" ? v : null;
}

/** The values a row holds itself (not computed ones), as input for another row's write: what `duplicate` copies and a
 *  preset keeps. `primary: false` leaves out the primary column. */
export function copyableValues(graph: DataGraph, row: Row, primary = true): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  for (const f of graph.boardFields(row.board_id)) {
    const t = graph.ftype(f);
    if (t.computed || !t.hasValue || (f.is_primary && !primary)) continue;
    const v = graph.value(row, f);
    if (!isBlank(v)) values[f.id] = t.copyInput(v);
  }
  return values;
}

/** What `rows` hold in their own columns, as input for writes to the columns `columns` maps those to, keyed by row id.
 *  `moving`: the values leave their columns (`onValuesMoved`). */
export function carriedValues(ctx: Ctx, rows: Row[], columns: Map<string, Field>, moving = false): Map<string, Record<string, unknown>> {
  const g = new DataGraph(ctx);
  const boards = new Set(rows.map((r) => r.board_id));
  g.loadBoards(boards);
  const stored = new Map([...boards].map((bid) => [bid, g.boardFields(bid).filter((f) => g.ftype(f).hasValue && !g.ftype(f).computed)]));
  g.load(rows, [...stored.values()].flat().map((f) => f.id));
  const values = new Map(rows.map((r) => [r.id, {} as Record<string, unknown>]));
  for (const [bid, fields] of stored) {
    const mine = rows.filter((r) => r.board_id === bid);
    for (const f of fields) {
      const t = g.ftype(f);
      const to = columns.get(f.id);
      if (!to && !moving) continue;
      const vals = mine.map((r) => g.value(r, f));
      if (moving) t.onValuesMoved(ctx, vals.filter((v) => v !== null && v !== undefined));
      if (!to) continue;
      mine.forEach((r, i) => {
        const raw = isBlank(vals[i]) ? null : t.carriedInput(vals[i], fieldType(to), g);
        if (!isBlank(raw)) values.get(r.id)![to.id] = raw;
      });
    }
  }
  return values;
}

/** `values` (by column id) for the board's columns that still exist and hold values of their own. */
function writable(graph: DataGraph, boardId: string, values: Record<string, unknown>): Record<string, unknown> {
  const live = new Set(graph.boardFields(boardId).filter((f) => !graph.ftype(f).computed && graph.ftype(f).hasValue).map((f) => f.id));
  return Object.fromEntries(Object.entries(values ?? {}).filter(([k]) => live.has(k)));
}

export function changeDict(c: Change): Record<string, unknown> {
  return {
    field_id: c.field.id, field_name: c.field.name, field_type: c.field.type, old: c.old, new: c.new,
    old_text: c.oldText, new_text: c.newText, ...(Object.keys(c.meta ?? {}).length ? { meta: c.meta } : {}),
  };
}

const SAVED_COLUMNS = ["board_id", "group_id", "parent_row_id", "position", "data", "title", "updated_by", "updated_at", "deleted_at", "deleted_by"] as const;

/** Write a row's columns back. Only the changed ones: SQLite fires the trigger `tr_row_dirty_update` (`UPDATE OF data,
 *  title, group_id, parent_row_id, board_id, deleted_at`) for a column in the SET list also when its value stays the
 *  same. A move to another position, for example, must not make the row's kept values dirty. */
export function saveRow(ctx: Ctx, row: Row): void {
  const next: Record<string, unknown> = {
    board_id: row.board_id, group_id: row.group_id, parent_row_id: row.parent_row_id, position: row.position, data: row.data ?? {},
    title: row.title, updated_by: row.updated_by, updated_at: row.updated_at, deleted_at: row.deleted_at, deleted_by: row.deleted_by,
  };
  // The stored texts, not decoded: `data` is compared as JSON text.
  const stored = ctx.db.raw<Record<string, unknown>>(`SELECT ${SAVED_COLUMNS.join(", ")} FROM "row" WHERE id = ?`, row.id)[0];
  if (!stored) return;
  const patch: Record<string, unknown> = {};
  for (const k of SAVED_COLUMNS) {
    const v = next[k] === undefined ? null : next[k];
    const json = k === "data" ? JSON.stringify(v) : "";
    const same = k === "data" ? json === stored[k] : k === "position" ? Number(v) === Number(stored[k]) : v === (stored[k] ?? null);
    if (!same && k === "data") checkItemSize(json);
    if (!same) patch[k] = v;
  }
  ctx.db.update("row", patch, "id = ?", row.id);
}

export function getRow(ctx: Ctx, id: string): Row | undefined {
  return ctx.db.one<Row>("row", `SELECT ${ROW_COLUMNS} FROM "row" WHERE id = ?`, id);
}

export function rowsByIds(ctx: Ctx, rowIds: Iterable<string>): Row[] {
  return ctx.db.all<Row>("row", `SELECT ${ROW_COLUMNS} FROM "row" WHERE id IN (SELECT value FROM json_each(?))`, ids(rowIds));
}

/** Tell the kept values which columns of the row this write changed (services/computed.ts `noteWritten`), so a write
 *  that no other row shows does not recompute the linked rows. A change of links, or a move to another group or item,
 *  counts as more than columns, for the row and for every row it links or linked. */
function noteChanges(ctx: Ctx, row: Row, changes: Change[], moved: boolean): void {
  const linking = changes.filter((c) => fieldType(c.field).cls.linksBoards);
  if (moved || linking.length) {
    noteWritten(ctx, row.id, null);
    const linked = (v: unknown) => (Array.isArray(v) ? v : []).map((x) => (x && typeof x === "object" ? (x as { id?: unknown }).id : x)).filter((x): x is string => typeof x === "string");
    for (const c of linking) for (const other of [...linked(c.old), ...linked(c.new)]) noteWritten(ctx, other, null);
    return;
  }
  noteWritten(ctx, row, changes.map((c) => c.field.id));
}

export class RowService {
  private copying = false;
  private touched = new Map<string, string>();

  /** `quiet`: no live update per event; `announceBulk()` then sends one per board touched. `imported`: events say so
   *  (`data.imported`), and nobody is emailed about them. */
  constructor(readonly ctx: Ctx, readonly actor: Actor, readonly opts: { quiet?: boolean; imported?: boolean } = {}) {}

  private get db() {
    return this.ctx.db;
  }

  private publishEvent(event: DomainEvent): void {
    if (this.opts.imported) event.data.imported = true;
    if (this.copying) event.data.copied = true;
    if (this.opts.quiet && event.board_id) this.touched.set(event.board_id, event.workspace_id);
    publish(this.ctx, event, { realtime: !this.opts.quiet });
  }

  announceBulk(): void {
    for (const [boardId, ws] of this.touched) publish(this.ctx, domainEvent({ type: ROWS_BULK, workspace_id: ws, board_id: boardId, actor: this.actor }));
    this.touched.clear();
  }

  private board(boardId: string): Board {
    const b = getBoard(this.ctx, boardId);
    if (!b) throw new NotFound("Board not found");
    return b;
  }

  private event(board: Board, type: string, row: Row, data: Record<string, unknown> = {}): void {
    this.publishEvent(domainEvent({ type, workspace_id: board.workspace_id, board_id: board.id, row_id: row.id, actor: this.actor, data }));
  }

  private nextPos(boardId: string, parentRowId: string | null): number {
    return parentRowId
      ? nextPosition(this.ctx, "row", "board_id = ? AND parent_row_id = ?", boardId, parentRowId)
      : nextPosition(this.ctx, "row", "board_id = ? AND parent_row_id IS NULL", boardId);
  }

  // ── board size ──
  /** Refuse a write that would take a board past MAX_BOARD_ROWS live rows (`need`: board id → rows added). The
   *  TenantDO runs one request at a time, so no lock is needed. `adds`: the rows are new, so an almost full database
   *  refuses them too (`checkDbRoom`); a restore from the trash or a move to another board adds no data. */
  ensureRoom(need: Map<string, number>, adds = true): void {
    const want = [...need].filter(([, n]) => n > 0);
    if (!want.length) return;
    if (adds) checkDbRoom(this.ctx);
    const live = new Map(this.db.raw<{ board_id: string; n: number }>(
      `SELECT board_id, count(*) AS n FROM "row" WHERE board_id IN (SELECT value FROM json_each(?)) AND deleted_at IS NULL GROUP BY board_id`,
      ids(want.map(([b]) => b))).map((r) => [r.board_id, r.n]));
    if (want.some(([b, n]) => (live.get(b) ?? 0) + n > MAX_BOARD_ROWS)) throw new Invalid(BOARD_FULL, { details: { limit: MAX_BOARD_ROWS } });
  }

  /** `ensureRoom` for duplicating `rows` with their live subitems, checked once before anything is written. */
  ensureRoomForCopies(rows: Row[], withSubitems = true): void {
    const need = new Map<string, number>();
    for (const r of rows) need.set(r.board_id, (need.get(r.board_id) ?? 0) + 1);
    const parents = rows.filter((r) => !r.parent_row_id).map((r) => r.id);
    if (withSubitems && parents.length) {
      for (const c of this.db.raw<{ board_id: string; n: number }>(
        `SELECT board_id, count(*) AS n FROM "row" WHERE parent_row_id IN (SELECT value FROM json_each(?)) AND deleted_at IS NULL GROUP BY board_id`, ids(parents))) {
        need.set(c.board_id, (need.get(c.board_id) ?? 0) + c.n);
      }
    }
    this.ensureRoom(need);
  }

  // ── writes ──
  /** `refused`: collects values a column won't take ({column name: message}) instead of failing the write. */
  private apply(board: Board, row: Row, values: Record<string, unknown>, graph: DataGraph, refused?: Record<string, string>): [Change[], Record<string, any>[]] {
    const w: WriteContext = { ctx: this.ctx, graph, workspaceId: board.workspace_id, actorUserId: this.actor.user_id, sideEffects: [], actor: this.actor };
    const changes: Change[] = [];
    const errors: Record<string, string> = {};
    for (const [key, raw] of Object.entries(values ?? {})) {
      const f = graph.tokenField(board.id, String(key));
      if (!f) {
        errors[key] = "Unknown column";
        continue;
      }
      const t = graph.ftype(f);
      const before = t.writesConfig(raw) ? JSON.stringify(f.config) : null;
      let ch: Change | null;
      try {
        ch = t.write(row, raw, w);
      } catch (e) {
        if (e instanceof FieldValueError) {
          (refused ?? errors)[f.name] = e.message;
          continue;
        }
        throw e;
      }
      // A write that added select options saves the column's config.
      if (before !== null && before !== JSON.stringify(f.config)) {
        this.db.update("field", { config: f.config, updated_at: nowIso() }, "id = ?", f.id);
        graph.registerField(f);
      }
      if (ch) changes.push(ch);
    }
    if (Object.keys(errors).length) throw new Invalid("Some values are invalid", { details: { fields: errors } });
    return [changes, w.sideEffects];
  }

  /** Record history and events on rows changed indirectly (far side of a connection). */
  private sideEffects(effects: Record<string, any>[], origin: Row): void {
    if (!effects.length) return;
    const g = new DataGraph(this.ctx);
    g.fetchRows(new Set(effects.flatMap((e) => [e.row_id, e.other_row_id])));
    // `g.field` only knows loaded boards' columns: without this every far-side row was skipped (no history, no event).
    g.loadBoards(new Set([...g.rows.values()].map((r) => r.board_id)));
    const now = nowIso();
    for (const e of effects) {
      const row = g.rows.get(e.row_id);
      const f = g.field(e.field_id);
      if (!row || !f) continue;
      const other = g.rows.get(e.other_row_id);
      const otherTitle = other ? g.title(other) : "";
      const linked = e.action === "linked";
      const ref = { id: e.other_row_id, title: otherTitle };
      activity.log(this.ctx, row, this.actor, e.action, {
        fieldId: f.id, fieldName: f.name, old: linked ? null : ref, new: linked ? ref : null,
        oldText: linked ? null : otherTitle, newText: linked ? otherTitle : null, meta: { via_row_id: origin.id },
      });
      row.updated_at = now;
      this.db.update("row", { updated_at: now }, "id = ?", row.id);
      const board = this.board(row.board_id);
      this.event(board, ROW_UPDATED, row, {
        changes: [{ field_id: f.id, field_name: f.name, field_type: f.type, [linked ? "added" : "removed"]: [e.other_row_id] }],
        indirect: true,
      });
    }
  }

  /** `refused`: values a column won't take are left out and collected there instead of failing the write. */
  create(board: Board, values: Record<string, unknown> | null = null, opts: { groupId?: string | null; parentRowId?: string | null;
    position?: number | null; refused?: Record<string, string> } = {}): Row {
    this.ensureRoom(new Map([[board.id, 1]]));
    noteItemsWritten(this.ctx, 1);
    let groupId = opts.groupId ?? null;
    let parentRowId = opts.parentRowId ?? null;
    if (board.kind === "subitems") {
      if (!parentRowId) throw new Invalid("Subitems need a parent row");
      const parent = getRow(this.ctx, parentRowId);
      if (!parent || parent.board_id !== board.parent_board_id || parent.deleted_at) throw new Invalid("Parent row not found on the parent board");
      groupId = null;
    } else {
      parentRowId = null;
      if (groupId) {
        const g = this.db.get<Group>("board_group", groupId);
        if (!g || g.board_id !== board.id) throw new Invalid("Group not found on this board");
      } else {
        groupId = this.db.value<string>("SELECT id FROM board_group WHERE board_id = ? ORDER BY position LIMIT 1", board.id) ?? null;
      }
    }
    const now = nowIso();
    const row: Row = {
      id: uuid(), number: this.db.next("row_number"), board_id: board.id, group_id: groupId, parent_row_id: parentRowId,
      position: opts.position ?? this.nextPos(board.id, parentRowId), data: {}, title: null, created_by: this.actor.user_id,
      updated_by: this.actor.user_id, deleted_at: null, deleted_by: null, created_at: now, updated_at: now,
    };
    this.db.insert("row", row);
    const graph = new DataGraph(this.ctx);
    graph.load([row]);
    const [changes, effects] = this.apply(board, row, values ?? {}, graph, opts.refused);
    row.title = rowTitle(graph, row);
    saveRow(this.ctx, row);
    activity.log(this.ctx, row, this.actor, "created", { meta: { values: Object.fromEntries(changes.map((c) => [c.field.name, c.newText])) } });
    this.sideEffects(effects, row);
    this.event(board, ROW_CREATED, row, { changes: changes.map(changeDict), parent_row_id: parentRowId });
    this.parentChanged(board, row);
    return row;
  }

  /** Rows (values, group id or null for the first group) after the board's last ones, as `create` would make them one by
   *  one, for imports. On a subitems board `parents` gives each item's parent row. Values a column refuses are left out
   *  and returned as [item index, column name, message]. */
  createMany(board: Board, items: [Record<string, unknown>, string | null][], parents?: string[] | null): [Row[], [number, string, string][]] {
    noteItemsWritten(this.ctx, items.length);
    if ((board.kind === "subitems") !== Boolean(parents)) throw new Invalid(parents ? "Only subitems have parent rows" : "Subitems need their parent rows");
    if (parents && parents.length !== items.length) throw new Invalid("Give one parent row per subitem");
    this.ensureRoom(new Map([[board.id, items.length]]));
    const positions: number[] = [];
    let groupIds: (string | null)[];
    if (!parents) {
      const groups = this.db.raw<{ id: string }>("SELECT id FROM board_group WHERE board_id = ? ORDER BY position", board.id).map((g) => g.id);
      if (!groups.length) throw new Invalid("The board has no group to add items to");
      if (items.some(([, gid]) => gid && !groups.includes(gid))) throw new Invalid("Group not found on this board");
      const start = this.nextPos(board.id, null);
      items.forEach((_, i) => positions.push(start + i));
      groupIds = items.map(([, gid]) => gid || groups[0]);
    } else {
      const found = new Set(this.db.raw<{ id: string }>(
        `SELECT id FROM "row" WHERE id IN (SELECT value FROM json_each(?)) AND board_id = ? AND deleted_at IS NULL`, ids(new Set(parents)), board.parent_board_id).map((r) => r.id));
      if (parents.some((p) => !found.has(p))) throw new Invalid("Parent row not found on the parent board");
      const nextAt = new Map<string, number>();
      for (const p of parents) {
        if (!nextAt.has(p)) nextAt.set(p, this.nextPos(board.id, p));
        positions.push(nextAt.get(p)!);
        nextAt.set(p, nextAt.get(p)! + 1);
      }
      groupIds = items.map(() => null);
    }
    const now = nowIso();
    const rows: Row[] = items.map((_, i) => ({
      id: uuid(), number: this.db.next("row_number"), board_id: board.id, group_id: groupIds[i], parent_row_id: parents ? parents[i] : null,
      position: positions[i], data: {}, title: null, created_by: this.actor.user_id, updated_by: this.actor.user_id,
      deleted_at: null, deleted_by: null, created_at: now, updated_at: now,
    }));
    for (const r of rows) this.db.insert("row", r);
    const graph = new DataGraph(this.ctx);
    graph.load(rows);
    const problems: [number, string, string][] = [];
    rows.forEach((row, i) => {
      graph.invalidate();
      const refused: Record<string, string> = {};
      const [changes, effects] = this.apply(board, row, items[i][0], graph, refused);
      for (const [name, msg] of Object.entries(refused)) problems.push([i, name, msg]);
      row.title = rowTitle(graph, row);
      saveRow(this.ctx, row);
      graph.noteTitle(row);
      activity.log(this.ctx, row, this.actor, "created", { meta: { values: Object.fromEntries(changes.map((c) => [c.field.name, c.newText])) } });
      this.sideEffects(effects, row);
      this.event(board, ROW_CREATED, row, { changes: changes.map(changeDict), parent_row_id: row.parent_row_id, copied: true });
    });
    for (const parent of new Set(parents ?? [])) this.subitemsChanged(board, parent);
    return [rows, problems];
  }

  /** A subitem changed: the parent's subitem count and subitem math need refreshing. */
  private parentChanged(board: Board, row: Row): void {
    if (board.kind === "subitems" && row.parent_row_id) this.subitemsChanged(board, row.parent_row_id);
  }

  private subitemsChanged(board: Board, parentRowId: string): void {
    if (board.parent_board_id) {
      this.publishEvent(domainEvent({ type: SUBITEMS_CHANGED, workspace_id: board.workspace_id, board_id: board.parent_board_id, row_id: parentRowId, actor: this.actor }));
    }
  }

  /** `update` for many rows with one graph per board (bulk actions); history and events per row. */
  updateMany(rows: Row[], values: Record<string, unknown>, opts: { groupId?: string | null } = {}): void {
    const byBoard = new Map<string, Row[]>();
    for (const r of rows) {
      let l = byBoard.get(r.board_id);
      if (!l) byBoard.set(r.board_id, (l = []));
      l.push(r);
    }
    for (const boardRows of byBoard.values()) {
      const graph = new DataGraph(this.ctx);
      graph.load(boardRows);
      for (const r of boardRows) this.update(r, values, { groupId: opts.groupId, graph });
    }
  }

  /** `graph`: one already holding `row` (see `updateMany`).
   *
   *  The write starts from the row as stored now, not from `row` as the caller read it. A caller that awaited between its
   *  read and this call (a network step, an upload) holds an old copy: another request can have changed a value, moved
   *  the row or put it in the trash meanwhile. `saveRow` writes every column that differs, so an old copy would undo
   *  those changes. `row` is updated in place, so a graph that holds it sees the stored values. */
  update(row: Row, values: Record<string, unknown> | null, opts: { groupId?: string | null; position?: number | null;
    parentRowId?: string | null; graph?: DataGraph } = {}): Change[] {
    const stored = getRow(this.ctx, row.id);
    if (!stored) throw new NotFound("Item not found");
    noteItemsWritten(this.ctx, 1);
    for (const k of SAVED_COLUMNS) (row as unknown as Record<string, unknown>)[k] = stored[k];
    const board = this.board(row.board_id);
    let graph = opts.graph;
    if (!graph) {
      graph = new DataGraph(this.ctx);
      graph.load([row]);
    } else graph.invalidate();
    const [changes, effects] = this.apply(board, row, values ?? {}, graph);
    if (changes.length) row.title = rowTitle(graph, row);
    let moved = false;
    let groupChange: Record<string, unknown> | null = null;
    if (opts.groupId && opts.groupId !== row.group_id && board.kind === "board") {
      const g = this.db.get<Group>("board_group", opts.groupId);
      if (!g || g.board_id !== board.id) throw new Invalid("Group not found on this board");
      const oldGroup = row.group_id ? this.db.get<Group>("board_group", row.group_id) : undefined;
      activity.log(this.ctx, row, this.actor, "group_changed", { oldText: oldGroup?.name ?? null, newText: g.name, old: row.group_id, new: g.id });
      groupChange = { field_id: GROUP_TOKEN, field_name: "Group", field_type: "group", old: row.group_id, new: g.id, old_text: oldGroup?.name ?? "", new_text: g.name };
      row.group_id = g.id;
      moved = true;
    }
    let oldParentId: string | null = null;
    if (opts.parentRowId && opts.parentRowId !== row.parent_row_id && board.kind === "subitems") {
      const parent = getRow(this.ctx, opts.parentRowId);
      if (!parent || parent.board_id !== board.parent_board_id || parent.deleted_at) throw new Invalid("Parent row not found");
      oldParentId = row.parent_row_id;
      const oldParent = oldParentId ? getRow(this.ctx, oldParentId) : undefined;
      const pg = new DataGraph(this.ctx);
      pg.load([oldParent, parent].filter((p): p is Row => Boolean(p)));
      activity.log(this.ctx, row, this.actor, "parent_changed", {
        old: oldParentId, new: parent.id, oldText: oldParent ? pg.title(oldParent) : null, newText: pg.title(parent),
      });
      row.parent_row_id = opts.parentRowId;
      if (opts.position === null || opts.position === undefined) row.position = this.nextPos(board.id, opts.parentRowId);
      moved = true;
    }
    if (opts.position !== null && opts.position !== undefined && opts.position !== row.position) {
      row.position = Number(opts.position);
      moved = true;
    }
    if (changes.length || moved) {
      row.updated_by = this.actor.user_id;
      row.updated_at = nowIso();
    }
    if (changes.length) noteChanges(this.ctx, row, changes, Boolean(groupChange || oldParentId));
    for (const c of changes) activity.log(this.ctx, row, this.actor, "updated", { change: c });
    saveRow(this.ctx, row);
    graph.noteTitle(row);
    this.sideEffects(effects, row);
    if (changes.length || groupChange) {
      this.event(board, ROW_UPDATED, row, { changes: [...changes.map(changeDict), ...(groupChange ? [groupChange] : [])] });
    } else if (moved) {
      this.publishEvent(domainEvent({ type: ROW_REORDERED, workspace_id: board.workspace_id, board_id: board.id, row_id: row.id, actor: this.actor }));
    }
    if (changes.length || groupChange || oldParentId) this.parentChanged(board, row);
    if (oldParentId) this.subitemsChanged(board, oldParentId);
    return changes;
  }

  delete(row: Row): void {
    this.deleteMany(this.board(row.board_id), [row]);
  }

  /** Trash rows of one board, and their subitems; returns the rows trashed. Subitems share the parent's `deleted_at`,
   *  which is how `restore` finds them. */
  deleteMany(board: Board, rows: Row[], meta: Record<string, unknown> | null = null): Row[] {
    rows = rows.filter((r) => !r.deleted_at);
    if (!rows.length) return [];
    noteItemsWritten(this.ctx, rows.length);
    const now = nowIso();
    const rowIds = rows.map((r) => r.id);
    const by = this.actor.user_id;
    this.db.run(`UPDATE "row" SET deleted_at = ?, deleted_by = ? WHERE id IN (SELECT value FROM json_each(?))`, now, by, ids(rowIds));
    this.db.run(`UPDATE "row" SET deleted_at = ?, deleted_by = ? WHERE parent_row_id IN (SELECT value FROM json_each(?)) AND deleted_at IS NULL`, now, by, ids(rowIds));
    for (const r of rows) {
      r.deleted_at = now;
      r.deleted_by = by;
      activity.log(this.ctx, r, this.actor, "deleted", { meta });
    }
    for (const r of rows) this.event(board, ROW_DELETED, r);
    if (board.kind === "subitems") for (const pid of new Set(rows.map((r) => r.parent_row_id).filter(Boolean) as string[])) this.subitemsChanged(board, pid);
    this.notifyLinked(rowIds);
    return rows;
  }

  restore(row: Row): void {
    noteItemsWritten(this.ctx, 1);
    const board = this.board(row.board_id);
    const deletedAt = row.deleted_at;
    if (deletedAt && row.parent_row_id) {
      // A live subitem under a trashed item shows nowhere, and it does not go back to the trash with its parent's
      // time, so a later restore of the parent does not find it as one of its own.
      const parent = getRow(this.ctx, row.parent_row_id);
      if (!parent || parent.deleted_at) throw new Invalid("This subitem's item is in the trash. Restore the item first.");
    }
    if (deletedAt) {
      // Trashed rows don't count, so coming back may not fit.
      const need = new Map([[row.board_id, 1]]);
      for (const c of this.db.raw<{ board_id: string; n: number }>(
        `SELECT board_id, count(*) AS n FROM "row" WHERE parent_row_id = ? AND deleted_at = ? GROUP BY board_id`, row.id, deletedAt)) {
        need.set(c.board_id, (need.get(c.board_id) ?? 0) + c.n);
      }
      this.ensureRoom(need, false);
    }
    row.deleted_at = null;
    row.deleted_by = null;
    saveRow(this.ctx, row);
    if (deletedAt) this.db.run(`UPDATE "row" SET deleted_at = NULL, deleted_by = NULL WHERE parent_row_id = ? AND deleted_at = ?`, row.id, deletedAt);
    activity.log(this.ctx, row, this.actor, "restored");
    this.event(board, ROW_RESTORED, row);
    this.parentChanged(board, row);
    this.notifyLinked([row.id]);
  }

  /** Rows linked to these display them; tell their boards (once each) to refresh. */
  private notifyLinked(rowIds: string[]): void {
    const list = ids(rowIds);
    for (const b of this.db.raw<{ workspace_id: string; id: string }>(
      `SELECT DISTINCT b.workspace_id, b.id FROM board b JOIN "row" r ON r.board_id = b.id JOIN row_link l
         ON (l.source_row_id = r.id AND l.target_row_id IN (SELECT value FROM json_each(?)))
         OR (l.target_row_id = r.id AND l.source_row_id IN (SELECT value FROM json_each(?)))`, list, list)) {
      this.publishEvent(domainEvent({ type: LINKS_CHANGED, workspace_id: b.workspace_id, board_id: b.id, actor: this.actor }));
    }
  }

  clickButton(row: Row, f: Field): void {
    const cls = typeClass(f.type);
    if (f.board_id !== row.board_id || !cls || !cls.clickable) throw new Invalid("Not a button on this row's board");
    const board = this.board(row.board_id);
    activity.log(this.ctx, row, this.actor, "button_clicked", { fieldId: f.id, fieldName: f.name, newText: (f.config ?? {}).label ?? null });
    this.event(board, BUTTON_CLICKED, row, { field_id: f.id, field_name: f.name, label: (f.config ?? {}).label ?? null });
  }

  /** Copy a row below itself, titled "… (copy)". With `parentRowId` it's a subitem copied along with its parent: it goes
   *  under that parent, in the same place, with its title unchanged. */
  duplicate(row: Row, opts: { withSubitems?: boolean; parentRowId?: string | null } = {}): Row {
    const was = this.copying;
    this.copying = true;
    try {
      return this.duplicateInner(row, opts.withSubitems ?? true, opts.parentRowId ?? null);
    } finally {
      this.copying = was;
    }
  }

  private duplicateInner(row: Row, withSubitems: boolean, parentRowId: string | null): Row {
    const board = this.board(row.board_id);
    if (!parentRowId) this.ensureRoomForCopies([row], withSubitems);
    const graph = new DataGraph(this.ctx);
    graph.load([row]);
    const values = copyableValues(graph, row);
    const prim = graph.boardFields(board.id).find((f) => f.is_primary);
    if (prim && typeof values[prim.id] === "string" && !parentRowId) values[prim.id] = `${values[prim.id]} (copy)`;
    const created = parentRowId
      ? this.create(board, values, { parentRowId, position: row.position })
      : this.create(board, values, { groupId: row.group_id, parentRowId: row.parent_row_id, position: this.positionAfter(row) });
    if (withSubitems && board.kind === "board") {
      const sub = this.db.one<Board>("board", "SELECT * FROM board WHERE parent_board_id = ? AND deleted_at IS NULL", board.id);
      if (sub) {
        const children = this.db.all<Row>("row", `SELECT ${ROW_COLUMNS} FROM "row" WHERE board_id = ? AND parent_row_id = ? AND deleted_at IS NULL ORDER BY position, number`, sub.id, row.id);
        for (const child of children) this.duplicate(child, { withSubitems: false, parentRowId: created.id });
      }
    }
    return created;
  }

  /** A row of `board` made from its `preset`, named `title`, with the preset's subitems under it. Values for columns
   *  deleted or turned computed since are left out, and values a column now refuses are dropped. */
  createFromPreset(board: Board, preset: BoardPreset, title: string, opts: { values?: Record<string, unknown> | null; groupId?: string | null;
    parentRowId?: string | null; position?: number | null } = {}): Row {
    const subs = board.kind === "board" ? preset.subitems ?? [] : [];
    const sub = subs.length ? new BoardService(this.ctx, this.actor).subitemsBoard(board, true) : null;
    this.ensureRoom(new Map([[board.id, 1], ...(sub ? [[sub.id, subs.length] as [string, number]] : [])]));
    const graph = new DataGraph(this.ctx);
    graph.loadBoards([board.id, ...(sub ? [sub.id] : [])]);
    const prim = graph.primaryField(board.id);
    const named = prim && !graph.ftype(prim).computed ? { [prim.id]: title } : {};
    const created = this.create(board, { ...writable(graph, board.id, preset.values ?? {}), ...(opts.values ?? {}), ...named }, {
      groupId: opts.groupId, parentRowId: opts.parentRowId, position: opts.position, refused: {},
    });
    if (sub) for (const item of subs) this.create(sub, writable(graph, sub.id, item as Record<string, unknown>), { parentRowId: created.id, refused: {} });
    return created;
  }

  /** Between `row` and whatever follows it among its siblings. */
  private positionAfter(row: Row): number {
    const nxt = row.parent_row_id
      ? this.db.value<number>(`SELECT min(position) FROM "row" WHERE board_id = ? AND position > ? AND deleted_at IS NULL AND parent_row_id = ?`, row.board_id, row.position, row.parent_row_id)
      : this.db.value<number>(`SELECT min(position) FROM "row" WHERE board_id = ? AND position > ? AND deleted_at IS NULL AND parent_row_id IS NULL`, row.board_id, row.position);
    return nxt === null || nxt === undefined ? row.position + 1 : (row.position + nxt) / 2;
  }

  /** Move top-level rows of other boards to the end of `target`'s group, keeping their ids, history and comments; their
   *  subitems go to `subitemsTarget`. `columns` maps source column ids to the columns their values go into. Every link the
   *  rows had ends. Values a column refuses are returned as [row, column name, message]. */
  moveMany(rows: Row[], target: Board, columns: Map<string, Field>, opts: { groupId?: string | null; subitemsTarget?: Board | null } = {}): [Row, string, string][] {
    if (target.kind !== "board") throw new Invalid("Items can only move to a top-level board");
    const fresh = new Map(rowsByIds(this.ctx, rows.map((r) => r.id)).map((r) => [r.id, r]));
    rows = rows.map((r) => fresh.get(r.id)).filter((r): r is Row => Boolean(r) && !r!.deleted_at && !r!.parent_row_id && r!.board_id !== target.id);
    if (!rows.length) return [];
    noteItemsWritten(this.ctx, rows.length);
    const groups = this.db.raw<{ id: string }>("SELECT id FROM board_group WHERE board_id = ? ORDER BY position", target.id).map((g) => g.id);
    if (!groups.length) throw new Invalid("The board has no group to move items to");
    if (opts.groupId && !groups.includes(opts.groupId)) throw new Invalid("Group not found on this board");
    const children = this.db.all<Row>("row", `SELECT ${ROW_COLUMNS} FROM "row" WHERE parent_row_id IN (SELECT value FROM json_each(?))`, ids(rows.map((r) => r.id)));
    if (children.length && !opts.subitemsTarget) throw new Invalid("The board needs a subitems board for these items' subitems");
    const need = new Map([[target.id, rows.length]]);
    if (opts.subitemsTarget) need.set(opts.subitemsTarget.id, children.filter((c) => !c.deleted_at).length);
    this.ensureRoom(need, false);
    const start = this.nextPos(target.id, null);
    const refused = this.move(rows, target, columns, rows.map((_, i) => [opts.groupId || groups[0], start + i]));
    if (children.length) refused.push(...this.move(children, opts.subitemsTarget!, columns, children.map((c) => [null, c.position])));
    return refused;
  }

  private move(rows: Row[], target: Board, columns: Map<string, Field>, places: [string | null, number][]): [Row, string, string][] {
    const rowIds = rows.map((r) => r.id);
    const sources = new Map(rows.map((r) => [r.board_id, this.board(r.board_id)]));
    const values = carriedValues(this.ctx, rows, columns, true);
    const list = ids(rowIds);
    const linked = Number(this.db.value("SELECT count(*) FROM row_link WHERE source_row_id IN (SELECT value FROM json_each(?)) OR target_row_id IN (SELECT value FROM json_each(?))", list, list));
    if (linked) {
      this.notifyLinked(rowIds);
      this.db.run("DELETE FROM row_link WHERE source_row_id IN (SELECT value FROM json_each(?)) OR target_row_id IN (SELECT value FROM json_each(?))", list, list);
    }
    const origin = new Map(rows.map((r) => [r.id, sources.get(r.board_id)!]));
    const now = nowIso();
    rows.forEach((r, i) => {
      [r.group_id, r.position] = places[i];
      r.board_id = target.id;
      r.data = {};
      r.title = null;
      r.updated_by = this.actor.user_id;
      r.updated_at = now;
      saveRow(this.ctx, r);
    });
    const graph = new DataGraph(this.ctx);
    graph.load(rows);
    const refused: [Row, string, string][] = [];
    for (const r of rows) {
      graph.invalidate();
      const problems: Record<string, string> = {};
      const [changes, effects] = this.apply(target, r, values.get(r.id) ?? {}, graph, problems);
      for (const [name, msg] of Object.entries(problems)) refused.push([r, name, msg]);
      r.title = rowTitle(graph, r);
      saveRow(this.ctx, r);
      graph.noteTitle(r);
      const src = origin.get(r.id)!;
      activity.log(this.ctx, r, this.actor, "moved", { old: src.id, new: target.id, oldText: src.name, newText: target.name });
      this.sideEffects(effects, r);
      if (!r.deleted_at) {
        this.event(src, ROW_MOVED, r, { to_board_id: target.id });
        this.event(target, ROW_MOVED, r, { from_board_id: src.id, changes: changes.map(changeDict) });
      }
    }
    return refused;
  }
}
