/** The runs of Import → Another workspace (importer.ts): what the page polls, and where an import keeps its state
 *  between two slices of its job. There is no import table, as for the monday.com import (services/monday/runs.ts):
 *
 *  - `ws_import:<id>`: the run (`ImportRun`). It stays after the import ends, so that the page can show the result
 *    after a reload. The same person's next import into the workspace deletes it (`sweep`).
 *  - `ws_import_work:<id>:<part>`: the working state. It exists only while the import runs or while a failed import is
 *    removed.
 *  - `imports/workspace/<id>/…` in storage: the copies of the boards and pages that the source wrote. They are deleted
 *    when the import ends or when a failed import is removed. */
import type { Ctx } from "../../ctx";
import { nowIso } from "../../db/sql";
import type { Board, Notebook, Pane } from "../../models";
import type { Actor } from "../actor";
import * as audit from "../audit";
import { BoardService } from "../boards";
import { enqueue } from "../events";
import { markForCheck, objectKey } from "../files";

export const RUN = "ws_import:";
export const WORK = "ws_import_work:";
export const STAGE = "imports/workspace/";
export const IMPORT_JOB = "workspace_import";
export const UNDO_JOB = "workspace_import_undo";
/** The end of a page's name while its import runs. A page that keeps it comes from an import that did not finish. */
export const MARK = " (import not finished)";
export const STOPPED_MESSAGE = "The server stopped while the import ran.";

export interface ElementResult {
  kind: "board" | "notebook" | "pane";
  source_id: string;
  /** The new page. */
  id: string;
  name: string;
  items: number;
  subitems: number;
  comments: number;
  files: number;
  links: number;
  notes: string[];
}

export interface ImportRun {
  id: string;
  /** The workspace that the pages go into. */
  workspace: string;
  source: { id: string; name: string };
  user: string | null;
  label: string;
  status: "running" | "done" | "failed";
  message: string | null;
  done: number | null;
  total: number | null;
  /** What the import made, for the undo: boards (each subitems board before its board), notebooks, panes, folders. */
  made: { boards: string[]; notebooks: string[]; panes: string[]; folders: string[] };
  results: ElementResult[] | null;
  notes: string[];
  error: string | null;
  undone: boolean;
  at: string;
  finished_at: string | null;
}

const after = (prefix: string): string => prefix.slice(0, -1) + ";";

export function getRun(ctx: Ctx, id: string): ImportRun | undefined {
  return ctx.db.meta<ImportRun>(RUN + id);
}

export function saveRun(ctx: Ctx, run: ImportRun): void {
  ctx.db.setMeta(RUN + run.id, run);
}

/** Every run, the newest first. */
export function allRuns(ctx: Ctx): ImportRun[] {
  const rows = ctx.db.raw<{ key: string; value: string }>("SELECT key, value FROM _meta WHERE key >= ? AND key < ?", RUN, after(RUN));
  const runs = rows.map((r) => ({ ...(JSON.parse(r.value) as ImportRun), id: r.key.slice(RUN.length) }));
  return runs.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
}

/** The run ids that a job of this kind can still work on. */
export function liveJobs(ctx: Ctx, kind: string): Set<string> {
  const live = new Set<string>();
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

export function dropWork(ctx: Ctx, id: string): void {
  ctx.db.run("DELETE FROM _meta WHERE key >= ? AND key < ?", `${WORK}${id}:`, after(`${WORK}${id}:`));
}

// ── the copies in storage ──

/** The storage prefix of a run (under the customer's prefix): the source writes there. */
export const stagePrefix = (id: string): string => `${STAGE}${id}/`;

export async function staged<T>(ctx: Ctx, key: string): Promise<T> {
  const o = await ctx.env.FILES.get(objectKey(ctx, key));
  if (!o) throw new Error("Import from another workspace: a stored copy is gone");
  return (await o.json()) as T;
}

/** Delete the copies of a run. */
export async function dropStage(ctx: Ctx, id: string): Promise<void> {
  const prefix = objectKey(ctx, stagePrefix(id));
  for (let n = 0; n < 1000; n++) {
    const found = await ctx.env.FILES.list({ prefix, limit: 1000 });
    if (!found.objects.length) return;
    await ctx.env.FILES.delete(found.objects.map((o) => o.key));
  }
}

// ── ends ──

/** The import failed: record it, and queue the job that removes what the import made. Synchronous. */
export function failRun(ctx: Ctx, id: string, message: string): void {
  ctx.db.tx(() => {
    const run = getRun(ctx, id);
    if (!run || run.status !== "running") return;
    saveRun(ctx, { ...run, status: "failed", error: message.slice(0, 2000), undone: false, message: null, done: null, total: null, finished_at: nowIso() });
    enqueue(ctx, UNDO_JOB, { run: id });
    audit.record(ctx, { type: "user", user_id: run.user, label: run.label }, "import.failed",
      { kind: "import", id: run.id, label: `Workspace “${run.source.name}”`, workspace_id: run.workspace }, { error: message.slice(0, 200) });
  });
}

/** Fail every run that is not finished and has no job that can finish it (see services/monday/runs.ts). */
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
 *  checks). A run that failed and was not removed left pages: those that still have the mark in their names go to the
 *  trash. Returns the ids of the runs that can still have copies in storage. */
export function sweep(ctx: Ctx, actor: Actor, workspaceId: string): string[] {
  const left: string[] = [];
  for (const run of allRuns(ctx)) {
    if (run.workspace !== workspaceId || run.user !== actor.user_id) continue;
    if (run.status !== "done" && !(run.status === "failed" && run.undone)) {
      const bs = new BoardService(ctx, actor);
      for (const id of run.made?.boards ?? []) {
        const board = ctx.db.get<Board>("board", id);
        if (board && board.kind === "board" && !board.deleted_at && board.name.endsWith(MARK)) bs.delete(board);
      }
      const now = nowIso();
      for (const [table, list] of [["notebook", run.made?.notebooks ?? []], ["pane", run.made?.panes ?? []]] as const) {
        for (const id of list) {
          const page = ctx.db.get<Notebook | Pane>(table, id);
          if (page && !page.deleted_at && page.name.endsWith(MARK)) ctx.db.update(table, { deleted_at: now, deleted_by: actor.user_id }, "id = ?", id);
        }
      }
      // The files that the run copied have no check pending: the clean-up of files looks at them again, and deletes
      // those that no page uses.
      const copied = ctx.db.raw<{ value: string }>("SELECT value FROM _meta WHERE key >= ? AND key < ?", `${WORK}${run.id}:files:`, `${WORK}${run.id}:files;`)
        .flatMap((r) => (JSON.parse(r.value) as { id: string }[]).map((f) => f.id));
      markForCheck(ctx, copied);
    }
    // A run that finished can also keep copies in storage: the end of the import deletes them after its transaction.
    left.push(run.id);
    dropWork(ctx, run.id);
    ctx.db.run("DELETE FROM _meta WHERE key = ?", RUN + run.id);
  }
  return left;
}

/** The run as the page gets it. */
export function runOut(r: ImportRun): Record<string, unknown> {
  return {
    id: r.id, workspace_id: r.workspace, source: r.source, status: r.status, message: r.message ?? null, done: r.done ?? null, total: r.total ?? null,
    results: r.results ?? null, notes: r.notes ?? [], error: r.error ?? null, undone: Boolean(r.undone), started_at: r.at, finished_at: r.finished_at ?? null,
  };
}
