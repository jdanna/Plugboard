/** api/routes/rows.py, mounted at /api/v1: row queries, single rows, bulk actions, moves and merges, subitems, history,
 *  comments and files on rows.
 *
 *  Row queries (`rowQuery`) filter, sort, search and page in SQL what SQL can answer exactly, and finish the rest in
 *  memory, as the original's did. The original's cancel-on-disconnect (499) has no counterpart: the work is one
 *  synchronous stretch. */
import { Hono } from "hono";
import { z } from "zod";
import type { Ctx } from "../../ctx";
import { ids } from "../../db/sql";
import { typeClass, typesWith } from "../../fields";
import type { Activity, Board, BoardPreset, Field, Row, StoredFile, User } from "../../models";
import { ROW_COLUMNS } from "../../models";
import { withTexts } from "../../services/activity";
import { retention } from "../../services/instance";
import { historyEdits } from "../../services/retention";
import { RowGate, requireBoard, requireRow, rowGate } from "../../services/access";
import type { Actor } from "../../services/actor";
import { BoardService } from "../../services/boards";
import { CommentService, commentUsers, serializeComment } from "../../services/comments";
import { Invalid, NotFound } from "../../services/errors";
import { boardFields } from "../../services/fields";
import { fileRef, serializeFile, storeUpload } from "../../services/files";
import { compareKeys, searchSql, sortRanks, sortTuple, valueSql } from "../../services/computed";
import {
  type Filter, type LightRow, type Sql, compileFilters, filterClauses, filterField, filterPredicate, isComplete, lightFilters, sqlAnd,
} from "../../services/filters";
import { DataGraph, isPlain, rowUrl } from "../../services/graph";
import { MAX_BOARD_ROWS } from "../../services/limits";
import { getMembership } from "../../services/memberships";
import { type Placement, mergeItems, moveItems } from "../../services/moves";
import { tokens } from "../../services/refs";
import { RowService } from "../../services/rows";
import type { HonoEnv } from "../app";
import { actorOf, noteItemsRead } from "../deps";
import { boardDetail, commentCounts, subitemCounts } from "../serializers";
import { RequestInvalid, body, query, uuidParam } from "../validate";
import { CACHE_HEADER, serveWholeBoard } from "../../boardCache/index";
import { wholeBoardRows } from "../../boardCache/lines";
import { TENANT_HEADERS } from "../../env";
import { uploadForm } from "./files";

export const router = new Hono<HonoEnv>();

// ── request bodies (api/schemas.py) ──

/** The board page holds a whole board. */
export const MAX_ROWS_PAGE = MAX_BOARD_ROWS;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const uuidStr = z.string().regex(UUID, "Input should be a valid UUID").transform((s) => s.toLowerCase());
const optUuid = uuidStr.nullable().optional();
const dicts = z.array(z.record(z.string(), z.any()));

function knownTz(v: string | null | undefined): boolean {
  if (v === null || v === undefined || v === "UTC") return true;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: v });
    return true;
  } catch {
    return false;
  }
}
/** IANA timezone (e.g. Europe/Paris) days are read in: a filter asking about a day matches times on that day there. */
export const tzField = z.string().nullable().optional().refine(knownTz, { message: "Unknown timezone" });

/** Most columns that `fields` of a row query names. */
export const MAX_ANSWER_FIELDS = 200;
export const RowQuery = z.object({
  filters: dicts.default([]),
  sort: dicts.default([]),
  q: z.string().nullable().optional(),
  group_id: optUuid,
  parent_row_id: optUuid,
  limit: z.number().int().min(0).default(MAX_ROWS_PAGE),
  offset: z.number().int().min(0).default(0),
  format: z.string().default("values"),
  tz: tzField,
  /** Only these columns in each row's `values`. The rows, their order and the other keys stay the same. A
   *  widget that counts or sums a few columns of a big board asks this way: the answer is a fraction of the whole rows. */
  fields: z.array(z.string().max(100)).max(MAX_ANSWER_FIELDS).optional(),
});
/** A row query; everything is optional (`RowQuery`'s defaults). */
export interface RowQueryIn {
  filters?: Filter[];
  sort?: Record<string, any>[];
  q?: string | null;
  group_id?: string | null;
  parent_row_id?: string | null;
  limit?: number;
  offset?: number;
  format?: string;
  tz?: string | null;
}

const values = z.record(z.string(), z.any()).default({});
const RowIn = z.object({
  values, group_id: optUuid, parent_row_id: optUuid, position: z.number().nullable().optional(), preset_id: optUuid,
});
const RowPatch = z.object({ values, group_id: optUuid, position: z.number().nullable().optional(), parent_row_id: optUuid });
const rowIds = z.array(uuidStr).min(1).max(1000);
const RowBulkIn = z.object({ row_ids: rowIds, action: z.enum(["delete", "duplicate", "update"]), values, group_id: optUuid });
const modes = z.enum(["merge", "add", "existing"]).default("merge");
const RowMoveIn = z.object({ row_ids: rowIds, board_id: uuidStr, group_id: optUuid, columns: modes, preview: z.boolean().default(false) });
const MergeIn = z.object({
  board_id: uuidStr,
  columns: modes,
  mapping: z.array(z.object({ source_field_id: uuidStr, target: z.union([z.literal("new"), z.literal("drop"), uuidStr]) })).max(200).default([]),
  filters: dicts.max(50).default([]),
  tz: tzField,
  preview: z.boolean().default(false),
});
const HiddenByIn = z.object({ filters: dicts.default([]), q: z.string().nullable().optional(), tz: tzField });
const CommentIn = z.object({ body: z.string(), parent_id: optUuid });
const CommentPatch = z.object({ body: z.string() });
const TextFilesIn = z.object({ rows: z.record(uuidStr, z.array(uuidStr)).refine((r) => Object.keys(r).length <= 1000, { message: "Too many rows" }) });

// ── the row query ──

/** Anything that narrows rows to those a reader may see (`RowGate`, or a public link's). */
export interface RowsGate {
  filter<R extends Row>(ctx: Ctx, rows: R[]): R[];
}

export { sortTuple } from "../../services/computed";

/** [column, descending] per sort entry, by id or name or an item's own time or author (`filters.ROW_META`); unknown
 *  columns are ignored. */
function sortsOf(g: DataGraph, board: Board, sort: Record<string, any>[]): [Field, boolean][] {
  const out: [Field, boolean][] = [];
  for (const s of sort) {
    const f = filterField(g, board.id, String(s.field_id || s.field || ""));
    if (f) out.push([f, s.dir === "desc"]);
  }
  return out;
}

const R_COLUMNS = ROW_COLUMNS.split(", ").map((c) => `r.${c}`).join(", ");

function filterFieldIds(g: DataGraph, board: Board, filters: Filter[], into: Set<string>): void {
  for (const x of filters) {
    const f = filterField(g, board.id, String(x.field_id || x.field || ""));
    if (f) into.add(f.id);
  }
}

/** The gate of a reader limited to some views of this very board, over light rows: the rows one of the views' filters
 *  let through. A filter on a column that no longer exists matches nothing, so a grant never widens by accident.
 *  undefined: every row; null: only JS can tell. */
function lightGate(g: DataGraph, board: Board, gate: RowGate, exprs: string[]): ((r: LightRow) => boolean) | null | undefined {
  if (!gate.viewFilters.length) return () => false;
  const views: ((r: LightRow) => boolean)[] = [];
  for (const fs of gate.viewFilters) {
    const p = lightFilters(g, board, fs, exprs, { unknownMatches: false });
    if (p === null) return null;
    if (p === undefined) return undefined; // a view without filters shows every row
    views.push(p);
  }
  return (r) => views.some((p) => p(r));
}

/** One page of matching rows (or their ids), the graph they were computed with, and the number of matches.
 *
 *  When SQL can read every value the query asks about (stored columns, system columns, and the values rows keep for
 *  computed ones: services/computed.ts), a light scan reads each candidate's id, group and those values' JSON texts in
 *  board order. Filters and the row gate ask `matches`, and sorts `sortKey`, once per distinct value; search reads the
 *  kept search text in SQL. Only the page is then loaded and computed. A query with no filter, gate or sort pages in SQL.
 *  Otherwise everything runs in JS over the board's rows, loading the columns it needs (all of them when the page holds
 *  every row, so nothing is computed twice). `useSql: false` is the all-JS reference (tests). */
export function rowQuery(ctx: Ctx, board: Board, q: RowQueryIn, gate: RowsGate | null = null,
  opts: { idsOnly?: boolean; useSql?: boolean } = {}): [Row[], string[], DataGraph, number] {
  const useSql = opts.useSql ?? true;
  const g = new DataGraph(ctx);
  if (q.tz) g.tz = q.tz;
  g.loadBoards([board.id]);
  const limit = Math.min(q.limit ?? MAX_ROWS_PAGE, MAX_ROWS_PAGE);
  const offset = q.offset ?? 0;
  const where: Sql[] = [["r.board_id = ? AND r.deleted_at IS NULL", [board.id]]];
  if (q.parent_row_id) where.push(["r.parent_row_id = ?", [q.parent_row_id]]);
  if (q.group_id) where.push(["r.group_id = ?", [q.group_id]]);
  // A gate on this very board is judged with this graph (one load); a subitems gate looks at parent rows itself.
  const own = gate instanceof RowGate && !gate.isSubitems && gate.root.id === board.id ? gate : null;
  const filters = q.filters ?? [];
  const needle = (q.q || "").toLowerCase();
  const sorts = sortsOf(g, board, q.sort ?? []);
  // Ties (all rows, without sorts) follow the board: group by group, then position. A short page (a home widget) then
  // holds the rows the grouped table shows first.
  const boardOrder = "bg.position IS NULL, bg.position, r.position, r.number";

  if (useSql && (gate === null || own !== null)) {
    g.loadSchema([board.id]);
    const exprs: string[] = [];
    const gated = own ? lightGate(g, board, own, exprs) : undefined;
    const filtered = gated === null ? null : lightFilters(g, board, filters, exprs);
    const searched = needle && filtered !== null ? searchSql(g, board.id, needle) : null;
    const sortCols = filtered === null || (needle && !searched) ? null : sorts.map(([f, desc]) => {
      const expr = valueSql(g, f);
      if (expr === null) return null;
      let i = exprs.indexOf(expr);
      if (i < 0) i = exprs.push(expr) - 1;
      return { f, desc, i };
    });
    if (gated !== null && filtered !== null && (!needle || searched) && sortCols && sortCols.every((c) => c !== null)) {
      if (searched) where.push(searched);
      const [cond, params] = sqlAnd(where);
      const from = `FROM "row" r LEFT JOIN board_group bg ON bg.id = r.group_id WHERE ${cond}`;
      const args = params as string[];
      let page: Row[] | null = null, pageIds: string[], total: number;
      if (!gated && !filtered && !sortCols.length) {
        const sql = `${from} ORDER BY ${boardOrder} LIMIT ? OFFSET ?`;
        // A later page sorts only the ids: a sort of whole rows would hold the `data` of `offset + limit` rows, and its
        // cost would grow with the offset. The page then loads by id. The first page holds only `limit` rows in the
        // sort, so it reads whole rows at once (a whole-board read stays one statement).
        if (opts.idsOnly || offset > 0) {
          pageIds = ctx.db.raw<{ id: string }>(`SELECT r.id ${sql}`, ...args, limit, offset).map((r) => r.id);
          if (!opts.idsOnly) page = rowsById(ctx, pageIds);
        } else pageIds = (page = ctx.db.all<Row>("row", `SELECT ${R_COLUMNS} ${sql}`, ...args, limit, offset)).map((r) => r.id);
        total = offset === 0 && pageIds.length < limit ? pageIds.length : Number(ctx.db.value(`SELECT count(*) ${from}`, ...args) ?? 0);
      } else {
        const cols = exprs.map((e, i) => `, ${e} AS v${i}`).join("");
        let light: LightRow[] = ctx.db.raw<Record<string, string>>(`SELECT r.id, r.group_id${cols} ${from} ORDER BY ${boardOrder}`, ...args)
          .map((r) => ({ id: r.id, group_id: r.group_id ?? null, v: exprs.map((_, i) => r[`v${i}`]) }));
        if (gated) light = light.filter(gated);
        if (filtered) light = light.filter(filtered);
        if (sortCols.length) {
          const ranks = sortCols.map((c) => sortRanks(g, c!.f, light.map((r) => r.v[c!.i])));
          const keys = new Map(light.map((r) => [r, sortCols.map((c, k) => ranks[k].get(r.v[c!.i])!)]));
          // Stable: ties keep board order.
          light.sort((a, b) => {
            const ka = keys.get(a)!, kb = keys.get(b)!;
            for (let k = 0; k < sortCols.length; k++) {
              const c = ka[k] - kb[k];
              if (c) return sortCols[k]!.desc ? -c : c;
            }
            return 0;
          });
        }
        total = light.length;
        pageIds = light.slice(offset, offset + limit).map((r) => r.id);
        if (!opts.idsOnly) page = rowsById(ctx, pageIds);
      }
      if (opts.idsOnly) return [[], pageIds, g, total];
      g.load(page!);
      return [page!, pageIds, g, total];
    }
  }

  const [cond, params] = sqlAnd(where);
  let rows = ctx.db.all<Row>("row", `SELECT ${R_COLUMNS} FROM "row" r LEFT JOIN board_group bg ON bg.id = r.group_id WHERE ${cond} ORDER BY ${boardOrder}`,
    ...(params as string[]));
  const loadedAll = Boolean(needle) || (!opts.idsOnly && offset === 0 && limit >= rows.length);
  if (loadedAll) g.load(rows);
  else {
    const fids = new Set(sorts.map(([f]) => f.id));
    filterFieldIds(g, board, filters, fids);
    if (own) for (const fs of own.viewFilters) filterFieldIds(g, board, fs, fids);
    if (fids.size) g.load(rows, fids);
  }
  if (own) {
    const preds = own.viewFilters.map((fs) => compileFilters(g, board, fs, { unknownMatches: false }));
    rows = preds.length ? rows.filter((r) => preds.some((p) => p === null || p(r))) : [];
  } else if (gate) rows = gate.filter(ctx, rows);
  if (needle) {
    const fields = g.boardFields(board.id).filter((f) => g.ftype(f).hasValue);
    rows = rows.filter((r) => fields.some((f) => g.text(r, f).toLowerCase().includes(needle)));
  }
  const pred = compileFilters(g, board, filters);
  if (pred) rows = rows.filter(pred);
  if (sorts.length) {
    // Each key once; the sort is stable, so ties keep board order.
    const keyed = rows.map((r) => [r, sorts.map(([f]) => sortTuple(g.ftype(f).sortKey(g.value(r, f), g)))] as const);
    keyed.sort((a, b) => {
      for (let i = 0; i < sorts.length; i++) {
        const c = compareKeys(a[1][i], b[1][i]);
        if (c) return sorts[i][1] ? -c : c;
      }
      return 0;
    });
    rows = keyed.map(([r]) => r);
  }
  const page = offset === 0 && limit >= rows.length ? rows : rows.slice(offset, offset + limit);
  if (opts.idsOnly) return [[], page.map((r) => r.id), g, rows.length];
  if (!loadedAll) g.load(page);
  return [page, page.map((r) => r.id), g, rows.length];
}

/** The rows of `list`, in the order of `list`. */
function rowsById(ctx: Ctx, list: string[]): Row[] {
  if (!list.length) return [];
  const byId = new Map(ctx.db.all<Row>("row", `SELECT ${ROW_COLUMNS} FROM "row" WHERE id IN (SELECT value FROM json_each(?))`, ids(list))
    .map((r) => [r.id, r]));
  return list.map((id) => byId.get(id)!);
}

/** For a formula tile (services/tiles.ts): the values of `fields` of every row that the filters, the search and the
 *  gate let through, each as the JSON text of `g.value(row, f)`, one array for each row, in board order. It reads only
 *  those columns and builds no row. Null when SQL cannot read a value that the query asks about (a volatile column, kept
 *  values that are not current, a gate of a subitems board): the caller then uses `rowQuery`, which gives the same rows.
 *  `g` is the graph the caller reads the values with: its time zone is the one of the filters. `withGroup`: each array
 *  ends with the JSON text of the row's group id. */
export function scanValues(ctx: Ctx, g: DataGraph, board: Board, q: { filters?: Filter[]; q?: string | null }, gate: RowsGate | null,
  fields: Field[], withGroup = false): string[][] | null {
  const own = gate instanceof RowGate && !gate.isSubitems && gate.root.id === board.id ? gate : null;
  if (gate !== null && own === null) return null;
  g.loadSchema([board.id]);
  const exprs: string[] = [];
  for (const f of fields) {
    const expr = valueSql(g, f);
    if (expr === null) return null;
    // Each column keeps its own place, also when two columns read the same value.
    exprs.push(expr);
  }
  const n = fields.length;
  const shared: string[] = [];
  const gated = own ? lightGate(g, board, own, shared) : undefined;
  if (gated === null) return null;
  const filtered = lightFilters(g, board, q.filters ?? [], shared);
  if (filtered === null) return null;
  const needle = (q.q || "").toLowerCase();
  const where: Sql[] = [["r.board_id = ? AND r.deleted_at IS NULL", [board.id]]];
  if (needle) {
    const searched = searchSql(g, board.id, needle);
    if (!searched) return null;
    where.push(searched);
  }
  const [cond, params] = sqlAnd(where);
  const cols = [...exprs, ...shared].map((e, i) => `, ${e} AS v${i}`).join("");
  const out: string[][] = [];
  for (const r of ctx.db.raw<Record<string, string>>(
    `SELECT r.id, r.group_id${cols} FROM "row" r LEFT JOIN board_group bg ON bg.id = r.group_id WHERE ${cond}
     ORDER BY bg.position IS NULL, bg.position, r.position, r.number`, ...(params as string[]))) {
    if (gated || filtered) {
      const light: LightRow = { id: r.id, group_id: r.group_id ?? null, v: shared.map((_, i) => r[`v${n + i}`]) };
      if ((gated && !gated(light)) || (filtered && !filtered(light))) continue;
    }
    const v = new Array<string>(n);
    for (let i = 0; i < n; i++) v[i] = r[`v${i}`];
    // `withGroup`: the row's group id as one more value (a row tally of "$group").
    if (withGroup) v.push(JSON.stringify(r.group_id ?? null));
    out.push(v);
  }
  return out;
}

export function queryRows(ctx: Ctx, board: Board, q: RowQueryIn, gate: RowsGate | null = null): [Row[], DataGraph, number] {
  const [page, , g, total] = rowQuery(ctx, board, q, gate);
  return [page, g, total];
}

/** The page's ids instead, values left unloaded (only its order is wanted: `rows/order`). */
export function queryRowIds(ctx: Ctx, board: Board, q: RowQueryIn, gate: RowsGate | null = null): [string[], number] {
  const [, pageIds, , total] = rowQuery(ctx, board, q, gate, { idsOnly: true });
  return [pageIds, total];
}

/** `page` is [total matches, limit, offset]; without it `rows` is the whole list. */
export function rowsPayload(ctx: Ctx, board: Board, rows: Row[], fmt = "values", graph: DataGraph | null = null,
  page: [number, number, number] | null = null): Record<string, unknown> {
  let g = graph;
  if (!g) {
    g = new DataGraph(ctx);
    g.load(rows);
  }
  const rowIdList = rows.map((r) => r.id);
  const counts = subitemCounts(ctx, board, rowIdList), comments = commentCounts(ctx, rowIdList, board.id);
  const [total, limit, offset] = page ?? [rows.length, rows.length, 0];
  const opts = { named: fmt === "named" || fmt === "full", values: fmt !== "named" };
  const out = rows.map((r) => {
    const d = g.rowDict(r, opts);
    d.subitem_count = counts[r.id] ?? 0;
    d.comment_count = comments[r.id] ?? 0;
    return d;
  });
  return { rows: out, total, limit, offset };
}

/** Whether the query asks for every live row of the board, as values: what the board page loads. The time zone does not
 *  matter: it changes only how filters read days. */
export function isWholeBoardQuery(q: z.infer<typeof RowQuery>): boolean {
  return !q.q && !q.filters.length && !q.sort.length && !q.group_id && !q.parent_row_id && q.offset === 0
    && q.limit >= MAX_ROWS_PAGE && q.format === "values";
}

/** The answer of a row query. A whole board for a member with full access comes from stored and kept values, without
 *  computing a value (boardCache/lines.ts). With `cache` (`POST rows/query`, which the app Worker merges), it can also
 *  come from the board's cached copy: the answer then holds only the changed rows, and `key` names the copy
 *  (boardCache/index.ts). `cache.refuse`: the Worker could not read the copy. */
function queryPayload(ctx: Ctx, board: Board, q: z.infer<typeof RowQuery>, act: Actor,
  cache?: { refuse: boolean }): { payload: Record<string, unknown>; key?: string } {
  const answer = queryAnswer(ctx, board, q, act, cache);
  // The items this object built. An answer from the cached copy holds only the changed rows: the Worker adds the rest
  // from the copy, which costs this thread nothing, so those do not count.
  noteItemsRead(ctx, (answer.payload.rows as unknown[]).length);
  return answer;
}

function queryAnswer(ctx: Ctx, board: Board, q: z.infer<typeof RowQuery>, act: Actor,
  cache?: { refuse: boolean }): { payload: Record<string, unknown>; key?: string } {
  if (q.fields) {
    const keep = new Set(q.fields);
    return { payload: onlyFields(fieldsAnswer(ctx, board, q, act, keep), keep) };
  }
  const gate = rowGate(ctx, board, act);
  if (gate === null && isWholeBoardQuery(q)) {
    if (cache) {
      const a = serveWholeBoard(ctx, board, { refuse: cache.refuse });
      if (a?.kind === "cached") return { payload: { skip: a.skip, rows: a.rows, total: a.total, limit: MAX_ROWS_PAGE, offset: 0 }, key: a.key };
      if (a && a.rows.length <= MAX_ROWS_PAGE) return { payload: { rows: a.rows, total: a.rows.length, limit: MAX_ROWS_PAGE, offset: 0 } };
    } else {
      const whole = wholeBoardRows(ctx, board);
      if (whole && whole.total <= MAX_ROWS_PAGE) return { payload: { rows: whole.rows, total: whole.total, limit: MAX_ROWS_PAGE, offset: 0 } };
    }
  }
  const [rows, g, total] = queryRows(ctx, board, q, gate);
  return { payload: rowsPayload(ctx, board, rows, q.format, g, [total, Math.min(q.limit, MAX_ROWS_PAGE), q.offset]) };
}

/** A row query with `fields`: never from the cached copy, which holds every column. A whole board for a member with
 *  full access builds only the asked columns (and the primary one, for `title`) from stored and kept values. */
function fieldsAnswer(ctx: Ctx, board: Board, q: z.infer<typeof RowQuery>, act: Actor, keep: Set<string>): Record<string, unknown> {
  const gate = rowGate(ctx, board, act);
  if (gate === null && isWholeBoardQuery(q)) {
    const whole = wholeBoardRows(ctx, board, keep);
    if (whole && whole.total <= MAX_ROWS_PAGE) return { rows: whole.rows, total: whole.total, limit: MAX_ROWS_PAGE, offset: 0 };
  }
  const [rows, g, total] = queryRows(ctx, board, q, gate);
  return rowsPayload(ctx, board, rows, q.format, g, [total, Math.min(q.limit, MAX_ROWS_PAGE), q.offset]);
}

/** The payload with only the columns of `keep` in each row's `values`. */
function onlyFields(payload: Record<string, unknown>, keep: Set<string>): Record<string, unknown> {
  const rows = (payload.rows as Record<string, unknown>[]).map((r) => (r.values && typeof r.values === "object"
    ? { ...r, values: Object.fromEntries(Object.entries(r.values as Record<string, unknown>).filter(([k]) => keep.has(k))) }
    : r));
  return { ...payload, rows };
}

const ListQuery = z.object({
  parent_row_id: uuidStr.optional(),
  group_id: uuidStr.optional(),
  q: z.string().optional(),
  filters: z.string().optional(),
  sort: z.string().optional(),
  limit: z.coerce.number().int().min(0).default(MAX_ROWS_PAGE),
  offset: z.coerce.number().int().min(0).default(0),
  format: z.string().default("values"),
});

/** `total` in the response counts every match; page through them with `limit` and `offset`.
 *
 *  A whole-board list has no fixed order: no `q`, `filters`, `sort`, `group_id` or `parent_row_id`, `offset` 0, and the
 *  default `limit` and `format`. On a big board, rows that changed since the board's cached copy come last, and the order
 *  can change from call to call. To show such a list in board order, sort it yourself: rows without a group last, then by
 *  the `position` of the row's group (`groups` of `GET /api/v1/boards/{board_id}`), then by the row's `position`, then by
 *  `number`. Any other list comes in board order, or in the order of `sort`. */
router.get("/boards/:board_id/rows", (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const p = query(c, ListQuery);
  const board = requireBoard(ctx, uuidParam(c, "board_id"), act);
  let parsed;
  try {
    parsed = RowQuery.safeParse({ ...p, filters: p.filters ? JSON.parse(p.filters) : [], sort: p.sort ? JSON.parse(p.sort) : [] });
  } catch (e) {
    throw new Invalid(`Bad filters/sort JSON: ${e instanceof Error ? e.message : e}`);
  }
  if (!parsed.success) throw new Invalid(`Bad filters/sort JSON: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  // A whole board can come from its cached copy, as for `rows/query` (the app Worker merges it).
  const refuse = c.req.header(TENANT_HEADERS.noBoardCache) !== undefined;
  const { payload, key } = queryPayload(ctx, board, parsed.data, act, { refuse });
  return key ? c.json(payload, 200, { [CACHE_HEADER]: key }) : c.json(payload);
});

/** Filter/sort/search rows (same as GET /rows but with a JSON body).
 *
 *  A whole-board list has no fixed order: no `q`, `filters`, `sort`, `group_id` or `parent_row_id`, `offset` 0, and the
 *  default `limit` and `format`. On a big board, rows that changed since the board's cached copy come last, and the order
 *  can change from call to call. To show such a list in board order, sort it yourself: rows without a group last, then by
 *  the `position` of the row's group (`groups` of `GET /api/v1/boards/{board_id}`), then by the row's `position`, then by
 *  `number`. Any other list comes in board order, or in the order of `sort`. */
router.post("/boards/:board_id/rows/query", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const boardId = uuidParam(c, "board_id");
  const q = await body(c, RowQuery);
  const refuse = c.req.header(TENANT_HEADERS.noBoardCache) !== undefined;
  const { payload, key } = queryPayload(ctx, requireBoard(ctx, boardId, act), q, act, { refuse });
  return key ? c.json(payload, 200, { [CACHE_HEADER]: key }) : c.json(payload);
});

/** The ids of the rows `rows/query` would return, in its order, without their values: a client holding the whole board
 *  shows a sort, filter or search from this, which costs the server a fraction of the rows themselves. */
router.post("/boards/:board_id/rows/order", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const boardId = uuidParam(c, "board_id");
  const q = await body(c, RowQuery);
  const board = requireBoard(ctx, boardId, act);
  const [found, total] = queryRowIds(ctx, board, q, rowGate(ctx, board, act));
  noteItemsRead(ctx, found.length);
  return c.json({ ids: found, total });
});

/** Most columns that one `rows/tally` request names (as many as a row query's `fields`). */
export const MAX_TALLY_FIELDS = MAX_ANSWER_FIELDS;
/** The row's group, as a column of `rows/tally`. */
export const GROUP_TALLY = "$group";
/** Rows that the read without SQL loads at a time (`tallyRows`). */
const TALLY_PAGE = 1000;
const RowTallyIn = z.object({
  filters: dicts.default([]),
  q: z.string().nullable().optional(),
  tz: tzField,
  fields: z.array(z.string().max(100)).min(1).max(MAX_TALLY_FIELDS),
});

/** Each distinct set of values of `fields` among the rows that the filters, the search and the gate let through, with
 *  the number of rows that hold it: `[n, value of fields[0], value of fields[1], …]`, each value as `rows/query` gives
 *  it in `values`. `$group` (GROUP_TALLY) is the row's group id; an id that is not a column of the board is null. It
 *  reads only those columns in SQL when SQL can read them (`scanValues`), else the rows in pages. A summary or a chart
 *  widget counts and adds up these instead of every row of the board. */
export function tallyRows(ctx: Ctx, board: Board, q: z.infer<typeof RowTallyIn>, gate: RowsGate | null): { total: number; tallies: unknown[][] } {
  const g = new DataGraph(ctx);
  if (q.tz) g.tz = q.tz;
  g.loadSchema([board.id]);
  const own = new Map(g.boardFields(board.id).filter((f) => g.ftype(f).hasValue).map((f) => [f.id, f]));
  const fields = [...new Set(q.fields.map((id) => own.get(id)).filter((f): f is Field => f !== undefined))];
  const withGroup = q.fields.includes(GROUP_TALLY);
  // Where each asked column is in a row's values: a column index, the group (after the columns), or none.
  const at = q.fields.map((id) => (id === GROUP_TALLY ? fields.length : own.has(id) ? fields.indexOf(own.get(id)!) : -1));
  const counts = new Map<string, number>();
  let total = 0;
  const add = (texts: (string | null)[]) => {
    total++;
    const key = `[${at.map((i) => (i < 0 ? "null" : texts[i] ?? "null")).join(",")}]`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  };
  const texts = scanValues(ctx, g, board, q, gate, fields, withGroup);
  if (texts) {
    for (const t of texts) add(t);
  } else {
    const [, rowIds] = rowQuery(ctx, board, q, gate, { idsOnly: true });
    for (let i = 0; i < rowIds.length; i += TALLY_PAGE) {
      // A graph for each page: a graph keeps every row it loads.
      const pg = new DataGraph(ctx);
      pg.tz = g.tz;
      pg.loadSchema([board.id]);
      const page = rowIds.slice(i, i + TALLY_PAGE);
      pg.fetchRows(page);
      const rows = page.map((id) => pg.rows.get(id)).filter((r): r is Row => r !== undefined);
      pg.load(rows, fields.map((f) => f.id));
      const plain = fields.map((f) => isPlain(pg.ftype(f)));
      for (const r of rows) {
        const t = fields.map((f, k) => JSON.stringify((plain[k] ? r.data?.[f.id] : pg.value(r, f)) ?? null));
        if (withGroup) t.push(JSON.stringify(r.group_id ?? null));
        add(t);
      }
    }
  }
  return { total, tallies: [...counts].map(([key, n]) => [n, ...(JSON.parse(key) as unknown[])]) };
}

router.post("/boards/:board_id/rows/tally", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const boardId = uuidParam(c, "board_id");
  const b = await body(c, RowTallyIn);
  const board = requireBoard(ctx, boardId, act);
  const answer = tallyRows(ctx, board, b, rowGate(ctx, board, act));
  // Every row counted, as `formulas/evaluate` counts the rows it scans: the work is the rows, not the answer.
  noteItemsRead(ctx, answer.total);
  return c.json(answer);
});

/** Most rows one `rows/batch` request reads. */
export const MAX_BATCH_ROWS = 100;
const RowBatchIn = z.object({ ids: z.array(uuidStr).min(1).max(MAX_BATCH_ROWS), format: z.string().default("values") });

/** Several rows of the board, each as `GET /rows/{row_id}` gives it (rows in the trash too, with `deleted`). The live
 *  feed of the web app reads the rows of one batch of changes with one request. Ids of rows that the reader cannot see,
 *  that do not exist or that are on another board are left out. The rows come in the order of `ids`. */
router.post("/boards/:board_id/rows/batch", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const boardId = uuidParam(c, "board_id");
  const b = await body(c, RowBatchIn);
  const board = requireBoard(ctx, boardId, act);
  let rows = ctx.db.all<Row>("row", `SELECT ${ROW_COLUMNS} FROM "row" WHERE board_id = ? AND id IN (SELECT value FROM json_each(?))`, board.id, ids(b.ids));
  const gate = rowGate(ctx, board, act);
  if (gate) {
    const ok = gate.allows(ctx, rows, { includeDeleted: true });
    rows = rows.filter((r) => ok.has(r.id));
  }
  const byId = new Map(rows.map((r) => [r.id, r]));
  const ordered = [...new Set(b.ids)].map((id) => byId.get(id)).filter((r): r is Row => r !== undefined);
  noteItemsRead(ctx, ordered.length);
  return c.json({ rows: rowsOut(ctx, board, ordered, b.format) });
});

/** `rowOut` for several rows of one board, with one graph. */
function rowsOut(ctx: Ctx, board: Board, rows: Row[], fmt: string): Record<string, unknown>[] {
  if (!rows.length) return [];
  const g = new DataGraph(ctx);
  g.load(rows);
  const rowIds = rows.map((r) => r.id);
  const counts = subitemCounts(ctx, board, rowIds), comments = commentCounts(ctx, rowIds);
  return rows.map((row) => ({
    ...g.rowDict(row, { named: fmt === "named" || fmt === "full", values: fmt !== "named" }),
    subitem_count: counts[row.id] ?? 0, comment_count: comments[row.id] ?? 0,
    url: rowUrl(ctx, row), deleted: row.deleted_at !== null,
  }));
}

function rowOut(ctx: Ctx, row: Row, fmt = "full"): Record<string, unknown> {
  const g = new DataGraph(ctx);
  g.load([row]);
  const board = g.boards.get(row.board_id)!;
  const counts = subitemCounts(ctx, board, [row.id]), comments = commentCounts(ctx, [row.id]);
  return {
    ...g.rowDict(row, { named: fmt === "named" || fmt === "full", values: fmt !== "named" }),
    subitem_count: counts[row.id] ?? 0, comment_count: comments[row.id] ?? 0,
    url: rowUrl(ctx, row), deleted: row.deleted_at !== null,
  };
}

/** A new row, from `b.preset_id` when given: a preset of this board, named by the primary value sent, else the preset's name. */
function createRow(ctx: Ctx, act: Actor, board: Board, b: z.infer<typeof RowIn>, parentRowId: string | null): Row {
  const rows = new RowService(ctx, act);
  if (!b.preset_id) return rows.create(board, b.values, { groupId: b.group_id, parentRowId, position: b.position });
  const preset = ctx.db.get<BoardPreset>("board_preset", b.preset_id);
  if (!preset || preset.board_id !== board.id) throw new NotFound("Preset not found");
  const graph = new DataGraph(ctx);
  graph.loadBoards([board.id]);
  const prim = graph.primaryField(board.id);
  const vals = { ...b.values };
  let title: unknown = null;
  const key = Object.keys(vals).find((k) => prim !== null && graph.tokenField(board.id, k)?.id === prim.id);
  if (key !== undefined) {
    title = vals[key] ?? null;
    delete vals[key];
  }
  if (typeof title === "string") title = title.trim();
  return rows.createFromPreset(board, preset, (title as string) || preset.name, { values: vals, groupId: b.group_id, parentRowId, position: b.position });
}

router.post("/boards/:board_id/rows", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const boardId = uuidParam(c, "board_id");
  const b = await body(c, RowIn);
  return c.json(ctx.db.tx(() => {
    const board = requireBoard(ctx, boardId, act, { write: true });
    return rowOut(ctx, createRow(ctx, act, board, b, b.parent_row_id ?? null));
  }), 201);
});

router.get("/rows/:row_id", (c) => {
  const ctx = c.get("ctx");
  const [row] = requireRow(ctx, uuidParam(c, "row_id"), actorOf(c), { includeDeleted: true });
  return c.json(rowOut(ctx, row, c.req.query("format") ?? "full"));
});

/** Why a page showing the board with these filters and search leaves the row out (an item just made there), judged as
 *  the row query judges it. 404 when the caller can't see the row at all (a view-limited grant). */
router.post("/rows/:row_id/hidden-by", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const rowId = uuidParam(c, "row_id");
  const b = await body(c, HiddenByIn);
  const [row, board] = requireRow(ctx, rowId, act);
  const g = new DataGraph(ctx);
  if (b.tz) g.tz = b.tz;
  g.load([row]);
  const needle = (b.q || "").toLowerCase();
  const search = Boolean(needle) && !g.boardFields(board.id).some((f) => g.ftype(f).hasValue && g.text(row, f).toLowerCase().includes(needle));
  const clauses: number[][] = [];
  let n = 0;
  for (const clause of filterClauses(b.filters)) {
    const failing: number[] = [];
    clause.forEach((flt, i) => {
      if (isComplete(flt) && !filterPredicate(g, board, flt)(row)) failing.push(n + i);
    });
    if (clause.some(isComplete)) clauses.push(failing);
    n += clause.length;
  }
  const filtered = clauses.length > 0 && clauses.every((x) => x.length > 0);
  return c.json({ hidden: search || filtered, search, clauses: filtered ? clauses : [] });
});

router.patch("/rows/:row_id", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const rowId = uuidParam(c, "row_id");
  const b = await body(c, RowPatch);
  return c.json(ctx.db.tx(() => {
    const [row] = requireRow(ctx, rowId, act, { write: true });
    new RowService(ctx, act).update(row, b.values, { groupId: b.group_id, position: b.position, parentRowId: b.parent_row_id });
    return rowOut(ctx, row);
  }));
});

router.delete("/rows/:row_id", (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const rowId = uuidParam(c, "row_id");
  ctx.db.tx(() => {
    const [row] = requireRow(ctx, rowId, act, { write: true });
    new RowService(ctx, act).delete(row);
  });
  return c.json({ ok: true });
});

router.post("/rows/:row_id/restore", (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const rowId = uuidParam(c, "row_id");
  return c.json(ctx.db.tx(() => {
    const [row] = requireRow(ctx, rowId, act, { write: true, includeDeleted: true });
    new RowService(ctx, act).restore(row);
    return rowOut(ctx, row);
  }));
});

/** The live rows among these (in that order) the caller may change, and their boards; the others are skipped. */
function writableRows(ctx: Ctx, wanted: string[], act: Actor): [Row[], Map<string, Board>] {
  const list = [...new Set(wanted)];
  const found = new Map(ctx.db.all<Row>("row",
    `SELECT ${ROW_COLUMNS} FROM "row" WHERE id IN (SELECT value FROM json_each(?)) AND deleted_at IS NULL`, ids(list)).map((r) => [r.id, r]));
  const boards = new Map<string, Board>();
  const allowed = new Set<string>();
  for (const bid of new Set([...found.values()].map((r) => r.board_id))) {
    let board: Board;
    try {
      board = requireBoard(ctx, bid, act, { write: true });
    } catch (e) {
      if (e instanceof NotFound) continue;
      throw e;
    }
    boards.set(bid, board);
    const mine = [...found.values()].filter((r) => r.board_id === bid);
    const gate = rowGate(ctx, board, act);
    for (const id of gate ? gate.allows(ctx, mine) : mine.map((r) => r.id)) allowed.add(id);
  }
  return [list.filter((i) => allowed.has(i)).map((i) => found.get(i)!), boards];
}

/** Apply one action to many rows in a single transaction. Rows already gone (e.g. subitems of a deleted parent in the
 *  same request) or not visible are skipped. Live clients get one `rows.bulk` event per board; automations and webhooks
 *  still get every row's event. */
router.post("/rows/bulk", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const b = await body(c, RowBulkIn);
  const affected = ctx.db.tx(() => {
    const [rows, boards] = writableRows(ctx, b.row_ids, act);
    const rs = new RowService(ctx, act, { quiet: true });
    let out: string[];
    if (b.action === "delete") {
      const trashed = new Set<string>();
      // Top-level boards first: subitems then go with their parent (and come back when it's restored).
      for (const board of [...boards.values()].sort((x, y) => Number(x.kind !== "board") - Number(y.kind !== "board"))) {
        // Read again: a parent trashed above took its subitems with it.
        const mine = rows.filter((r) => r.board_id === board.id);
        const live = new Set(ctx.db.raw<{ id: string }>(
          `SELECT id FROM "row" WHERE id IN (SELECT value FROM json_each(?)) AND deleted_at IS NULL`, ids(mine.map((r) => r.id))).map((r) => r.id));
        for (const r of rs.deleteMany(board, mine.filter((r) => live.has(r.id)))) trashed.add(r.id);
      }
      out = rows.filter((r) => trashed.has(r.id)).map((r) => r.id);
    } else if (b.action === "duplicate") {
      rs.ensureRoomForCopies(rows); // all or nothing
      out = rows.map((r) => rs.duplicate(r).id);
    } else {
      rs.updateMany(rows, b.values, { groupId: b.group_id });
      out = rows.map((r) => r.id);
    }
    rs.announceBulk();
    return out;
  });
  return c.json({ ok: true, count: affected.length, row_ids: affected });
});

/** Move items to another board, keeping their history, comments and subitems; their values go to columns as `columns`
 *  says (new ones are copies of theirs). Links they had end. Items not visible or not editable are skipped; live clients
 *  get one `rows.bulk` per board, webhooks a `row.moved` on each board for every item. */
router.post("/rows/move", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const b = await body(c, RowMoveIn);
  return c.json(ctx.db.tx(() => {
    const target = requireBoard(ctx, b.board_id, act, { write: true });
    const [rows] = writableRows(ctx, b.row_ids, act);
    return moveItems(ctx, act, rows, target, b.columns, { groupId: b.group_id, preview: b.preview });
  }));
});

/** Copy this board's items (those its filters select) into another board, with their subitems: new items on the
 *  destination, their values placed as `columns` says (new columns are copies of theirs), groups matched by name and
 *  created where missing. The source board stays as it is. Live clients get one `rows.bulk` per destination board. */
router.post("/boards/:board_id/merge", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const boardId = uuidParam(c, "board_id");
  const b = await body(c, MergeIn);
  return c.json(ctx.db.tx(() => {
    const source = requireBoard(ctx, boardId, act, { write: true });
    const target = requireBoard(ctx, b.board_id, act, { write: true });
    const mapping = new Map<string, Placement>(b.mapping.map((m) => [m.source_field_id, m.target]));
    if (mapping.size !== b.mapping.length) throw new Invalid("A column is mapped twice");
    const [rows] = queryRows(ctx, source, { filters: b.filters, tz: b.tz }, rowGate(ctx, source, act));
    return mergeItems(ctx, act, source, rows, target, b.columns, { mapping, preview: b.preview });
  }));
});

router.post("/rows/:row_id/duplicate", (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const rowId = uuidParam(c, "row_id");
  return c.json(ctx.db.tx(() => {
    const [row] = requireRow(ctx, rowId, act, { write: true });
    return rowOut(ctx, new RowService(ctx, act).duplicate(row));
  }), 201);
});

router.post("/rows/:row_id/buttons/:field_id", (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const rowId = uuidParam(c, "row_id"), fieldId = uuidParam(c, "field_id");
  ctx.db.tx(() => {
    const [row] = requireRow(ctx, rowId, act, { write: true });
    const f = ctx.db.get<Field>("field", fieldId);
    if (!f) throw new NotFound("Button not found");
    new RowService(ctx, act).clickButton(row, f);
  });
  return c.json({ ok: true });
});

// ── subitems ──
router.get("/rows/:row_id/subitems", (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const [row, board] = requireRow(ctx, uuidParam(c, "row_id"), act);
  const sub = new BoardService(ctx, act).subitemsBoard(board);
  if (!sub) return c.json({ board: null, rows: [], total: 0 });
  const rows = ctx.db.all<Row>("row",
    `SELECT ${ROW_COLUMNS} FROM "row" WHERE board_id = ? AND parent_row_id = ? AND deleted_at IS NULL ORDER BY position, number`, sub.id, row.id);
  // The parent row passed requireRow, so its subitems are visible; no row gate needed here.
  const viewer = getMembership(ctx, sub.workspace_id, act.user_id);
  noteItemsRead(ctx, rows.length);
  return c.json({ board: boardDetail(ctx, sub, null, viewer, act), ...rowsPayload(ctx, sub, rows, c.req.query("format") ?? "values") });
});

router.post("/rows/:row_id/subitems", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const rowId = uuidParam(c, "row_id");
  const b = await body(c, RowIn);
  return c.json(ctx.db.tx(() => {
    const [row, board] = requireRow(ctx, rowId, act, { write: true });
    const sub = new BoardService(ctx, act).subitemsBoard(board, true)!;
    return rowOut(ctx, createRow(ctx, act, sub, b, row.id));
  }), 201);
});

// ── history & comments ──
/** How many edits the item's history keeps: the owners' setting, or fewer while the database is near full
 *  (`historyEdits`). The History tab says it, so nobody expects more. */
router.get("/rows/:row_id/history-limit", (c) => {
  const ctx = c.get("ctx");
  requireRow(ctx, uuidParam(c, "row_id"), actorOf(c), { includeDeleted: true });
  const edits = historyEdits(ctx);
  const setting = retention(ctx).row_activity?.count ?? null;
  return c.json({ edits, reduced: edits !== setting });
});

router.get("/rows/:row_id/activity", (c) => {
  const ctx = c.get("ctx");
  const { limit } = query(c, z.object({ limit: z.coerce.number().int().default(200) }));
  const [row] = requireRow(ctx, uuidParam(c, "row_id"), actorOf(c), { includeDeleted: true });
  const items = ctx.db.all<Activity>("row_activity",
    "SELECT * FROM row_activity WHERE row_id = ? ORDER BY created_at DESC, id DESC LIMIT ?", row.id, Math.max(0, Math.min(limit, 1000))).map(withTexts);
  const actorIds = new Set(items.map((a) => a.actor_id).filter((x): x is string => Boolean(x)));
  const users = new Map((actorIds.size ? ctx.db.raw<Pick<User, "id" | "name" | "image">>(
    'SELECT id, name, image FROM "user" WHERE id IN (SELECT value FROM json_each(?))', ids(actorIds)) : []).map((u) => [u.id, u]));
  return c.json(items.map((a) => {
    const u = a.actor_id ? users.get(a.actor_id) : undefined;
    const { previous_data: _previous, ...meta } = a.meta ?? {};
    return {
      id: a.id, action: a.action, field_id: a.field_id || null, field_name: a.field_name,
      old_text: a.old_text, new_text: a.new_text, old_value: a.old_value, new_value: a.new_value,
      meta,
      actor: { type: a.actor_type, id: a.actor_id, label: a.actor_label, name: u ? u.name : a.actor_label, image: u ? u.image : null },
      created_at: a.created_at,
    };
  }));
});

router.get("/rows/:row_id/comments", (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const [row] = requireRow(ctx, uuidParam(c, "row_id"), act);
  const comments = new CommentService(ctx, act).list(row);
  const users = commentUsers(ctx, comments);
  return c.json(comments.map((x) => serializeComment(x, users)));
});

router.post("/rows/:row_id/comments", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const rowId = uuidParam(c, "row_id");
  const b = await body(c, CommentIn);
  const made = ctx.db.tx(() => {
    const [row] = requireRow(ctx, rowId, act, { write: true });
    return new CommentService(ctx, act).create(row, b.body, b.parent_id ?? null);
  });
  return c.json(serializeComment(made, commentUsers(ctx, [made])), 201);
});

router.patch("/comments/:comment_id", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const commentId = uuidParam(c, "comment_id");
  const b = await body(c, CommentPatch);
  const edited = ctx.db.tx(() => new CommentService(ctx, act).edit(commentId, b.body));
  return c.json(serializeComment(edited, commentUsers(ctx, [edited])));
});

router.delete("/comments/:comment_id", (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const commentId = uuidParam(c, "comment_id");
  ctx.db.tx(() => new CommentService(ctx, act).delete(commentId));
  return c.json({ ok: true });
});

// ── files on rows ──
/** What the files in rows' long text are (its Markdown holds only their ids): for views that list a board's files. */
router.post("/boards/:board_id/text-files", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const boardId = uuidParam(c, "board_id");
  const b = await body(c, TextFilesIn);
  const board = requireBoard(ctx, boardId, act);
  let rows = ctx.db.all<Row>("row",
    `SELECT ${ROW_COLUMNS} FROM "row" WHERE board_id = ? AND id IN (SELECT value FROM json_each(?)) AND deleted_at IS NULL`, board.id, ids(Object.keys(b.rows)));
  const gate = rowGate(ctx, board, act);
  if (gate) rows = gate.filter(ctx, rows);
  const markdown = new Set(typesWith("markdown"));
  const texts = boardFields(ctx, board.id).filter((f) => markdown.has(f.type)).map((f) => f.id);
  const held = new Set<string>();
  for (const r of rows) {
    const there = new Set<string>();
    for (const fid of texts) {
      const v = (r.data ?? {})[fid];
      if (typeof v === "string") for (const i of tokens(v).file) there.add(i);
    }
    for (const i of b.rows[r.id] ?? []) if (there.has(i)) held.add(i);
  }
  const files = held.size
    ? ctx.db.all<StoredFile>("stored_file", "SELECT * FROM stored_file WHERE id IN (SELECT value FROM json_each(?)) AND workspace_id = ?", ids(held), board.workspace_id)
    : [];
  return c.json({ files: Object.fromEntries(files.map((f) => [f.id, fileRef(f)])) });
});

/** Upload a file and append it to a Files column in one step. */
router.post("/rows/:row_id/fields/:field_id/files", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const rowId = uuidParam(c, "row_id"), fieldId = uuidParam(c, "field_id");
  // Refused before the body is read and the file stored.
  const [, board] = requireRow(ctx, rowId, act, { write: true });
  const f = ctx.db.get<Field>("field", fieldId);
  if (!f || f.board_id !== board.id || !typeClass(f.type)?.acceptsUploads) throw new Invalid("Not a Files column on this row's board");
  // `uploadForm` refuses a body without Content-Length (411) and one over the upload limit before it reads the body.
  const { file } = await uploadForm(c);
  // The size limit and a connected service that can't take the file are refused in `storeUpload`.
  const stored = await storeUpload(ctx, act, board.workspace_id, file, { field: f });
  ctx.db.tx(() => {
    const [row] = requireRow(ctx, rowId, act, { write: true }); // it may have changed meanwhile
    const current = ((row.data ?? {})[f.id] as { id: string }[] | null | undefined) ?? [];
    new RowService(ctx, act).update(row, { [f.id]: [...current.map((x) => x.id), stored.id] });
  });
  return c.json(serializeFile(stored), 201);
});
