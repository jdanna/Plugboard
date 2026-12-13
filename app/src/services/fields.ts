/** Field (column) lifecycle (services/fields.py). Behavior is delegated to FieldType classes. */
import type { Ctx } from "../ctx";
import { ids, nowIso, uuid } from "../db/sql";
import {
  type ConfigContext, FieldConfigError, type FieldType, FieldValueError, type WriteContext, fieldType, registeredTypes, typeClass,
} from "../fields";
import { isBlank } from "../formula/values";
import type { Board, Field, Row } from "../models";
import { ROW_COLUMNS } from "../models";
import type { Actor } from "./actor";
import { getBoard } from "./access";
import { Invalid, NotFound } from "./errors";
import { FIELD_CREATED, FIELD_DELETED, FIELD_UPDATED, publishBoardEvent } from "./events";
import { DataGraph } from "./graph";
import { hooks } from "./hooks";
import { nextPosition } from "./positions";
import { checkItemSize } from "./limits";

const TYPE_CHANGE_BATCH = 1000;

interface TypeChangePlan {
  oldType: FieldType;
  oldField: Field;
  newField: Field;
  nt: FieldType;
  /** False when one of the two types does not convert: every value goes. */
  convert: boolean;
}

/** The answer of the type change preview (`POST /fields/{id}/type-check`). */
export interface TypeChangeLoss {
  type: string;
  /** Items (trashed ones included) that hold a value of the column now. */
  values: number;
  /** Of these, the values that the change would delete: the new type cannot hold them. */
  lost: number;
  /** Of the lost values, those on items in the trash. */
  lost_in_trash: number;
  /** Values that the change keeps only in part: options past the first, decimals, a time, people past the first, text
   *  past a limit. Read back into the old type, the new value is not the old one. */
  changed: number;
}

class Rollback extends Error {}

/** The boards' columns in display order. */
export function boardFields(ctx: Ctx, ...boardIds: string[]): Field[] {
  return ctx.db.all<Field>("field", "SELECT * FROM field WHERE board_id IN (SELECT value FROM json_each(?)) ORDER BY position, created_at", ids(boardIds));
}

export interface FieldOpts {
  isPrimary?: boolean;
  position?: number | null;
  width?: number | null;
  description?: string | null;
  emit?: boolean;
  fitWidth?: boolean;
  header?: string;
  icon?: string | null;
  /** The config of the column that this one copies: what it held passes the limits of a new save. */
  copiedConfig?: Record<string, unknown> | null;
}

export interface FieldChanges {
  name?: string | null;
  config?: Record<string, unknown> | null;
  type?: string | null;
  width?: number | null;
  position?: number | null;
  description?: string | null;
  fit_width?: boolean | null;
  header?: string | null;
  icon?: string | null;
}

export class FieldService {
  constructor(readonly ctx: Ctx, readonly actor: Actor) {}

  private checkName(name: string, siblings: Field[], exclude?: string): string {
    name = (name || "").trim();
    if (!name) throw new Invalid("Column name is required");
    if (name.includes("{") || name.includes("}")) throw new Invalid("Column names cannot contain braces");
    if (name.startsWith("$")) throw new Invalid("Column names cannot start with $");
    if (siblings.some((f) => f.name.trim().toLowerCase() === name.toLowerCase() && f.id !== exclude)) {
      throw new Invalid(`A column named '${name}' already exists`);
    }
    return name.slice(0, 200);
  }

  private configCtx(board: Board, boardFields: Field[], existing?: Field | null, previous?: Record<string, unknown> | null): ConfigContext {
    return { ctx: this.ctx, board, boardFields, existing: existing ?? null, actor: this.actor, previous: previous ?? null };
  }

  create(board: Board, name: string, type: string, config: Record<string, unknown> | null = null, opts: FieldOpts = {}): Field {
    const cls = typeClass(type);
    if (!cls) throw new Invalid(`Unknown column type '${type}'`);
    const siblings = boardFields(this.ctx, board.id);
    name = this.checkName(name, siblings);
    const position = opts.position ?? nextPosition(this.ctx, "field", "board_id = ?", board.id);
    const now = nowIso();
    const f: Field = {
      id: uuid(), board_id: board.id, name, type, position, is_primary: Boolean(opts.isPrimary),
      width: opts.width || (opts.isPrimary ? 280 : 180), description: opts.description ?? null, config: {},
      fit_width: Boolean(opts.fitWidth), header: opts.header ?? "both", icon: opts.icon || null, created_at: now, updated_at: now,
    };
    const c = this.configCtx(board, [...siblings, f], null, opts.copiedConfig);
    try {
      f.config = cls.prepareConfig(config ?? {}, c);
    } catch (e) {
      if (e instanceof FieldConfigError) throw new Invalid(e.message);
      throw e;
    }
    this.ctx.db.insert("field", f);
    // A type may set config while it sets itself up (a connection's mirror column id).
    fieldType(f).onCreated(c);
    this.ctx.db.update("field", { config: f.config }, "id = ?", f.id);
    if (opts.emit ?? true) {
      publishBoardEvent(this.ctx, board, FIELD_CREATED, this.actor, { field_id: f.id });
      const inverse = c.createdInverse;
      if (inverse) {
        const target = getBoard(this.ctx, inverse.board_id);
        if (target) publishBoardEvent(this.ctx, target, FIELD_CREATED, this.actor, { field_id: inverse.id });
      }
    }
    return f;
  }

  update(f: Field, changes: FieldChanges): Field {
    const board = getBoard(this.ctx, f.board_id)!;
    const siblings = boardFields(this.ctx, board.id);
    if (changes.name !== null && changes.name !== undefined) {
      const newName = this.checkName(changes.name, siblings, f.id);
      if (newName.toLowerCase() !== f.name.trim().toLowerCase()) hooks.storeNamed(this.ctx, board.workspace_id, f.name);
      f.name = newName;
    }
    if (changes.width !== null && changes.width !== undefined) f.width = Math.max(60, Math.min(800, Math.trunc(Number(changes.width))));
    if (changes.fit_width !== null && changes.fit_width !== undefined) f.fit_width = changes.fit_width;
    if (changes.header !== null && changes.header !== undefined) f.header = changes.header;
    if (changes.icon !== null && changes.icon !== undefined) f.icon = changes.icon || null;
    if (changes.position !== null && changes.position !== undefined) f.position = Number(changes.position);
    if (changes.description !== null && changes.description !== undefined) f.description = changes.description;
    if (changes.type && changes.type !== f.type) {
      this.changeType(board, f, changes.type, changes.config ?? {}, siblings);
    } else if (changes.config !== null && changes.config !== undefined) {
      const old = { ...(f.config ?? {}) };
      const c = this.configCtx(board, siblings, f, old);
      try {
        f.config = typeClass(f.type)!.prepareConfig({ ...old, ...changes.config }, c);
      } catch (e) {
        if (e instanceof FieldConfigError) throw new Invalid(e.message);
        throw e;
      }
      this.save(f);
      fieldType(f).onUpdated(old, c);
    }
    this.save(f);
    publishBoardEvent(this.ctx, board, FIELD_UPDATED, this.actor, { field_id: f.id });
    for (const tid of fieldType(f).linkedBoardIds()) {
      const target = getBoard(this.ctx, tid);
      if (target && target.id !== board.id) publishBoardEvent(this.ctx, target, FIELD_UPDATED, this.actor, { field_id: f.id });
    }
    return f;
  }

  /** Write the column's changed values. Only the changed ones: SQLite fires the trigger `tr_field_dirty_update`
   *  (`UPDATE OF type, config, is_primary, board_id`) for a column in the SET list also when its value stays the same,
   *  and that makes the kept values of the whole board, and of the boards that read from it, unknown. A new
   *  description, icon, width or position must not do that. */
  private save(f: Field): void {
    const { id, board_id: _b, created_at: _c, updated_at: _u, ...rest } = f;
    const stored = this.ctx.db.get<Field>("field", id) as unknown as Record<string, unknown> | undefined;
    const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
    const changed = Object.fromEntries(Object.entries(rest).filter(([k, v]) => v !== undefined && (!stored || !same(stored[k], v))));
    f.updated_at = nowIso();
    this.ctx.db.update("field", { ...changed, updated_at: f.updated_at }, "id = ?", id);
  }

  /** The checks and the new config of a change of type, without a write. */
  private planTypeChange(board: Board, f: Field, newType: string, config: Record<string, unknown>, siblings: Field[]): TypeChangePlan {
    const newCls = typeClass(newType);
    if (!newCls) throw new Invalid(`Unknown column type '${newType}'`);
    const oldType = fieldType(f);
    const locked = [oldType.cls, newCls].find((t) => t.typeLocked);
    if (locked) throw new Invalid(`${locked.label} columns cannot change type; create a new column instead`);
    if (f.is_primary && !newCls.canBePrimary) throw new Invalid(`The primary column cannot be a ${newCls.label}`);
    const oldField: Field = { ...f, config: { ...(f.config ?? {}) } };
    config = newCls.carryConfig(oldType.cls, { ...(f.config ?? {}) }, config ?? {});
    let newConfig: Record<string, unknown>;
    try {
      newConfig = newCls.prepareConfig(config, this.configCtx(board, siblings, null, f.config ?? {}));
    } catch (e) {
      if (e instanceof FieldConfigError) throw new Invalid(e.message);
      throw e;
    }
    const newField: Field = { ...f, type: newType, config: newConfig };
    return { oldType, oldField, newField, nt: fieldType(newField), convert: oldType.convertible && newCls.convertible };
  }

  /** Each row of the board that holds a value of the column (trashed ones too: they may come back), a batch at a time,
   *  with the value converted to the new type (null: it does not fit, or the types do not convert). The old value is
   *  read through the old type and converted with the new one, which may add select options to the new config. */
  private eachConverted(board: Board, f: Field, plan: TypeChangePlan, each: (r: Row, v: unknown, had: () => boolean, kept: () => boolean) => void): void {
    const rowIds = this.ctx.db.raw<{ id: string }>(
      `SELECT id FROM "row" WHERE board_id = ? AND json_type(data, '$."' || ? || '"') IS NOT NULL ORDER BY id`, board.id, f.id).map((r) => r.id);
    for (let i = 0; i < rowIds.length; i += TYPE_CHANGE_BATCH) {
      const rows = this.ctx.db.all<Row>("row", `SELECT ${ROW_COLUMNS} FROM "row" WHERE id IN (SELECT value FROM json_each(?))`, ids(rowIds.slice(i, i + TYPE_CHANGE_BATCH)));
      const g = new DataGraph(this.ctx);
      g.load(rows, [f.id]);
      const w: WriteContext = { ctx: this.ctx, graph: g, workspaceId: board.workspace_id, actorUserId: this.actor.user_id, sideEffects: [], actor: this.actor };
      for (const r of rows) {
        const v = plan.convert ? convertValue(g, w, r, plan.oldField, plan.nt) : null;
        each(r, v, () => hasOldValue(g, r, plan.oldField), () => keptWhole(g, w, r, plan, v));
      }
    }
  }

  private changeType(board: Board, f: Field, newType: string, config: Record<string, unknown>, siblings: Field[]): void {
    const plan = this.planTypeChange(board, f, newType, config, siblings);
    if (!plan.convert) plan.oldType.onValuesDropped(this.ctx);
    const storedTitle = f.is_primary && !plan.nt.computed;
    this.eachConverted(board, f, plan, (r, v) => {
      const data = { ...(r.data ?? {}) };
      if (isBlank(v)) delete data[f.id];
      else data[f.id] = v;
      checkItemSize(JSON.stringify(data));
      const patch: Record<string, unknown> = { data };
      if (f.is_primary) patch.title = storedTitle && typeof v === "string" ? v : null;
      this.ctx.db.update("row", patch, "id = ?", r.id);
    });
    f.type = newType;
    f.config = plan.newField.config;
  }

  /** What a change of the column's type to `newType` (with `config`, as the PATCH would send them) would lose, without
   *  a change: the values that the column holds now (trashed items included), and those that would become blank.
   *  The checks are those of the change, so a change that would be refused throws here too. It runs in a transaction
   *  that it always rolls back, so a type that writes while it converts changes nothing. */
  typeChangeLoss(f: Field, newType: string, config: Record<string, unknown> | null | undefined): TypeChangeLoss {
    const board = getBoard(this.ctx, f.board_id)!;
    const out: TypeChangeLoss = { type: newType, values: 0, lost: 0, lost_in_trash: 0, changed: 0 };
    if (newType === f.type) return out;
    const run = () => {
      const plan = this.planTypeChange(board, { ...f, config: { ...(f.config ?? {}) } }, newType, config ?? {}, boardFields(this.ctx, board.id));
      this.eachConverted(board, f, plan, (r, v, had, kept) => {
        if (!had()) return;
        out.values++;
        if (isBlank(v)) {
          out.lost++;
          if (r.deleted_at) out.lost_in_trash++;
        } else if (!kept()) {
          out.changed++;
        }
      });
      throw new Rollback();
    };
    try {
      this.ctx.db.tx(run);
    } catch (e) {
      if (!(e instanceof Rollback)) throw e;
    }
    return out;
  }

  delete(f: Field): void {
    if (f.is_primary) throw new Invalid("The primary column cannot be deleted");
    const board = getBoard(this.ctx, f.board_id)!;
    const siblings = boardFields(this.ctx, board.id);
    const t = fieldType(f);
    t.onDeleted(this.configCtx(board, siblings, f));
    t.onValuesDropped(this.ctx);
    this.ctx.db.run(`UPDATE "row" SET data = json_remove(data, '$."' || ? || '"') WHERE board_id = ? AND json_type(data, '$."' || ? || '"') IS NOT NULL`,
      f.id, board.id, f.id);
    this.ctx.db.run("DELETE FROM field WHERE id = ?", f.id);
    publishBoardEvent(this.ctx, board, FIELD_DELETED, this.actor, { field_id: f.id });
  }

  get(fieldId: string): Field {
    const f = this.ctx.db.get<Field>("field", fieldId);
    if (!f) throw new NotFound("Column not found");
    return f;
  }

  reorder(board: Board, orderedIds: string[]): void {
    const fields = new Map(boardFields(this.ctx, board.id).map((f) => [f.id, f]));
    orderedIds.forEach((fid, i) => {
      if (fields.has(fid)) this.ctx.db.update("field", { position: i + 1 }, "id = ?", fid);
    });
    publishBoardEvent(this.ctx, board, FIELD_UPDATED, this.actor);
  }
}

/** True when the row holds a value of `oldField` that a person sees: an empty list or text is no value. */
function hasOldValue(g: DataGraph, r: Row, oldField: Field): boolean {
  try {
    return !isBlank(g.formulaValue(r, oldField));
  } catch {
    return !isBlank((r.data ?? {})[oldField.id]);
  }
}

/** True when the new value `v` holds all of the old one: read back into the old type, it gives the same value. Numbers
 *  written as text compare as numbers when the text is the number's own form ("3.50" and 3.5 are the same; "02134" and
 *  2134 are not). A value that the old type cannot read back counts
 *  as kept: a different form is no loss. */
function keptWhole(g: DataGraph, w: WriteContext, r: Row, plan: TypeChangePlan, v: unknown): boolean {
  if (isBlank(v)) return true;
  const old = plan.oldType;
  try {
    const before = g.formulaValue(r, plan.oldField);
    const back = old.coerce(old.fromText(plan.nt.formulaValue(v, g)), w);
    return sameContent(old.formulaValue(back, g), before);
  } catch {
    return true;
  }
}

const NUMERIC = /^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i;

/** A number written as text, as the number it is, when the text is the number's own form: no leading "+", no zeros
 *  after the last digit of a fraction. Else null: a leading zero ("02134", "007"), more digits than a double holds, or
 *  an exponent are content that a number column drops. */
function canonicalNumber(t: string): number | null {
  if (!NUMERIC.test(t)) return null;
  let c = t.startsWith("+") ? t.slice(1) : t;
  if (c.includes(".") && !/e/i.test(c)) c = c.replace(/0+$/, "").replace(/\.$/, "");
  const n = Number(c);
  return Number.isFinite(n) && String(n) === c ? n : null;
}

function sameContent(a: unknown, b: unknown): boolean {
  const norm = (x: unknown): unknown => {
    if (Array.isArray(x)) return x.map(norm);
    if (typeof x === "string") {
      const t = x.trim();
      return canonicalNumber(t) ?? t;
    }
    if (typeof x === "number" && !Number.isFinite(x)) return String(x);
    return x ?? null;
  };
  return JSON.stringify(norm(a)) === JSON.stringify(norm(b));
}

/** The row's value for `oldField`, converted through text (or a list) into the new type; null when it doesn't fit. */
function convertValue(g: DataGraph, w: WriteContext, r: Row, oldField: Field, nt: FieldType): unknown {
  let raw: unknown;
  try {
    raw = g.formulaValue(r, oldField);
  } catch {
    return null;
  }
  if (isBlank(raw)) return null;
  try {
    return nt.coerce(nt.fromText(raw), w);
  } catch (e) {
    if (e instanceof FieldValueError || e instanceof RangeError || e instanceof TypeError) return null;
    throw e;
  }
}

export function serializeField(f: Field, boardFieldList: Field[]): Record<string, unknown> {
  let config: unknown = f.config;
  let summary: unknown = { ops: ["none"], default: "none", numeric: null };
  try {
    const t = fieldType(f);
    config = t.presentConfig(boardFieldList);
    summary = t.summary();
  } catch (e) {
    if (!(e instanceof FieldConfigError)) throw e;
  }
  return {
    id: f.id, board_id: f.board_id, name: f.name, type: f.type, config, description: f.description, position: f.position,
    width: f.width, is_primary: f.is_primary, fit_width: Boolean(f.fit_width), header: f.header || "both", icon: f.icon, summary,
  };
}

export { registeredTypes };
