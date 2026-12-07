/** api/routes/panes.py, mounted at /api/v1: panes (shared widget layouts; services/panes.ts). */
import { Hono } from "hono";
import { z } from "zod";
import type { Pane } from "../../models";
import * as audit from "../../services/audit";
import { Visibility, requirePane, requireWorkspace } from "../../services/access";
import { LayoutPatch, Uuid, WidgetsIn } from "../../services/layouts";
import * as nav from "../../services/nav";
import { PaneService, paneDetail, paneSummary, readerVisibility } from "../../services/panes";
import type { HonoEnv } from "../app";
import { actorOf } from "../deps";
import { body, uuidParam } from "../validate";

export const router = new Hono<HonoEnv>();

const VisibilityIn = z.enum(["workspace", "private"]);

const PaneIn = z.object({
  name: z.string().default("Untitled pane"),
  color: z.string().nullable().optional(),
  folder_id: Uuid.nullable().optional(),
  visibility: VisibilityIn.default("workspace"),
});

const PanePatch = LayoutPatch.extend({
  name: z.string().nullable().optional(),
  color: z.string().nullable().optional(),
  folder_id: Uuid.nullable().optional(),
  position: z.number().nullable().optional(),
  visibility: VisibilityIn.nullable().optional(),
});

/** Panes the caller can see, without their widgets. */
router.get("/workspaces/:workspace_id/panes", (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const wsId = uuidParam(c, "workspace_id");
  const m = requireWorkspace(ctx, wsId, act);
  const vis = Visibility.load(ctx, wsId, m);
  const panes = ctx.db.all<Pane>("pane", "SELECT * FROM pane WHERE workspace_id = ? AND deleted_at IS NULL ORDER BY position, created_at", wsId);
  return c.json(nav.ordered(panes.filter((p) => vis.seesPane(p)).map(paneSummary), nav.mine(ctx, wsId, act)));
});

router.post("/workspaces/:workspace_id/panes", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const wsId = uuidParam(c, "workspace_id");
  const b = await body(c, PaneIn);
  return c.json(ctx.db.tx(() => {
    requireWorkspace(ctx, wsId, act, "member");
    const p = new PaneService(ctx, act).create(wsId, b.name, { color: b.color, folderId: b.folder_id, visibility: b.visibility });
    audit.record(ctx, act, "pane.created", { kind: "pane", id: p.id, label: p.name, workspace_id: p.workspace_id });
    return paneDetail(ctx, p, act);
  }), 201);
});

/** The pane and its widgets, leaving out every widget whose board or notebook the caller can't see. */
router.get("/panes/:pane_id", (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  return c.json(paneDetail(ctx, requirePane(ctx, uuidParam(c, "pane_id"), act), act));
});

/** `position` is the pane's place in the caller's own sidebar (services/nav.ts). */
router.patch("/panes/:pane_id", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const id = uuidParam(c, "pane_id");
  const { position, ...changes } = await body(c, PanePatch);
  return c.json(ctx.db.tx(() => {
    const p = requirePane(ctx, id, act, { write: true });
    if (Object.keys(changes).length) new PaneService(ctx, act).update(p, changes);
    if (position !== null && position !== undefined) nav.place(ctx, act, "pane", p, position);
    return nav.own(ctx, act, paneDetail(ctx, p, act));
  }));
});

/** Replace the layout (see services/layouts.ts). Widgets the caller can't see stay as they are. */
router.put("/panes/:pane_id/widgets", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const id = uuidParam(c, "pane_id");
  const b = await body(c, WidgetsIn);
  return c.json(ctx.db.tx(() => {
    const p = requirePane(ctx, id, act, { write: true });
    const vis = readerVisibility(ctx, p.workspace_id, act);
    new PaneService(ctx, act).saveWidgets(p, b.widgets, vis);
    return paneDetail(ctx, p, act, vis);
  }));
});

router.delete("/panes/:pane_id", (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const id = uuidParam(c, "pane_id");
  ctx.db.tx(() => {
    const p = requirePane(ctx, id, act, { write: true });
    new PaneService(ctx, act).delete(p);
    audit.record(ctx, act, "pane.trashed", { kind: "pane", id: p.id, label: p.name, workspace_id: p.workspace_id });
  });
  return c.json({ ok: true });
});

router.post("/panes/:pane_id/restore", (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const id = uuidParam(c, "pane_id");
  return c.json(ctx.db.tx(() => {
    const p = requirePane(ctx, id, act, { write: true, includeDeleted: true });
    new PaneService(ctx, act).restore(p);
    audit.record(ctx, act, "pane.restored", { kind: "pane", id: p.id, label: p.name, workspace_id: p.workspace_id });
    return paneSummary(p);
  }));
});
