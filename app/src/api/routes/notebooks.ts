/** api/routes/notebooks.py, mounted at /api/v1: notebooks (Markdown pages; services/notebooks.ts). */
import { Hono } from "hono";
import { z } from "zod";
import { ids } from "../../db/sql";
import type { Notebook, StoredFile } from "../../models";
import * as audit from "../../services/audit";
import { Visibility, requireNotebook, requireWorkspace } from "../../services/access";
import { canReadFile } from "../../services/files";
import { Uuid } from "../../services/layouts";
import * as nav from "../../services/nav";
import { NotebookService, notebookDetail, notebookSummary, resolveIds, resolveRefs, tokens } from "../../services/notebooks";
import type { HonoEnv } from "../app";
import { actorOf } from "../deps";
import { body, uuidParam } from "../validate";

export const router = new Hono<HonoEnv>();

const VisibilityIn = z.enum(["workspace", "private"]);

const NotebookIn = z.object({
  name: z.string().default("Untitled notebook"),
  color: z.string().nullable().optional(),
  folder_id: Uuid.nullable().optional(),
  visibility: VisibilityIn.default("workspace"),
  body: z.string().default(""),
});

const NotebookPatch = z.object({
  name: z.string().nullable().optional(),
  color: z.string().nullable().optional(),
  folder_id: Uuid.nullable().optional(),
  position: z.number().nullable().optional(),
  visibility: VisibilityIn.nullable().optional(),
  body: z.string().nullable().optional(),
  version: z.number().int().nullable().optional(),
});

const RefsIn = z.object({ text: z.string().max(500_000) });

/** Notebooks the caller can see, without bodies. */
router.get("/workspaces/:workspace_id/notebooks", (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const wsId = uuidParam(c, "workspace_id");
  const m = requireWorkspace(ctx, wsId, act);
  const vis = Visibility.load(ctx, wsId, m);
  const list = ctx.db.all<Notebook>("notebook",
    `SELECT id, workspace_id, name, color, position, folder_id, visibility, own_visibility, created_by, updated_by, deleted_at, created_at, updated_at
       FROM notebook WHERE workspace_id = ? AND deleted_at IS NULL ORDER BY position, created_at`, wsId);
  return c.json(nav.ordered(list.filter((nb) => vis.seesNotebook(nb)).map(notebookSummary), nav.mine(ctx, wsId, act)));
});

router.post("/workspaces/:workspace_id/notebooks", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const wsId = uuidParam(c, "workspace_id");
  const b = await body(c, NotebookIn);
  return c.json(ctx.db.tx(() => {
    requireWorkspace(ctx, wsId, act, "member");
    const nb = new NotebookService(ctx, act).create(wsId, b.name, { color: b.color, folderId: b.folder_id, visibility: b.visibility, body: b.body });
    audit.record(ctx, act, "notebook.created", { kind: "notebook", id: nb.id, label: nb.name, workspace_id: nb.workspace_id });
    return notebookDetail(ctx, nb, act);
  }), 201);
});

/** The body, its `version`, and `refs`: the rows, boards and files it references that the caller can see. */
router.get("/notebooks/:notebook_id", (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  return c.json(notebookDetail(ctx, requireNotebook(ctx, uuidParam(c, "notebook_id"), act), act));
});

/** What the references in some Markdown (a long text cell's) point at, as far as the caller can see: the `refs` a
 *  notebook comes with. Unlike a notebook's body, the text wasn't checked when saved, so files are named only to callers
 *  who can read them. */
router.post("/workspaces/:workspace_id/refs", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const wsId = uuidParam(c, "workspace_id");
  const b = await body(c, RefsIn);
  requireWorkspace(ctx, wsId, act);
  const refs = resolveIds(ctx, wsId, act, tokens(b.text));
  const fileIds = Object.keys(refs.files);
  if (fileIds.length) {
    const stored = ctx.db.all<StoredFile>("stored_file", "SELECT * FROM stored_file WHERE id IN (SELECT value FROM json_each(?))", ids(fileIds));
    const readable = new Set(stored.filter((f) => canReadFile(ctx, f, act)).map((f) => f.id));
    refs.files = Object.fromEntries(Object.entries(refs.files).filter(([k]) => readable.has(k)));
  }
  return c.json(refs);
});

/** Just `refs`: what an open notebook refetches when rows or pages it references change, without its body. */
router.get("/notebooks/:notebook_id/refs", (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  return c.json(resolveRefs(ctx, requireNotebook(ctx, uuidParam(c, "notebook_id"), act), act));
});

/** `position` is the notebook's place in the caller's own sidebar (services/nav.ts). */
router.patch("/notebooks/:notebook_id", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const id = uuidParam(c, "notebook_id");
  const { position, ...changes } = await body(c, NotebookPatch);
  return c.json(ctx.db.tx(() => {
    const nb = requireNotebook(ctx, id, act, { write: true });
    if (Object.keys(changes).length) new NotebookService(ctx, act).update(nb, changes);
    if (position !== null && position !== undefined) nav.place(ctx, act, "notebook", nb, position);
    return nav.own(ctx, act, notebookDetail(ctx, nb, act));
  }));
});

router.delete("/notebooks/:notebook_id", (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const id = uuidParam(c, "notebook_id");
  ctx.db.tx(() => {
    const nb = requireNotebook(ctx, id, act, { write: true });
    new NotebookService(ctx, act).delete(nb);
    audit.record(ctx, act, "notebook.trashed", { kind: "notebook", id: nb.id, label: nb.name, workspace_id: nb.workspace_id });
  });
  return c.json({ ok: true });
});

router.post("/notebooks/:notebook_id/restore", (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const id = uuidParam(c, "notebook_id");
  return c.json(ctx.db.tx(() => {
    const nb = requireNotebook(ctx, id, act, { write: true, includeDeleted: true });
    new NotebookService(ctx, act).restore(nb);
    audit.record(ctx, act, "notebook.restored", { kind: "notebook", id: nb.id, label: nb.name, workspace_id: nb.workspace_id });
    return notebookSummary(nb);
  }));
});
