/** Item and subitem presets (services/presets.py): named starting points for a board's new rows, saved from one of its
 *  rows and shared by everyone who can edit the board. New rows are made from them by `RowService.createFromPreset`. */
import type { Ctx } from "../ctx";
import { ids, nowIso, uuid } from "../db/sql";
import { type Board, type BoardPreset, ROW_COLUMNS, type Row } from "../models";
import type { Actor } from "./actor";
import { subitemsBoardOf } from "./boards";
import { Invalid } from "./errors";
import { BOARD_UPDATED, publishBoardEvent } from "./events";
import { DataGraph } from "./graph";
import { nextPosition } from "./positions";
import { copyableValues } from "./rows";

/** Per board. */
export const MAX_PRESETS = 100;
export const MAX_PRESET_SUBITEMS = 200;

export function presetDict(p: BoardPreset): Record<string, unknown> {
  return { id: p.id, name: p.name, position: p.position, subitem_count: (p.subitems ?? []).length };
}

export function presetsByBoard(ctx: Ctx, boardIds: string[]): Map<string, Record<string, unknown>[]> {
  const out = new Map<string, Record<string, unknown>[]>(boardIds.map((b) => [b, []]));
  if (!boardIds.length) return out;
  const found = ctx.db.all<BoardPreset>("board_preset",
    "SELECT * FROM board_preset WHERE board_id IN (SELECT value FROM json_each(?)) ORDER BY position, created_at", ids(boardIds));
  for (const p of found) out.get(p.board_id)?.push(presetDict(p));
  return out;
}

function presetName(name: string): string {
  name = (name || "").trim();
  if (!name) throw new Invalid("Preset name is required");
  if ([...name].length > 200) throw new Invalid("Preset names are at most 200 characters");
  return name;
}

export class PresetService {
  constructor(readonly ctx: Ctx, readonly actor: Actor) {}

  /** A preset of `board` holding `row`'s values (but its name) and, for an item, its live subitems' values in order. */
  create(board: Board, row: Row, name: string): BoardPreset {
    const db = this.ctx.db;
    if (row.board_id !== board.id || row.deleted_at !== null) throw new Invalid("The item isn't on this board");
    name = presetName(name);
    const count = Number(db.value("SELECT count(*) FROM board_preset WHERE board_id = ?", board.id) ?? 0);
    if (count >= MAX_PRESETS) throw new Invalid(`A board holds at most ${MAX_PRESETS} presets`);
    let children: Row[] = [];
    if (board.kind === "board") {
      const sub = subitemsBoardOf(this.ctx, board.id);
      if (sub) {
        children = db.all<Row>("row",
          `SELECT ${ROW_COLUMNS} FROM "row" WHERE board_id = ? AND parent_row_id = ? AND deleted_at IS NULL ORDER BY position, number LIMIT ?`,
          sub.id, row.id, MAX_PRESET_SUBITEMS + 1);
      }
    }
    if (children.length > MAX_PRESET_SUBITEMS) throw new Invalid(`A preset holds at most ${MAX_PRESET_SUBITEMS} subitems`);
    const graph = new DataGraph(this.ctx);
    graph.load([row, ...children]);
    const now = nowIso();
    const preset: BoardPreset = {
      id: uuid(), board_id: board.id, name, values: copyableValues(graph, row, false),
      subitems: children.map((c) => copyableValues(graph, c)),
      position: nextPosition(this.ctx, "board_preset", "board_id = ?", board.id),
      created_by: this.actor.user_id, created_at: now, updated_at: now,
    };
    db.insert("board_preset", preset);
    this.changed(board);
    return preset;
  }

  rename(board: Board, preset: BoardPreset, name: string): BoardPreset {
    preset.name = presetName(name);
    preset.updated_at = nowIso();
    this.ctx.db.update("board_preset", { name: preset.name, updated_at: preset.updated_at }, "id = ?", preset.id);
    this.changed(board);
    return preset;
  }

  delete(board: Board, preset: BoardPreset): void {
    this.ctx.db.run("DELETE FROM board_preset WHERE id = ?", preset.id);
    this.changed(board);
  }

  private changed(board: Board): void {
    // Clients refetch the board (and boards embedding a subitems board), whose detail lists its presets.
    publishBoardEvent(this.ctx, board, BOARD_UPDATED, this.actor, { presets: true });
  }
}
