/** Field type system (fields/base.py). Every column type is a FieldType subclass registered by key. Services never branch
 *  on `field.type`; they ask the type object to validate config, coerce input, write values, compute derived values,
 *  render text, and evaluate filter operators.
 *
 *  Port notes: the database is synchronous, so every method is too. The original's per-type SQL (`sql_filter`, `sql_sort`)
 *  has no counterpart: row queries translate a filter or sort on any column by asking `matches` and `sortKey` about each
 *  distinct value the board holds (services/computed.ts `valueSql`, services/filters.ts `sqlFilters`). `volatile` and the
 *  values rows keep (`row.computed`, `row.search_text`) are ported. */
import type { Ctx } from "../ctx";
import type { Board, Field, Row } from "../models";
import type { Actor } from "../services/actor";
import type { DataGraph } from "../services/graph";
import { asDateTime, isBlank, isDateLike, pyEqual, toBool, toDate, toNumber, toText } from "../formula/values";

export class FieldValueError extends Error {}
/** The most boards that a column's value may read through, one after the other (a Reference of a Reference …). A graph
 *  loads the columns of boards this far from its own (services/graph.ts MAX_DEPTH), and a write marks the rows that
 *  show it this far (services/computed.ts `propagate`). A column that reads further is volatile: rows keep no value of it. */
export const MAX_CHAIN = 4;
/** `{Column[sub]}`: a column of what the column links to; a column literally named so wins. */
export const SUB_TOKEN = /^(.*?)\s*\[\s*([^[\]]+?)\s*\]$/s;
export class FieldConfigError extends Error {}

/** What a field type may need while validating its configuration. */
export interface ConfigContext {
  ctx: Ctx;
  board: Board;
  boardFields: Field[];
  existing?: Field | null;
  /** Who's saving the column (null: the system, e.g. copying a board). */
  actor?: Actor | null;
  /** Set by a connection that made its mirror column. */
  createdInverse?: Field;
  /** The config the column had before this save (on an update and a type change), or the config of the column that
   *  this one copies (a move to another board). A limit lets through what this config already held. */
  previous?: Record<string, unknown> | null;
}

/** What a field type may need while writing a value into a row. */
export interface WriteContext {
  ctx: Ctx;
  graph: DataGraph;
  workspaceId: string;
  actorUserId?: string | null;
  /** Rows on other boards touched as a side effect (the far side of a connection). */
  sideEffects: Record<string, unknown>[];
  /** Who's writing (null: the system). */
  actor?: Actor | null;
}

export interface Change {
  field: Field;
  old: unknown;
  new: unknown;
  oldText: string;
  newText: string;
  meta: Record<string, unknown>;
}

export const SUMMARY_COUNTS = ["count", "empty", "percent"] as const;
export const SUMMARY_NUMERIC = ["sum", "avg", "median", "min", "max", ...SUMMARY_COUNTS, "none"];

export const OPERATORS: Record<string, string> = {
  eq: "is", neq: "is not", contains: "contains", not_contains: "does not contain", empty: "is empty",
  not_empty: "is not empty", gt: ">", gte: "≥", lt: "<", lte: "≤",
};

export type FieldTypeClass = (new (field: Field) => FieldType) & typeof FieldType;
const REGISTRY = new Map<string, FieldTypeClass>();

export function register(cls: FieldTypeClass): void {
  REGISTRY.set(cls.key, cls);
}

export function registeredTypes(): Map<string, FieldTypeClass> {
  return new Map(REGISTRY);
}

export function typeClass(key: string): FieldTypeClass | undefined {
  return REGISTRY.get(key);
}

/** Keys of the registered types whose static `flag` is true. */
export function typesWith(flag: keyof typeof FieldType): string[] {
  return [...REGISTRY.entries()].filter(([, c]) => Boolean(c[flag])).map(([k]) => k);
}

/** The column's values are dates: what calendars place items by and charts group by period. */
export function holdsDates(field: Field): boolean {
  const cls = REGISTRY.get(field.type);
  return cls !== undefined && cls.dated(field.config ?? {});
}

/** A table, files or Gantt view can group rows by the column. */
export function groupsRows(field: Field): boolean {
  const cls = REGISTRY.get(field.type);
  return cls !== undefined && cls.canGroup(field.config ?? {});
}

export function fieldType(field: Field): FieldType {
  const cls = REGISTRY.get(field.type);
  if (!cls) throw new FieldConfigError(`Unknown field type '${field.type}'`);
  return new cls(field);
}

export type Lookup = (id: unknown) => Field | null | undefined;
export type Prefetch = Map<string, [Set<string>, Set<string>]>;

export class FieldType {
  static key = "";
  static label = "";
  static category = "basic";
  static description = "";
  /** Value lives in row.data. */
  static stored = true;
  /** Derived and read-only. */
  static computed = false;
  static canBePrimary = false;
  /** Values are lists of items (tags, people, files, links). */
  static multiValued = false;
  /** False: no value at all (buttons): left out of rows, search, copies and pickers. */
  static hasValue = true;
  /** A type change between two convertible types keeps values (through `fromText`). */
  static convertible = false;
  /** A column of this type can't change type, nor another column change to it. */
  static typeLocked = false;
  /** Config names another board in `target_board_id` (connections). */
  static linksBoards = false;
  /** Values name records of an integration connection. */
  static linksRecords = false;
  static looksUpRecords = false;
  static acceptsUploads = false;
  /** Values are Markdown that may show or attach files. */
  static markdown = false;
  /** Clicks are the column's events. */
  static clickable = false;
  /** Stored values name accounts (`userIds`). */
  static namesUsers = false;
  /** The value or the text shows a person's name (People, Created by, Modified by): a change of a name changes the kept
   *  values of the column's board (services/computed.ts `invalidateNames`). */
  static showsNames = false;
  static importable = true;
  static formInput = false;
  static inheritsNumberFormat = false;
  static summaryOps: readonly string[] = [...SUMMARY_COUNTS, "unique", "none"];
  static numericSummaryOps: readonly string[] = [];
  /** Toolbar filter value input: "options", "checkbox", "date" or "text". */
  static filterInput = "text";
  static groupable: readonly string[] = [];
  static operators: readonly string[] = ["eq", "neq", "contains", "not_contains", "empty", "not_empty"];
  static defaultConfig: Record<string, unknown> = {};

  readonly config: Record<string, any>;

  constructor(readonly field: Field) {
    this.config = { ...structuredClone(this.cls.defaultConfig), ...(field.config ?? {}) };
  }

  get cls(): FieldTypeClass {
    return this.constructor as FieldTypeClass;
  }
  get key(): string {
    return this.cls.key;
  }
  get fid(): string {
    return this.field.id;
  }
  get computed(): boolean {
    return this.cls.computed;
  }
  get hasValue(): boolean {
    return this.cls.hasValue;
  }
  get multiValued(): boolean {
    return this.cls.multiValued;
  }
  get namesUsers(): boolean {
    return this.cls.namesUsers;
  }
  get inheritsNumberFormat(): boolean {
    return this.cls.inheritsNumberFormat;
  }
  get convertible(): boolean {
    return this.cls.convertible;
  }

  // ── metadata ──
  static describe(): Record<string, unknown> {
    return {
      key: this.key,
      label: this.label,
      category: this.category,
      description: this.description,
      computed: this.computed,
      can_be_primary: this.canBePrimary,
      multi_valued: this.multiValued,
      has_value: this.hasValue,
      type_locked: this.typeLocked,
      links_boards: this.linksBoards,
      links_records: this.linksRecords,
      accepts_uploads: this.acceptsUploads,
      markdown: this.markdown,
      importable: this.canImport(),
      form_input: this.formInput,
      clickable: this.clickable,
      inherits_number_format: this.inheritsNumberFormat,
      names_users: this.namesUsers,
      filter_input: this.filterInput,
      groupable: [...this.groupable],
      operators: this.operators.map((k) => ({ key: k, label: OPERATORS[k] })),
      default_config: this.defaultConfig,
    };
  }

  /** Whether a column of the type with this config holds dates. */
  static dated(_config: Record<string, unknown>): boolean {
    return this.filterInput === "date";
  }

  static canGroup(_config: Record<string, unknown>): boolean {
    return this.groupable.includes("table");
  }

  static canImport(): boolean {
    return this.importable && this.hasValue && !this.computed;
  }

  // ── configuration lifecycle ──
  /** Validate and normalize config before save. */
  static prepareConfig(config: Record<string, unknown> | null | undefined, _c: ConfigContext): Record<string, any> {
    return { ...structuredClone(this.defaultConfig), ...(config ?? {}) };
  }

  onCreated(_c: ConfigContext): void {}
  onUpdated(_oldConfig: Record<string, unknown>, _c: ConfigContext): void {}
  onDeleted(_c: ConfigContext): void {}
  /** Every value in the column is about to go (the column is deleted, or changes type). */
  onValuesDropped(_ctx: Ctx): void {}
  /** These values of the column are leaving it (their items moved to another board). */
  onValuesMoved(_ctx: Ctx, _values: unknown[]): void {}

  /** Config as returned to clients (may add display helpers). */
  presentConfig(_boardFields: Field[]): Record<string, unknown> {
    return this.config;
  }

  /** Field ids on the same board this field's computed value reads. */
  dependencies(): Set<string> {
    return new Set();
  }

  /** Other boards the column's config points at (`linksBoards`). */
  static linkedBoardIds(config: Record<string, unknown> | null | undefined): Set<string> {
    const target = this.linksBoards ? (config ?? {}).target_board_id : null;
    return target ? new Set([String(target)]) : new Set();
  }

  linkedBoardIds(): Set<string> {
    return this.cls.linkedBoardIds(this.config);
  }

  /** The config a column changing type from `old` starts from (before `prepareConfig`): what carries over. */
  static carryConfig(_old: FieldTypeClass, _oldConfig: Record<string, unknown>, config: Record<string, unknown>): Record<string, unknown> {
    return config;
  }

  /** Config for a copy of the column on a copied board, or on a board items move to. */
  copyConfig(config: Record<string, unknown>): Record<string, unknown> {
    return config;
  }

  /** After a copied board's columns exist: set up what `copyConfig` left out. */
  onCopied(_sourceConfig: Record<string, unknown>, _c: ConfigContext): void {}

  /** The summary row's operations for this column. */
  summary(): Record<string, unknown> {
    const out: Record<string, unknown> = { ops: [...this.cls.summaryOps], default: this.summaryDefault(false), numeric: null };
    if (this.cls.numericSummaryOps.length) out.numeric = { ops: [...this.cls.numericSummaryOps], default: this.summaryDefault(true) };
    return out;
  }

  summaryDefault(_numeric: boolean): string {
    return "none";
  }

  static allSummaryOps(): Set<string> {
    const out = new Set(["none"]);
    for (const t of REGISTRY.values()) for (const op of [...t.summaryOps, ...t.numericSummaryOps]) out.add(op);
    return out;
  }

  /** Boards beyond the connected ones whose columns clients need to show this column's values. */
  shownBoards(_lookup: Lookup): Set<string> {
    return new Set();
  }

  /** Whether the value or its text can change without a write that services/computed.ts follows (the clock, a board's
   *  name, the workspace's address, an integration's records). Rows don't keep such columns: filters and sorts on them,
   *  and search on their board, run in JS. `seen`: columns already being asked about (cycles). */
  volatile(_graph: DataGraph, _seen: ReadonlySet<string> = new Set()): boolean {
    return false;
  }

  /** How many boards the value reads through, one after the other: 0 for a value of the row itself, 1 for a value of
   *  linked rows, and more when those are values of other boards in turn. It loads the columns of the boards it walks.
   *  `seen`: columns already being asked about (cycles). `room`: the most boards to walk on. The answer is at most
   *  `room`: past it the walk stops, so a long chain does not load every board (MAX_CHAIN + 1 tells "too deep"). */
  hops(_graph: DataGraph, _seen: ReadonlySet<string> = new Set(), _room = MAX_CHAIN + 1): number {
    return 0;
  }

  /** The `row` column the value is (system columns), or null. */
  get rowColumn(): string | null {
    return null;
  }

  /** Boards whose rows this column's values read. */
  sourceBoards(_graph: DataGraph): Set<string> {
    return this.linkedBoardIds();
  }

  /** Load what computing these rows' values needs from other rows, and say which rows and columns of other boards the
   *  next level of `DataGraph.load` needs: {board id: [row ids, field ids]}. */
  prefetch(_graph: DataGraph, _rowIds: Set<string>): Prefetch {
    return new Map();
  }

  // ── tokens ──
  /** Column `name` of these entries of the column's value, each as [formula value, text]: what `{Column[name]}` reads. */
  subItems(_graph: DataGraph, _items: unknown[], _name: string): [unknown, string][] | null {
    return null;
  }

  /** The board whose columns `{Column[name]}` names, or null. */
  subBoard(_lookup: Lookup): string | null {
    return null;
  }

  subValue(row: Row, graph: DataGraph, name: string): [unknown, string][] | null {
    const v = graph.value(row, this.field);
    return this.subItems(graph, Array.isArray(v) ? v : isBlank(v) ? [] : [v], name);
  }

  // ── values ──
  /** True when writing `raw` may change the column's config (auto-created select options). */
  writesConfig(_raw: unknown): boolean {
    return false;
  }

  /** Convert client input into the stored JSON representation. */
  coerce(raw: unknown, _w: WriteContext): unknown {
    return raw;
  }

  /** Input for `coerce` from a value of another type, when a column changes to this type. */
  fromText(raw: unknown): unknown {
    if (Array.isArray(raw) && !this.multiValued) return raw.map((x) => String(x)).join(", ");
    return raw;
  }

  /** Input for `coerce` from a spreadsheet cell being imported. */
  fromImport(raw: unknown): unknown {
    return this.fromText(raw);
  }

  /** The value as input for a write, to copy it to another row or a column of the same type on another board. */
  copyInput(value: unknown): unknown {
    return value;
  }

  /** How this column's values go into `other` when items move to its board. */
  carryTo(other: FieldType): "copy" | "convert" | null {
    if (this.computed || !this.hasValue || other.computed || !other.hasValue) return null;
    if (this.key === other.key && sameSet(this.linkedBoardIds(), other.linkedBoardIds())) return "copy";
    return this.convertible && other.convertible ? "convert" : null;
  }

  carriedInput(value: unknown, other: FieldType, graph: DataGraph): unknown {
    const how = this.carryTo(other);
    if (how === "copy") return this.copyInput(value);
    return how === "convert" ? other.fromText(this.formulaValue(value, graph)) : null;
  }

  /** Accounts a stored value names (people columns). */
  userIds(_value: unknown): Set<string> {
    return new Set();
  }

  /** Stored texts a client value could be kept as (inbound hooks' upsert), and whether they're all it can match. */
  matchKeys(raw: unknown): [string[], boolean] {
    return [[String(raw)], false];
  }

  /** The value when computing raised a FormulaError (a cycle). */
  errorValue(_error: Error): unknown {
    return null;
  }

  /** Apply a client value to a row. Returns a Change if something changed. */
  write(row: Row, raw: unknown, w: WriteContext): Change | null {
    if (this.computed) throw new FieldValueError(`'${this.field.name}' is computed and cannot be edited`);
    const old = w.graph.value(row, this.field);
    let nw = isBlank(raw) ? null : this.coerce(raw, w);
    if (isBlank(nw)) nw = null;
    if (pyEqual(nw, old)) return null;
    setData(row, this.fid, nw);
    w.graph.invalidate();
    return change(this.field, old, nw, this.text(old, w.graph), this.text(nw, w.graph));
  }

  /** A public form's value before it's written: refuse what a visitor mustn't do through the column. */
  formValue(raw: unknown): unknown {
    return raw;
  }

  /** Rich output value for API clients. */
  compute(row: Row, _graph: DataGraph): unknown {
    return (row.data ?? {})[this.fid] ?? null;
  }

  /** Value as seen by formulas and conditions. */
  formulaValue(value: unknown, _graph: DataGraph): unknown {
    return value;
  }

  text(value: unknown, graph: DataGraph): string {
    return toText(this.formulaValue(value, graph));
  }

  isEmpty(value: unknown): boolean {
    return isBlank(value);
  }

  sortKey(value: unknown, graph: DataGraph): unknown {
    return this.text(value, graph).toLowerCase();
  }

  normalizeOperand(operand: unknown): unknown {
    return operand;
  }

  matches(value: unknown, op: string, operand: unknown, graph: DataGraph): boolean {
    if (op === "empty") return this.isEmpty(value);
    if (op === "not_empty") return !this.isEmpty(value);
    operand = this.normalizeOperand(operand);
    const fv = this.formulaValue(value, graph);
    if (op === "contains" || op === "not_contains") {
      const needle = toText(operand).toLowerCase();
      const hay = Array.isArray(fv) ? fv.map((x) => toText(x).toLowerCase()) : [toText(fv).toLowerCase()];
      const found = hay.some((h) => h.includes(needle));
      return op === "contains" ? found : !found;
    }
    if (op === "eq" || op === "neq") {
      let hit: boolean;
      if (Array.isArray(fv)) {
        const wanted = Array.isArray(operand) ? operand : [operand];
        const texts = new Set(fv.map((x) => toText(x).toLowerCase()));
        hit = wanted.some((w) => texts.has(toText(w).toLowerCase()));
      } else hit = looseEqual(fv, operand);
      return op === "eq" ? hit : !hit;
    }
    if (op === "gt" || op === "gte" || op === "lt" || op === "lte") {
      // A list (what a lookup lists) is in range when one of its items is, as "is" finds one of them.
      if (Array.isArray(fv)) return fv.some((x) => !isBlank(x) && ordered(op, x, operand));
      return ordered(op, fv, operand);
    }
    return false;
  }
}

export function sameSet<T>(a: Set<T>, b: Set<T>): boolean {
  return a.size === b.size && [...a].every((x) => b.has(x));
}

export function change(field: Field, old: unknown, nw: unknown, oldText: string, newText: string, meta: Record<string, unknown> = {}): Change {
  return { field, old, new: nw, oldText, newText, meta };
}

/** Set (or drop, for null) a value in `row.data`, replacing the object so callers see the write as a change. */
export function setData(row: Row, fid: string, value: unknown): void {
  const data = { ...(row.data ?? {}) };
  if (value === null || value === undefined) delete data[fid];
  else data[fid] = value;
  row.data = data;
}

export function looseEqual(a: unknown, b: unknown): boolean {
  if (isBlank(a) && isBlank(b)) return true;
  if (typeof a === "boolean" || typeof b === "boolean") return toBool(a) === toBool(b);
  if (typeof a === "number") {
    try {
      return a === toNumber(b, { strict: true });
    } catch {
      return false;
    }
  }
  return toText(a).trim().toLowerCase() === toText(b).trim().toLowerCase();
}

export function ordered(op: string, a: unknown, b: unknown): boolean {
  if (isBlank(a)) return false;
  let x: number | string;
  let y: number | string;
  try {
    if (typeof a === "number") {
      x = a;
      y = toNumber(b, { strict: true });
    } else {
      const da = toDate(a);
      const db = toDate(b);
      if (!da || !db) throw new Error("no date");
      x = asDateTime(da).ms;
      y = asDateTime(db).ms;
    }
  } catch {
    x = toText(a).toLowerCase();
    y = toText(b).toLowerCase();
  }
  switch (op) {
    case "gt":
      return x > y;
    case "gte":
      return x >= y;
    case "lt":
      return x < y;
    default:
      return x <= y;
  }
}

export { isDateLike };
