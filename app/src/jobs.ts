/** Background jobs (the original's worker.py): the `job` table plus one Durable Object alarm set to the earliest
 *  `run_at`. Modules register a handler per job kind with `registerJob`, and periodic passes (schedules, retention,
 *  integration syncs…) with `registerPass`. `runDue` (called from TenantDO.alarm) is the worker's main loop for one alarm:
 *  housekeeping, then due jobs one at a time, then due passes. `nextWake` says when the alarm must ring next.
 *
 *  Differences from the original: one job runs at a time (the original ran four), so no claim needs a lock; a job left
 *  `running` can only be one whose alarm died (alarms never overlap), so housekeeping takes it back at once instead of
 *  after ten minutes. */
import type { Ctx } from "./ctx";
import { nowIso } from "./db/sql";
import { enqueueEventJobs, eventFromDict } from "./services/events";
import { PAUSED_JOB_KINDS, jobsPaused } from "./services/entitlements";

export interface JobRow {
  id: number;
  kind: string;
  payload: Record<string, any>;
  row_id: string | null;
  ref: string | null;
  status: string;
  attempts: number;
  max_attempts: number;
  run_at: string;
  created_at: string;
}

/** A job handler. It may await network I/O; its database work must be synchronous stretches (wrap writes in
 *  `ctx.db.tx`). Throwing fails the attempt (retried with backoff until `max_attempts`). */
export type JobHandler = (ctx: Ctx, payload: Record<string, any>, job: JobRow) => Promise<void> | void;

export const JOB_HANDLERS = new Map<string, JobHandler>();

export function registerJob(kind: string, handler: JobHandler): void {
  JOB_HANDLERS.set(kind, handler);
}

/** A periodic pass. Without `due` it runs about every `everySeconds`. With `due` it runs when `due` says it has work,
 *  and `everySeconds` is only the wait after a failed run. */
export interface Pass {
  name: string;
  everySeconds: number;
  /** Does not run while the customer is suspended or cancelled (automations, webhooks, integration syncs). */
  pausable?: boolean;
  /** When the pass next has work (ms since the epoch; now or earlier: at once), or null when it has none. `lastRun` is
   *  when it last started (ISO), if ever. A pass with `due` must move its own times on when it runs (as the schedules and
   *  integrations passes do), or it runs again after MIN_GAP_MS.
   *
   *  The original's worker polled every pass every few seconds, which cost nothing on one server. A TenantDO pays for
   *  each wake, so it wakes when work is due and not to look for it. Whatever changes what `due` reads must reach
   *  `TenantDO.afterRequest` (any request that writes does) or call `TenantDO.schedule`. */
  due?: (ctx: Ctx, lastRun: string | undefined) => number | null;
  run: (ctx: Ctx) => Promise<void> | void;
}

/** The least time between two runs of a pass with `due`: a pass that fails to move its times on can't spin the alarm. */
export const MIN_GAP_MS = 5_000;

export const PASSES = new Map<string, Pass>();

export function registerPass(pass: Pass): void {
  PASSES.set(pass.name, pass);
}

/** Put the job back to run again shortly, without using up an attempt unless `refund` is off (it then fails once
 *  attempts run out, like an error, but retries without the backoff). */
export class Defer extends Error {
  readonly seconds: number;
  readonly refund: boolean;
  constructor(seconds = 1, opts: { refund?: boolean; reason?: string } = {}) {
    super(opts.reason || `deferred ${seconds}s`);
    this.seconds = seconds;
    this.refund = opts.refund ?? true;
  }
}

/** Save a job's progress for its next attempt (the runner doesn't touch the payload). */
export function keepPayload(ctx: Ctx, job: JobRow, payload: Record<string, any>): void {
  ctx.db.update("job", { payload }, "id = ?", job.id);
}

/** Whether another job is waiting to run now (a long job gives way between slices). */
export function othersWaiting(ctx: Ctx, jobId: number): boolean {
  return ctx.db.value("SELECT 1 FROM job WHERE status = 'pending' AND run_at <= ? AND id <> ? LIMIT 1", nowIso(), jobId) !== undefined;
}

/** Pending jobs that may run. Automations for one row run in event order: a `run_automations` job waits while an earlier
 *  one for the same row is unfinished (the original's handler deferred itself; here it isn't claimed). */
const CLAIMABLE = `j.status = 'pending' AND NOT (j.kind = 'run_automations' AND j.row_id IS NOT NULL AND EXISTS (
  SELECT 1 FROM job e WHERE e.kind = 'run_automations' AND e.status IN ('pending', 'running') AND e.row_id = j.row_id AND e.id < j.id))`;

/** One alarm's work stops claiming jobs after this long, and the alarm rings again at once (other events get a turn). */
const BUDGET_MS = 20_000;
const PASSES_KEY = "passes";
/** When a pass with `due` last failed (ISO, by name): it waits `everySeconds` before it tries again. */
const FAILED_KEY = "passes_failed";

/** While the customer is suspended or cancelled (services/entitlements.ts `jobsPaused`), automations, webhooks and
 *  integration syncs wait: their jobs (`PAUSED_JOB_KINDS`) stay pending and run when the customer is active again, and
 *  their passes don't run. Email, notifications, retention and the rest go on. */
const PAUSED_PASSES = new Set(["schedules", "integrations", "integration_sync"]);

function paused(ctx: Ctx): boolean {
  return jobsPaused(ctx.db);
}

/** The jobs that may be claimed now, as a WHERE clause on `j`. */
function claimable(ctx: Ctx): string {
  return paused(ctx) ? `${CLAIMABLE} AND j.kind NOT IN (${[...PAUSED_JOB_KINDS].map((k) => `'${k}'`).join(", ")})` : CLAIMABLE;
}

function passRuns(pass: Pass, isPaused: boolean): boolean {
  return !(isPaused && (pass.pausable || PAUSED_PASSES.has(pass.name)));
}

export interface Runner {
  /** A fresh context (the original opened a session per job). */
  ctx(): Ctx;
  /** Called after each job and pass with its context: sends its live messages. */
  after(ctx: Ctx): void;
}

function text(e: unknown): string {
  return String(e instanceof Error ? e.message || e.name : e).slice(0, 2000);
}

/** Jobs left `running` by an alarm that died go back to pending, or fail once they've used every attempt (claiming counts
 *  the attempt), so a job that kills its alarm can't loop forever. Finished jobs are pruned by retention. */
export function housekeeping(ctx: Ctx): void {
  const now = nowIso();
  ctx.db.run(`UPDATE job SET status = 'failed', finished_at = ?, last_error = 'Worker stopped while running the job'
              WHERE status = 'running' AND attempts >= max_attempts`, now);
  ctx.db.run(`UPDATE job SET status = 'pending', run_at = ?, locked_at = NULL, last_error = 'Worker stopped while running the job; retrying'
              WHERE status = 'running'`, now);
}

function claim(ctx: Ctx): JobRow | undefined {
  const now = nowIso();
  const job = ctx.db.one<JobRow>("job", `SELECT j.* FROM job j WHERE ${claimable(ctx)} AND j.run_at <= ? ORDER BY j.run_at, j.id LIMIT 1`, now);
  if (!job) return undefined;
  job.status = "running";
  job.attempts += 1;
  ctx.db.run("UPDATE job SET status = 'running', locked_at = ?, attempts = ? WHERE id = ?", now, job.attempts, job.id);
  return job;
}

async function execute(ctx: Ctx, job: JobRow): Promise<void> {
  const handler = JOB_HANDLERS.get(job.kind);
  const now = Date.now();
  let values: Record<string, unknown>;
  try {
    if (!handler) throw new Error(`No handler for job kind ${job.kind}`);
    await handler(ctx, job.payload, job);
    values = { status: "done", finished_at: nowIso(), last_error: null, locked_at: null };
  } catch (e) {
    if (e instanceof Defer) {
      if (e.refund || job.attempts < job.max_attempts) {
        values = { status: "pending", run_at: new Date(now + e.seconds * 1000).toISOString(), attempts: job.attempts - (e.refund ? 1 : 0), locked_at: null };
        if (!e.refund) values.last_error = text(e);
      } else values = { status: "failed", finished_at: nowIso(), last_error: text(e), locked_at: null };
    } else {
      console.warn(`job ${job.id} (${job.kind}) failed:`, e);
      if (job.attempts >= job.max_attempts) values = { status: "failed", finished_at: nowIso(), last_error: text(e), locked_at: null };
      else {
        const backoff = Math.min(3600, 10 * 3 ** (job.attempts - 1));
        values = { status: "pending", run_at: new Date(Date.now() + backoff * 1000).toISOString(), last_error: text(e), locked_at: null };
      }
    }
  }
  const sets = Object.keys(values).map((k) => `${k} = ?`).join(", ");
  ctx.db.run(`UPDATE job SET ${sets} WHERE id = ?`, ...Object.values(values).map((v) => v as string | number | null), job.id);
}

function passTimes(ctx: Ctx): Record<string, string> {
  return ctx.db.meta<Record<string, string>>(PASSES_KEY) ?? {};
}

function failedTimes(ctx: Ctx): Record<string, string> {
  return ctx.db.meta<Record<string, string>>(FAILED_KEY) ?? {};
}

/** When the pass must run next (ms since the epoch), or null when it has nothing to do. */
export function passDueAt(ctx: Ctx, pass: Pass, times = passTimes(ctx), failed = failedTimes(ctx)): number | null {
  const last = times[pass.name];
  const lastMs = last ? Date.parse(last) : Number.NaN;
  if (!pass.due) return Number.isNaN(lastMs) ? Date.now() : lastMs + pass.everySeconds * 1000;
  const at = pass.due(ctx, last);
  if (at === null || Number.isNaN(at)) return null;
  let when = at;
  if (!Number.isNaN(lastMs)) when = Math.max(when, lastMs + MIN_GAP_MS);
  const failedAt = failed[pass.name] ? Date.parse(failed[pass.name]) : Number.NaN;
  if (!Number.isNaN(failedAt)) when = Math.max(when, failedAt + pass.everySeconds * 1000);
  return when;
}

/** Run what is due: every job whose time has come (within the budget), then every pass whose interval has passed. */
export async function runDue(runner: Runner): Promise<void> {
  housekeeping(runner.ctx());
  const started = Date.now();
  while (Date.now() - started < BUDGET_MS) {
    const ctx = runner.ctx();
    const job = claim(ctx);
    if (!job) break;
    await execute(ctx, job);
    // Also after a failure: what a handler committed before it threw stays, and so do its messages.
    runner.after(ctx);
  }
  for (const pass of PASSES.values()) {
    const ctx = runner.ctx();
    if (!passRuns(pass, paused(ctx))) continue;
    const at = passDueAt(ctx, pass);
    if (at === null || at > Date.now()) continue;
    // Marked first, so a pass that kills the alarm waits its interval before it runs again.
    ctx.db.setMeta(PASSES_KEY, { ...passTimes(ctx), [pass.name]: nowIso() });
    try {
      await pass.run(ctx);
      const failed = failedTimes(ctx);
      if (pass.name in failed) {
        delete failed[pass.name];
        ctx.db.setMeta(FAILED_KEY, failed);
      }
    } catch (e) {
      console.warn(`pass ${pass.name} failed:`, e);
      if (pass.due) ctx.db.setMeta(FAILED_KEY, { ...failedTimes(ctx), [pass.name]: nowIso() });
    }
    runner.after(ctx);
  }
}

/** When the alarm must ring next (ms since the epoch): the earliest job that may run or pass that is due; null when there
 *  is nothing to wait for. */
export function nextWake(ctx: Ctx): number | null {
  let at: number | null = null;
  const take = (t: number) => {
    if (!Number.isNaN(t) && (at === null || t < at)) at = t;
  };
  if (ctx.db.value("SELECT 1 FROM job WHERE status = 'running' LIMIT 1") !== undefined) take(Date.now());
  const runAt = ctx.db.value<string | null>(`SELECT MIN(j.run_at) FROM job j WHERE ${claimable(ctx)}`);
  if (runAt) take(Date.parse(runAt));
  const times = passTimes(ctx);
  const failed = failedTimes(ctx);
  const isPaused = paused(ctx);
  for (const pass of PASSES.values()) {
    if (!passRuns(pass, isPaused)) continue;
    const due = passDueAt(ctx, pass, times, failed);
    if (due !== null) take(due);
  }
  return at;
}

// ── handlers that belong to no other module ──

/** Jobs queued before the split into run_automations / fan_out_webhooks / notify. */
registerJob("dispatch_event", (ctx, payload) => {
  enqueueEventJobs(ctx, eventFromDict(payload.event));
});

/** The original recomputed rows a write had left for later (services/computed.py `propagate`). Values compute on read
 *  here, so there is nothing to refresh; the kind stays known so such a job finishes instead of failing. */
registerJob("refresh_rows", () => {});
