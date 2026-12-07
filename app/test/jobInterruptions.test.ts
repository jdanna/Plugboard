/** Jobs whose alarm died while they ran (a deploy, an eviction): src/jobs.ts `housekeeping` finds them `running` at the
 *  next alarm. Covers the separate count of interruptions, the one restart of a `restartable` kind, the `interrupted`
 *  hook, and the backup runs that such a job leaves behind (src/backups/runs.ts `failStoppedRuns`). */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { STOPPED_MESSAGE, addRun, failStoppedRuns, patchRun, runs } from "../src/backups/runs";
import { Ctx } from "../src/ctx";
import type { Db } from "../src/db/sql";
import type { Env, TenantInfo } from "../src/env";
import { INTERRUPTED_KEY, JOB_HANDLERS, JOB_OPTIONS, type JobRow, PASSES, housekeeping, keepPayload, registerJob, runDue } from "../src/jobs";
import { enqueue } from "../src/services/events";
import type { TenantDO } from "../src/tenant";
import { memoryDb } from "./sqlite";

let db: Db;
const ctx = () => new Ctx(db, {} as Env, { id: "t" } as unknown as TenantInfo, { background() {} } as unknown as TenantDO);
const runner = { ctx, after: () => undefined };
const savedPasses = new Map(PASSES);
const job = (kind: string) => db.one<JobRow & { last_error: string | null }>("job", "SELECT * FROM job WHERE kind = ? ORDER BY id DESC LIMIT 1", kind)!;

/** What a dead alarm leaves: the job claimed (`running`, the attempt counted) and never finished. */
function dieWhileRunning(kind: string): void {
  const j = job(kind);
  db.run("UPDATE job SET status = 'running', attempts = attempts + 1, locked_at = ? WHERE id = ?", new Date().toISOString(), j.id);
}

beforeEach(() => {
  db = memoryDb();
  PASSES.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
  PASSES.clear();
  for (const [k, v] of savedPasses) PASSES.set(k, v);
  for (const k of [...JOB_HANDLERS.keys()]) if (k.startsWith("t_")) {
    JOB_HANDLERS.delete(k);
    JOB_OPTIONS.delete(k);
  }
});

describe("a single-attempt job whose alarm died", () => {
  it("fails without a second run when its kind is not restartable, and its interrupted hook runs", async () => {
    let ran = 0;
    const seen: unknown[] = [];
    registerJob("t_once", () => void ran++, { interrupted: (_c, payload, j) => seen.push([payload.n, j.kind]) });
    enqueue(ctx(), "t_once", { n: 7 }, { maxAttempts: 1 });
    dieWhileRunning("t_once");

    await runDue(runner);
    expect(ran).toBe(0);
    expect(job("t_once")).toMatchObject({ status: "failed", attempts: 1, last_error: "Worker stopped while running the job" });
    expect(seen).toEqual([[7, "t_once"]]);
  });

  it("runs once more when its kind is restartable, and the interruption is not an attempt", async () => {
    let ran = 0;
    registerJob("t_safe", () => void ran++, { restartable: true });
    enqueue(ctx(), "t_safe", { n: 1 }, { maxAttempts: 1 });
    dieWhileRunning("t_safe");

    housekeeping(ctx());
    expect(job("t_safe")).toMatchObject({ status: "pending", attempts: 0, payload: { n: 1, [INTERRUPTED_KEY]: 1 } });

    await runDue(runner);
    expect(ran).toBe(1);
    expect(job("t_safe")).toBeUndefined(); // a job that is done leaves no row
  });

  it("gets one restart only: a second interruption fails it, so a job that kills its alarm cannot loop", () => {
    const hook = vi.fn();
    registerJob("t_safe", () => undefined, { restartable: true, interrupted: hook });
    enqueue(ctx(), "t_safe", {}, { maxAttempts: 1 });
    dieWhileRunning("t_safe");
    housekeeping(ctx());
    expect(job("t_safe").status).toBe("pending");
    expect(hook).not.toHaveBeenCalled();

    dieWhileRunning("t_safe");
    housekeeping(ctx());
    expect(job("t_safe")).toMatchObject({ status: "failed", attempts: 1 });
    expect(hook).toHaveBeenCalledTimes(1);
  });

  it("keeps the count of interruptions when the handler saves its progress", async () => {
    // Read in the handler: a job that is done leaves no row.
    let kept: unknown;
    registerJob("t_safe", (c, _p, j) => {
      keepPayload(c, j, { step: 2 });
      kept = job("t_safe").payload;
    }, { restartable: true });
    enqueue(ctx(), "t_safe", { step: 1 }, { maxAttempts: 1 });
    dieWhileRunning("t_safe");
    await runDue(runner);
    expect(kept).toEqual({ step: 2, [INTERRUPTED_KEY]: 1 });
  });

  it("a failed attempt of a restartable job still counts: an error is not an interruption", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    registerJob("t_safe", () => {
      throw new Error("no");
    }, { restartable: true });
    enqueue(ctx(), "t_safe", {}, { maxAttempts: 1 });
    await runDue(runner);
    expect(job("t_safe")).toMatchObject({ status: "failed", attempts: 1, last_error: "no" });
  });
});

describe("a job with attempts left whose alarm died", () => {
  it("goes back to pending with the attempt counted, as before", () => {
    registerJob("t_retry", () => undefined);
    enqueue(ctx(), "t_retry", {});
    dieWhileRunning("t_retry");
    housekeeping(ctx());
    expect(job("t_retry")).toMatchObject({ status: "pending", attempts: 1, last_error: "Worker stopped while running the job; retrying" });
  });

  it("a failing interrupted hook does not stop housekeeping", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    registerJob("t_once", () => undefined, { interrupted: () => {
      throw new Error("hook");
    } });
    registerJob("t_retry", () => undefined);
    enqueue(ctx(), "t_once", {}, { maxAttempts: 1 });
    enqueue(ctx(), "t_retry", {});
    dieWhileRunning("t_once");
    dieWhileRunning("t_retry");
    expect(() => housekeeping(ctx())).not.toThrow();
    expect(job("t_once").status).toBe("failed");
    expect(job("t_retry").status).toBe("pending");
  });
});

describe("a backup run whose job is gone", () => {
  /** A run and its job, as every route that starts one queues them. */
  function start(kind: string, jobKind: string): number {
    const c = ctx();
    return c.db.tx(() => {
      const r = addRun(c, { kind });
      enqueue(c, jobKind, { run_id: r.id }, { maxAttempts: 1 });
      return r.id;
    });
  }
  const run = (id: number) => runs(ctx()).find((r) => r.id === id)!;

  it("fails with a clear message at the next alarm, so the next backup, restore or download is not refused for ever", async () => {
    registerJob("t_backup", () => undefined);
    const id = start("backup", "t_backup");
    patchRun(ctx(), id, { status: "running", progress: "Writing" });
    dieWhileRunning("t_backup");

    await runDue(runner);
    expect(job("t_backup").status).toBe("failed");
    expect(run(id)).toMatchObject({ status: "failed", error: STOPPED_MESSAGE, progress: null });
    expect(run(id).finished_at).not.toBeNull();
  });

  it("stays as it is while its job waits or can still run", () => {
    registerJob("t_backup", () => undefined);
    const waiting = start("backup", "t_backup");
    expect(failStoppedRuns(ctx())).toEqual([]);
    expect(run(waiting).status).toBe("pending");
  });

  it("stays active when its kind is restartable, and the second run finishes it", async () => {
    registerJob("t_export", (c, payload) => void patchRun(c, Number(payload.run_id), { status: "done" }), { restartable: true });
    const id = start("download", "t_export");
    patchRun(ctx(), id, { status: "running" });
    dieWhileRunning("t_export");

    housekeeping(ctx());
    expect(run(id).status).toBe("running");
    await runDue(runner);
    expect(run(id).status).toBe("done");
  });

  it("fails also when the job's row is gone, and finished runs are not touched", () => {
    registerJob("t_backup", () => undefined);
    const done = start("backup", "t_backup");
    patchRun(ctx(), done, { status: "done" });
    const lost = start("restore_board", "t_backup");
    db.run("DELETE FROM job");
    expect(failStoppedRuns(ctx())).toEqual([lost]);
    expect(run(done).status).toBe("done");
    expect(run(lost)).toMatchObject({ status: "failed", error: STOPPED_MESSAGE });
  });

  it("is matched by its own id: another run's job does not keep it alive", () => {
    registerJob("t_backup", () => undefined);
    const a = start("backup", "t_backup");
    const b = start("download", "t_backup");
    db.run("DELETE FROM job WHERE json_extract(payload, '$.run_id') = ?", a);
    expect(failStoppedRuns(ctx())).toEqual([a]);
    expect(run(b).status).toBe("pending");
  });
});
