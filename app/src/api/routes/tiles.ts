/** Mounted at /api/v1: the formula tiles of the summary widget (services/tiles.ts). The page of a pane or of a home
 *  dashboard asks for the answers of one widget, and the widget's editor asks for a preview, both with this route. */
import { Hono } from "hono";
import { z } from "zod";
import { MAX_TILES, MAX_TILE_EXPRESSION, MAX_TILE_SOURCES, evaluateTiles } from "../../services/tiles";
import type { HonoEnv } from "../app";
import { actorOf, noteItemsRead } from "../deps";
import { body, uuidParam } from "../validate";
import { tzField, uuidStr } from "./rows";

export const router = new Hono<HonoEnv>();

const TilesIn = z.object({
  sources: z.array(z.object({ board_id: uuidStr, filters: z.array(z.record(z.string(), z.any())).max(50).default([]) })).max(MAX_TILE_SOURCES),
  q: z.string().max(500).nullable().optional(),
  tz: tzField,
  tiles: z.array(z.object({ id: z.string().min(1).max(64), expression: z.string().max(MAX_TILE_EXPRESSION) })).max(MAX_TILES),
});

/** The answers of formula tiles over boards of this workspace. It reads and never writes: a POST only because the
 *  formulas and filters are too long for an address. A formula that cannot run gives an error in its own result. */
router.post("/workspaces/:workspace_id/formulas/evaluate", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const wsId = uuidParam(c, "workspace_id");
  const b = await body(c, TilesIn);
  const { answer, rows } = evaluateTiles(ctx, act, wsId, b);
  noteItemsRead(ctx, rows);
  return c.json(answer);
});
