/** Formula tiles of the summary widget: a formula over all items of a board (formula/aggregate.ts has the language).
 *
 *  One request holds every formula tile of one widget. Each board is read once: the totals of all tiles run in the same
 *  pass. A formula reads only the boards of its widget, and those are boards of one workspace.
 *
 *  Cost rules. The work is limited by count, never by time (`TILE_MAX_STEPS`). When SQL can read every named column, the
 *  pass reads only those columns and builds no row (`scanValues`); else it loads the rows as a row query does. An answer
 *  is kept in memory while the database has no new write, for at most `KEEP_MS`. */
import { type RowsGate, rowQuery, scanValues } from "../api/routes/rows";
import type { Ctx } from "../ctx";
import type { Db } from "../db/sql";
import { Evaluator } from "../formula/evaluator";
import {
  type AggregateCall, type Reducer, type TileValue, TileError, TileTooHeavy, evalOuter, reducerFor, tileValue,
} from "../formula/aggregate";
import { referencedTokens } from "../formula/parser";
import { FormulaError } from "../formula/values";
import type { Board, Field, Row } from "../models";
import { RowGate, requireBoard, requireWorkspace, rowGate } from "./access";
import type { Actor } from "./actor";
import { Invalid, NotFound } from "./errors";
import type { Filter } from "./filters";
import { DataGraph } from "./graph";
import { MAX_TILES, MAX_TILE_EXPRESSION } from "./limits";
import { type Planned, DELETED, checkTiles, normalizeTileExpression, planned, sourceBoards } from "./tileCheck";

/** The most evaluation steps of one request, over all its tiles and boards. */
export const TILE_MAX_STEPS = 3_000_000;
export { MAX_TILES, MAX_TILE_EXPRESSION, checkTiles, normalizeTileExpression };
export const MAX_TILE_SOURCES = 20;
/** The longest time an answer is kept. A filter or a formula can ask about "today", so no answer is kept for longer. */
export const KEEP_MS = 5 * 60_000;
const MAX_KEPT = 200;
/** The rows that the read without SQL (`scanValues` cannot read the columns) loads at a time. */
export const FALLBACK_PAGE = 1_000;

export interface TileSource {
  board_id: string;
  filters?: Filter[];
}

export interface TileRequest {
  sources: TileSource[];
  q?: string | null;
  tz?: string | null;
  tiles: { id: string; expression: string }[];
}

export type TileResult =
  | ({ id: string; ok: true; skipped?: number } & TileValue)
  | { id: string; ok: false; error: string };

export interface TileAnswer {
  results: TileResult[];
  /** A formula or a column that it reads depends on the clock. */
  volatile: boolean;
}

export interface TileOptions {
  /** The board of a source and the rows its reader may see, in place of the member's access (a public link). */
  access?: (boardId: string) => { board: Board; gate: RowsGate | null };
  /** Names the reader of `access` for the kept answers. Without it, an answer with a gate of `access` is not kept. */
  reader?: string;
  /** `false`: read the rows as the all-JS row query does, and keep no answer (tests: both ways must agree). */
  useSql?: boolean;
  /** In place of `TILE_MAX_STEPS` (tests). */
  maxSteps?: number;
  /** In place of `FALLBACK_PAGE` (tests). */
  page?: number;
}

// ── kept answers ──

interface Kept {
  writes: number;
  at: number;
  answer: TileAnswer;
}
/** Per database, so per Durable Object: an isolate can hold several. */
const KEPT = new WeakMap<Db, Map<string, Kept>>();

function gateKey(gate: RowsGate | null, reader: string | undefined): string | null {
  if (gate === null) return "all";
  if (gate instanceof RowGate) return JSON.stringify([gate.root.id, gate.isSubitems, gate.viewFilters]);
  return reader ? `reader:${reader}` : null;
}

// ── the evaluation ──

interface Work {
  tile: number;
  call: AggregateCall;
  reducer: Reducer;
  skipped: number;
}

/** The answers of the formula tiles of one widget, and the number of rows read for them (0 for a kept answer). Each
 *  board must be a board of `workspaceId` that the actor can see: else `NotFound`. A formula that cannot run gives an
 *  error in its own result and does not stop the others. */
export function evaluateTiles(ctx: Ctx, actor: Actor, workspaceId: string, req: TileRequest, opts: TileOptions = {}): { answer: TileAnswer; rows: number } {
  if (req.tiles.length > MAX_TILES) throw new Invalid(`A summary has at most ${MAX_TILES} formula tiles`);
  if (req.sources.length > MAX_TILE_SOURCES) throw new Invalid("Too many boards");
  if (!opts.access) requireWorkspace(ctx, workspaceId, actor);
  // One board is read once: of two sources of the same board, the first counts.
  const sources = new Map<string, { board: Board; gate: RowsGate | null; filters: Filter[] }>();
  for (const s of req.sources) {
    if (sources.has(s.board_id)) continue;
    const got = opts.access ? opts.access(s.board_id) : (() => {
      const board = requireBoard(ctx, s.board_id, actor);
      return { board, gate: rowGate(ctx, board, actor) as RowsGate | null };
    })();
    // Workspaces stay isolated: a formula never reads a board of another workspace.
    if (got.board.workspace_id !== workspaceId) throw new NotFound("Board not found");
    sources.set(s.board_id, { ...got, filters: s.filters ?? [] });
  }

  const gates = [...sources.values()].map((s) => gateKey(s.gate, opts.reader));
  const key = gates.includes(null) || opts.useSql === false || opts.maxSteps !== undefined || opts.page !== undefined ? null : JSON.stringify([workspaceId, [...sources].map(([id, s]) => [id, s.filters]), gates, req.q ?? "", req.tz ?? "", req.tiles]);
  let kept = KEPT.get(ctx.db);
  if (key !== null) {
    const hit = kept?.get(key);
    if (hit && hit.writes === ctx.db.writes && Date.now() - hit.at < KEEP_MS && Date.now() >= hit.at) return { answer: hit.answer, rows: 0 };
  }

  const g = new DataGraph(ctx);
  if (req.tz) g.tz = req.tz;
  g.loadBoards(sources.keys());
  const boards = sourceBoards(g, [...sources.values()].map((s) => s.board));
  const errors = new Map<number, string>();
  const plans = new Map<number, Planned>();
  let volatile = false;
  req.tiles.forEach((t, i) => {
    try {
      if (!boards.length) throw new FormulaError("Choose a board first");
      const p = planned(g, boards, normalizeTileExpression(t.expression, boards));
      plans.set(i, p);
      volatile ||= p.plan.volatile;
    } catch (e) {
      if (!(e instanceof FormulaError)) throw e;
      errors.set(i, e.message);
    }
  });

  let steps = 0, read = 0, heavy = false;
  const results = new Map<number, Map<string, unknown>>();
  const skipped = new Map<number, number>();
  for (const [boardId, source] of sources) {
    const work: Work[] = [];
    for (const [i, p] of plans) {
      p.plan.calls.forEach((call, k) => {
        if (p.boards[k] === boardId) work.push({ tile: i, call, reducer: reducerFor(call), skipped: 0 });
      });
    }
    if (!work.length) continue;
    if (heavy) {
      for (const w of work) errors.set(w.tile, new TileTooHeavy().message);
      continue;
    }
    const fields: Field[] = [];
    for (const w of work) for (const arg of w.call.args) for (const t of referencedTokens(arg)) {
      const f = g.field(t)!;
      if (!fields.includes(f)) fields.push(f);
    }
    g.loadSchema([boardId]);
    volatile ||= fields.some((f) => g.ftype(f).volatile(g));
    const q = { filters: source.filters, q: req.q ?? null, tz: req.tz ?? null };

    /** One item: every total of the board reads it. `resolve` gives a column's value in the formula language. */
    const item = (resolve: (token: string) => unknown): boolean => {
      read++;
      for (const w of work) {
        if (errors.has(w.tile)) continue;
        const ev = new Evaluator(resolve);
        try {
          w.reducer.row((arg) => ev.eval(arg));
        } catch (e) {
          if (!(e instanceof FormulaError)) throw e;
          // An item in error is left out of the total. An error of the whole tile ends the tile.
          if (e instanceof TileError) errors.set(w.tile, e.message);
          else w.skipped++;
        }
        steps += ev.steps + 1;
      }
      if (steps <= (opts.maxSteps ?? TILE_MAX_STEPS)) return true;
      heavy = true;
      for (const w of work) errors.set(w.tile, new TileTooHeavy().message);
      return false;
    };

    const texts = opts.useSql === false ? null : scanValues(ctx, g, source.board, q, source.gate, fields);
    if (texts) {
      const index = new Map(fields.map((f, i) => [f.id, i]));
      const types = fields.map((f) => g.ftype(f));
      // Each distinct value of a column is read once. A value in error (a formula column) throws at each use.
      const seen = fields.map(() => new Map<string, { v?: unknown; error?: FormulaError }>());
      let row: string[] = [];
      const resolve = (token: string): unknown => {
        const i = index.get(token.toLowerCase());
        if (i === undefined) throw new TileError(DELETED);
        let got = seen[i].get(row[i]);
        if (!got) {
          try {
            got = { v: types[i].formulaValue(JSON.parse(row[i]), g) };
          } catch (e) {
            if (!(e instanceof FormulaError)) throw e;
            got = { error: e };
          }
          seen[i].set(row[i], got);
        }
        if (got.error) throw got.error;
        return got.v;
      };
      for (row of texts) if (!item(resolve)) break;
    } else {
      const [, rowIds] = rowQuery(ctx, source.board, q, source.gate, { idsOnly: true, useSql: opts.useSql });
      // Pages of rows, each in a graph of its own: a graph keeps every row it loads until it goes, and one graph for all
      // sources could hold MAX_TILE_SOURCES boards of whole rows in the object's memory.
      const size = opts.page ?? FALLBACK_PAGE;
      pages: for (let at = 0; at < rowIds.length; at += size) {
        const pg = new DataGraph(ctx);
        pg.tz = g.tz;
        pg.loadSchema([boardId]);
        const page = rowIds.slice(at, at + size);
        pg.fetchRows(page);
        const rows = page.map((id) => pg.rows.get(id)).filter((r): r is Row => Boolean(r));
        if (fields.length) pg.load(rows, fields.map((f) => f.id));
        for (const r of rows) {
          const resolve = (token: string): unknown => {
            const f = pg.field(token);
            if (!f) throw new TileError(DELETED);
            return pg.formulaValue(r, f);
          };
          if (!item(resolve)) break pages;
        }
      }
    }
    for (const w of work) {
      if (errors.has(w.tile)) continue;
      let into = results.get(w.tile);
      if (!into) results.set(w.tile, (into = new Map()));
      into.set(w.call.token, w.reducer.result());
      // The same item can be in error for two totals of a tile: the tile shows the largest count.
      skipped.set(w.tile, Math.max(skipped.get(w.tile) ?? 0, w.skipped));
    }
  }

  const answer: TileAnswer = {
    volatile,
    results: req.tiles.map((t, i): TileResult => {
      const p = plans.get(i);
      if (errors.has(i) || !p) return { id: t.id, ok: false, error: errors.get(i) ?? "The formula cannot run" };
      try {
        const value = tileValue(evalOuter(p.plan, results.get(i) ?? new Map()));
        const n = skipped.get(i) ?? 0;
        return { id: t.id, ok: true, ...value, ...(n ? { skipped: n } : {}) };
      } catch (e) {
        if (!(e instanceof FormulaError)) throw e;
        return { id: t.id, ok: false, error: e.message };
      }
    }),
  };
  if (key !== null) {
    if (!kept) KEPT.set(ctx.db, (kept = new Map()));
    // A read can settle kept values, which is a write: the answer is valid for the count after it.
    if (kept.size >= MAX_KEPT) kept.delete(kept.keys().next().value!);
    kept.delete(key);
    kept.set(key, { writes: ctx.db.writes, at: Date.now(), answer });
  }
  return { answer, rows: read };
}
