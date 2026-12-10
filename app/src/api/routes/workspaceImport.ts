/** Import → Another workspace (services/workspaceImport/): copy boards, notebooks and panes from another workspace of
 *  the same organization into this one. The person must be able to make pages here (member) and be a member of the
 *  other workspace. They copy only the pages they can see there. An API key that is limited to one workspace reaches
 *  no other workspace, so it has no source. */
import { Hono } from "hono";
import { z } from "zod";
import { requireWorkspace } from "../../services/access";
import { NotFound } from "../../services/errors";
import { check as rateLimit } from "../../services/ratelimit";
import { MAX_PAGES, chosenOf, startImport } from "../../services/workspaceImport/importer";
import { allRuns, getRun, runOut } from "../../services/workspaceImport/runs";
import { callerOf, sourceFor, sourceWorkspaces } from "../../services/workspaceImport/source";
import type { HonoEnv } from "../app";
import { actorOf } from "../deps";
import { body, uuidParam } from "../validate";
import { uuidStr } from "./rows";

export const router = new Hono<HonoEnv>();

const PER_MINUTE = 20;
const ids = z.array(uuidStr).max(MAX_PAGES).default([]);
const WorkspaceImportIn = z.object({
  source_workspace_id: uuidStr,
  board_ids: ids,
  notebook_ids: ids,
  pane_ids: ids,
  include_comments: z.boolean().default(true),
  include_files: z.boolean().default(true),
  include_automations: z.boolean().default(true),
});

/** The other workspaces that the caller is a member of. Empty: the page does not offer this import. */
router.get("/workspaces/:workspace_id/import/workspace/sources", (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const workspaceId = uuidParam(c, "workspace_id");
  requireWorkspace(ctx, workspaceId, act, "member");
  return c.json(sourceWorkspaces(ctx, workspaceId, act));
});

/** What the caller can copy out of another workspace: its folders, and the boards, notebooks and panes they see. */
router.get("/workspaces/:workspace_id/import/workspace/sources/:source_id/pages", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const workspaceId = uuidParam(c, "workspace_id");
  const sourceId = uuidParam(c, "source_id");
  requireWorkspace(ctx, workspaceId, act, "member");
  if (sourceId === workspaceId) throw new NotFound("Workspace not found");
  rateLimit(ctx, `wsimport:${act.user_id}`, PER_MINUTE * 3);
  return c.json(await sourceFor(ctx, sourceId).pages(callerOf(act)));
});

/** Start an import. The import is a job: the answer is the run (202), and the page polls it. One import per person at
 *  a time. */
router.post("/workspaces/:workspace_id/import/workspace", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const workspaceId = uuidParam(c, "workspace_id");
  const b = await body(c, WorkspaceImportIn);
  requireWorkspace(ctx, workspaceId, act, "member");
  rateLimit(ctx, `wsimport:${act.user_id}`, PER_MINUTE);
  const run = await startImport(ctx, act, workspaceId, b.source_workspace_id, chosenOf(b),
    { comments: b.include_comments, files: b.include_files, automations: b.include_automations });
  return c.json(runOut(run), 202);
});

/** The caller's imports from other workspaces into this workspace, the newest first. */
router.get("/workspaces/:workspace_id/import/workspace/runs", (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const workspaceId = uuidParam(c, "workspace_id");
  requireWorkspace(ctx, workspaceId, act, "member");
  return c.json(allRuns(ctx).filter((r) => r.workspace === workspaceId && r.user === act.user_id).map(runOut));
});

/** One import of the caller: its step and progress while it runs, then its results, or its error. */
router.get("/workspaces/:workspace_id/import/workspace/runs/:run_id", (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const workspaceId = uuidParam(c, "workspace_id");
  requireWorkspace(ctx, workspaceId, act, "member");
  const run = getRun(ctx, uuidParam(c, "run_id"));
  if (!run || run.workspace !== workspaceId || run.user !== act.user_id) throw new NotFound("Import not found");
  return c.json(runOut(run));
});
