/** api/routes/dashboard.py, mounted at /api/v1: each user's home layout per workspace (services/layouts.ts). */
import { Hono } from "hono";
import { nowIso, uuid } from "../../db/sql";
import type { Dashboard } from "../../models";
import { Visibility, requireWorkspace } from "../../services/access";
import { Conflict } from "../../services/errors";
import { DEFAULT_WIDGETS, LayoutPatch, WidgetsIn, cleanWidgets, defaultWidgets, layoutDetail, updateLayout } from "../../services/layouts";
import type { Ctx } from "../../ctx";
import type { HonoEnv } from "../app";
import { currentUser } from "../deps";
import { body, uuidParam } from "../validate";

export const router = new Hono<HonoEnv>();

function get(ctx: Ctx, userId: string, workspaceId: string): Dashboard | undefined {
  return ctx.db.one<Dashboard>("user_dashboard", "SELECT * FROM user_dashboard WHERE user_id = ? AND workspace_id = ?", userId, workspaceId);
}

function fresh(userId: string, workspaceId: string, widgets: Record<string, any>[]): Dashboard {
  return { id: uuid(), user_id: userId, workspace_id: workspaceId, widgets, layout_locked: false, tabs: [], fill_height: false, updated_at: nowIso() };
}

/** The current user's home layout (see services/layouts.ts). Widgets whose board or notebook was deleted or is hidden
 *  from them are left out. */
router.get("/workspaces/:workspace_id/dashboard", (c) => {
  const ctx = c.get("ctx");
  const { user, actor } = currentUser(c);
  const wsId = uuidParam(c, "workspace_id");
  const m = requireWorkspace(ctx, wsId, actor);
  const d = get(ctx, user.id, wsId);
  if (!d) return c.json({ layout_locked: false, fill_height: false, tabs: [], widgets: DEFAULT_WIDGETS });
  return c.json(layoutDetail(d, Visibility.load(ctx, wsId, m)));
});

router.put("/workspaces/:workspace_id/dashboard", async (c) => {
  const ctx = c.get("ctx");
  const { user, actor } = currentUser(c);
  const wsId = uuidParam(c, "workspace_id");
  const b = await body(c, WidgetsIn);
  return c.json(ctx.db.tx(() => {
    const m = requireWorkspace(ctx, wsId, actor);
    const vis = Visibility.load(ctx, wsId, m);
    let d = get(ctx, user.id, wsId);
    const widgets = cleanWidgets(ctx, wsId, vis, b.widgets, d ? d.tabs : null);
    if (!d) {
      d = fresh(user.id, wsId, widgets);
      ctx.db.insert("user_dashboard", d);
    } else if (d.layout_locked) {
      throw new Conflict("Your home's layout is locked; unlock it to change widgets");
    } else {
      d.widgets = widgets;
      ctx.db.update("user_dashboard", { widgets, updated_at: nowIso() }, "id = ?", d.id);
    }
    return layoutDetail(d, vis);
  }));
});

/** The layout's settings, as a pane's (lock, tabs, window height). A home never saved yet starts from the default widgets. */
router.patch("/workspaces/:workspace_id/dashboard", async (c) => {
  const ctx = c.get("ctx");
  const { user, actor } = currentUser(c);
  const wsId = uuidParam(c, "workspace_id");
  const b = await body(c, LayoutPatch);
  return c.json(ctx.db.tx(() => {
    const m = requireWorkspace(ctx, wsId, actor);
    let d = get(ctx, user.id, wsId);
    const isNew = !d;
    d ??= fresh(user.id, wsId, defaultWidgets());
    updateLayout(d, b);
    d.updated_at = nowIso();
    if (isNew) ctx.db.insert("user_dashboard", d);
    else ctx.db.update("user_dashboard", { widgets: d.widgets, tabs: d.tabs, layout_locked: d.layout_locked, fill_height: d.fill_height, updated_at: d.updated_at }, "id = ?", d.id);
    return layoutDetail(d, Visibility.load(ctx, wsId, m));
  }));
});
