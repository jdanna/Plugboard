/** The formulas of a summary widget's formula tiles as text: column names to column ids, the plan of a formula, and the
 *  check of a save. The evaluation is in services/tiles.ts. This file must not import a route module: services/layouts.ts
 *  uses it, and the route modules load after the services. */
import type { Ctx } from "../ctx";
import { type TilePlan, TileError, planTile } from "../formula/aggregate";
import { type Node, parse, referencedTokens, tokenize } from "../formula/parser";
import { FormulaError } from "../formula/values";
import type { Board, Field } from "../models";
import { Invalid } from "./errors";
import { DataGraph } from "./graph";
import { MAX_TILES, MAX_TILE_EXPRESSION } from "./limits";

export const DELETED = "A column of this formula was deleted";
const COLUMN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ── names ──

export interface SourceBoard {
  board: Board;
  fields: Field[];
}

/** A tile's formula with each `{Column}` as `{<column id>}`. A name must be a column of one of the boards. When several
 *  boards have the name, the token is `{Board name::Column}`. An id that names no column stays: the column was deleted,
 *  and the tile says so when it is shown. Throws `FormulaError`. */
export function normalizeTileExpression(expression: string, boards: SourceBoard[]): string {
  const src = expression || "";
  if (src.length > MAX_TILE_EXPRESSION) throw new FormulaError(`A tile's formula has at most ${MAX_TILE_EXPRESSION.toLocaleString("en-US")} characters`);
  const byId = new Map<string, Field>();
  for (const b of boards) for (const f of b.fields) byId.set(f.id.toLowerCase(), f);
  const lower = (s: string) => s.trim().toLowerCase();
  const out: string[] = [];
  let last = 0;
  for (const tok of tokenize(src)) {
    if (tok.kind !== "TOKEN") continue;
    const end = src.indexOf("}", tok.pos) + 1;
    const name = tok.value;
    if (name.startsWith("$")) throw new FormulaError(`Unknown column {${name}}`);
    let f = byId.get(name.toLowerCase());
    if (!f && !COLUMN_ID.test(name)) {
      const sep = name.indexOf("::");
      let found: Field[] = [];
      if (sep > 0) {
        const of = boards.filter((b) => lower(b.board.name) === lower(name.slice(0, sep)));
        found = of.flatMap((b) => b.fields.filter((x) => lower(x.name) === lower(name.slice(sep + 2))));
      }
      // A column whose own name holds "::" is still found by its whole name.
      if (!found.length) found = boards.flatMap((b) => b.fields.filter((x) => lower(x.name) === lower(name)));
      if (!found.length) throw new FormulaError(`Unknown column {${name}}`);
      if (found.length > 1) throw new FormulaError(`More than one column has the name {${name}}. Write {Board name::${name}}`);
      f = found[0];
    }
    out.push(src.slice(last, tok.pos), `{${f ? f.id : name.toLowerCase()}}`);
    last = end;
  }
  out.push(src.slice(last));
  return out.join("");
}

export function sourceBoards(g: DataGraph, boards: Board[]): SourceBoard[] {
  return boards.map((board) => ({ board, fields: g.boardFields(board.id).filter((f) => g.ftype(f).hasValue) }));
}

export interface Planned {
  plan: TilePlan;
  /** The board of each total, in the order of `plan.calls`. */
  boards: string[];
}

/** Parse and plan one formula (ids for names already). Throws `FormulaError`. */
export function planned(g: DataGraph, sources: SourceBoard[], expression: string): Planned {
  if (!expression.trim()) throw new FormulaError("The formula is empty");
  const node: Node = parse(expression);
  const fieldOf = (token: string): Field => {
    const f = g.field(token);
    if (!f || !sources.some((s) => s.board.id === f.board_id && s.fields.includes(f))) throw new TileError(DELETED);
    return f;
  };
  const plan = planTile(node, (t) => g.field(t)?.name ?? t);
  const boards = plan.calls.map((call) => {
    const of = new Set<string>();
    for (const arg of call.args) for (const t of referencedTokens(arg)) of.add(fieldOf(t).board_id);
    if (of.size > 1) throw new FormulaError(`${call.name}() reads columns of two boards. Use one total function for each board`);
    return [...of][0] ?? sources[0].board.id;
  });
  return { plan, boards };
}

// ── the check of a save ──

/** The formulas of a widget as they are stored: names as column ids. Throws `Invalid` with the tile's label for a
 *  formula that cannot run. A formula that names a deleted column is kept as it is. */
export function checkTiles<T extends { id: string; label?: string | null; expression: string }>(ctx: Ctx, boards: Board[], tiles: T[]): T[] {
  if (tiles.length > MAX_TILES) throw new Invalid(`A summary has at most ${MAX_TILES} formula tiles`);
  if (new Set(tiles.map((t) => t.id)).size !== tiles.length) throw new Invalid("Two formula tiles have the same id");
  if (!tiles.length) return tiles;
  const g = new DataGraph(ctx);
  g.loadBoards(boards.map((b) => b.id));
  const sources = sourceBoards(g, boards);
  return tiles.map((t) => {
    try {
      if (!sources.length) throw new FormulaError("Choose a board first");
      const expression = normalizeTileExpression(t.expression, sources);
      try {
        planned(g, sources, expression);
      } catch (e) {
        // A deleted column must not block the save of the widget.
        if (!(e instanceof TileError) || e.message !== DELETED) throw e;
      }
      return { ...t, expression };
    } catch (e) {
      if (!(e instanceof FormulaError)) throw e;
      throw new Invalid(`${t.label?.trim() || "Formula tile"}: ${e.message}`);
    }
  });
}
