/** Derived fields (fields/computed.py): reference (lookup/rollup), subitem math, formula, button and system fields. */
import { Evaluator } from "../formula/evaluator";
import { calledFunctions, parse, referencedTokens, tokenize } from "../formula/parser";
import { VOLATILE } from "../formula/functions";
import {
  FormulaError, asDateTime, clampDecimals, flatten, formatNumber, formatNumeric, isBlank, maxOf, minOf, numericSortKey, toDate,
  toJson, toNumber, toText,
} from "../formula/values";
import type { Board, Field, Row } from "../models";
import type { DataGraph } from "../services/graph";
import { isUuid } from "../services/refs";
import { dayOf } from "./basic";
import {
  type ConfigContext, FieldConfigError, FieldType, FieldValueError, type Lookup, MAX_CHAIN, type Prefetch, SUB_TOKEN,
  SUMMARY_COUNTS, SUMMARY_NUMERIC, fieldType, register,
} from "./base";

export const AGGREGATES = ["list", "unique", "first", "count", "sum", "avg", "min", "max", "join"];
/** Aggregates whose value is the target's own values. */
export const LISTING = ["list", "unique", "first"];

/** A computed column whose values may or may not be numbers (summary row). Rows keep its values (`row.computed`,
 *  services/computed.ts), unless it's volatile. */
abstract class Derived extends FieldType {
  static override numericSummaryOps = SUMMARY_NUMERIC;
}

/** Formula tokens whose values change without a row write: the row's last change, the board's name, the address. */
const VOLATILE_TOKENS = new Set(["$row.updated_at", "$board.name", "$row.url"]);

function volatileField(graph: DataGraph, fid: unknown, seen: ReadonlySet<string>): boolean {
  const f = graph.field(fid);
  return f !== null && graph.ftype(f).volatile(graph, seen);
}

/** The hops of a column (FieldType.hops), 0 for a missing one. */
function hopsOf(graph: DataGraph, f: Field | null, seen: ReadonlySet<string>, room: number): number {
  return f ? graph.ftype(f).hops(graph, seen, room) : 0;
}

/** One board on to the column `fid` of `boardId`, then its own hops: at most `room` in all. With no room left the board
 *  is not loaded. */
function onward(graph: DataGraph, boardId: string | null | undefined, fid: unknown, seen: ReadonlySet<string>, room: number): number {
  if (!boardId || fid === null || fid === undefined || fid === "") return 0;
  if (room <= 1) return 1;
  const f = fieldOn(graph, boardId, fid);
  return f ? 1 + hopsOf(graph, f, seen, room - 1) : 0;
}

/** A column of `boardId` by id, with the board's columns loaded first (the graph may not have loaded that board yet). */
function fieldOn(graph: DataGraph, boardId: string | null | undefined, fid: unknown): Field | null {
  if (boardId) graph.boardFields(boardId);
  return graph.field(fid);
}

/** True for a column whose value reads through more boards than a graph loads and a write marks (MAX_CHAIN): its value
 *  would depend on which boards a request loaded, so rows keep none. Asked only at the top (`seen` empty): the hops of
 *  a column hold those of the columns it reads. */
function tooDeep(t: FieldType, graph: DataGraph, seen: ReadonlySet<string>): boolean {
  return seen.size === 0 && t.hops(graph) > MAX_CHAIN;
}

export class ReferenceField extends Derived {
  static override key = "reference";
  static override label = "Reference";
  static override category = "relational";
  static override description = "Pull any column from rows linked through a Connection (lookup / rollup)";
  static override computed = true;
  static override operators = ["contains", "not_contains", "eq", "neq", "gt", "gte", "lt", "lte", "empty", "not_empty"];
  static override defaultConfig: Record<string, unknown> = { connection_field_id: null, target_field_id: null, aggregate: "list" };

  static override canGroup(config: Record<string, any>): boolean {
    return LISTING.includes(config.aggregate ?? "list");
  }

  static override prepareConfig(config: Record<string, unknown> | null | undefined, c: ConfigContext) {
    const cfg: Record<string, any> = { ...this.defaultConfig, ...(config ?? {}) };
    const conn = c.boardFields.find((f) => f.id === String(cfg.connection_field_id));
    if (!conn || conn.type !== "connection") throw new FieldConfigError("Choose a Connection column on this board");
    const tid = String(cfg.target_field_id ?? "");
    const target = isUuid(tid) ? c.ctx.db.get<Field>("field", tid) : undefined;
    if (!target || target.board_id !== String((conn.config ?? {}).target_board_id)) throw new FieldConfigError("Choose a column from the connected board");
    if (!fieldType(target).hasValue) throw new FieldConfigError("Buttons cannot be referenced");
    if (!AGGREGATES.includes(cfg.aggregate)) throw new FieldConfigError(`aggregate must be one of ${AGGREGATES.join(", ")}`);
    cfg.connection_field_id = conn.id;
    cfg.target_field_id = target.id;
    return cfg;
  }

  override dependencies(): Set<string> {
    return new Set([String(this.config.connection_field_id)]);
  }

  override volatile(graph: DataGraph, seen: ReadonlySet<string> = new Set()): boolean {
    if (seen.has(this.fid)) return false;
    const next = new Set([...seen, this.fid]);
    return volatileField(graph, this.config.connection_field_id, next) || volatileField(graph, this.config.target_field_id, next)
      || tooDeep(this, graph, seen);
  }

  override hops(graph: DataGraph, seen: ReadonlySet<string> = new Set(), room = MAX_CHAIN + 1): number {
    if (seen.has(this.fid) || room <= 0) return 0;
    const next = new Set([...seen, this.fid]);
    const conn = graph.field(this.config.connection_field_id);
    const board = conn ? String((conn.config ?? {}).target_board_id ?? "") : null;
    return Math.max(hopsOf(graph, conn, next, room), onward(graph, board, this.config.target_field_id, next, room));
  }

  override summaryDefault(numeric: boolean): string {
    return numeric && ["sum", "count", "avg", "min", "max"].includes(this.config.aggregate) ? "sum" : "none";
  }

  /** The target column of the linked rows (the connection, a dependency, loads them and their titles). */
  override prefetch(graph: DataGraph, rowIds: Set<string>): Prefetch {
    const conn = graph.field(this.config.connection_field_id);
    const tf = this.config.target_field_id ? String(this.config.target_field_id) : null;
    if (!conn || !tf) return new Map();
    graph.ensureLinks(conn, rowIds);
    const linked = new Set<string>();
    for (const r of rowIds) for (const x of graph.links.get(`${conn.id}|${r}`) ?? []) linked.add(x);
    if (!linked.size) return new Map();
    const out: Prefetch = new Map();
    for (const b of graph.ftype(conn).linkedBoardIds()) out.set(b, [linked, new Set([tf])]);
    return out;
  }

  /** The column each item of the value belongs to: the target, or, when the target is a Reference listing values itself,
   *  that one's element. */
  element(lookup: Lookup): Field | null {
    let target = lookup(this.config.target_field_id) ?? null;
    const seen = new Set([this.fid]);
    while (target && target.type === ReferenceField.key && !seen.has(target.id) && LISTING.includes((target.config ?? {}).aggregate ?? "list")) {
      seen.add(target.id);
      const nxt = lookup((target.config ?? {}).target_field_id);
      if (!nxt) return target;
      target = nxt;
    }
    return target;
  }

  override subBoard(lookup: Lookup): string | null {
    const el = this.element(lookup);
    return el && LISTING.includes(this.config.aggregate ?? "list") ? fieldType(el).subBoard(lookup) : null;
  }

  /** A column of what the reference lists, when that's linked rows or records. */
  override subValue(row: Row, graph: DataGraph, name: string): [unknown, string][] | null {
    const el = this.element((i) => graph.field(i));
    if (!el || !LISTING.includes(this.config.aggregate ?? "list")) return null;
    const v = graph.value(row, this.field);
    return graph.ftype(el).subItems(graph, Array.isArray(v) ? v : isBlank(v) ? [] : [v], name);
  }

  override shownBoards(lookup: Lookup): Set<string> {
    const out = new Set<string>();
    let target = lookup(this.config.target_field_id) ?? null;
    const seen = new Set([this.fid]);
    while (target && target.type === ReferenceField.key && !seen.has(target.id) && LISTING.includes((target.config ?? {}).aggregate ?? "list")) {
      seen.add(target.id);
      const conn = lookup((target.config ?? {}).connection_field_id);
      if (conn) for (const b of fieldType(conn).linkedBoardIds()) out.add(b);
      target = lookup((target.config ?? {}).target_field_id) ?? null;
    }
    return out;
  }

  private items(row: Row, graph: DataGraph): [unknown[], Field | null] {
    const conn = graph.field(this.config.connection_field_id);
    const target = graph.field(this.config.target_field_id);
    if (!conn || !target) return [[], null];
    const items: unknown[] = [];
    for (const linked of graph.linkedRows(conn, row)) {
      const v = graph.value(linked, target);
      if (isBlank(v)) continue;
      if (Array.isArray(v)) items.push(...v);
      else items.push(v);
    }
    return [items, this.element((i) => graph.field(i))];
  }

  override compute(row: Row, graph: DataGraph): unknown {
    let [items, target] = this.items(row, graph);
    const agg = this.config.aggregate ?? "list";
    if (agg === "list" || agg === "unique") {
      if (agg === "unique") {
        const seen = new Set<string>();
        items = items.filter((i) => {
          const k = JSON.stringify(i);
          if (seen.has(k)) return false;
          seen.add(k);
          return true;
        });
      }
      return items.length ? items : null;
    }
    if (!target) return null;
    const tt = graph.ftype(target);
    const fvals = flatten(items.map((i) => (typeof i === "number" ? i : tt.formulaValue(tt.multiValued ? [i] : i, graph))));
    if (agg === "first") return items.length ? items[0] : null;
    if (agg === "count") return items.length;
    if (agg === "join") return fvals.filter((v) => !isBlank(v)).map(toText).join(", ") || null;
    const nums = fvals.filter((v) => !isBlank(v)).map((v) => toNumber(v));
    if (!nums.length) return null;
    const sum = nums.reduce((s, x) => s + x, 0);
    const res = { sum, avg: sum / nums.length, min: minOf(nums), max: maxOf(nums) }[agg as "sum"];
    return toJson(res);
  }

  override formulaValue(value: unknown, graph: DataGraph): unknown {
    const agg = this.config.aggregate ?? "list";
    if (["count", "sum", "avg", "min", "max"].includes(agg)) return value === null || value === undefined ? null : Number(value);
    if (agg === "join") return value;
    const target = this.element((i) => graph.field(i));
    if (!target || value === null || value === undefined) return agg !== "first" ? [] : null;
    const tt = graph.ftype(target);
    if (agg === "first") return tt.formulaValue(tt.multiValued ? [value] : value, graph);
    const list = value as unknown[];
    if (tt.multiValued) return flatten(list.map((v) => tt.formulaValue([v], graph)));
    return list.map((v) => tt.formulaValue(v, graph));
  }

  /** Numbers (a rollup, or a lookup's first item) by value, before everything else by its text. */
  override sortKey(value: unknown, graph: DataGraph): unknown {
    let fv: unknown;
    try {
      fv = this.formulaValue(value, graph);
    } catch (e) {
      if (!(e instanceof FormulaError)) throw e;
      fv = null;
    }
    const first = Array.isArray(fv) ? fv.find((x) => !isBlank(x)) ?? null : fv;
    return numericSortKey(first, () => this.text(value, graph).toLowerCase());
  }

  override text(value: unknown, graph: DataGraph): string {
    const agg = this.config.aggregate ?? "list";
    if (value === null || value === undefined) return "";
    if (agg === "count") return formatNumber(Number(value));
    if (["sum", "avg", "min", "max"].includes(agg)) {
      const target = this.element((i) => graph.field(i));
      if (target && graph.ftype(target).inheritsNumberFormat) return graph.ftype(target).text(value, graph);
      return formatNumber(Number(value));
    }
    if (agg === "join") return String(value);
    const target = this.element((i) => graph.field(i));
    if (!target) return "";
    const tt = graph.ftype(target);
    const vals = agg !== "first" ? (value as unknown[]) : [value];
    if (tt.multiValued) return vals.map((v) => tt.text([v], graph)).join(", ");
    return vals.map((v) => tt.text(v, graph)).filter(Boolean).join(", ");
  }
}
register(ReferenceField);

export const SUBITEM_NUMERIC = ["sum", "avg", "median", "min", "max", "range"];
export const SUBITEM_COUNTS = ["count", "count_empty", "count_all", "percent"];
export const SUBITEM_TEXT = ["concat", "concat_unique"];
export const SUBITEM_PICK = ["first", "last"];
export const SUBITEM_DATES = ["earliest", "latest"];
export const SUBITEM_AGGREGATES = [...SUBITEM_NUMERIC, ...SUBITEM_COUNTS, ...SUBITEM_TEXT, ...SUBITEM_PICK, ...SUBITEM_DATES];

export class SubitemMathField extends Derived {
  static override key = "subitem_math";
  static override label = "Subitem math";
  static override category = "computed";
  static override description = "Sum, average, count, join… any subitem column up into the parent row";
  static override computed = true;
  static override operators = ["eq", "neq", "contains", "not_contains", "gt", "gte", "lt", "lte", "empty", "not_empty"];
  static override defaultConfig: Record<string, unknown> = { target_field_id: null, aggregate: "sum", separator: ", ", decimals: null, prefix: "", suffix: "" };

  static override prepareConfig(config: Record<string, unknown> | null | undefined, c: ConfigContext) {
    const cfg: Record<string, any> = { ...this.defaultConfig, ...(config ?? {}) };
    const sub = c.ctx.db.one<Board>("board", "SELECT * FROM board WHERE parent_board_id = ? AND deleted_at IS NULL", c.board.id);
    if (!sub) throw new FieldConfigError("This board has no subitems yet; add a subitem first");
    const tid = String(cfg.target_field_id ?? "");
    const target = isUuid(tid) ? c.ctx.db.get<Field>("field", tid) : undefined;
    if (!target || target.board_id !== sub.id) throw new FieldConfigError("Choose a subitem column");
    if (!fieldType(target).hasValue) throw new FieldConfigError("Buttons cannot be used");
    if (!SUBITEM_AGGREGATES.includes(cfg.aggregate)) throw new FieldConfigError(`aggregate must be one of ${SUBITEM_AGGREGATES.join(", ")}`);
    cfg.target_field_id = target.id;
    cfg.separator = String(cfg.separator ?? ", ").slice(0, 20);
    return clampDecimals(cfg);
  }

  private target(graph: DataGraph): Field | null {
    return graph.field(this.config.target_field_id) ?? null;
  }

  override summaryDefault(numeric: boolean): string {
    return numeric && ["sum", "count", "count_empty", "count_all"].includes(this.config.aggregate ?? "sum") ? "sum" : "none";
  }

  override sourceBoards(graph: DataGraph): Set<string> {
    const sub = graph.subitemsBoardId(this.field.board_id);
    return sub ? new Set([sub]) : new Set();
  }

  override volatile(graph: DataGraph, seen: ReadonlySet<string> = new Set()): boolean {
    return !seen.has(this.fid) && (volatileField(graph, this.config.target_field_id, new Set([...seen, this.fid])) || tooDeep(this, graph, seen));
  }

  override hops(graph: DataGraph, seen: ReadonlySet<string> = new Set(), room = MAX_CHAIN + 1): number {
    if (seen.has(this.fid) || room <= 0) return 0;
    return onward(graph, graph.subitemsBoardId(this.field.board_id), this.config.target_field_id, new Set([...seen, this.fid]), room);
  }

  /** The target column of the rows' subitems. */
  override prefetch(graph: DataGraph, rowIds: Set<string>): Prefetch {
    graph.ensureChildren(this.field.board_id, rowIds);
    const sub = graph.subitemsBoardId(this.field.board_id);
    const tf = this.config.target_field_id ? String(this.config.target_field_id) : null;
    const kids = new Set<string>();
    for (const r of rowIds) for (const c of graph.children.get(r) ?? []) kids.add(c);
    return sub && tf && kids.size ? new Map([[sub, [kids, new Set([tf])]]]) : new Map();
  }

  override compute(row: Row, graph: DataGraph): unknown {
    const target = this.target(graph);
    if (!target) return null;
    const subs = graph.subitems(row);
    const agg = this.config.aggregate ?? "sum";
    if (agg === "count_all") return subs.length;
    const tt = graph.ftype(target);
    const values = subs.map((s) => graph.value(s, target));
    const filled = values.filter((v) => !tt.isEmpty(v) && !(v && typeof v === "object" && !Array.isArray(v) && "error" in v));
    if (agg === "count") return filled.length;
    if (agg === "count_empty") return subs.length - filled.length;
    if (agg === "percent") return subs.length ? toJson(Math.round((filled.length / subs.length) * 100 * 100) / 100) : null;
    if (agg === "first") return filled.length ? filled[0] : null;
    if (agg === "last") return filled.length ? filled[filled.length - 1] : null;
    if (SUBITEM_TEXT.includes(agg)) {
      let texts = filled.map((v) => tt.text(v, graph)).filter(Boolean);
      if (agg === "concat_unique") texts = [...new Set(texts)];
      return texts.join(this.config.separator ?? ", ") || null;
    }
    const fvals = flatten(filled.map((v) => tt.formulaValue(v, graph))).filter((x) => !isBlank(x));
    if (SUBITEM_DATES.includes(agg)) {
      const dates = fvals.map((x) => {
        try {
          return toDate(x);
        } catch {
          return null;
        }
      }).filter((d): d is NonNullable<typeof d> => d !== null);
      if (!dates.length) return null;
      const pick = dates.reduce((a, b) => (agg === "earliest" ? (asDateTime(b).ms < asDateTime(a).ms ? b : a) : asDateTime(b).ms > asDateTime(a).ms ? b : a));
      return toJson(pick);
    }
    const nums = fvals.map((x) => toNumber(x)).sort((a, b) => a - b);
    if (!nums.length) return null;
    let res: number;
    if (agg === "median") {
      const mid = Math.floor(nums.length / 2);
      res = nums.length % 2 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
    } else {
      const sum = nums.reduce((s, x) => s + x, 0);
      res = { sum, avg: sum / nums.length, min: nums[0], max: nums[nums.length - 1], range: nums[nums.length - 1] - nums[0] }[agg as "sum"];
    }
    return toJson(res);
  }

  override formulaValue(value: unknown, graph: DataGraph): unknown {
    const agg = this.config.aggregate ?? "sum";
    if (value === null || value === undefined) return null;
    if (SUBITEM_NUMERIC.includes(agg) || SUBITEM_COUNTS.includes(agg)) return Number(value);
    if (SUBITEM_DATES.includes(agg)) return toDate(value);
    if (SUBITEM_PICK.includes(agg)) {
      const target = this.target(graph);
      return target ? graph.ftype(target).formulaValue(value, graph) : null;
    }
    return value;
  }

  override text(value: unknown, graph: DataGraph): string {
    const agg = this.config.aggregate ?? "sum";
    if (value === null || value === undefined) return "";
    if (SUBITEM_PICK.includes(agg)) {
      const target = this.target(graph);
      return target ? graph.ftype(target).text(value, graph) : "";
    }
    if (SUBITEM_DATES.includes(agg)) return toText(toDate(value)).replace("T", " ").slice(0, 16);
    if (SUBITEM_TEXT.includes(agg)) return String(value);
    const d = this.config.decimals;
    const prefix = this.config.prefix || "";
    const suffix = this.config.suffix || "";
    if (SUBITEM_NUMERIC.includes(agg) && (d === null || d === undefined) && !prefix && !suffix) {
      const target = this.target(graph);
      if (target && graph.ftype(target).inheritsNumberFormat) return graph.ftype(target).text(value, graph);
    }
    return formatNumeric(value, d, prefix, suffix, agg === "percent");
  }

  override sortKey(value: unknown, graph: DataGraph): unknown {
    return numericSortKey(value, (v) => this.text(v, graph).toLowerCase());
  }
}
register(SubitemMathField);

/** Rewrite `{Field Name}` tokens to `{<field-id>}`; return [expression, referenced ids]. */
export function normalizeExpression(expression: string, boardFields: Field[], selfId: string | null): [string, Set<string>] {
  const byId = new Map(boardFields.map((f) => [f.id, f]));
  const byName = new Map(boardFields.map((f) => [f.name.trim().toLowerCase(), f]));
  const src = expression || "";
  const out: string[] = [];
  const refs = new Set<string>();
  let last = 0;
  for (const tok of tokenize(src)) {
    if (tok.kind !== "TOKEN") continue;
    const end = src.indexOf("}", tok.pos) + 1;
    const name = tok.value;
    if (name.startsWith("$")) continue;
    const f = byId.get(name) ?? byName.get(name.toLowerCase());
    if (!f) throw new FieldConfigError(`Unknown column {${name}}`);
    if (selfId && f.id === selfId) throw new FieldConfigError("A formula cannot reference itself");
    if (!fieldType(f).hasValue) throw new FieldConfigError("Buttons cannot be used in formulas");
    refs.add(f.id);
    out.push(src.slice(last, tok.pos), `{${f.id}}`);
    last = end;
  }
  out.push(src.slice(last));
  return [out.join(""), refs];
}

export function displayExpression(expression: string, boardFields: Field[]): string {
  const byId = new Map(boardFields.map((f) => [f.id, f.name]));
  const src = expression || "";
  let toks;
  try {
    toks = tokenize(src);
  } catch (e) {
    if (e instanceof FormulaError) return src;
    throw e;
  }
  const out: string[] = [];
  let last = 0;
  for (const tok of toks) {
    if (tok.kind === "TOKEN" && byId.has(tok.value)) {
      out.push(src.slice(last, tok.pos), `{${byId.get(tok.value)}}`);
      last = src.indexOf("}", tok.pos) + 1;
    }
  }
  out.push(src.slice(last));
  return out.join("");
}

export class FormulaField extends Derived {
  static override key = "formula";
  static override label = "Formula";
  static override category = "computed";
  static override description = "Math and text operations over other columns, e.g. {Qty} * {Price}";
  static override computed = true;
  static override canBePrimary = true;
  static override inheritsNumberFormat = true;
  static override operators = ["eq", "neq", "contains", "not_contains", "gt", "gte", "lt", "lte", "empty", "not_empty"];
  static override defaultConfig: Record<string, unknown> = { expression: "", decimals: null, prefix: "", suffix: "" };

  override summaryDefault(numeric: boolean): string {
    return numeric ? "sum" : "none";
  }

  override errorValue(error: Error): unknown {
    return { error: error.message };
  }

  static override prepareConfig(config: Record<string, unknown> | null | undefined, c: ConfigContext) {
    const cfg: Record<string, any> = { ...this.defaultConfig, ...(config ?? {}) };
    let expr = String(cfg.expression || "");
    const selfId = c.existing ? c.existing.id : null;
    let refs: Set<string>;
    try {
      [expr, refs] = normalizeExpression(expr, c.boardFields, selfId);
      parse(expr);
    } catch (e) {
      if (e instanceof FormulaError) throw new FieldConfigError(`Formula error: ${e.message}`);
      if (e instanceof RangeError) throw new FieldConfigError("Formula error: too deeply nested");
      throw e;
    }
    if (selfId) checkCycles(selfId, refs, c.boardFields);
    cfg.expression = expr;
    delete cfg.expression_display;
    return clampDecimals(cfg);
  }

  override presentConfig(boardFields: Field[]): Record<string, unknown> {
    return { ...this.config, expression_display: displayExpression(this.config.expression ?? "", boardFields) };
  }

  override dependencies(): Set<string> {
    try {
      return new Set(tokenize(this.config.expression || "").filter((t) => t.kind === "TOKEN" && !t.value.startsWith("$")).map((t) => t.value));
    } catch {
      return new Set();
    }
  }

  override volatile(graph: DataGraph, seen: ReadonlySet<string> = new Set()): boolean {
    const expr = String(this.config.expression || "");
    if (seen.has(this.fid) || !expr.trim()) return false;
    const next = new Set([...seen, this.fid]);
    let called: Set<string>, tokens: Set<string>;
    try {
      const node = parse(expr);
      called = calledFunctions(node);
      tokens = referencedTokens(node);
    } catch {
      return false; // always the same error
    }
    if ([...called].some((fn) => VOLATILE.has(fn.toUpperCase()))) return true;
    for (const tok of tokens) {
      const t = tok.toLowerCase();
      if (VOLATILE_TOKENS.has(t)) return true;
      if (t === "$row.title") {
        const prim = graph.primaryField(this.field.board_id);
        if (prim && graph.ftype(prim).volatile(graph, next)) return true;
      } else if (!t.startsWith("$")) {
        const f = graph.tokenField(this.field.board_id, tok);
        if (f && graph.ftype(f).volatile(graph, next)) return true;
      }
    }
    return tooDeep(this, graph, seen);
  }

  override hops(graph: DataGraph, seen: ReadonlySet<string> = new Set(), room = MAX_CHAIN + 1): number {
    const expr = String(this.config.expression || "");
    if (seen.has(this.fid) || !expr.trim() || room <= 0) return 0;
    const next = new Set([...seen, this.fid]);
    let tokens: Set<string>;
    try {
      tokens = referencedTokens(parse(expr));
    } catch {
      return 0;
    }
    let most = 0;
    for (const tok of tokens) {
      const t = tok.toLowerCase();
      if (most >= room) break;
      if (t === "$row.title") most = Math.max(most, hopsOf(graph, graph.primaryField(this.field.board_id), next, room));
      else if (t.startsWith("$")) continue;
      else {
        const f = graph.tokenField(this.field.board_id, tok);
        if (f) {
          most = Math.max(most, hopsOf(graph, f, next, room));
          continue;
        }
        // `{Column[sub]}`: a column of the rows that a connection links.
        const m = SUB_TOKEN.exec(tok);
        const conn = m ? graph.tokenField(this.field.board_id, m[1]) : null;
        const target = conn && conn.type === "connection" ? String((conn.config ?? {}).target_board_id ?? "") : "";
        if (!m || !conn || !target) continue;
        most = Math.max(most, hopsOf(graph, conn, next, room));
        if (room <= 1) most = Math.max(most, 1);
        else {
          graph.boardFields(target);
          most = Math.max(most, 1 + hopsOf(graph, graph.tokenField(target, m[2]), next, room - 1));
        }
      }
    }
    return most;
  }

  override compute(row: Row, graph: DataGraph): unknown {
    const expr = this.config.expression || "";
    if (!expr.trim()) return null;
    try {
      const node = parse(expr);
      const result = new Evaluator((tok) => graph.tokenValue(row, tok), `${row.id}:${this.fid}`).eval(node);
      return toJson(result);
    } catch (e) {
      if (e instanceof FormulaError) return { error: e.message };
      if (e instanceof RangeError) return { error: "Circular reference" };
      if (e instanceof TypeError) return { error: `TypeError: ${e.message}`.slice(0, 200) };
      throw e;
    }
  }

  override formulaValue(value: unknown): unknown {
    if (value && typeof value === "object" && !Array.isArray(value) && "error" in value) {
      throw new FormulaError(`${this.field.name}: ${(value as { error: string }).error}`);
    }
    return value;
  }

  override text(value: unknown): string {
    if (value && typeof value === "object" && !Array.isArray(value) && "error" in value) return "#ERROR";
    if (typeof value === "number") return formatNumeric(value, this.config.decimals, this.config.prefix, this.config.suffix);
    return toText(value);
  }

  override sortKey(value: unknown): unknown {
    return numericSortKey(value, (v) => (v && typeof v === "object" && !Array.isArray(v) ? "" : toText(v).toLowerCase()));
  }

  override matches(value: unknown, op: string, operand: unknown, graph: DataGraph): boolean {
    if (value && typeof value === "object" && !Array.isArray(value)) return op === "empty";
    return super.matches(value, op, operand, graph);
  }
}
register(FormulaField);

function checkCycles(selfId: string, refs: Set<string>, boardFields: Field[]): void {
  const deps = new Map<string, Set<string>>();
  for (const f of boardFields) if (f.id !== selfId) deps.set(f.id, fieldType(f).dependencies());
  deps.set(selfId, refs);
  const stack = [...refs];
  const seen = new Set<string>();
  while (stack.length) {
    const fid = stack.pop()!;
    if (fid === selfId) throw new FieldConfigError("This formula would create a circular reference");
    if (seen.has(fid)) continue;
    seen.add(fid);
    stack.push(...(deps.get(fid) ?? []));
  }
}

export class ButtonField extends FieldType {
  static override key = "button";
  static override label = "Button";
  static override category = "action";
  static override description = "Click to trigger automations and webhooks for the row";
  static override stored = false;
  static override hasValue = false;
  static override clickable = true;
  static override operators: string[] = [];
  static override summaryOps: string[] = [];
  static override defaultConfig: Record<string, unknown> = { label: "Run", color: "teal", confirm: false };

  static override prepareConfig(config: Record<string, unknown> | null | undefined) {
    const cfg: Record<string, any> = { ...this.defaultConfig, ...(config ?? {}) };
    cfg.label = (String(cfg.label || "Run").trim() || "Run").slice(0, 40);
    return cfg;
  }

  override write(): never {
    throw new FieldValueError("Buttons have no value; use the click endpoint");
  }

  override compute(): unknown {
    return null;
  }
}
register(ButtonField);

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_OPS: Record<string, (a: string, b: string) => boolean> = {
  eq: (a, b) => a === b, neq: (a, b) => a !== b, gt: (a, b) => a > b, gte: (a, b) => a >= b, lt: (a, b) => a < b, lte: (a, b) => a <= b,
};

abstract class SystemField extends FieldType {
  static override computed = true;
  static override category = "system";
  static attr: keyof Row = "id";
  static override operators = ["eq", "neq", "gt", "gte", "lt", "lte", "empty", "not_empty"];

  override compute(row: Row): unknown {
    return row[(this.constructor as typeof SystemField).attr] ?? null;
  }

  override get rowColumn(): string | null {
    return (this.constructor as typeof SystemField).attr;
  }

  override formulaValue(value: unknown, _graph?: DataGraph): unknown {
    return typeof value === "string" ? toDate(value) : value;
  }
}

export class CreatedAtField extends SystemField {
  static override key = "created_at";
  static override label = "Created time";
  static override description = "When the row was created";
  static override attr: keyof Row = "created_at";
  static override summaryOps = ["earliest", "latest", ...SUMMARY_COUNTS, "none"];
  static override filterInput = "date";

  override text(value: unknown): string {
    return String(value ?? "").slice(0, 16).replace("T", " ");
  }

  /** Against a day, the day the time falls on where the viewer is: "after the 20th" starts on the 21st. */
  override matches(value: unknown, op: string, operand: unknown, graph: DataGraph): boolean {
    if (!(op in DAY_OPS) || !(typeof operand === "string" && DAY_RE.test(operand.trim()))) return super.matches(value, op, operand, graph);
    if (isBlank(value)) return op === "neq";
    return DAY_OPS[op](dayOf(String(value), graph.tz), operand.trim());
  }
}
register(CreatedAtField);

export class UpdatedAtField extends CreatedAtField {
  static override key = "updated_at";
  static override label = "Last modified";
  static override description = "When the row last changed";
  static override attr: keyof Row = "updated_at";

  /** Drags, trashing and links touch it without the writes services/computed.ts follows. */
  override volatile(): boolean {
    return true;
  }
}
register(UpdatedAtField);

export class CreatedByField extends SystemField {
  static override key = "created_by";
  static override label = "Created by";
  static override description = "Who created the row";
  static override attr: keyof Row = "created_by";
  static override operators = ["contains", "not_contains", "empty", "not_empty"];
  static override showsNames = true;

  override formulaValue(value: unknown, graph: DataGraph): unknown {
    return value ? graph.userName(String(value)) : null;
  }
}
register(CreatedByField);

export class UpdatedByField extends CreatedByField {
  static override key = "updated_by";
  static override label = "Modified by";
  static override description = "Who last changed the row";
  static override attr: keyof Row = "updated_by";
}
register(UpdatedByField);

export class AutoNumberField extends SystemField {
  static override key = "auto_number";
  static override label = "ID";
  static override description = "Unique auto-incrementing row number";
  static override attr: keyof Row = "number";
  static override numericSummaryOps = SUMMARY_NUMERIC;

  override formulaValue(value: unknown): unknown {
    return value === null || value === undefined ? null : Number(value);
  }

  override sortKey(value: unknown): unknown {
    return value || 0;
  }
}
register(AutoNumberField);
