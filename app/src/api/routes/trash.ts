/** api/routes/trash.py, mounted at /api/v1. */
import { Hono } from "hono";
import { z } from "zod";
import { requireWorkspace } from "../../services/access";
import * as audit from "../../services/audit";
import { emptyTrash } from "../../services/retention";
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

/** Empty the trash now (workspace admins): what the trash shows the caller goes for good, as the retention pass would
 *  remove it later. Private pages of other members stay. One call deletes at most EMPTY_LIMITS (services/retention.ts)
 *  and answers the counts of what went, with `more: true` when the trash holds more: call again until it is false. */
router.delete("/workspaces/:workspace_id/trash", (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const wsId = uuidParam(c, "workspace_id");
  const m = requireWorkspace(ctx, wsId, act, "admin");
  const out = ctx.db.tx(() => {
    const gone = emptyTrash(ctx, wsId, m);
    if (gone.boards || gone.notebooks || gone.panes || gone.items) {
      const name = ctx.db.value("SELECT name FROM workspace WHERE id = ?", wsId) as string | undefined;
      audit.record(ctx, act, "trash.emptied", { kind: "workspace", id: wsId, label: name ?? null, workspace_id: wsId }, { ...gone });
    }
    return gone;
  });
  return c.json(out);
});
