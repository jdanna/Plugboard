/** The backup runs of this installation (downloads, restores, snapshots): a short list in `_meta` (`backup_runs`), newest
 *  first. There is no backup table. A job writes a run's progress and result; the pages poll the list. */
import type { Ctx } from "../ctx";
import { nowIso } from "../db/sql";
import { afterHousekeeping } from "../jobs";

export const RECENT_RUNS = 20;

export interface Run {
  id: number;
  kind: string;
  status: "pending" | "running" | "done" | "failed";
  trigger: string;
  params: Record<string, any>;
  result: Record<string, any>;
  progress: string | null;
  error: string | null;
  requested_by: string | null;
  requested_label: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

export const active = (r: Run): boolean => r.status === "pending" || r.status === "running";

export function runs(ctx: Ctx): Run[] {
  return ctx.db.meta<Run[]>("backup_runs") ?? [];
}

/** Keeps the newest RECENT_RUNS, and every run that is not finished. */
export function saveRuns(ctx: Ctx, list: Run[]): void {
  ctx.db.setMeta("backup_runs", list.filter((r, i) => i < RECENT_RUNS || active(r)));
}

/** A new pending run at the head of the list. Call it inside the `ctx.db.tx` that queues its job. */
export function addRun(ctx: Ctx, values: { kind: string; trigger?: string; params?: Record<string, any>; by?: { id: string; name?: string | null; email?: string | null } | null }): Run {
  const run: Run = { id: ctx.db.next("backup_run"), kind: values.kind, status: "pending", trigger: values.trigger ?? "manual", params: values.params ?? {},
    result: {}, progress: null, error: null, requested_by: values.by?.id ?? null, requested_label: values.by ? values.by.name || values.by.email || null : null,
    created_at: nowIso(), started_at: null, finished_at: null };
  saveRuns(ctx, [run, ...runs(ctx)]);
  return run;
}

export function patchRun(ctx: Ctx, id: number, patch: Partial<Run>): Run | undefined {
  const list = runs(ctx);
  const run = list.find((r) => r.id === id);
  if (!run) return undefined;
  Object.assign(run, patch);
  saveRuns(ctx, list);
  return run;
}

/** A run's progress text, written at most once a second: it is for whoever watches the page. */
export function progressOf(ctx: Ctx, id: number): (text: string) => void {
  let last = 0;
  return (text) => {
    if (Date.now() - last <= 1000) return;
    last = Date.now();
    patchRun(ctx, id, { progress: text });
  };
}

export function failRun(ctx: Ctx, id: number, e: unknown): void {
  patchRun(ctx, id, { status: "failed", progress: null, finished_at: nowIso(), error: String(e instanceof Error ? e.message : e).slice(0, 2000) });
}

/** What a run says when its job is gone. */
export const STOPPED_MESSAGE = "The server stopped while this ran. Start it again.";

/** Fail every run that is not finished and has no job that can still finish it. A run's job holds the run's id in its
 *  payload (`run_id`), whatever its kind, and is queued in the transaction that adds the run. The job is gone when the
 *  Worker stopped while it ran and it had no attempt left (src/jobs.ts `housekeeping` marks it failed without a call
 *  to its handler). Without this, the run stays "running" for ever, and the next backup, restore or download is
 *  refused. Returns the ids of the runs it failed.
 *
 *  Call it only when no job is at work: `housekeeping` does, at the start of each alarm. */
export function failStoppedRuns(ctx: Ctx): number[] {
  const open = runs(ctx).filter(active);
  if (!open.length) return [];
  // One statement per job state, so that each one reads only the partial index of that state.
  const live = new Set<number>();
  for (const status of ["pending", "running"]) {
    for (const j of ctx.db.raw<{ run_id: unknown }>(
      `SELECT json_extract(payload, '$.run_id') AS run_id FROM job WHERE status = '${status}' AND json_extract(payload, '$.run_id') IS NOT NULL`)) {
      live.add(Number(j.run_id));
    }
  }
  const stopped = open.filter((r) => !live.has(r.id)).map((r) => r.id);
  for (const id of stopped) failRun(ctx, id, STOPPED_MESSAGE);
  return stopped;
}

afterHousekeeping(failStoppedRuns);

/** The `BackupRun` shape of shared-cases/openapi.json. */
export function runOut(r: Run): Record<string, unknown> {
  return { id: r.id, kind: r.kind, status: r.status, trigger: r.trigger, destination_id: r.params?.destination_id ?? null,
    destination_name: r.params?.destination_name ?? null, params: r.params, result: r.result ?? {}, progress: r.progress, error: r.error,
    requested_by: r.requested_by, requested_label: r.requested_label, created_at: r.created_at, started_at: r.started_at, finished_at: r.finished_at };
}
