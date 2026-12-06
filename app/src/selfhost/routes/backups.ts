/** api/routes/backups.py of the original, as a self-hosted Plugboard server does it: the owner adds storage of their own
 *  (src/selfhost/backups/destinations.ts), the server writes a snapshot there every night and on request
 *  (runner.ts), and restores read from it. Mounted at /api/v1 by src/selfhost/index.ts; superadmins only.
 *
 *  The shapes are those of shared-cases/openapi.json. Not offered here (422): the recovery sheet and the "previous
 *  database" of the original's full restore. A board is restored through src/api/routes/restores.ts; a workspace and the
 *  whole server through `restore/workspace` and `restore/server`. */
import { Hono, type Context } from "hono";
import { z } from "zod";
import type { HonoEnv } from "../../api/app";
import { accountUser } from "../../api/deps";
import { body, uuidParam } from "../../api/validate";
import { downloadRoutes, expire } from "../../backups/downloads";
import { active, addRun, runOut, runs } from "../../backups/runs";
import { findSnapshot, listSnapshots } from "../../backups/sources";
import type { Ctx } from "../../ctx";
import type { User } from "../../models";
import { verifyPassword } from "../../services/authAdmin";
import { Conflict, Invalid, NotFound } from "../../services/errors";
import { enqueue } from "../../services/events";
import { requireSuperadmin, retention } from "../../services/instance";
import * as mail from "../../services/mail";
import { type Destination, KINDS, createDestination, destination, destinationOut, destinationSources, destinations, patchDestination, removeDestination,
  testDestination, updateDestination } from "../backups/destinations";
import { queueSnapshot, snapshotBusy } from "../backups/runner";
import { RESTORE_SERVER_JOB } from "../backups/server";
import { RESTORE_WORKSPACE_JOB } from "../backups/workspace";
import { merge, nextRun, settings, state } from "../backups/settings";

export const router = new Hono<HonoEnv>();
type C = Context<HonoEnv>;

function superadmin(c: C): User {
  const { user } = accountUser(c);
  requireSuperadmin(c.get("ctx"), user.id);
  return user;
}

function warnings(ctx: Ctx, list: Destination[]): string[] {
  const s = settings(ctx);
  const out: string[] = [];
  const on = list.filter((d) => d.enabled);
  if (s.enabled && !on.length) out.push("Nightly backups are on, but no destination is: add or turn on one");
  const last = state(ctx).last_success_at;
  if (s.enabled && on.length && last && Date.now() - Date.parse(last) > s.alert_hours * 3_600_000) out.push(`No backup has succeeded since ${last.slice(0, 16).replace("T", " ")} UTC`);
  for (const d of on) if (d.last_error) out.push(`${d.name}: ${d.last_error}`);
  return out;
}

router.get("/instance/backups", (c) => {
  const ctx = c.get("ctx");
  superadmin(c);
  const list = destinations(ctx);
  const s = settings(ctx);
  return c.json({
    settings: s,
    next_run_at: list.some((d) => d.enabled) ? nextRun(s, state(ctx), new Date())?.toISOString() ?? null : null,
    last_success_at: state(ctx).last_success_at ?? null,
    previous: null,
    destinations: list.map(destinationOut),
    kinds: KINDS,
    runs: expire(ctx).map(runOut),
    warnings: warnings(ctx, list),
    email: mail.configured(ctx),
    // How long a file that no item uses any more is kept: a snapshot made without files cannot bring back an older one.
    file_retention_days: retention(ctx).orphaned_files?.days ?? null,
  });
});

router.patch("/instance/backups/settings", async (c) => {
  const ctx = c.get("ctx");
  superadmin(c);
  const changes = await body(c, z.object({}).passthrough());
  const next = merge(settings(ctx), changes as Record<string, unknown>);
  ctx.db.tx(() => ctx.db.setMeta("backup_settings", next));
  return c.json(next);
});

const DestinationIn = z.object({
  name: z.string().default(""),
  kind: z.string(),
  config: z.record(z.string(), z.unknown()).default({}),
  secrets: z.record(z.string(), z.unknown()).default({}),
  repo_password: z.string().nullable().optional(),
});

router.post("/instance/backups/destinations", async (c) => {
  superadmin(c);
  const d = await createDestination(c.get("ctx"), await body(c, DestinationIn));
  return c.json(destinationOut(d), 201);
});

const DestinationPatch = z.object({
  name: z.string().nullable().optional(),
  enabled: z.boolean().nullable().optional(),
  config: z.record(z.string(), z.unknown()).nullable().optional(),
  secrets: z.record(z.string(), z.unknown()).nullable().optional(),
  repo_password: z.string().nullable().optional(),
});

router.patch("/instance/backups/destinations/:destination_id", async (c) => {
  superadmin(c);
  const d = await updateDestination(c.get("ctx"), uuidParam(c, "destination_id"), await body(c, DestinationPatch));
  return c.json(destinationOut(d));
});

router.delete("/instance/backups/destinations/:destination_id", (c) => {
  const ctx = c.get("ctx");
  superadmin(c);
  const id = uuidParam(c, "destination_id");
  ctx.db.tx(() => removeDestination(ctx, id, snapshotBusy(ctx)));
  return c.body(null, 204);
});

router.post("/instance/backups/destinations/:destination_id/test", async (c) => {
  const ctx = c.get("ctx");
  superadmin(c);
  const id = uuidParam(c, "destination_id");
  const r = await testDestination(ctx, id);
  return c.json({ ...r, destination: destinationOut(destination(ctx, id)) });
});

/** The snapshots a destination holds, newest first, read from the destination each time. */
async function snapshotsOf(ctx: Ctx, d: Destination): Promise<Record<string, unknown>[]> {
  const sources = destinationSources(ctx, d);
  // A destination that cannot be read is an error here, not an empty list.
  const lists = await Promise.all(sources.map((s) => s.list()));
  const all = lists.flat().sort((a, b) => (a.time < b.time ? 1 : -1));
  if (all.length !== d.snapshots) ctx.db.tx(() => patchDestination(ctx, d.id, { snapshots: all.length }));
  return all.map((s) => ({ id: s.id, short_id: s.id.split(".")[1].slice(0, 15), time: s.time, tags: s.tags, size: s.size, manifest: null }));
}

const listRoute = async (c: C) => {
  const ctx = c.get("ctx");
  superadmin(c);
  try {
    return c.json(await snapshotsOf(ctx, destination(ctx, uuidParam(c, "destination_id"))));
  } catch (e) {
    if (e instanceof NotFound) throw e;
    throw new Invalid(e instanceof Error ? e.message : String(e));
  }
};
router.get("/instance/backups/destinations/:destination_id/snapshots", listRoute);
router.post("/instance/backups/destinations/:destination_id/snapshots/refresh", listRoute);

/** What one snapshot holds: its workspaces, with their counts. */
router.post("/instance/backups/destinations/:destination_id/snapshots/:snapshot_id/manifest", async (c) => {
  const ctx = c.get("ctx");
  superadmin(c);
  const d = destination(ctx, uuidParam(c, "destination_id"));
  const id = c.req.param("snapshot_id") ?? "";
  const sources = destinationSources(ctx, d);
  const found = findSnapshot(sources, id);
  const archive = found ? await found.source.open(found.name) : null;
  const info = (await listSnapshots(sources)).find((s) => s.id === id);
  if (!archive || !info) throw new NotFound("Snapshot not found: refresh the list");
  const m = archive.manifest;
  return c.json({ id, short_id: id.split(".")[1].slice(0, 15), time: info.time, tags: info.tags, size: info.size,
    manifest: { format: m.version, created_at: m.created_at, include_files: m.include_files, partial: Boolean(m.partial), workspaces: m.workspaces,
      database: m.database ?? null,
      files: { count: m.workspaces.reduce((n, w) => n + w.files, 0), bytes: m.workspaces.reduce((n, w) => n + w.file_bytes, 0) } } });
});

router.post("/instance/backups/run", async (c) => {
  const ctx = c.get("ctx");
  const me = superadmin(c);
  const b = await body(c, z.object({ destination_ids: z.array(z.string().uuid()).nullable().optional() }));
  const run = ctx.db.tx(() => {
    if (snapshotBusy(ctx)) throw new Conflict("A backup is already running");
    if (!destinations(ctx).some((d) => (b.destination_ids?.length ? b.destination_ids.includes(d.id) : d.enabled))) throw new Invalid("No destination is on: add one, or turn one on");
    return queueSnapshot(ctx, { trigger: "manual", by: me, destinationIds: b.destination_ids ?? null });
  });
  return c.json(runOut(run), 201);
});

const ServerRestoreIn = z.object({
  password: z.string().default(""),
  destination_id: z.string().uuid(),
  snapshot_id: z.string(),
  backup_first: z.boolean().default(true),
});

/** Start a restore of the whole server from a snapshot (src/selfhost/backups/server.ts). The page polls the run. */
router.post("/instance/backups/restore/server", async (c) => {
  const ctx = c.get("ctx");
  const me = superadmin(c);
  const b = await body(c, ServerRestoreIn);
  if ((await verifyPassword(ctx, me.id, b.password)) === false) throw new Invalid("That isn't your password", { details: { fields: { password: "That isn't your password" } } });
  const d = destination(ctx, b.destination_id);
  const sources = destinationSources(ctx, d);
  const found = findSnapshot(sources, b.snapshot_id);
  const archive = found ? await found.source.open(found.name) : null;
  if (!archive) throw new NotFound("Snapshot not found: refresh the list");
  if (!archive.manifest.database) throw new Invalid("This snapshot holds no database, so the whole server cannot be restored from it. A board can.");
  const run = ctx.db.tx(() => {
    if (runs(ctx).some((r) => (r.kind === RESTORE_SERVER_JOB || r.kind === RESTORE_WORKSPACE_JOB || r.kind === "backup") && active(r))) throw new Conflict("A backup or a restore is running: wait for it to end");
    const r = addRun(ctx, { kind: RESTORE_SERVER_JOB, by: me, params: { destination_id: d.id, destination_name: d.name, snapshot_id: b.snapshot_id,
      snapshot_time: archive.manifest.created_at, backup_first: b.backup_first } });
    enqueue(ctx, RESTORE_SERVER_JOB, { run_id: r.id }, { maxAttempts: 1 });
    return r;
  });
  return c.json({ ...runOut(run), status_token: null }, 201);
});

const WorkspaceRestoreIn = z.object({
  password: z.string().default(""),
  destination_id: z.string().uuid(),
  snapshot_id: z.string(),
  workspace_id: z.string().uuid(),
  mode: z.enum(["copy", "replace"]),
  name: z.string().trim().max(200).nullable().optional(),
  backup_first: z.boolean().default(false),
});

/** Start a restore of one workspace from a snapshot, in place or as a copy (src/selfhost/backups/workspace.ts). */
router.post("/instance/backups/restore/workspace", async (c) => {
  const ctx = c.get("ctx");
  const me = superadmin(c);
  const b = await body(c, WorkspaceRestoreIn);
  if ((await verifyPassword(ctx, me.id, b.password)) === false) throw new Invalid("That isn't your password", { details: { fields: { password: "That isn't your password" } } });
  const d = destination(ctx, b.destination_id);
  const found = findSnapshot(destinationSources(ctx, d), b.snapshot_id);
  const archive = found ? await found.source.open(found.name) : null;
  if (!archive) throw new NotFound("Snapshot not found: refresh the list");
  if (!archive.manifest.database) throw new Invalid("This snapshot holds no database, so a whole workspace cannot be restored from it. A board can.");
  const listed = archive.manifest.workspaces.find((w) => w.id === b.workspace_id);
  if (!listed) throw new NotFound("That workspace is not in this snapshot");
  const run = ctx.db.tx(() => {
    if (runs(ctx).some((r) => (r.kind === RESTORE_SERVER_JOB || r.kind === RESTORE_WORKSPACE_JOB || r.kind === "backup") && active(r))) throw new Conflict("A backup or a restore is running: wait for it to end");
    const r = addRun(ctx, { kind: RESTORE_WORKSPACE_JOB, by: me, params: { destination_id: d.id, destination_name: d.name, snapshot_id: b.snapshot_id,
      snapshot_time: archive.manifest.created_at, workspace_id: b.workspace_id, workspace_name: listed.name, mode: b.mode, name: b.mode === "copy" ? b.name || null : null,
      backup_first: b.mode === "replace" && b.backup_first } });
    enqueue(ctx, RESTORE_WORKSPACE_JOB, { run_id: r.id }, { maxAttempts: 1 });
    return r;
  });
  return c.json(runOut(run), 201);
});

downloadRoutes(router, superadmin);

// ── not offered: the original's recovery sheet, and its "previous database" after a full restore ──

const NOT_HERE = "This server doesn't offer that";
const refuse = (c: C) => {
  superadmin(c);
  throw new Invalid(NOT_HERE);
};
router.post("/instance/backups/destinations/:destination_id/recovery", refuse);
router.post("/instance/backups/previous/rollback", refuse);
router.post("/instance/backups/previous/discard", refuse);
