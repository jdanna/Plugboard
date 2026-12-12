/** api/routes/trash.py, mounted at /api/v1. */
import { Hono } from "hono";
import { z } from "zod";
import { requireWorkspace } from "../../services/access";
import { trashPage } from "../../services/trash";
import type { HonoEnv } from "../app";
import { actorOf } from "../deps";
import { query, uuidParam } from "../validate";

export const router = new Hono<HonoEnv>();

const TrashQuery = z.object({ q: z.string().max(500).default(""), cursor: z.string().nullable().optional(), limit: z.coerce.number().int().min(1).max(100).default(50) });

/** Deleted rows, boards, notebooks and panes the caller could restore (members and admins), newest first. Pass `next`
 *  back as `cursor` for the following page; a page can be short (rows hidden from the caller are left out), and `next` is
 *  null after the last. */
router.get("/workspaces/:workspace_id/trash", (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const wsId = uuidParam(c, "workspace_id");
  const { q, cursor, limit } = query(c, TrashQuery);
  const m = requireWorkspace(ctx, wsId, act, "member");
  return c.json(trashPage(ctx, wsId, m, act, { q, cursor, limit }));
});
