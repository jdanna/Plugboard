/** services/computed.py: values rows keep for SQL, so row queries can filter, sort and search a board without computing
 *  all of it.
 *
 *  - `row.computed`: the values of the board's computed columns (formulas, references, subitem math, connections, select
 *    columns: every column whose value is not what the row stores), by column id. They count only when `computed_cv` is
 *    the board's `computed_version`. Any other value is unknown, and a board with unknown live rows is queried in JS
 *    (`ready`).
 *  - `row.search_text`: every column's text, lower case, joined by SEP. NULL on a board with a volatile column.
 *
 *  What keeps SQL and JS in agreement:
 *  - Triggers (migration 4) note every write: rows whose data, links, group, parent or trash state change go into
 *    `row_dirty`; boards whose columns change go into `board_dirty`. Nothing that writes has to remember to say so.
 *  - `settle` runs after each request and job, and before a query that reads kept values. It recomputes the dirty rows,
 *    then the rows linked to them or parent to them, level by level while values keep changing (`propagate`). It gives
 *    each changed board, and every board that reads from it, a new version (`invalidateBoards`).
 *  - The `kept_values` pass recomputes rows of an old version in the background (`backfill`): after a column change,
 *    a user's rename (accounts.ts, routes/workspaces.ts) or this migration.
 *  - Volatile columns (the clock, a board's name, last-modified times, integration records) aren't kept: queries leave
 *    filters and sorts on them, and search on their board, to JS.
 *
 *  Differences from the original: no locks, so no `skipped` rows and no `refresh_rows` job; triggers replace
 *  RowService's seeds; a row query reads values' JSON texts in SQL and asks `matches` and `sortKey` about each distinct
 *  one (as the original's `materialized_filter` did), for kept and stored columns alike, so no type needs SQL of its own. */
import type { Ctx } from "../ctx";
import { ids } from "../db/sql";
import { SUB_TOKEN, fieldType, typesWith } from "../fields/base";
import { parse, referencedTokens } from "../formula/parser";
import { numericSortKey } from "../formula/values";
import { registerPass } from "../jobs";
import type { Field, Row } from "../models";
import { ROW_COLUMNS } from "../models";
import { DataGraph, MAX_DEPTH, isPlain } from "./graph";

/** Joins columns' texts in `search_text`: a search for text holding it can't be answered from the column. */
export const SEP = "\x1f";
/** Rows recomputed per statement batch. */
const BATCH = 1000;
/** Dirty rows a request recomputes before it answers; more wait for the `kept_values` pass (queries use JS meanwhile). */
const SETTLE_MAX = 5000;
/** Rows that show the dirty rows (linked rows, parent rows) which one `settle` recomputes, over all levels. When a level
 *  has more, `propagate` leaves its rows in `row_dirty` and the `kept_values` pass recomputes them. The
 *  number is the same as SETTLE_MAX: one settle then recomputes at most 10,000 rows, which is one full board. */
const PROPAGATE_MAX = 5000;
/** A level of more than PROPAGATE_MAX rows waits in `row_dirty` for the `kept_values` pass. Only a level of more than this
 *  gives its boards a new version (`invalidateBoards`): two full boards. */
const QUEUE_MAX = 20_000;
/** `ctx.info` key: the columns that `RowService.update` wrote in this request, for each row (`noteWritten`). */
const WRITTEN = "kept:written";
/** System column types whose value changes at every write of a row. */
const EVERY_WRITE = ["updated_at", "updated_by"];
/** Rows the `kept_values` pass recomputes per alarm. The limit is a count and not a time: on a deployed Worker
 *  `Date.now()` does not move during synchronous work, so a loop with only SQL never sees a time budget pass. 2,000 rows
 *  (two batches) keep one pass well below the CPU limit of an invocation (30 s), also on a board with many formulas.
 *  The pass is due again after MIN_GAP_MS (src/jobs.ts) while rows are left, so a full board (10,000 rows) takes five
 *  alarms. */
export const BACKFILL_ROWS = 2000;
/** `_meta` key: kept values may be out of date somewhere, so the `kept_values` pass has work. */
const PENDING = "kept_values_pending";
/** `_meta` key: while set, the triggers note nothing (a move's load: src/move/move.ts). */
export const KEPT_QUIET = "kept_values_quiet";
const FIELD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ROW_COLUMN = /^[a-z_]+$/;

/** The `computed_cv` of a row whose values could not be computed under the board's `version`. It is never a board's
 *  version (versions are 0 or more), so the row stays unknown and queries on its board use JS. The `kept_values` pass
 *  skips the row until the board gets a new version or a write makes the row dirty again. */
const failedCv = (version: number): number => -(version + 1);

// ── sort keys ──

/** A type's `sortKey` as the [kind, number, text] tuple row queries sort by. */
export function sortTuple(key: unknown): unknown[] {
  return Array.isArray(key) ? key : numericSortKey(key, (v) => String(v));
}

export function compareKeys(a: unknown[], b: unknown[]): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a[i], y = b[i];
    if (x === y) continue;
    if (typeof x === "number" && typeof y === "number") {
      if (x !== y) return x < y ? -1 : 1;
      continue;
    }
    if (Array.isArray(x) && Array.isArray(y)) {
      const c = compareKeys(x, y);
      if (c) return c;
      continue;
    }
    const s = String(x ?? ""), t = String(y ?? "");
    if (s !== t) return s < t ? -1 : 1;
  }
  return a.length - b.length;
}

// ── keeping rows current ──

interface Plan {
  /** Columns whose values rows keep. */
  kept: Field[];
  /** Columns search looks at (routes/rows.ts). */
  searched: Field[];
  /** Whether rows keep search text (no volatile column). */
  searchable: boolean;
}

/** Whether rows keep the column's value: it has one, it isn't what the row stores, and it can't change unseen. */
function keeps(g: DataGraph, f: Field): boolean {
  const t = g.ftype(f);
  return t.hasValue && !isPlain(t) && t.rowColumn === null && !t.volatile(g);
}

function planOf(g: DataGraph, boardId: string): Plan {
  const searched = g.boardFields(boardId).filter((f) => g.ftype(f).hasValue);
  return { kept: searched.filter((f) => keeps(g, f)), searched, searchable: !searched.some((f) => g.ftype(f).volatile(g)) };
}

/** Recompute these live rows' kept values; returns the rows whose values or text changed. `kept`, when given, gets the
 *  rows whose kept values changed (not only their search text). */
export function refresh(ctx: Ctx, rowIds: Iterable<string>, kept?: Set<string>): Set<string> {
  const list = [...new Set(rowIds)];
  const changed = new Set<string>();
  for (let i = 0; i < list.length; i += BATCH) for (const id of refreshBatch(ctx, list.slice(i, i + BATCH), kept)) changed.add(id);
  return changed;
}

function refreshBatch(ctx: Ctx, batch: string[], kept?: Set<string>): string[] {
  const rows = ctx.db.all<Row>("row", `SELECT ${ROW_COLUMNS}, computed, computed_cv, search_text FROM "row"
    WHERE id IN (SELECT value FROM json_each(?)) AND deleted_at IS NULL`, ids(batch));
  if (!rows.length) return [];
  const boardIds = [...new Set(rows.map((r) => r.board_id))];
  // The version first, then the columns: computing with columns older than the version stamped would pass stale values
  // off as current. (One request at a time, so this is only the original's order kept.)
  const versions = new Map(ctx.db.raw<{ id: string; v: number }>("SELECT id, computed_version AS v FROM board WHERE id IN (SELECT value FROM json_each(?))",
    ids(boardIds)).map((b) => [b.id, Number(b.v)]));
  const g = new DataGraph(ctx);
  g.loadSchema(boardIds);
  g.load(rows);
  const plans = new Map(boardIds.map((b) => [b, planOf(g, b)]));
  const changed: string[] = [];
  ctx.db.tx(() => {
    for (const r of rows) {
      const p = plans.get(r.board_id)!;
      const cv = versions.get(r.board_id) ?? 0;
      let computed: string;
      let search: string | null;
      try {
        const values: Record<string, unknown> = {};
        for (const f of p.kept) values[f.id] = g.value(r, f) ?? null;
        computed = JSON.stringify(values);
        search = p.searchable ? p.searched.map((f) => g.text(r, f).toLowerCase()).filter(Boolean).join(SEP) : null;
      } catch (e) {
        // One bad row must not stop the others of its batch. Nothing of the row is written but the mark.
        console.error(`kept values of row ${r.id} cannot be computed:`, e);
        if (r.computed_cv !== failedCv(cv)) ctx.db.run('UPDATE "row" SET computed_cv = ? WHERE id = ?', failedCv(cv), r.id);
        continue;
      }
      const old = r.computed === null || r.computed === undefined ? null : JSON.stringify(r.computed);
      const differs = computed !== old || search !== (r.search_text ?? null);
      if (differs) changed.push(r.id);
      if (kept && computed !== old) kept.add(r.id);
      // `computed_cv` is in an index (ix_row_live_board_cv): a statement that names it writes the index entry again,
      // also when the value stays the same. So each statement names only what changed.
      if (differs && cv !== r.computed_cv) {
        ctx.db.run('UPDATE "row" SET computed = ?, computed_cv = ?, search_text = ? WHERE id = ?', computed, cv, search, r.id);
      } else if (differs) ctx.db.run('UPDATE "row" SET computed = ?, search_text = ? WHERE id = ?', computed, search, r.id);
      else if (cv !== r.computed_cv) ctx.db.run('UPDATE "row" SET computed_cv = ? WHERE id = ?', cv, r.id);
    }
  });
  return changed;
}

/** What `noteWritten` keeps for a row: the columns written, and the row's place then (`placeOf`). */
interface Written {
  cols: Set<string>;
  place: string;
}

/** The row's columns that make it dirty besides its data: a change of one is more than a column write. */
const placeOf = (r: { board_id: string; group_id: string | null; parent_row_id: string | null; deleted_at: string | null }): string =>
  JSON.stringify([r.board_id, r.group_id ?? null, r.parent_row_id ?? null, r.deleted_at ?? null]);

/** Note the columns that a write of a row changed in this request (`RowService.update`), with the row as it is saved.
 *  `null`: more than columns changed (a move to another group or item, links), so the row's neighbours are recomputed as
 *  before. A row without a note (a new row, a trash, a restore, any other write path) counts as `null` too, and so does
 *  a noted row whose place (board, group, item, trash) changed after the note. `settle` uses a note once. */
export function noteWritten(ctx: Ctx, row: { id: string; board_id: string; group_id: string | null; parent_row_id: string | null; deleted_at: string | null },
  fieldIds: string[] | null): void;
export function noteWritten(ctx: Ctx, row: string, fieldIds: null): void;
export function noteWritten(ctx: Ctx, row: string | { id: string; board_id: string; group_id: string | null; parent_row_id: string | null; deleted_at: string | null },
  fieldIds: string[] | null): void {
  const m = ctx.memo(WRITTEN, () => new Map<string, Written | null>());
  const id = typeof row === "string" ? row : row.id;
  const had = m.get(id);
  // A row that is dirty already from before this note (an earlier request whose settle did not reach it) can owe its
  // neighbours more than these columns: it leads in any case.
  const older = had === undefined && ctx.db.value("SELECT 1 FROM row_dirty WHERE row_id = ?", id) !== undefined;
  if (fieldIds === null || typeof row === "string" || had === null || older) {
    m.set(id, null);
    return;
  }
  const place = placeOf(row);
  if (had && had.place === place) for (const f of fieldIds) had.cols.add(f);
  else m.set(id, had ? null : { cols: new Set(fieldIds), place });
}

/** A field found by id, or by name on its board, as `DataGraph.tokenField` finds a token. */
function tokenFieldOf(fields: Field[], token: string): Field | undefined {
  const name = token.trim().toLowerCase();
  return fields.find((f) => f.id === token) ?? fields.find((f) => f.name.trim().toLowerCase() === name);
}

/** The `{Column[sub]}` tokens of every formula with one, as [the formula's board, the column, the sub name]. A formula
 *  reads with them a column of the rows that a Connection links, also through a Reference that lists such rows
 *  (`FieldType.subBoard`, `subItems`). Kept for the request. */
function subTokens(ctx: Ctx): [string, string, string][] {
  return ctx.memo("kept:sub_tokens", () => {
    const out: [string, string, string][] = [];
    for (const f of ctx.db.raw<{ board_id: string; expr: string | null }>(`SELECT board_id, json_extract(config, '$.expression') AS expr FROM field
        WHERE type = 'formula' AND instr(json_extract(config, '$.expression'), '[') > 0`)) {
      let tokens: Set<string>;
      try {
        tokens = referencedTokens(parse(String(f.expr ?? "")));
      } catch {
        continue; // a formula that does not parse reads nothing
      }
      for (const t of tokens) {
        const m = t.startsWith("$") ? null : SUB_TOKEN.exec(t);
        if (m) out.push([f.board_id, t, m[2]]);
      }
    }
    return out;
  });
}

/** The columns of `boardId` that a formula elsewhere reads with a `{Column[sub]}` token. A token that names a column of
 *  the formula's own board (a name with brackets) reads nothing else, as in `DataGraph.tokenValue`. */
function subTokenColumns(ctx: Ctx, boardId: string, own: Field[]): Set<string> {
  const out = new Set<string>();
  const list = subTokens(ctx);
  if (!list.length) return out;
  const fieldsOf = (b: string) => ctx.memo(`kept:fields:${b}`, () => ctx.db.all<Field>("field", "SELECT * FROM field WHERE board_id = ?", b));
  const lookup = (id: unknown) => (typeof id === "string" ? ctx.db.get<Field>("field", id) : undefined);
  for (const [board, token, sub] of list) {
    const fields = fieldsOf(board);
    if (tokenFieldOf(fields, token)) continue;
    const m = SUB_TOKEN.exec(token);
    const col = m ? tokenFieldOf(fields, m[1]) : undefined;
    if (!col) continue;
    let target: string | null = null;
    try {
      target = fieldType(col).subBoard(lookup);
    } catch {
      continue;
    }
    if (target !== boardId) continue;
    const read = tokenFieldOf(own, sub);
    if (read) out.add(read.id);
  }
  return out;
}

/** The columns of this board that a row of another board, or the parent row, can show: the primary column (the title
 *  that connections show), the targets of Reference and Subitem math columns, and the columns that formulas read with
 *  `{Connection[Column]}` (`subTokenColumns`). `"all"`: such a column can change without a write of its own (Modified at,
 *  Modified by, the links of a Connection). */
function shownColumns(ctx: Ctx, boardId: string): Set<string> | "all" {
  const own = ctx.db.all<Field>("field", "SELECT * FROM field WHERE board_id = ?", boardId);
  const shown = new Set(own.filter((f) => f.is_primary).map((f) => f.id));
  const targets = new Set(ctx.db.raw<{ t: string }>(`SELECT DISTINCT json_extract(config, '$.target_field_id') AS t FROM field
    WHERE type IN ('reference', 'subitem_math') AND json_extract(config, '$.target_field_id') IN (SELECT value FROM json_each(?))`,
  ids(own.map((f) => f.id))).map((r) => r.t));
  for (const id of subTokenColumns(ctx, boardId, own)) targets.add(id);
  const linking = new Set(typesWith("linksBoards"));
  for (const f of own) {
    if (!targets.has(f.id)) continue;
    if (EVERY_WRITE.includes(f.type) || linking.has(f.type)) return "all";
    shown.add(f.id);
  }
  return shown;
}

/** The seeds that lead one level on. A seed with a note leads only when its kept values changed, when its place changed
 *  after the note, or when it wrote a column that another row can show (`shownColumns`). Every other seed leads: what it
 *  shows may be gone. The notes of the seeds are used up. */
function seedsThatLead(ctx: Ctx, seeds: Set<string>, keptChanged: Set<string>): string[] {
  const notes = ctx.info.get(WRITTEN) as Map<string, Written | null> | undefined;
  if (!notes?.size) return [...seeds];
  const noted = [...seeds].filter((s) => notes.get(s));
  if (!noted.length) return [...seeds];
  const now = new Map(ctx.db.raw<{ id: string; board_id: string; group_id: string | null; parent_row_id: string | null; deleted_at: string | null }>(
    'SELECT id, board_id, group_id, parent_row_id, deleted_at FROM "row" WHERE id IN (SELECT value FROM json_each(?))', ids(noted)).map((r) => [r.id, r]));
  const shown = new Map<string, Set<string> | "all">();
  const out = [...seeds].filter((s) => {
    const note = notes.get(s);
    if (!note || keptChanged.has(s)) return true;
    const r = now.get(s);
    if (!r || placeOf(r) !== note.place) return true;
    if (!shown.has(r.board_id)) shown.set(r.board_id, shownColumns(ctx, r.board_id));
    const cols = shown.get(r.board_id)!;
    return cols === "all" || [...note.cols].some((f) => cols.has(f));
  });
  for (const s of seeds) notes.delete(s);
  return out;
}

/** Recompute `seeds` (rows a write changed), then rows linked to them either way and their parent rows, level by level
 *  as long as values keep changing. A seed leads one level on unless a note says that it wrote only columns that no
 *  other row shows and its kept values stayed the same (`seedsThatLead`): what it shows may be gone (a trashed row).
 *
 *  At most `max` rows other than the seeds are recomputed. A level that does not fit is not recomputed here: its rows
 *  wait in `row_dirty` for the `kept_values` pass, which recomputes them as seeds. A level of more than QUEUE_MAX rows
 *  gives its boards, and every board that reads from them, a new version (`invalidateBoards`) instead. A new version
 *  makes every row of these boards unknown, so no level after it is missed. Returns the number of rows recomputed. */
export function propagate(ctx: Ctx, seeds: Set<string>, max = PROPAGATE_MAX, queueMax = QUEUE_MAX): number {
  const done = new Set(seeds);
  const keptChanged = new Set<string>();
  refresh(ctx, seeds, keptChanged);
  let frontier = new Set(seedsThatLead(ctx, seeds, keptChanged));
  let room = max;
  for (let i = 0; i < MAX_DEPTH && frontier.size; i++) {
    const next = [...neighbors(ctx, frontier)].filter((x) => !done.has(x));
    if (!next.length) break;
    if (next.length > room) {
      if (next.length > queueMax) {
        invalidateBoards(ctx, ctx.db.raw<{ board_id: string }>('SELECT DISTINCT board_id FROM "row" WHERE id IN (SELECT value FROM json_each(?))',
          ids(next)).map((r) => r.board_id));
      } else {
        ctx.db.run("INSERT OR IGNORE INTO row_dirty (row_id) SELECT value FROM json_each(?)", ids(next));
        markPending(ctx);
      }
      break;
    }
    room -= next.length;
    for (const x of next) done.add(x);
    frontier = refresh(ctx, next);
  }
  return seeds.size + (max - room);
}

/** Rows that can show these: linked to them either way, or their parent rows (subitem math). */
function neighbors(ctx: Ctx, rowIds: Set<string>): Set<string> {
  const list = ids([...rowIds]);
  return new Set(ctx.db.raw<{ id: string }>(`
    SELECT target_row_id AS id FROM row_link WHERE source_row_id IN (SELECT value FROM json_each(?1))
    UNION SELECT source_row_id FROM row_link WHERE target_row_id IN (SELECT value FROM json_each(?1))
    UNION SELECT parent_row_id FROM "row" WHERE id IN (SELECT value FROM json_each(?1)) AND parent_row_id IS NOT NULL`, list).map((r) => r.id));
}

/** These boards and every board whose rows read from them: through a connection to them (titles, references), or as the
 *  parent of a subitems board (subitem math), transitively. */
export function dependents(ctx: Pick<Ctx, "db">, boardIds: Iterable<string>): Set<string> {
  const out = new Set(boardIds);
  let frontier = new Set(out);
  for (let i = 0; i <= MAX_DEPTH && frontier.size; i++) {
    const found = ctx.db.raw<{ id: string }>(`
      SELECT board_id AS id FROM field WHERE json_extract(config, '$.target_board_id') IN (SELECT value FROM json_each(?1))
      UNION SELECT parent_board_id FROM board WHERE id IN (SELECT value FROM json_each(?1)) AND parent_board_id IS NOT NULL`,
    ids([...frontier])).map((r) => r.id);
    frontier = new Set(found.filter((b) => !out.has(b)));
    for (const b of frontier) out.add(b);
  }
  return out;
}

/** A column changed: its board's kept values, and those of boards reading from it, are unknown until recomputed. */
export function invalidateBoards(ctx: Pick<Ctx, "db">, boardIds: Iterable<string>): void {
  const all = dependents(ctx, boardIds);
  if (!all.size) return;
  ctx.db.run("UPDATE board SET computed_version = computed_version + 1 WHERE id IN (SELECT value FROM json_each(?))", ids([...all]));
  markPending(ctx);
}

/** People's names changed: give a new version to the boards whose kept values can show a name (PERF-4). `where` (SQL on
 *  the board `b`, with `params`) names the boards to look at. Of them, only the boards with a column that shows a name
 *  (`FieldType.showsNames`: People, Created by, Modified by) count, with every board that reads from them (`dependents`).
 *  A board without such a column keeps its version, its kept values and its copy. Returns the boards that got one. */
export function invalidateNames(ctx: Pick<Ctx, "db">, where: string, ...params: string[]): Set<string> {
  const types = typesWith("showsNames");
  const shown = ctx.db.raw<{ id: string }>(`SELECT DISTINCT b.id FROM board b JOIN field f ON f.board_id = b.id
    WHERE f.type IN (SELECT value FROM json_each(?)) AND (${where})`, JSON.stringify(types), ...params).map((r) => r.id);
  if (!shown.length) return new Set();
  const all = dependents(ctx, shown);
  invalidateBoards(ctx, all);
  return all;
}

function markPending(ctx: Pick<Ctx, "db">): void {
  if (!ctx.db.meta<boolean>(PENDING)) ctx.db.setMeta(PENDING, true);
}

/** Bring kept values up to date with the writes the triggers noted: columns first (new versions), then rows (at most
 *  `maxSeeds` of them, and at most `maxSpread` rows that show them; the `kept_values` pass takes the rest). Never throws:
 *  a row that can't be computed stays unknown, and queries on its board use JS. Returns the number of dirty rows it took
 *  from `row_dirty` plus the rows it recomputed around them; 0 also when it failed. */
export function settle(ctx: Ctx, maxSeeds = SETTLE_MAX, maxSpread = PROPAGATE_MAX): number {
  let taken = 0;
  try {
    const boards = ctx.db.raw<{ board_id: string }>("SELECT board_id FROM board_dirty").map((r) => r.board_id);
    if (boards.length) {
      ctx.db.tx(() => {
        ctx.db.run("DELETE FROM board_dirty");
        invalidateBoards(ctx, boards);
      });
    }
    const seeds = ctx.db.raw<{ row_id: string }>("SELECT row_id FROM row_dirty LIMIT ?", maxSeeds).map((r) => r.row_id);
    if (!seeds.length) return 0;
    taken = seeds.length;
    try {
      ctx.db.tx(() => {
        ctx.db.run("DELETE FROM row_dirty WHERE row_id IN (SELECT value FROM json_each(?))", ids(seeds));
        taken = propagate(ctx, new Set(seeds), maxSpread);
      });
    } catch (e) {
      console.error("recomputing kept row values failed:", e);
      ctx.db.tx(() => {
        ctx.db.run("DELETE FROM row_dirty WHERE row_id IN (SELECT value FROM json_each(?))", ids(seeds));
        ctx.db.run('UPDATE "row" SET computed_cv = NULL WHERE id IN (SELECT value FROM json_each(?))', ids(seeds));
        markPending(ctx);
      });
    }
    if (ctx.db.value("SELECT 1 FROM row_dirty LIMIT 1")) markPending(ctx);
    return taken;
  } catch (e) {
    console.error("settling kept row values failed:", e);
    return 0;
  }
}

/** Live rows of live boards whose kept values are of another version than their board's, at most `limit`. Rows marked
 *  as failed under the board's version (`failedCv`) are left out. Three parts, so that each one is a seek in
 *  ix_row_live_board_cv (`IS NOT` reads every row of every board). */
function staleRows(ctx: Ctx, limit: number): string[] {
  const from = 'SELECT r.id FROM board b JOIN "row" r ON r.board_id = b.id WHERE b.deleted_at IS NULL AND r.deleted_at IS NULL AND';
  return ctx.db.raw<{ id: string }>(`SELECT id FROM (
      ${from} r.computed_cv IS NULL
      UNION ALL ${from} r.computed_cv < b.computed_version AND r.computed_cv <> -(b.computed_version + 1)
      UNION ALL ${from} r.computed_cv > b.computed_version) LIMIT ?`, limit).map((r) => r.id);
}

/** Recompute a batch of stale rows. When the batch as a whole fails (its data cannot be loaded), try each row alone and
 *  mark the rows that fail, so that the pass does not meet them again on every run. */
function refreshStale(ctx: Ctx, rowIds: string[]): void {
  try {
    ctx.db.tx(() => refresh(ctx, rowIds));
    return;
  } catch (e) {
    console.error("recomputing a batch of kept row values failed; trying each row alone:", e);
  }
  for (const id of rowIds) {
    try {
      ctx.db.tx(() => refresh(ctx, [id]));
    } catch (e) {
      console.error(`kept values of row ${id} cannot be computed:`, e);
      ctx.db.run('UPDATE "row" SET computed_cv = -((SELECT b.computed_version FROM board b WHERE b.id = "row".board_id) + 1) WHERE id = ?', id);
    }
  }
}

/** Recompute live rows whose kept values are of an old version (and dirty rows past SETTLE_MAX), a batch at a time, until
 *  `maxRows` rows are done. Clears the pending mark when nothing is left. Returns the number of rows it handled.
 *
 *  The loop is bounded by counts only (see BACKFILL_ROWS): rows, and turns. Each turn handles at least one row or ends
 *  the loop, and the number of turns has its own limit, so the loop ends with a clock that does not move. One turn can
 *  pass `maxRows` by the rows that show a batch of dirty rows (at most PROPAGATE_MAX, as in a request). */
export function backfill(ctx: Ctx, maxRows = BACKFILL_ROWS): number {
  let total = 0;
  let left = true;
  const maxTurns = 2 * Math.ceil(maxRows / BATCH) + 2;
  for (let turn = 0; turn < maxTurns && total < maxRows; turn++) {
    const room = Math.min(BATCH, maxRows - total);
    const settled = settle(ctx, room);
    total += settled;
    if (ctx.db.value("SELECT 1 FROM row_dirty LIMIT 1")) {
      // A settle that took nothing can take nothing in the next turn: fail the pass, which then waits `everySeconds`.
      if (!settled) throw new Error("dirty rows cannot be settled");
      continue;
    }
    const want = room - Math.min(room, settled);
    if (!want) continue;
    const stale = staleRows(ctx, want);
    if (!stale.length) {
      left = false;
      break;
    }
    refreshStale(ctx, stale);
    total += stale.length;
  }
  // The row limit can end the loop on the last row: look once more, so that the pass does not run again for nothing.
  if (left && !ctx.db.value("SELECT 1 FROM row_dirty LIMIT 1") && !staleRows(ctx, 1).length) left = false;
  if (!left) ctx.db.setMeta(PENDING, false);
  return total;
}

registerPass({
  name: "kept_values",
  everySeconds: 600, // the wait after a failed run
  // While rows are left the pass is due at once, and src/jobs.ts makes it wait MIN_GAP_MS after its last run.
  due: (ctx) => (ctx.db.meta<boolean>(PENDING) ? Date.now() : null),
  run: (ctx) => {
    backfill(ctx);
  },
});

// ── queries ──

/** Whether every live row of the board holds current kept values (asked once per graph). Settles noted writes first, so
 *  a query never reads values a write of this request or an earlier one has made stale. */
export function ready(g: DataGraph, boardId: string): boolean {
  const known = g.kept.get(boardId);
  if (known !== undefined) return known;
  const db = g.ctx.db;
  if (db.value("SELECT 1 FROM board_dirty LIMIT 1") || db.value("SELECT 1 FROM row_dirty LIMIT 1")) settle(g.ctx);
  const version = db.value<number>("SELECT computed_version FROM board WHERE id = ?", boardId);
  // Three seeks in ix_row_live_board_cv (no version, a lower one, a higher one): `IS NOT` reads every row of the board.
  const part = 'SELECT 1 FROM "row" WHERE board_id = ?1 AND deleted_at IS NULL AND';
  const dirty = db.value("SELECT 1 FROM row_dirty LIMIT 1") !== undefined;
  const ok = version !== undefined && !dirty && !db.value(
    `SELECT 1 FROM (${part} computed_cv IS NULL UNION ALL ${part} computed_cv < ?2 UNION ALL ${part} computed_cv > ?2) LIMIT 1`, boardId, version);
  // The pass has work only for rows it can still try: a board whose only unknown rows are marked as failed stays on
  // JS, and must not wake the pass on each query.
  if (!ok && (version === undefined || dirty || db.value(
    `SELECT 1 FROM (${part} computed_cv IS NULL UNION ALL ${part} computed_cv < ?2 AND computed_cv <> ?3 UNION ALL ${part} computed_cv > ?2) LIMIT 1`,
    boardId, version, failedCv(version)))) markPending(g.ctx);
  g.kept.set(boardId, ok);
  return ok;
}

/** An SQL expression (over `"row" r`) giving the JSON text of `g.value(row, f)`, or null when SQL can't know it (a
 *  volatile column, or kept values not current). Stored columns read `row.data`, system columns the row's own column,
 *  the others the values rows keep. */
export function valueSql(g: DataGraph, f: Field): string | null {
  const t = g.ftype(f);
  if (!t.hasValue) return null;
  const col = t.rowColumn;
  if (col !== null) return ROW_COLUMN.test(col) ? `json_quote(r."${col}")` : null;
  if (!FIELD_ID.test(f.id)) return null;
  if (isPlain(t)) return `COALESCE(r.data -> '$."${f.id}"', 'null')`;
  if (t.volatile(g) || !ready(g, f.board_id)) return null;
  return `COALESCE(r.computed -> '$."${f.id}"', 'null')`;
}

/** Each value's place in `f`'s sort order (equal keys share one), for sorting light rows by their values' JSON texts. */
export function sortRanks(g: DataGraph, f: Field, texts: Iterable<string>): Map<string, number> {
  const t = g.ftype(f);
  const keyed = [...new Set(texts)].map((v) => [v, sortTuple(t.sortKey(JSON.parse(v), g))] as const);
  keyed.sort((a, b) => compareKeys(a[1], b[1]));
  const ranks = new Map<string, number>();
  let rank = 0;
  keyed.forEach(([v, k], i) => {
    if (i && compareKeys(keyed[i - 1][1], k) !== 0) rank = i;
    ranks.set(v, rank);
  });
  return ranks;
}

/** `q` as an exact condition on the kept search text ([sql, params]), or null when only JS can tell (values unknown, a
 *  volatile column, or the separator in the query). */
export function searchSql(g: DataGraph, boardId: string, q: string): [string, string[]] | null {
  const needle = q.toLowerCase();
  if (!needle || needle.includes(SEP) || !ready(g, boardId)) return null;
  if (g.boardFields(boardId).some((f) => g.ftype(f).hasValue && g.ftype(f).volatile(g))) return null;
  return ["instr(r.search_text, ?) > 0", [needle]];
}
