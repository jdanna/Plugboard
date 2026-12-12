/** Moving items to another board (services/moves.py): where each of their columns' values goes there (`planColumns`), the
 *  columns that takes on that board (through FieldService), then `RowService.moveMany`, which moves the rows themselves.
 *
 *  Modes: "merge" fills the column of the same name and adds the rest, "add" adds a column for each, and "existing" fills
 *  only columns of the same name, leaving the other values out; a `mapping` overrides the mode column by column.
 *
 *  `mergeItems` copies a whole board (or its filtered items) into another: new rows through `RowService.createMany`,
 *  the same column planning, groups matched by name. The source board stays as it is. */
import type { Ctx } from "../ctx";
import { ids } from "../db/sql";
import { fieldType } from "../fields";
import type { Board, Field, Group, Row } from "../models";
import { ROW_COLUMNS } from "../models";
import type { Actor } from "./actor";
import { PRIMARY_COLUMN, SUBITEM_COLUMNS } from "./boardDefaults";
import { BoardService, subitemsBoardOf, subitemsBoardsOf } from "./boards";
import { Invalid } from "./errors";
import { FieldService, boardFields } from "./fields";
import { RowService, carriedValues } from "./rows";
import { freeName } from "./validation";

export const MODES = ["merge", "add", "existing"];
/** A source column's place chosen by hand: a destination column's id, a new column like it ("new"), or nowhere ("drop"). */
export type Placement = string;
/** Values left out that the response lists (it counts them all). */
export const MAX_PROBLEMS = 200;

/** Where one source column's values go: the `primary` column, a `match`ing one of the same name, one picked by hand
 *  (`map`), a new one (`add`, named `name`; `target` once made), or nowhere (`drop`). `choices`: the destination
 *  columns that could take its values (`carryTo`), for picking by hand. */
export class Column {
  constructor(readonly source: Field, public action: string, public target: Field | null = null, public name: string | null = null,
    readonly choices: Field[] = []) {}

  /** `subitems`: a column of the items' subitems (planned by the mode alone). */
  describe(opts: { subitems?: boolean } = {}): Record<string, unknown> {
    const t = fieldType(this.source);
    const subitems = Boolean(opts.subitems);
    return {
      name: this.source.name, type: this.source.type, action: this.action,
      target: this.target ? this.target.name : this.name,
      converts: this.target !== null && t.carryTo(fieldType(this.target)) === "convert",
      source_id: this.source.id, target_id: this.target && this.target.id ? this.target.id : null,
      subitems,
      choices: subitems ? [] : this.choices.map((c) => ({ id: c.id, name: c.name, type: c.type, converts: t.carryTo(fieldType(c)) === "convert" })),
    };
  }
}

function holdsValues(f: Field): boolean {
  const t = fieldType(f);
  return t.hasValue && !t.computed;
}

/** Where the values of `sources` (a board's columns) go on the board whose columns are `targets`. The primary column's
 *  fill the primary column; the others follow `mapping` where it names them (a column, "new" or "drop"), else the mode,
 *  matching names ignoring case and only where the values carry (`FieldType.carryTo`): otherwise "merge" adds a column
 *  too. Added columns take the source's name, numbered when it's taken. Computed columns and buttons hold nothing to move.
 *  A mapping naming another column, a column that can't take the values, or one two columns would fill is refused. */
export function planColumns(sources: Field[], targets: Field[], mode: string, mapping?: Map<string, Placement> | null): Column[] {
  if (!MODES.includes(mode)) throw new Invalid(`Choose how columns move: ${MODES.join(", ")}`);
  mapping = mapping ?? new Map();
  const placeable = new Set(sources.filter((f) => !f.is_primary && holdsValues(f)).map((f) => f.id));
  const bad = [...mapping.keys()].filter((k) => !placeable.has(k));
  if (bad.length) throw new Invalid("Unknown column in the mapping", { details: { columns: bad } });
  const taken = new Set(targets.map((f) => f.name.trim().toLowerCase()));
  const byName = new Map(targets.filter((f) => !f.is_primary).map((f) => [f.name.trim().toLowerCase(), f]));
  const byId = new Map(targets.filter((f) => !f.is_primary && holdsValues(f)).map((f) => [f.id, f]));
  const primary = targets.find((f) => f.is_primary) ?? null;
  const out: Column[] = [];
  for (const f of sources) {
    const t = fieldType(f);
    if (t.computed || !t.hasValue) continue;
    if (f.is_primary) {
      const ok = primary !== null && t.carryTo(fieldType(primary)) !== null;
      out.push(ok ? new Column(f, "primary", primary) : new Column(f, "drop"));
      continue;
    }
    const choices = [...byId.values()].filter((c) => t.carryTo(fieldType(c)) !== null);
    const how = mapping.get(f.id);
    const same = mode !== "add" ? byName.get(f.name.trim().toLowerCase()) : undefined;
    if (how === "drop") out.push(new Column(f, "drop", null, null, choices));
    else if (how === "new") out.push(new Column(f, "add", null, freeName(f.name.trim(), taken), choices));
    else if (how !== undefined && how !== null) {
      const to = byId.get(how);
      if (!to) throw new Invalid(`'${f.name}' is mapped to a column the board doesn't have, or one that holds no values of its own`);
      if (!choices.includes(to)) throw new Invalid(`'${f.name}' values can't go into '${to.name}'`);
      out.push(new Column(f, "map", to, null, choices));
    } else if (same && t.carryTo(fieldType(same)) !== null) out.push(new Column(f, "match", same, null, choices));
    else if (mode === "existing") out.push(new Column(f, "drop", null, null, choices));
    else out.push(new Column(f, "add", null, freeName(f.name.trim(), taken), choices));
  }
  const filled = new Map<string, string>();
  for (const c of out) {
    if ((c.action === "match" || c.action === "map") && c.target) {
      if (filled.has(c.target.id)) throw new Invalid(`'${filled.get(c.target.id)}' and '${c.source.name}' both go into '${c.target.name}'`);
      filled.set(c.target.id, c.source.name);
    }
  }
  return out;
}

/** Make the plan's new columns, copies of their sources. One the board can't take (a connection to a board shared
 *  differently) is left out, with its values. */
function addColumns(fs: FieldService, board: Board, plan: Column[]): void {
  for (const c of plan) {
    if (c.action !== "add") continue;
    const f = c.source;
    try {
      c.target = fs.create(board, c.name || f.name, f.type, fieldType(f).copyConfig({ ...(f.config ?? {}) }), {
        width: f.width, description: f.description, fitWidth: f.fit_width, header: f.header, icon: f.icon, copiedConfig: f.config ?? {},
      });
    } catch (e) {
      if (!(e instanceof Invalid)) throw e;
      c.action = "drop";
    }
  }
}

function carried(plan: Column[], into: Map<string, Field>): void {
  for (const c of plan) if (c.target) into.set(c.source.id, c.target);
}

/** Move top-level items (with their subitems) to `target`, a top-level board in their workspace. `preview`: only say
 *  where the columns would go (nothing is written). Values a column won't take are left out and listed. */
export function moveItems(ctx: Ctx, actor: Actor, rows: Row[], target: Board, mode: string,
  opts: { groupId?: string | null; preview?: boolean } = {}): Record<string, unknown> {
  if (target.kind !== "board") throw new Invalid("Items can only move to a top-level board");
  rows = rows.filter((r) => r.parent_row_id === null && r.deleted_at === null && r.board_id !== target.id);
  if (!rows.length) throw new Invalid("Choose items on another board to move here");
  const sourceIds = [...new Set(rows.map((r) => r.board_id))];
  const sources = ctx.db.whereIn<Board>("board", "id", sourceIds);
  if (sources.some((b) => b.workspace_id !== target.workspace_id)) throw new Invalid("Items can only move to a board in their workspace");
  const order = new Map(ctx.db.raw<{ id: string; position: number }>(
    "SELECT id, position FROM board_group WHERE board_id IN (SELECT value FROM json_each(?))", ids(sourceIds)).map((g) => [g.id, g.position]));
  const at = (r: Row) => (r.group_id ? order.get(r.group_id) ?? 0 : 0);
  // Board order.
  rows.sort((a, b) => (a.board_id < b.board_id ? -1 : a.board_id > b.board_id ? 1 : 0) || at(a) - at(b) || a.position - b.position || a.number - b.number);
  const rowIds = rows.map((r) => r.id);
  const subitems = Number(ctx.db.value(`SELECT count(id) FROM "row" WHERE parent_row_id IN (SELECT value FROM json_each(?)) AND deleted_at IS NULL`, ids(rowIds)) ?? 0);
  const fs = new FieldService(ctx, actor);
  const columns = new Map<string, Field>();
  const shown: Column[] = [];
  for (const board of sources) {
    const plan = planColumns(boardFields(ctx, board.id), boardFields(ctx, target.id), mode);
    if (!opts.preview) addColumns(fs, target, plan);
    shown.push(...plan);
    carried(plan, columns);
  }
  const result = { ok: true, count: rows.length, subitems, columns: shown.map((c) => c.describe()) };
  if (opts.preview) return { ...result, row_ids: [], problem_count: 0, problems: [] };
  let subTarget: Board | null = null;
  const srcSubs = subitemsBoardsOf(ctx, sourceIds, true);
  if (srcSubs.length && ctx.db.value(`SELECT id FROM "row" WHERE parent_row_id IN (SELECT value FROM json_each(?)) LIMIT 1`, ids(rowIds)) !== undefined) {
    subTarget = new BoardService(ctx, actor).subitemsBoard(target, true)!;
    for (const sub of srcSubs) {
      const plan = planColumns(boardFields(ctx, sub.id), boardFields(ctx, subTarget.id), mode);
      addColumns(fs, subTarget, plan);
      carried(plan, columns);
    }
  }
  const rs = new RowService(ctx, actor, { quiet: true });
  const refused = rs.moveMany(rows, target, columns, { groupId: opts.groupId, subitemsTarget: subTarget });
  rs.announceBulk();
  return {
    ...result, row_ids: rowIds, problem_count: refused.length,
    problems: refused.slice(0, MAX_PROBLEMS).map(([r, column, message]) => ({ row_id: r.id, title: r.title, column, message })),
  };
}

/** A column a fresh subitems board starts with, for planning a preview (it isn't saved). */
function starter(spec: { name: string; type: string }, isPrimary: boolean): Field {
  return {
    id: "", board_id: "", name: spec.name, type: spec.type, config: {}, description: null, position: 0, width: 0,
    is_primary: isPrimary, fit_width: false, header: "both", icon: null, created_at: "", updated_at: "",
  };
}

/** Copy `rows` (`source`'s items: the ones a filter picked, in board order) into `target`, with their subitems: new
 *  rows on `target` (the source stays as it is), their values placed by `mode` and `mapping` as a move's, into groups
 *  matched by name, created (with the source group's color) where the destination lacks them. `preview`: say what would
 *  happen; nothing is written. Values a column won't take are left out and listed. */
export function mergeItems(ctx: Ctx, actor: Actor, source: Board, rows: Row[], target: Board, mode: string,
  opts: { mapping?: Map<string, Placement> | null; preview?: boolean } = {}): Record<string, unknown> {
  const preview = Boolean(opts.preview);
  if (source.kind !== "board") throw new Invalid("Only top-level boards can be merged");
  if (target.kind !== "board") throw new Invalid("Boards can only merge into a top-level board");
  if (source.id === target.id) throw new Invalid("Choose a different board to merge into");
  if (source.workspace_id !== target.workspace_id) throw new Invalid("Both boards must be in the same workspace");
  rows = rows.filter((r) => r.board_id === source.id && r.parent_row_id === null && r.deleted_at === null);
  if (!rows.length && !preview) throw new Invalid("No items match");
  const fs = new FieldService(ctx, actor);
  const bs = new BoardService(ctx, actor);
  const plan = planColumns(boardFields(ctx, source.id), boardFields(ctx, target.id), mode, opts.mapping);
  if (!preview) addColumns(fs, target, plan);
  const shown = plan.map((c) => c.describe());
  const columns = new Map<string, Field>();
  carried(plan, columns);
  // The items' subitems come along, their columns planned by the mode (a mapping places the board's own columns).
  let children: Row[] = [];
  const subSrc = subitemsBoardOf(ctx, source.id);
  if (subSrc && rows.length) {
    children = ctx.db.all<Row>("row",
      `SELECT ${ROW_COLUMNS} FROM "row" WHERE parent_row_id IN (SELECT value FROM json_each(?)) AND deleted_at IS NULL
        ORDER BY parent_row_id, position, number`, ids(rows.map((r) => r.id)));
  }
  let subTarget: Board | null = null;
  if (children.length && subSrc) {
    subTarget = bs.subitemsBoard(target, !preview); // preview looks, never makes
    // What a fresh subitems board starts with.
    const tFields = subTarget ? boardFields(ctx, subTarget.id) : [starter(PRIMARY_COLUMN, true), ...SUBITEM_COLUMNS.map((s) => starter(s, false))];
    const subPlan = planColumns(boardFields(ctx, subSrc.id), tFields, mode);
    if (!preview && subTarget) addColumns(fs, subTarget, subPlan);
    shown.push(...subPlan.map((c) => c.describe({ subitems: true })));
    carried(subPlan, columns);
  }
  // Groups match by name ignoring case; a name the destination lacks is created (preview only lists it).
  const srcGroups = new Map(ctx.db.all<Group>("board_group", "SELECT * FROM board_group WHERE board_id = ?", source.id).map((g) => [g.id, g]));
  const byName = new Map(ctx.db.all<Group>("board_group", "SELECT * FROM board_group WHERE board_id = ? ORDER BY position", target.id)
    .map((g) => [g.name.trim().toLowerCase(), g]));
  const created: string[] = [];
  const gidByRow = new Map<string, string | null>();
  for (const r of rows) {
    const srcGroup = r.group_id ? srcGroups.get(r.group_id) : undefined;
    const key = srcGroup ? srcGroup.name.trim().toLowerCase() : null;
    let home = key === null ? undefined : byName.get(key);
    if (key === null || !srcGroup) gidByRow.set(r.id, null);
    else if (home) gidByRow.set(r.id, home.id);
    else if (preview) {
      if (!created.includes(srcGroup.name)) created.push(srcGroup.name);
      gidByRow.set(r.id, null);
    } else {
      home = bs.createGroup(target, srcGroup.name, srcGroup.color);
      byName.set(key, home);
      created.push(home.name);
      gidByRow.set(r.id, home.id);
    }
  }
  const result = { ok: true, count: rows.length, subitems: children.length, columns: shown, groups: created };
  if (preview) return { ...result, row_ids: [], problem_count: 0, problems: [] };
  const values = carriedValues(ctx, [...rows, ...children], columns);
  const rs = new RowService(ctx, actor, { quiet: true, imported: true }); // a bulk copy emails nobody (events say `imported`)
  const [newRows, problems] = rs.createMany(target, rows.map((r) => [values.get(r.id) ?? {}, gidByRow.get(r.id) ?? null]));
  const newIds = new Map(rows.map((r, i) => [r.id, newRows[i].id]));
  if (children.length && subTarget) {
    const [, subProblems] = rs.createMany(subTarget, children.map((c) => [values.get(c.id) ?? {}, null]), children.map((c) => newIds.get(c.parent_row_id!)!));
    for (const [i, column, message] of subProblems) problems.push([rows.length + i, column, message]);
  }
  rs.announceBulk();
  const ordered = [...rows, ...children];
  return {
    ...result, row_ids: newRows.map((r) => r.id), problem_count: problems.length,
    problems: problems.slice(0, MAX_PROBLEMS).map(([i, column, message]) => ({ row_id: ordered[i].id, title: ordered[i].title, column, message })),
  };
}
