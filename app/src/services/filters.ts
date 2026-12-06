/** View filter evaluation, shared by row queries and view-based access grants (services/filters.py).
 *
 *  A filter list is flat; each filter after the first joins the previous one with `join` ("and" by default). AND binds
 *  tighter, so `A and B or C` is `(A and B) or C`. Filters evaluate as predicates over loaded rows (`compileFilters`) or
 *  over light rows (`lightFilters`): the JSON text of each value, read by SQL, and `matches` asked once per distinct
 *  value. The two agree by construction. */
import { holdsDates } from "../fields/base";
import { todayIn } from "../fields/basic";
import type { Board, Field, Row } from "../models";
import { valueSql } from "./computed";
import { Invalid } from "./errors";
import type { DataGraph } from "./graph";
import { isUuid } from "./refs";

export const NO_VALUE_OPS = ["empty", "not_empty"];
export const GROUP_TOKEN = "$group";

/** Every item's own times and authors, filterable on any board whether or not a column shows them. */
export const ROW_META: Record<string, [string, string]> = {
  $created_at: ["created_at", "Date created"],
  $updated_at: ["updated_at", "Date modified"],
  $created_by: ["created_by", "Created by"],
  $updated_by: ["updated_by", "Modified by"],
};

export type Filter = Record<string, any>;
export type Predicate = (r: Row) => boolean;

/** Filter/condition semantics for the pseudo-column `$group`. */
export function groupMatches(row: Row, op: string, value: unknown): boolean {
  const gid = row.group_id ?? null;
  if (op === "empty") return gid === null;
  if (op === "not_empty") return gid !== null;
  const wanted = new Set((Array.isArray(value) ? value : [value]).filter(Boolean).map(String));
  const hit = gid !== null && wanted.has(gid);
  return op === "neq" || op === "not_contains" ? !hit : hit;
}

/** A day counted from today, where the reader is ("today", "today-7", "today+3"). */
const RELATIVE_DAY = /^today(?:\s*([+-])\s*([0-9]{1,4}))?$/i;

/** The days from today a relative operand names, or null when it isn't one. */
export function relativeOffset(operand: unknown): number | null {
  const m = typeof operand === "string" ? RELATIVE_DAY.exec(operand.trim()) : null;
  if (!m) return null;
  return Number(m[2] ?? 0) * (m[1] === "-" ? -1 : 1);
}

/** A filter's operand as the column's type reads it: a relative day on a date column becomes the day it is in `tz`. */
export function dayOperand(field: Field, op: string, operand: unknown, tz: string): unknown {
  const offset = !NO_VALUE_OPS.includes(op) && holdsDates(field) ? relativeOffset(operand) : null;
  if (offset === null) return operand;
  return todayIn(tz, offset);
}

/** A ROW_META token as an unsaved column of that type on the board (stable id per board), or null. */
export function metaField(boardId: string, token: string): Field | null {
  const spec = ROW_META[token];
  if (!spec) return null;
  return {
    id: `meta:${boardId}:${token}`, board_id: boardId, type: spec[0], name: spec[1], config: {}, is_primary: false,
    description: null, position: 0, width: 0, fit_width: false, header: "", icon: null, created_at: "", updated_at: "",
  };
}

/** The column a filter or condition names: by id or name, or a ROW_META token. */
export function filterField(g: DataGraph, boardId: string, token: string): Field | null {
  return metaField(boardId, token) ?? g.tokenField(boardId, token);
}

/** What a filter on a column that isn't there evaluates to. A column id is one deleted since: it matches nothing. An
 *  unknown name is a mistake (422), unless `unknownMatches` says otherwise. */
function missing(token: string, unknownMatches: boolean | null | undefined): boolean {
  if (unknownMatches !== null && unknownMatches !== undefined) return unknownMatches;
  if (!isUuid(token)) throw new Invalid(`Unknown filter column ${token}`);
  return false;
}

/** Split a flat filter list into OR-ed clauses of AND-ed filters. */
export function filterClauses(filters: Filter[]): Filter[][] {
  const clauses: Filter[][] = [[]];
  filters.forEach((flt, i) => {
    if (i && String(flt.join || "and").toLowerCase() === "or") clauses.push([]);
    clauses[clauses.length - 1].push(flt);
  });
  return clauses;
}

/** Filters still being filled in (no value yet) don't apply — same rule as the web client. */
export function isComplete(flt: Filter): boolean {
  const v = flt.value;
  return NO_VALUE_OPS.includes(flt.op) || !(v === null || v === undefined || v === "" || (Array.isArray(v) && !v.length));
}

/** Clauses with half-built filters dropped; empty clauses vanish (an empty result means 'no filter'). */
export function activeClauses(filters: Filter[] | null | undefined): Filter[][] {
  return filterClauses(filters ?? []).map((c) => c.filter(isComplete)).filter((c) => c.length);
}

/** One filter as a row predicate. A filter on a missing column raises, unless `unknownMatches` says what it should
 *  evaluate to instead. */
export function filterPredicate(g: DataGraph, board: Board, flt: Filter, opts: { unknownMatches?: boolean | null } = {}): Predicate {
  const op: string = flt.op ?? "eq";
  let value = flt.value;
  const token = String(flt.field_id || flt.field || "");
  if (token === GROUP_TOKEN) return (r) => groupMatches(r, op, value);
  const f = filterField(g, board.id, token);
  if (!f) {
    const m = missing(token, opts.unknownMatches);
    return () => m;
  }
  const t = g.ftype(f);
  value = dayOperand(f, op, value, g.tz);
  return (r) => t.matches(g.value(r, f), op, value, g);
}

/** A predicate for a whole filter list, or null when it filters nothing. Half-built filters are ignored. */
export function compileFilters(g: DataGraph, board: Board, filters: Filter[] | null | undefined, opts: { unknownMatches?: boolean | null } = {}): Predicate | null {
  const clauses = activeClauses(filters);
  if (!clauses.length) return null;
  const compiled = clauses.map((c) => c.map((f) => filterPredicate(g, board, f, opts)));
  return (r) => compiled.some((clause) => clause.every((p) => p(r)));
}

// ── light rows (row queries) ──

/** A row as a row query's light scan reads it: its group and the JSON text of each value the query needs. */
export interface LightRow {
  id: string;
  group_id: string | null;
  v: string[];
}

/** `compileFilters` over light rows: undefined when no filter applies, null when a filter names a column SQL can't read
 *  (a volatile column, kept values not current). Each filter asks `matches` once per distinct value, so this agrees with
 *  the predicate by construction. The values to read go into `exprs` (SQL over `"row" r`), each once, as `LightRow.v`. */
export function lightFilters(g: DataGraph, board: Board, filters: Filter[] | null | undefined, exprs: string[],
  opts: { unknownMatches?: boolean | null } = {}): ((r: LightRow) => boolean) | null | undefined {
  const clauses = activeClauses(filters);
  if (!clauses.length) return undefined;
  const compiled: ((r: LightRow) => boolean)[][] = [];
  for (const clause of clauses) {
    const parts: ((r: LightRow) => boolean)[] = [];
    for (const flt of clause) {
      const p = lightFilter(g, board, flt, exprs, opts);
      if (p === null) return null;
      parts.push(p);
    }
    compiled.push(parts);
  }
  return (r) => compiled.some((clause) => clause.every((p) => p(r)));
}

function lightFilter(g: DataGraph, board: Board, flt: Filter, exprs: string[], opts: { unknownMatches?: boolean | null }): ((r: LightRow) => boolean) | null {
  const op: string = flt.op ?? "eq";
  const token = String(flt.field_id || flt.field || "");
  if (token === GROUP_TOKEN) return (r) => groupMatches({ group_id: r.group_id } as Row, op, flt.value);
  const f = filterField(g, board.id, token);
  if (!f) {
    const m = missing(token, opts.unknownMatches);
    return () => m;
  }
  const expr = valueSql(g, f);
  if (expr === null) return null;
  let i = exprs.indexOf(expr);
  if (i < 0) i = exprs.push(expr) - 1;
  const t = g.ftype(f);
  const operand = dayOperand(f, op, flt.value, g.tz);
  const known = new Map<string, boolean>();
  return (r) => {
    const text = r.v[i];
    let hit = known.get(text);
    if (hit === undefined) {
      hit = t.matches(JSON.parse(text), op, operand, g);
      known.set(text, hit);
    }
    return hit;
  };
}

/** SQL text and its bound parameters. */
export type Sql = [string, unknown[]];

export function sqlAnd(parts: Sql[]): Sql {
  return parts.length === 1 ? parts[0] : [parts.map((p) => `(${p[0]})`).join(" AND "), parts.flatMap((p) => p[1])];
}
