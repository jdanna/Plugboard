/** Limits that keep automations cheap (src/automations): one skipped run for a firing past the plan's runs, a firing's
 *  list of items written once, a limit on the runs that one event can start, a row that moved to another board, and
 *  schedules on trashed boards. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import "../src/automations";
import { CASCADE_PREFIX, MAX_RUNS_PER_EVENT, RUN_LIMIT_TEXT, TOO_MANY_RUNS, runAutomation } from "../src/automations/engine";
import { SLICE_MAX_ROWS, handleRunSchedule } from "../src/automations/jobs";
import * as schedule from "../src/automations/schedule";
import { Ctx } from "../src/ctx";
import type { Db } from "../src/db/sql";
import type { Env } from "../src/env";
import { type JobRow, PASSES, runDue } from "../src/jobs";
import type { Board } from "../src/models";
import { actor } from "../src/services/actor";
import { BoardService } from "../src/services/boards";
import { type DomainEvent, ROW_CREATED, enqueue } from "../src/services/events";
import { RowService } from "../src/services/rows";
import type { TenantDO } from "../src/tenant";
import { memoryDb } from "./sqlite";

let db: Db;
let n = 0;
const id = () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;
const T0 = "2026-01-01T00:00:00.000Z";
const owner = { background: () => undefined } as unknown as TenantDO;
const ctx = () => new Ctx(db, {} as Env, { id: "t1", slug: "t", origin: "https://t.example", status: "active" }, owner);
const saved = new Map(PASSES);
let ws = "";
let user = "";

function addBoard(name: string): Board {
  const b = db.insert("board", { id: id(), workspace_id: ws, name, kind: "board", position: n, created_at: T0, updated_at: T0 }) as unknown as Board;
  db.insert("board_group", { id: id(), board_id: b.id, name: "G", position: 0, created_at: T0, updated_at: T0 });
  db.insert("field", { id: id(), board_id: b.id, name: "Name", type: "text", config: {}, position: 0, is_primary: true, created_at: T0, updated_at: T0 });
  return b;
}

function addRows(b: Board, count: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < count; i++) {
    const rid = id();
    db.insert("row", { id: rid, number: db.next("row_number"), board_id: b.id, position: i, data: {}, created_at: T0, updated_at: T0 });
    out.push(rid);
  }
  return out;
}

function addAutomation(b: Board, trigger: Record<string, unknown>, actions: Record<string, unknown>[], extra: Record<string, unknown> = {}): string {
  const aid = id();
  db.insert("automation", { id: aid, board_id: b.id, name: `A${n}`, enabled: true, trigger, conditions: [], actions, created_by: user,
    run_count: 0, created_at: T0, updated_at: T0, ...extra });
  return aid;
}

function limitRuns(runs: number): void {
  db.setMeta("entitlements", { plan: "p", seats: 10, storage_bytes: 0, automation_runs_per_month: runs, api_requests_per_minute: 0,
    features: {}, flags: {}, updated_at: T0 });
}

const EVERY_5 = { type: "schedule", schedule: { mode: "interval", every: 5, unit: "minutes" } };
const NOTHING = [{ type: "add_comment", body: "hi" }];

/** A `run_schedule` job as the schedules pass queues it. */
function firingJob(aid: string, at: string): JobRow {
  enqueue(ctx(), schedule.JOB, { automation_id: aid, at });
  return db.one<JobRow>("job", "SELECT * FROM job ORDER BY id DESC LIMIT 1")!;
}

const runs = (aid: string) => db.raw<{ status: string; error: string | null; row_id: string | null }>(
  "SELECT status, error, row_id FROM automation_run WHERE automation_id = ? ORDER BY id", aid);

beforeEach(() => {
  db = memoryDb();
  user = id();
  ws = id();
  db.insert("user", { id: user, name: "Ana", email: "ana@x.test", emailVerified: 1, createdAt: T0, updatedAt: T0 });
  db.insert("workspace", { id: ws, name: "W", created_at: T0, updated_at: T0 });
  db.insert("workspace_member", { id: id(), workspace_id: ws, user_id: user, role: "admin", created_at: T0 });
  // Only the jobs run here, not the hourly passes.
  PASSES.clear();
});

afterEach(() => {
  PASSES.clear();
  for (const [k, v] of saved) PASSES.set(k, v);
});

describe("a scheduled firing past the plan's monthly runs", () => {
  it("writes one skipped run for the firing, not one per item", async () => {
    const b = addBoard("B");
    addRows(b, 50);
    const aid = addAutomation(b, EVERY_5, NOTHING);
    limitRuns(5);
    db.setMeta(`usage:runs:${new Date().toISOString().slice(0, 7)}`, 5);
    const job = firingJob(aid, T0);
    await handleRunSchedule(ctx(), job.payload, job);
    expect(runs(aid)).toEqual([{ status: "skipped", error: RUN_LIMIT_TEXT, row_id: null }]);
    // The firing did not read the board's items.
    expect(db.one<JobRow>("job", "SELECT * FROM job WHERE id = ?", job.id)!.payload.rows).toBeUndefined();
    // A retry writes nothing more.
    await handleRunSchedule(ctx(), job.payload, job);
    expect(runs(aid)).toHaveLength(1);
  });

  it("stops with one skipped run when the runs are used up during the firing", async () => {
    const b = addBoard("B");
    addRows(b, 30);
    const aid = addAutomation(b, EVERY_5, NOTHING);
    limitRuns(10);
    const job = firingJob(aid, T0);
    await handleRunSchedule(ctx(), job.payload, job);
    const all = runs(aid);
    expect(all.filter((r) => r.status === "success")).toHaveLength(10);
    expect(all.filter((r) => r.status === "skipped")).toEqual([{ status: "skipped", error: RUN_LIMIT_TEXT, row_id: null }]);
    expect(all).toHaveLength(11);
  });
});

describe("a scheduled firing's list of items", () => {
  it("is written once; only a small place in it moves, and it is removed at the end", async () => {
    const b = addBoard("B");
    const rows = addRows(b, SLICE_MAX_ROWS + 30);
    const aid = addAutomation(b, EVERY_5, NOTHING);
    const job = firingJob(aid, T0);
    // The first slice ends after at most SLICE_MAX_ROWS items (sooner when other jobs wait) and gives way (Defer).
    await expect(handleRunSchedule(ctx(), job.payload, job)).rejects.toThrow(/giving way/);
    const kept = db.one<JobRow>("job", "SELECT * FROM job WHERE id = ?", job.id)!;
    expect(kept.payload.rows).toEqual(rows);
    const place = schedule.cursorOf(ctx(), job.id);
    expect(place).toBeGreaterThan(0);
    expect(place).toBeLessThanOrEqual(SLICE_MAX_ROWS);
    expect(runs(aid)).toHaveLength(place);
    db.run("DELETE FROM job WHERE id <> ?", job.id); // the comments' jobs: so the next slice need not give way
    // The next attempts start at the place, and the list is still the whole list.
    for (let i = 0; i < 20; i++) {
      try {
        await handleRunSchedule(ctx(), kept.payload, kept);
        break;
      } catch {
        db.run("DELETE FROM job WHERE id <> ?", job.id);
      }
    }
    expect(runs(aid)).toHaveLength(rows.length);
    expect(new Set(runs(aid).map((r) => r.row_id))).toEqual(new Set(rows));
    expect(db.one<JobRow>("job", "SELECT * FROM job WHERE id = ?", job.id)!.payload.rows).toEqual(rows);
    expect(db.meta(schedule.CURSOR_PREFIX + job.id)).toBeUndefined();
  });

  it("a place whose job is gone is removed by the schedules pass", async () => {
    db.setMeta(`${schedule.CURSOR_PREFIX}999`, 5);
    await schedule.duePass(ctx());
    expect(db.meta(`${schedule.CURSOR_PREFIX}999`)).toBeUndefined();
  });
});

describe("the runs that one event starts", () => {
  it(`stop at ${MAX_RUNS_PER_EVENT} with one skipped run that says why`, async () => {
    const b = addBoard("B");
    // Five automations that each add a row when a row is added: about 5·4^4 runs from one row without the limit.
    const ids = [1, 2, 3, 4, 5].map(() => addAutomation(b, { type: "row_created" }, [{ type: "create_row", board_id: b.id, values: {} }]));
    const c = ctx();
    db.tx(() => new RowService(c, actor({ type: "user", user_id: user, label: "Ana" })).create(b, {}));
    const runner = { ctx, after: () => undefined };
    for (let i = 0; i < 200 && db.value("SELECT 1 FROM job WHERE status = 'pending' AND kind = 'run_automations' LIMIT 1") !== undefined; i++) {
      await runDue(runner);
    }
    expect(db.value("SELECT COUNT(*) FROM job WHERE status = 'pending'")).toBe(0);
    const all = db.raw<{ status: string; error: string | null }>("SELECT status, error FROM automation_run WHERE automation_id IN (SELECT value FROM json_each(?))", JSON.stringify(ids));
    const stopped = all.filter((r) => r.error === TOO_MANY_RUNS);
    expect(stopped).toEqual([{ status: "skipped", error: TOO_MANY_RUNS }]);
    // The root event's own 5 runs, then MAX_RUNS_PER_EVENT from the events the automations made.
    expect(all.filter((r) => r.status === "success")).toHaveLength(5 + MAX_RUNS_PER_EVENT);
    const counter = db.raw<{ key: string }>("SELECT key FROM _meta WHERE key LIKE ?", `${CASCADE_PREFIX}%`);
    expect(counter).toHaveLength(1);
  }, 60_000);

  it("the jobs of a step get the root event; an event of a person has no counter", async () => {
    const b = addBoard("B");
    const [row] = addRows(b, 1);
    const aid = addAutomation(b, { type: "row_created" }, [{ type: "create_row", board_id: b.id, values: {} }]);
    addAutomation(b, { type: "row_created" }, NOTHING); // so that the new row's event queues a job
    const event: DomainEvent = { id: "root-event", type: ROW_CREATED, workspace_id: ws, board_id: b.id, row_id: row, data: {},
      actor: actor({ type: "user", user_id: user, label: "Ana" }), occurred_at: T0 };
    await runAutomation(ctx(), aid, event);
    const jobs = db.raw<{ payload: string }>("SELECT payload FROM job WHERE kind = 'run_automations'").map((j) => JSON.parse(j.payload));
    expect(jobs).toHaveLength(1);
    expect(jobs[0].root).toBe("root-event");
    expect(db.raw("SELECT key FROM _meta WHERE key LIKE ?", `${CASCADE_PREFIX}%`)).toEqual([]);
  });
});

describe("a row that another automation moved to another board", () => {
  it("is skipped by the first board's automation", async () => {
    const b = addBoard("B");
    const other = addBoard("Other");
    const [row] = addRows(other, 1);
    const aid = addAutomation(b, { type: "row_created" }, NOTHING);
    const event: DomainEvent = { id: "e1", type: ROW_CREATED, workspace_id: ws, board_id: b.id, row_id: row, data: {},
      actor: actor({ type: "user", user_id: user, label: "Ana" }), occurred_at: T0 };
    const run = await runAutomation(ctx(), aid, event);
    expect(run.status).toBe("skipped");
    expect(run.log).toEqual([{ step: "trigger", status: "skipped", message: "The row moved to another board" }]);
    expect(db.value("SELECT COUNT(*) FROM row_comment")).toBe(0);
  });
});

describe("a schedule on a trashed board", () => {
  it("wakes the customer one time at most, then not until the board is restored", async () => {
    const b = addBoard("B");
    const soon = new Date(Date.now() - 1000).toISOString();
    const aid = addAutomation(b, EVERY_5, NOTHING, { next_run_at: soon });
    const c = ctx();
    const boards = new BoardService(c, actor({ type: "user", user_id: user, label: "Ana" }));
    db.tx(() => boards.delete(db.get<Board>("board", b.id)!));
    // Its time is still set: the pass runs then, clears it, and fires nothing.
    expect(schedule.nextDue(c, undefined)).toBe(Date.parse(soon));
    expect(await schedule.duePass(c)).toBe(0);
    expect(db.value("SELECT next_run_at FROM automation WHERE id = ?", aid)).toBeNull();
    expect(db.value("SELECT COUNT(*) FROM job WHERE kind = ?", schedule.JOB)).toBe(0);
    const lastRun = new Date().toISOString();
    expect(schedule.nextDue(c, lastRun)).toBeNull();
    // The restore writes the board's updated_at: the pass gives the schedule a new time in the future, and fires nothing.
    await new Promise((r) => setTimeout(r, 5));
    db.tx(() => boards.restore(db.get<Board>("board", b.id)!));
    expect(schedule.nextDue(c, lastRun)! - Date.now()).toBeLessThanOrEqual(10);
    await schedule.duePass(c);
    expect(Date.parse(db.value<string>("SELECT next_run_at FROM automation WHERE id = ?", aid)!)).toBeGreaterThan(Date.now());
    expect(db.value("SELECT COUNT(*) FROM job WHERE kind = ?", schedule.JOB)).toBe(0);
  });
});
