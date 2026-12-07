/** "Download everything": a full export of the installation (src/backups/export.ts) as one tar file, for its owners.
 *  A run (src/backups/runs.ts) whose file a job writes to R2, streamed back by `/downloads/:run_id/file`, deleted after
 *  a day. Both editions mount these routes on their `/instance/backups` router (`downloadRoutes`). */
import * as audit from "../services/audit";
import type { Context, Hono } from "hono";
import { z } from "zod";
import type { HonoEnv } from "../api/app";
import { body } from "../api/validate";
import type { Ctx } from "../ctx";
import { nowIso } from "../db/sql";
import { registerJob } from "../jobs";
import type { User } from "../models";
import { verifyPassword } from "../services/authAdmin";
import { Conflict, Invalid, NotFound } from "../services/errors";
import { enqueue } from "../services/events";
import { r2Key } from "../storage";
import { EXPORTS, deleteExport, writeFullExport } from "./export";
import { type Run, addRun, failRun, patchRun, progressOf, runOut, runs, saveRuns } from "./runs";

export const EXPORT_JOB = "tenant_export";
/** Deletes a download's file when it expires (`expire`). */
export const EXPIRE_JOB = "expire_download";
export const DOWNLOAD_HOURS = 24;

/** Downloads past their day: their files go, and they leave the list of downloads (the run stays in the history). */
export function expire(ctx: Ctx): Run[] {
  const list = runs(ctx);
  const now = nowIso();
  let changed = false;
  for (const r of list) {
    const key = r.result?.key as string | undefined;
    if (r.kind === "download" && r.status === "done" && key && String(r.result.expires_at) <= now) {
      ctx.waitUntil(deleteExport(ctx, key).catch(() => undefined));
      r.result = { ...r.result, key: null };
      changed = true;
    }
  }
  if (changed) saveRuns(ctx, list);
  return list;
}


function runId(c: Context<HonoEnv>): number {
  const raw = c.req.param("run_id") ?? "";
  if (!/^-?\d+$/.test(raw)) throw new NotFound("Run not found");
  return Number(raw);
}

const DownloadIn = z.object({
  password: z.string().default(""),
  // The original encrypted the file with this. The export isn't encrypted (see the module's notes), so it's optional and unused.
  passphrase: z.string().nullable().optional(),
  include_files: z.boolean().default(true),
});

registerJob(EXPORT_JOB, async (ctx, payload) => {
  const id = Number(payload.run_id);
  const run = patchRun(ctx, id, { status: "running", started_at: nowIso(), progress: "Starting" });
  if (!run) return; // cancelled before it started
  try {
    const out = await writeFullExport(ctx, { includeFiles: run.params.include_files !== false, progress: progressOf(ctx, id) });
    const kept = patchRun(ctx, id, { status: "done", progress: null, finished_at: nowIso(),
      result: { key: out.key, filename: out.filename, size: out.bytes, encrypted: false,
        expires_at: new Date(Date.now() + DOWNLOAD_HOURS * 3600_000).toISOString() } });
    if (!kept) await deleteExport(ctx, out.key); // its run was removed meanwhile
    // The original's worker dropped a download within seconds of its expiry; here a job does, at that moment, so the
    // file doesn't wait for someone to open the backups page.
    else enqueue(ctx, EXPIRE_JOB, { run_id: id }, { delay: DOWNLOAD_HOURS * 3600 + 1 });
  } catch (e) {
    failRun(ctx, id, e);
  }
}, { restartable: true });

registerJob(EXPIRE_JOB, (ctx) => {
  expire(ctx);
});

/** Adds the download routes to an `/instance/backups` router. `superadmin` checks the caller and returns the user. */
export function downloadRoutes(router: Hono<HonoEnv>, superadmin: (c: Context<HonoEnv>) => User): void {
  /** Prepare a full export of this customer's data (src/backups/export.ts). The file is NOT encrypted: `passphrase` is
   *  accepted, for the web client's form, and ignored (`result.encrypted` is false). */
  router.post("/instance/backups/downloads", async (c) => {
    const ctx = c.get("ctx");
    const me = superadmin(c);
    const b = await body(c, DownloadIn);
    if ((await verifyPassword(ctx, me.id, b.password)) === false) {
      throw new Invalid("That isn't your password", { details: { fields: { password: "That isn't your password" } } });
    }
    const run = ctx.db.tx(() => {
      const list = runs(ctx);
      if (list.some((r) => r.kind === "download" && (r.status === "pending" || r.status === "running"))) throw new Conflict("A download is already being prepared");
      const r = addRun(ctx, { kind: "download", params: { include_files: b.include_files }, by: me });
      enqueue(ctx, EXPORT_JOB, { run_id: r.id }, { maxAttempts: 1 });
      audit.record(ctx, audit.byUser(me), "export.started", { kind: "export", id: String(r.id), label: "Download everything" }, { include_files: b.include_files });
      return r;
    });
    return c.json(runOut(run), 201);
  });

  /** Cancel a download that hasn't started; one that's ready is deleted. */
  router.delete("/instance/backups/runs/:run_id", async (c) => {
    const ctx = c.get("ctx");
    superadmin(c);
    const id = runId(c);
    const key = ctx.db.tx(() => {
      const list = runs(ctx);
      const run = list.find((r) => r.id === id);
      if (!run) throw new NotFound("Run not found");
      if (run.status === "pending") {
        saveRuns(ctx, list.filter((r) => r !== run));
        return null;
      }
      if (run.kind === "download" && run.status === "done") {
        const k = (run.result?.key as string | null) ?? null;
        saveRuns(ctx, list.filter((r) => r !== run));
        return k;
      }
      throw new Conflict(run.status === "running" ? "It has already started" : "There's nothing to cancel");
    });
    if (key) await deleteExport(ctx, key);
    return c.body(null, 204);
  });

  router.get("/instance/backups/downloads/:run_id/file", async (c) => {
    const ctx = c.get("ctx");
    superadmin(c);
    const run = expire(ctx).find((r) => r.id === runId(c));
    const key = run?.result?.key as string | undefined;
    if (!run || run.kind !== "download" || run.status !== "done" || !key || !key.startsWith(EXPORTS)) throw new NotFound("That download isn't available");
    const obj = await ctx.env.FILES.get(r2Key(ctx, key));
    if (!obj) throw new NotFound("That download isn't available");
    const filename = String(run.result.filename ?? "plugboard-export.tar").replace(/[^A-Za-z0-9._-]/g, "_");
    return new Response(obj.body, {
      headers: { "Content-Type": "application/x-tar", "Content-Disposition": `attachment; filename="${filename}"`, "Cache-Control": "no-store",
        "Content-Length": String(obj.size) },
    });
  });
}
