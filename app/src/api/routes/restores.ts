/** Restore one board from a snapshot (src/backups/restore.ts), mounted at /api/v1 in both editions. The edition says
 *  where snapshots are (`edition.snapshotSources`): the hosted service's nightly exports, or a self-hosted server's own
 *  storage. An admin of the workspace restores a board they can see; an owner (superadmin) restores any board.
 *
 *  A restore is a run (src/backups/runs.ts) that a job carries out; the page polls the run. */
import { Hono, type Context } from "hono";
import { z } from "zod";
import { writeFullExport } from "../../backups/export";
import { type ListedBoard, type RestoreResult, applyBoard, listBoards, readBoard } from "../../backups/restore";
import { active, addRun, failRun, patchRun, progressOf, runOut, runs } from "../../backups/runs";
import { type SnapshotSource, findSnapshot, listSnapshots } from "../../backups/sources";
import type { Ctx } from "../../ctx";
import { nowIso } from "../../db/sql";
import { edition } from "../../edition";
import { registerJob } from "../../jobs";
import { type Board, type User, type WorkspaceMember, PRIVATE } from "../../models";
import * as audit from "../../services/audit";
import { canSeeBoard, requireWorkspace } from "../../services/access";
import { actor as makeActor } from "../../services/actor";
import { checkDbRoom } from "../../services/entitlements";
import { confirmIdentity } from "../../services/authAdmin";
import { Conflict, Forbidden, Invalid, NotFound } from "../../services/errors";
import { enqueue } from "../../services/events";
import { isSuperadmin, retention } from "../../services/instance";
import type { HonoEnv } from "../app";
import { accountUser } from "../deps";
import { body, uuidParam } from "../validate";

export const router = new Hono<HonoEnv>();
type C = Context<HonoEnv>;

export const RESTORE_BOARD_JOB = "restore_board";
/** Where the copy of a board goes before it is restored in place. The edition lists it as a source (`restore`). */
export const BEFORE_RESTORE_FOLDER = "exports/restore/";

interface Who {
  user: User;
  superadmin: boolean;
  /** Null for a superadmin who is not a member of the workspace. */
  member: WorkspaceMember | null;
}

function sources(ctx: Ctx): SnapshotSource[] {
  return edition.snapshotSources?.(ctx) ?? [];
}

/** Who may restore in this workspace: its admins, and the installation's owners. */
function restorer(c: C, workspaceId: string): Who {
  const ctx = c.get("ctx");
  const { user, actor } = accountUser(c);
  const superadmin = isSuperadmin(ctx, user.id);
  if (!ctx.db.value("SELECT 1 FROM workspace WHERE id = ?", workspaceId)) throw new NotFound("Workspace not found");
  let member: WorkspaceMember | null = null;
  try {
    member = requireWorkspace(ctx, workspaceId, actor, "admin");
  } catch (e) {
    if (!superadmin) throw e instanceof Forbidden ? new Forbidden("Only an admin of the workspace can restore a board") : e;
    member = ctx.db.one<WorkspaceMember>("workspace_member", "SELECT * FROM workspace_member WHERE workspace_id = ? AND user_id = ?", workspaceId, user.id) ?? null;
  }
  return { user, superadmin, member };
}

/** A board of a snapshot that this person may restore: one they could see then, and can see now if it still exists.
 *  A private board is its creator's (and an owner's): its content in the snapshot is as private as it was. */
function mayRestore(ctx: Ctx, who: Who, listed: ListedBoard, live: Board | undefined): boolean {
  if (listed.kind !== "board") return false;
  if (who.superadmin) return true;
  if (listed.visibility === PRIVATE && listed.created_by !== who.user.id) return false;
  if (live && live.deleted_at === null) return Boolean(who.member) && canSeeBoard(ctx, live, who.member!);
  if (live && live.visibility === PRIVATE && live.created_by !== who.user.id) return false;
  return true;
}

function snapshotParam(c: C): string {
  const id = c.req.param("snapshot_id") ?? "";
  if (!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(id)) throw new NotFound("Backup not found");
  return id;
}

async function openSnapshot(ctx: Ctx, id: string) {
  const found = findSnapshot(sources(ctx), id);
  const archive = found ? await found.source.open(found.name) : null;
  if (!archive) throw new NotFound("That backup is no longer there: it was older than the time backups are kept");
  return archive;
}

/** The snapshots a board of this workspace can be restored from, newest first, and how long unattached files are kept. */
router.get("/workspaces/:workspace_id/snapshots", async (c) => {
  const ctx = c.get("ctx");
  const wsId = uuidParam(c, "workspace_id");
  restorer(c, wsId);
  return c.json({
    snapshots: await listSnapshots(sources(ctx)),
    // A file that no item used for longer than this is deleted for good: a restore cannot bring it back.
    file_retention_days: retention(ctx).orphaned_files?.days ?? null,
  });
});

/** The boards of this workspace in one snapshot that the caller may restore. `state`: what the board is now. */
router.get("/workspaces/:workspace_id/snapshots/:snapshot_id/boards", async (c) => {
  const ctx = c.get("ctx");
  const wsId = uuidParam(c, "workspace_id");
  const who = restorer(c, wsId);
  const archive = await openSnapshot(ctx, snapshotParam(c));
  const listed = await listBoards(archive, wsId);
  const boards = listed.flatMap((b) => {
    const live = ctx.db.get<Board>("board", b.id);
    if (live && live.workspace_id !== wsId) return [];
    if (!mayRestore(ctx, who, b, live)) return [];
    return [{ id: b.id, name: b.name, items: b.items, subitems: listed.find((s) => s.parent_board_id === b.id)?.items ?? 0,
      state: !live ? "gone" : live.deleted_at ? "trashed" : "live", current_name: live?.name ?? null }];
  });
  return c.json({ time: archive.manifest.created_at, include_files: archive.manifest.include_files, boards });
});

const RestoreIn = z.object({
  board_id: z.string().uuid(),
  mode: z.enum(["copy", "replace"]),
  name: z.string().trim().max(200).nullable().optional(),
  password: z.string().default(""),
});

/** Start a restore. In place asks for the password again: it replaces what is there. */
router.post("/workspaces/:workspace_id/snapshots/:snapshot_id/restore", async (c) => {
  const ctx = c.get("ctx");
  const wsId = uuidParam(c, "workspace_id");
  const who = restorer(c, wsId);
  const snapshotId = snapshotParam(c);
  const b = await body(c, RestoreIn);
  if (b.mode === "copy") checkDbRoom(ctx); // refused at once, not later in the run (`applyBoard` asks again)
  if (b.mode === "replace") await confirmIdentity(ctx, who.user.id, b.password);
  const archive = await openSnapshot(ctx, snapshotId);
  const listed = (await listBoards(archive, wsId)).find((x) => x.id === b.board_id);
  const live = ctx.db.get<Board>("board", b.board_id);
  if (!listed || (live && live.workspace_id !== wsId) || !mayRestore(ctx, who, listed, live)) throw new NotFound("That board isn't in this backup");
  const run = ctx.db.tx(() => {
    if (runs(ctx).some((r) => r.kind === RESTORE_BOARD_JOB && active(r) && r.params.board_id === b.board_id)) throw new Conflict("That board is already being restored");
    const r = addRun(ctx, { kind: RESTORE_BOARD_JOB, by: who.user, params: { workspace_id: wsId, snapshot_id: snapshotId, snapshot_time: archive.manifest.created_at,
      board_id: b.board_id, board_name: listed.name, mode: b.mode, name: b.name || null } });
    enqueue(ctx, RESTORE_BOARD_JOB, { run_id: r.id }, { maxAttempts: 1 });
    audit.record(ctx, audit.byUser(who.user), "board.restore_started", { kind: "board", id: b.board_id, label: listed.name, workspace_id: wsId },
      { mode: b.mode, snapshot_time: archive.manifest.created_at });
    return r;
  });
  return c.json(runOut(run), 201);
});

/** The board restores of this workspace, newest first: what the page polls. */
router.get("/workspaces/:workspace_id/restores", (c) => {
  const ctx = c.get("ctx");
  const wsId = uuidParam(c, "workspace_id");
  restorer(c, wsId);
  return c.json(runs(ctx).filter((r) => r.kind === RESTORE_BOARD_JOB && r.params.workspace_id === wsId).map(runOut));
});

registerJob(RESTORE_BOARD_JOB, async (ctx, payload) => {
  const id = Number(payload.run_id);
  const run = patchRun(ctx, id, { status: "running", started_at: nowIso(), progress: "Reading the backup" });
  if (!run) return;
  try {
    const p = run.params as { workspace_id: string; snapshot_id: string; board_id: string; mode: "copy" | "replace"; name: string | null };
    // A board that was deleted for good gets its items' history back too.
    const history = p.mode === "replace" && !ctx.db.value("SELECT 1 FROM board WHERE id = ?", p.board_id);
    const snap = await readBoard(await openSnapshot(ctx, p.snapshot_id), p.workspace_id, p.board_id, { history });
    let before: string | null = null;
    if (p.mode === "replace" && ctx.db.value("SELECT 1 FROM board WHERE id = ?", p.board_id)) {
      // The board as it is now, kept like a nightly: the way back from this restore.
      patchRun(ctx, id, { progress: "Saving the board as it is now" });
      before = (await writeFullExport(ctx, { includeFiles: false, folder: BEFORE_RESTORE_FOLDER, boards: [p.board_id], progress: progressOf(ctx, id) })).folderKey;
    }
    patchRun(ctx, id, { progress: "Restoring" });
    const who = makeActor({ type: "user", user_id: run.requested_by, label: run.requested_label ?? "" });
    const result: RestoreResult = ctx.db.tx(() => applyBoard(ctx, who, p.workspace_id, snap, p.mode, { name: p.name ?? undefined }));
    patchRun(ctx, id, { status: "done", progress: null, finished_at: nowIso(), result: { ...result, saved_before: before !== null } });
  } catch (e) {
    failRun(ctx, id, e);
  }
}, { restartable: true });
