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

export interface JobOptions {
  /** Called when `housekeeping` marks a job of this kind as failed because the Worker stopped while the job ran (the
   *  handler did not return, so it could not record the failure itself). Synchronous database work only. */
  interrupted?: (ctx: Ctx, payload: Record<string, any>, job: JobRow) => void;
  /** The handler is safe to run again from the start after the Worker stopped in the middle of it (a deploy, an
   *  eviction): a second run does not repeat an effect that the first run already had. Such a job gets
   *  MAX_RESTARTS more runs that do not count as attempts. Default: off. */
  restartable?: boolean;
  /** Called by `housekeeping` for every job of this kind that the Worker stopped while it ran, whatever happens to the
   *  job next (it runs again or fails). Clean up what the cut run left half done. Synchronous database work only. */
  cutShort?: (ctx: Ctx, payload: Record<string, any>, job: JobRow) => void;
}

export const JOB_HANDLERS = new Map<string, JobHandler>();
export const JOB_OPTIONS = new Map<string, JobOptions>();

export function registerJob(kind: string, handler: JobHandler, opts: JobOptions = {}): void {
  JOB_HANDLERS.set(kind, handler);
  JOB_OPTIONS.set(kind, opts);
}

/** The payload key that counts how often the Worker stopped while the job ran. It is not an attempt: an attempt is a
 *  run that ended with an error. The runner owns this key; `keepPayload` keeps it. */
export const INTERRUPTED_KEY = "_interrupted";
/** Runs that a `restartable` job gets back after interruptions. One: a deploy or an eviction is rare, and a job that
 *  stops its own alarm each time (memory, CPU limit) must not run for ever. */
export const MAX_RESTARTS = 1;

const AFTER_HOUSEKEEPING: ((ctx: Ctx) => void)[] = [];

/** Register work that follows each `housekeeping` (synchronous): a module that keeps its own record of a job's state
 *  corrects the record there when the job is gone (src/backups/runs.ts). */
export function afterHousekeeping(fn: (ctx: Ctx) => void): void {
  if (!AFTER_HOUSEKEEPING.includes(fn)) AFTER_HOUSEKEEPING.push(fn);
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

/** Save a job's progress for its next attempt (the runner touches only INTERRUPTED_KEY, which stays). */
export function keepPayload(ctx: Ctx, job: JobRow, payload: Record<string, any>): void {
  const interrupted = job.payload?.[INTERRUPTED_KEY];
  ctx.db.update("job", { payload: interrupted === undefined ? payload : { ...payload, [INTERRUPTED_KEY]: interrupted } }, "id = ?", job.id);
}

/** Whether a job may run now. `TenantDO` can ask this after a request that failed: jobs that the request queued outside
 *  a transaction that rolled back are in the table, and the alarm must move for them (`TenantDO.schedule`). */
export function hasDueJob(ctx: Ctx): boolean {
  return ctx.db.value(`SELECT 1 FROM job j WHERE ${claimable(ctx)} AND j.run_at <= ? LIMIT 1`, nowIso()) !== undefined;
}

/** Whether another job is waiting to run now (a long job gives way between slices). */
export function othersWaiting(ctx: Ctx, jobId: number): boolean {
  return ctx.db.value("SELECT 1 FROM job WHERE status = 'pending' AND run_at <= ? AND id <> ? LIMIT 1", nowIso(), jobId) !== undefined;
}

/** Pending jobs that may run. Automations for one row run in event order: a `run_automations` job waits while an earlier
 *  one for the same row is unfinished (the original's handler deferred itself; here it isn't claimed). */
const CLAIMABLE = `j.status = 'pending' AND NOT (j.kind = 'run_automations' AND j.row_id IS NOT NULL AND EXISTS (
  SELECT 1 FROM job e WHERE e.kind = 'run_automations' AND e.status IN ('pending', 'running') AND e.row_id = j.row_id AND e.id < j.id))`;

/** One alarm's work stops claiming jobs after this long, and the alarm rings again at once (other events get a turn).
 *  This limit works only for jobs that wait for the network: on a deployed Worker `Date.now()` moves at I/O and not
 *  during synchronous work. The two counts below are the limits that always work. */
const BUDGET_MS = 20_000;
/** The most jobs one alarm runs. The alarm then rings again at once (`nextWake` gives the waiting job's time), and the
 *  new invocation has a new CPU limit. 100 jobs that each wait for the network stay near BUDGET_MS. */
export const MAX_JOBS_PER_ALARM = 100;
/** The most jobs in sequence that one alarm runs when none of them waited for I/O. During such a sequence the clock
 *  does not move, BUDGET_MS never passes, and all the work counts against one CPU limit (`limits.cpu_ms` in
 *  wrangler.jsonc, 300 s; 30 s is the default). A synchronous job and the settle after it can recompute up to 10,000
 *  rows (about 1 s), so 20 keeps the worst case far below the limit, also on the default. */
export const MAX_SYNC_JOBS = 20;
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

/** Jobs left `running` by an alarm that died (a deploy, an eviction, a crash). Alarms never overlap, so no such job is
 *  still at work.
 *  - A `restartable` kind goes back to pending without the loss of an attempt, at most MAX_RESTARTS times
 *    (INTERRUPTED_KEY in the payload counts them).
 *  - Any other job with an attempt left goes back to pending. The attempt stays counted (claiming counts it), so a job
 *    that kills its alarm can't loop forever.
 *  - A job with no attempt left fails. Its handler did not return, so its kind's `interrupted` hook runs.
 *  Then the `afterHousekeeping` callbacks run. A job that is done is deleted at once (`execute`); retention prunes failed ones. */
export function housekeeping(ctx: Ctx): void {
  const now = nowIso();
  for (const job of ctx.db.all<JobRow>("job", "SELECT * FROM job WHERE status = 'running'")) {
    const opts = JOB_OPTIONS.get(job.kind);
    const interruptions = Number(job.payload?.[INTERRUPTED_KEY]) || 0;
    try {
      opts?.cutShort?.(ctx, job.payload ?? {}, job);
    } catch (e) {
      console.warn(`job ${job.id} (${job.kind}): its cutShort hook failed:`, e);
    }
    if (opts?.restartable && interruptions < MAX_RESTARTS) {
      ctx.db.update("job", { status: "pending", run_at: now, locked_at: null, attempts: Math.max(0, job.attempts - 1),
        payload: { ...(job.payload ?? {}), [INTERRUPTED_KEY]: interruptions + 1 }, last_error: "Worker stopped while running the job; starting it again" },
      "id = ?", job.id);
    } else if (job.attempts >= job.max_attempts) {
      ctx.db.run("UPDATE job SET status = 'failed', finished_at = ?, locked_at = NULL, last_error = 'Worker stopped while running the job' WHERE id = ?", now, job.id);
      try {
        opts?.interrupted?.(ctx, job.payload ?? {}, job);
      } catch (e) {
        console.warn(`job ${job.id} (${job.kind}): its interrupted hook failed:`, e);
      }
    } else {
      ctx.db.run("UPDATE job SET status = 'pending', run_at = ?, locked_at = NULL, last_error = 'Worker stopped while running the job; retrying' WHERE id = ?", now, job.id);
    }
  }
  for (const fn of AFTER_HOUSEKEEPING) {
    try {
      fn(ctx);
    } catch (e) {
      console.warn("work after housekeeping failed:", e);
    }
  }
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

/** Run one claimed job and record its result. Returns whether the handler waited for I/O.
 *
 *  A timer of 0 ms tells: its callback runs only when the event loop turns, and that happens only when the handler
 *  waits for something outside (network, storage, a timer). A handler that only computes, or awaits only resolved
 *  promises, ends before the callback can run. If the callback never ran the job counts as synchronous, which is the
 *  safe side (see MAX_SYNC_JOBS). */
async function execute(ctx: Ctx, job: JobRow): Promise<boolean> {
  const handler = JOB_HANDLERS.get(job.kind);
  const now = Date.now();
  let values: Record<string, unknown> | null;
  let waited = false;
  const probe = setTimeout(() => {
    waited = true;
  }, 0);
  try {
    if (!handler) throw new Error(`No handler for job kind ${job.kind}`);
    await handler(ctx, job.payload, job);
    values = null; // done: the row is deleted below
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
  clearTimeout(probe);
  // A job that is done leaves no row: nothing reads finished jobs, and a kept row costs billed row writes twice (the
  // update now, the deletion by retention later). Failed jobs stay for retention's `failed_jobs`.
  if (values === null) {
    ctx.db.run("DELETE FROM job WHERE id = ?", job.id);
    return waited;
  }
  const sets = Object.keys(values).map((k) => `${k} = ?`).join(", ");
  ctx.db.run(`UPDATE job SET ${sets} WHERE id = ?`, ...Object.values(values).map((v) => v as string | number | null), job.id);
  return waited;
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

/** Run what is due: the jobs whose time has come, then every pass whose interval has passed.
 *
 *  The job loop ends on the first of: no job left, MAX_JOBS_PER_ALARM jobs, MAX_SYNC_JOBS jobs in sequence that did not
 *  wait for I/O, or BUDGET_MS. The counts bound the loop when the clock does not move. Jobs that are left stay pending
 *  with a time in the past, so `nextWake` asks for an alarm at once. */
export async function runDue(runner: Runner): Promise<void> {
  housekeeping(runner.ctx());
  const started = Date.now();
  let quiet = 0;
  for (let n = 0; n < MAX_JOBS_PER_ALARM && quiet < MAX_SYNC_JOBS && Date.now() - started < BUDGET_MS; n++) {
    const ctx = runner.ctx();
    const job = claim(ctx);
    if (!job) break;
    quiet = (await execute(ctx, job)) ? 0 : quiet + 1;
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
