/** "Create the GitHub App for me" (integrations/github/manifest.ts), mounted at /api/v1. The start's path and the end's
 *  checked state name the workspace, so with cells the workspace's own object makes the connection. Workspace admins
 *  only, in the browser. */
import { Hono } from "hono";
import { z } from "zod";
import * as manifest from "../../integrations/github/manifest";
import { requireWorkspace } from "../../services/access";
import { Forbidden, Invalid } from "../../services/errors";
import type { HonoEnv } from "../app";
import { actorOf } from "../deps";
import { body, uuidParam } from "../validate";
import * as connections from "../../integrations/connections";

export const router = new Hono<HonoEnv>();

const StartIn = z.object({
  app_name: z.string().max(100).nullable().optional(),
  organization: z.string().max(100).nullable().optional(),
  name: z.string().max(200).nullable().optional(),
  usable_by: z.string().max(20).optional(),
  read_only: z.boolean().optional(),
});
const CompleteIn = z.object({ state: z.string().max(4000), code: z.string().max(500).default("") });

function admin(c: Parameters<typeof actorOf>[0]) {
  const act = actorOf(c);
  if (act.type === "api") throw new Forbidden("Manage integrations from Settings → Integrations");
  const workspaceId = uuidParam(c, "workspace_id");
  requireWorkspace(c.get("ctx"), workspaceId, act, "admin");
  return { act, workspaceId };
}

/** The form for GitHub: post `manifest` to `action_url` from the browser. */
router.post("/workspaces/:workspace_id/integrations/github/manifest", async (c) => {
  const { act, workspaceId } = admin(c);
  const b = await body(c, StartIn);
  return c.json(await manifest.startManifest(c.get("ctx"), workspaceId, act, b));
});

/** The callback page posts what GitHub sent back. Then open `authorize_url` to install the app. The workspace comes
 *  from the state after its MAC is checked: the page never builds a path from the state. With cells the home finds the
 *  workspace's cell from the state (saas/cells/forward.ts `bodyTarget`). */
router.post("/integrations/github/manifest/complete", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  if (act.type === "api") throw new Forbidden("Manage integrations from Settings → Integrations");
  const b = await body(c, CompleteIn);
  const workspaceId = await manifest.verifiedManifestWorkspace(ctx, b.state);
  if (!workspaceId) throw new Invalid("This GitHub app setup has expired or was already used: start again");
  requireWorkspace(ctx, workspaceId, act, "admin");
  const r = await manifest.completeManifest(ctx, workspaceId, act, b.state, b.code);
  return c.json({ connection: await connections.serialize(ctx, r.connection, { admin: true }), authorize_url: r.authorize_url }, 201);
});
