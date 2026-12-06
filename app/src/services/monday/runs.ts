/** The runs of the monday.com import: what the page polls, and where an import keeps its state between two slices of its
 *  job (importer.ts). There is no import table. Everything is in `_meta` and in storage:
 *
 *  - `monday_import:<id>`: the run (`ImportRun`). It stays after the import ends, so that the page can show the result
 *    after a reload. The same person's next import in the workspace deletes it (`sweep`).
 *  - `monday_work:<id>:<part>`: the working state. It exists only while the import runs or while a failed import is
 *    removed. The monday.com API key is in the part `main`, sealed (integrations/crypto.ts). The key is deleted when the
 *    import ends or fails.
 *  - `imports/monday/<id>/…` in storage: what the import read from monday.com (one object per page of items). It is
 *    deleted when the import ends or when a failed import is removed. */
import type { Ctx } from "../../ctx";
import { nowIso } from "../../db/sql";
import type { Board } from "../../models";
import type { Actor } from "../actor";
import { BoardService } from "../boards";
import { enqueue } from "../events";
import { objectKey } from "../files";

export const RUN = "monday_import:";
export const WORK = "monday_work:";
export const STAGE = "imports/monday/";
export const IMPORT_JOB = "monday_import";
export const UNDO_JOB = "monday_import_undo";
/** The end of a board's name while its import runs. A board that keeps it comes from an import that did not finish. */
export const MARK = " (import not finished)";
/** What a run says when its job is gone. */
export const STOPPED_MESSAGE = "The server stopped while the import ran.";

export interface ImportRun {
  id: string;
  workspace: string;
  user: string | null;
  label: string;
  status: "running" | "done" | "failed";
  /** The step the import is on, and how far through it (done of total) when that is counted. */
  message: string | null;
  done: number | null;
  total: number | null;
  /** The boards the import made (a subitems board after its board). An undo deletes them, the last one first. */
  boards: string[];
  results: Record<string, unknown>[] | null;
  error: string | null;
  /** A failed run: everything that the import made is deleted. */
  undone: boolean;
  at: string;
  finished_at: string | null;
}

/** The end of a range of keys that start with `prefix` (which ends with ":"). */
const after = (prefix: string): string => prefix.slice(0, -1) + ";";

export function getRun(ctx: Ctx, id: string): ImportRun | undefined {
  return ctx.db.meta<ImportRun>(RUN + id);
}

export function saveRun(ctx: Ctx, run: ImportRun): void {
  ctx.db.setMeta(RUN + run.id, run);
}

/** Every run, the newest first. Entries of the release before this one have no `status`: they are from imports that
 *  stopped with the object. */
export function allRuns(ctx: Ctx): ImportRun[] {
  const rows = ctx.db.raw<{ key: string; value: string }>("SELECT key, value FROM _meta WHERE key >= ? AND key < ?", RUN, after(RUN));
  const runs = rows.map((r) => ({ ...(JSON.parse(r.value) as ImportRun), id: r.key.slice(RUN.length) }));
  return runs.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
}

/** The run ids that a job of this kind can still work on (the job's payload holds the id in `run`). */
export function liveJobs(ctx: Ctx, kind: string): Set<string> {
  const live = new Set<string>();
  // One statement per job state, so that each one reads only the partial index of that state.
  for (const status of ["pending", "running"]) {
    for (const j of ctx.db.raw<{ run: unknown }>(`SELECT json_extract(payload, '$.run') AS run FROM job WHERE status = '${status}' AND kind = ?`, kind)) {
      if (j.run !== null && j.run !== undefined) live.add(String(j.run));
    }
  }
  return live;
}

/** Whether the run still has work: the import runs, or a job removes what a failed import made. */
export function busy(ctx: Ctx, run: ImportRun): boolean {
  if (run.status === "running") return true;
  return run.status === "failed" && !run.undone && liveJobs(ctx, UNDO_JOB).has(run.id);
}

// ── the working state ──

export function workPart<T>(ctx: Ctx, id: string, part: string): T | undefined {
  return ctx.db.meta<T>(`${WORK}${id}:${part}`);
}

export function setWorkPart(ctx: Ctx, id: string, part: string, value: unknown): void {
  ctx.db.setMeta(`${WORK}${id}:${part}`, value);
}

export function dropWorkPart(ctx: Ctx, id: string, part: string): void {
  ctx.db.run("DELETE FROM _meta WHERE key = ?", `${WORK}${id}:${part}`);
}

/** The names of the parts that start with `prefix`. */
export function workParts(ctx: Ctx, id: string, prefix: string): string[] {
  const start = `${WORK}${id}:${prefix}`;
  return ctx.db.raw<{ key: string }>("SELECT key FROM _meta WHERE key >= ? AND key < ? ORDER BY key", start, after(`${WORK}${id}:`))
    .map((r) => r.key).filter((k) => k.startsWith(start)).map((k) => k.slice(`${WORK}${id}:`.length));
}

/** Delete the working state of a run, and with it the sealed API key. */
export function dropWork(ctx: Ctx, id: string): void {
  ctx.db.run("DELETE FROM _meta WHERE key >= ? AND key < ?", `${WORK}${id}:`, after(`${WORK}${id}:`));
}

// ── what the import read (storage) ──

const stageKey = (ctx: Ctx, id: string, name: string): string => objectKey(ctx, `${STAGE}${id}/${name}`);

export async function stage(ctx: Ctx, id: string, name: string, value: unknown): Promise<void> {
  await ctx.env.FILES.put(stageKey(ctx, id, name), JSON.stringify(value), { httpMetadata: { contentType: "application/json" } });
}

export async function staged<T>(ctx: Ctx, id: string, name: string): Promise<T | null> {
  const o = await ctx.env.FILES.get(stageKey(ctx, id, name));
  return o ? ((await o.json()) as T) : null;
}

/** Delete everything that the run read from monday.com. */
export async function dropStage(ctx: Ctx, id: string): Promise<void> {
  const prefix = stageKey(ctx, id, "");
  for (let n = 0; n < 1000; n++) {
    const found = await ctx.env.FILES.list({ prefix, limit: 1000 });
    if (!found.objects.length) return;
    await ctx.env.FILES.delete(found.objects.map((o) => o.key));
  }
}

// ── ends ──

/** The import failed: record it, delete the API key, and queue the job that removes what the import made. Synchronous.
 *  Do not call it inside a transaction that can roll back for another reason. */
export function failRun(ctx: Ctx, id: string, message: string): void {
  ctx.db.tx(() => {
    const run = getRun(ctx, id);
    if (!run || run.status !== "running") return;
    saveRun(ctx, { ...run, status: "failed", error: message.slice(0, 2000), undone: false, message: null, done: null, total: null, finished_at: nowIso() });
    const main = workPart<Record<string, unknown>>(ctx, id, "main");
    if (main) setWorkPart(ctx, id, "main", { ...main, key: null });
    enqueue(ctx, UNDO_JOB, { run: id });
  });
}

/** Fail every run that is not finished and has no job that can finish it. The job is gone when the Worker stopped while
 *  it ran and it had no attempt left (src/jobs.ts `housekeeping` marks it failed without a call to its handler), or when
 *  a restore of the server dropped the waiting jobs. Call it only when no job is at work: `housekeeping` does. */
export function failStoppedRuns(ctx: Ctx): string[] {
  const open = ctx.db.raw<{ key: string }>("SELECT key FROM _meta WHERE key >= ? AND key < ? AND json_extract(value, '$.status') = 'running'", RUN, after(RUN))
    .map((r) => r.key.slice(RUN.length));
  if (!open.length) return [];
  const live = liveJobs(ctx, IMPORT_JOB);
  const stopped = open.filter((id) => !live.has(id));
  for (const id of stopped) failRun(ctx, id, STOPPED_MESSAGE);
  return stopped;
}

/** The earlier runs of this person in this workspace, before a new import starts. None of them is busy (the caller
 *  checks). A run that failed and was not removed (its undo job is gone too) left boards: those that still have the mark
 *  in their names go to the trash, where a person can still look at them. Returns the ids of the runs that can still
 *  have data in storage. */
export function sweep(ctx: Ctx, actor: Actor, workspaceId: string): string[] {
  const bs = new BoardService(ctx, actor);
  const left: string[] = [];
  for (const run of allRuns(ctx)) {
    if (run.workspace !== workspaceId || run.user !== actor.user_id) continue;
    if (run.status !== "done" && !(run.status === "failed" && run.undone)) {
      for (const id of run.boards ?? []) {
        const board = ctx.db.get<Board>("board", id);
        if (board && board.kind === "board" && !board.deleted_at && board.name.endsWith(MARK)) bs.delete(board);
      }
      left.push(run.id);
    }
    dropWork(ctx, run.id);
    ctx.db.run("DELETE FROM _meta WHERE key = ?", RUN + run.id);
  }
  return left;
}

/** The `MondayImportRun` shape of shared-cases/openapi.json. */
export function runOut(r: ImportRun): Record<string, unknown> {
  return { id: r.id, workspace_id: r.workspace, status: r.status, message: r.message ?? null, done: r.done ?? null, total: r.total ?? null,
    results: r.results ?? null, error: r.error ?? null, undone: Boolean(r.undone), started_at: r.at, finished_at: r.finished_at ?? null };
}
