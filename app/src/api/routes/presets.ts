/** Item and subitem presets (api/routes/presets.py; services/presets.ts). Boards list theirs in their detail; rows are made
 *  from one by `POST /boards/{id}/rows` (or `/rows/{id}/subitems`) with `preset_id`. */
import { Hono } from "hono";
import { z } from "zod";
import type { Ctx } from "../../ctx";
import type { Board, BoardPreset } from "../../models";
import { requireBoard, requireRow } from "../../services/access";
import type { Actor } from "../../services/actor";
import { NotFound } from "../../services/errors";
import { PresetService, presetDict } from "../../services/presets";
import type { HonoEnv } from "../app";
import { actorOf } from "../deps";
import { body, uuidParam } from "../validate";

export const router = new Hono<HonoEnv>();

function presetAndBoard(ctx: Ctx, presetId: string, act: Actor): [BoardPreset, Board] {
  const preset = ctx.db.get<BoardPreset>("board_preset", presetId);
  if (!preset) throw new NotFound("Preset not found");
  try {
    return [preset, requireBoard(ctx, preset.board_id, act, { write: true })];
  } catch (e) {
    if (e instanceof NotFound) throw new NotFound("Preset not found");
    throw e;
  }
}

const PresetIn = z.object({ name: z.string().max(200), row_id: z.string().uuid().transform((s) => s.toLowerCase()) });
const PresetPatch = z.object({ name: z.string().max(200) });

/** Save an item (with its subitems) or a subitem of this board as a preset. Anyone who can edit the board can. */
router.post("/boards/:board_id/presets", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const boardId = uuidParam(c, "board_id");
  const b = await body(c, PresetIn);
  const preset = ctx.db.tx(() => {
    const board = requireBoard(ctx, boardId, act, { write: true });
    const [row] = requireRow(ctx, b.row_id, act, { write: true });
    return new PresetService(ctx, act).create(board, row, b.name);
  });
  return c.json(presetDict(preset), 201);
});

router.patch("/presets/:preset_id", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const presetId = uuidParam(c, "preset_id");
  const b = await body(c, PresetPatch);
  const preset = ctx.db.tx(() => {
    const [p, board] = presetAndBoard(ctx, presetId, act);
    return new PresetService(ctx, act).rename(board, p, b.name);
  });
  return c.json(presetDict(preset));
});

router.delete("/presets/:preset_id", (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const presetId = uuidParam(c, "preset_id");
  ctx.db.tx(() => {
    const [p, board] = presetAndBoard(ctx, presetId, act);
    new PresetService(ctx, act).delete(board, p);
  });
  return c.json({ ok: true });
});
