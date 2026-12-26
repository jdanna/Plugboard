/** Loops that must end when the clock does not move. On a deployed Worker `Date.now()` moves at I/O and not during
 *  synchronous work, so a loop of SQL only never sees a time budget pass. `vi.useFakeTimers({ toFake: ["Date"] })` with
 *  no advance is that clock: every test here runs under it, and a loop that waits for time would never return.
 *  Covers the `kept_values` pass (src/services/computed.ts `backfill`, `propagate`) and the job runner (src/jobs.ts). */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Ctx } from "../src/ctx";
import type { Env, TenantInfo } from "../src/env";
import {
  JOB_HANDLERS, MAX_JOBS_PER_ALARM, MAX_SYNC_JOBS, MIN_GAP_MS, PASSES, type Pass, hasDueJob, nextWake, registerJob, runDue,
} from "../src/jobs";
import type { Board } from "../src/models";
import { BACKFILL_ROWS, backfill, propagate, ready, settle } from "../src/services/computed";
import { enqueue } from "../src/services/events";
import { DataGraph } from "../src/services/graph";
import type { TenantDO } from "../src/tenant";
import { T0, addRow, board, ctx, db, field, link, uid } from "./rowQueryWorld";

const PENDING = "kept_values_pending";
const NOW = Date.parse("2026-06-01T12:00:00.000Z");
const savedPasses = new Map(PASSES);
const keptValues = PASSES.get("kept_values") as Pass;
const freshCtx = () => new Ctx(db, {} as Env, { id: "t" } as unknown as TenantInfo, { background() {} } as unknown as TenantDO);
const runner = { ctx: freshCtx, after: (c: Ctx) => void settle(c) };

/** A board with a text column and a formula over it, and `n` rows. The inserts make every row dirty. */
function world(n: number): { b: Board; name: string; rows: string[] } {
  const ws = uid();
  db.insert("workspace", { id: ws, name: "W", created_at: T0, updated_at: T0 });
  const b = board(ws, "Big");
  const name = field(b, "Name", "text", {}, true);
  field(b, "Shout", "formula", { expression: `UPPER({${name}})` });
  const rows = Array.from({ length: n }, (_, i) => addRow(b, { [name]: `row ${i}` }));
  return { b, name, rows };
}

const staleCount = () => Number(db.value(`SELECT count(*) FROM "row" r JOIN board b ON b.id = r.board_id WHERE r.computed_cv IS NOT b.computed_version`));
const boardVersion = (b: Board) => Number(db.value("SELECT computed_version FROM board WHERE id = ?", b.id));
const dirtyCount = () => Number(db.value("SELECT count(*) FROM row_dirty"));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  PASSES.clear();
  for (const [k, v] of savedPasses) PASSES.set(k, v);
  for (const k of [...JOB_HANDLERS.keys()]) if (k.startsWith("t_")) JOB_HANDLERS.delete(k);
});

describe("the kept_values pass with a clock that does not move", () => {
  it("stops at its row limit on 5,000 stale rows, leaves the rest stale, and finishes in three passes", () => {
    world(5000);
    db.run("DELETE FROM row_dirty"); // not dirty, only without values: what a new board version leaves
    db.setMeta(PENDING, true);
    expect(staleCount()).toBe(5000);

    expect(backfill(ctx)).toBe(BACKFILL_ROWS);
    expect(Date.now()).toBe(NOW);
    expect(staleCount()).toBe(5000 - BACKFILL_ROWS);
    expect(db.meta(PENDING)).toBe(true);

    expect(backfill(ctx)).toBe(BACKFILL_ROWS);
    expect(db.meta(PENDING)).toBe(true);
    expect(backfill(ctx)).toBe(5000 - 2 * BACKFILL_ROWS);
    expect(staleCount()).toBe(0);
    expect(db.meta(PENDING)).toBe(false);
    expect(backfill(ctx)).toBe(0);
  }, 30_000);

  it("stops at its row limit on 5,000 dirty rows too", () => {
    world(5000);
    expect(dirtyCount()).toBe(5000);
    expect(backfill(ctx)).toBe(BACKFILL_ROWS);
    expect(dirtyCount()).toBe(5000 - BACKFILL_ROWS);
    expect(backfill(ctx)).toBe(BACKFILL_ROWS);
    expect(backfill(ctx)).toBe(5000 - 2 * BACKFILL_ROWS);
    expect(dirtyCount()).toBe(0);
    expect(staleCount()).toBe(0);
    expect(db.meta(PENDING)).toBe(false);
  }, 30_000);

  it("clears the pending mark in the pass that takes the last row, when the rows are exactly the limit", () => {
    world(BACKFILL_ROWS);
    db.run("DELETE FROM row_dirty");
    db.setMeta(PENDING, true);
    expect(backfill(ctx)).toBe(BACKFILL_ROWS);
    expect(db.meta(PENDING)).toBe(false);
  });

  it("as a pass: one alarm does one slice, and the next alarm is asked for MIN_GAP_MS later, not at once", async () => {
    world(5000);
    db.run("DELETE FROM row_dirty");
    db.setMeta(PENDING, true);
    PASSES.clear();
    PASSES.set("kept_values", keptValues);

    let alarms = 0;
    while (nextWake(freshCtx()) !== null) {
      expect(++alarms).toBeLessThanOrEqual(3);
      await runDue(runner);
      const next = nextWake(freshCtx());
      if (next === null) break;
      // The pass ran now, so it is due again one gap later. The clock is still frozen: move it as an alarm would.
      expect(next).toBe(Date.now() + MIN_GAP_MS);
      vi.setSystemTime(next);
    }
    expect(alarms).toBe(3);
    expect(staleCount()).toBe(0);
    // It recomputes 5,000 rows: under the release gate's parallel checks it can take longer than 5 seconds.
  }, 30_000);

  it("a row that cannot be computed is marked and skipped, and the pass does not fail or run for it again", () => {
    const w = world(30);
    db.run("DELETE FROM row_dirty");
    db.setMeta(PENDING, true);
    const bad = w.rows[7];
    const value = DataGraph.prototype.value;
    vi.spyOn(DataGraph.prototype, "value").mockImplementation(function (this: DataGraph, row, f) {
      if (row.id === bad) throw new Error("cannot compute");
      return value.call(this, row, f);
    });
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    expect(() => backfill(ctx)).not.toThrow();
    // The mark is -(the board's version + 1): never a version, and it ends when the board gets a new version.
    expect(db.value('SELECT computed_cv FROM "row" WHERE id = ?', bad)).toBe(-(boardVersion(w.b) + 1));
    expect(staleCount()).toBe(1);
    expect(db.meta(PENDING)).toBe(false);
    expect(backfill(ctx)).toBe(0);

    // The board is not ready (its queries use JS), and that does not wake the pass.
    expect(ready(new DataGraph(freshCtx()), w.b.id)).toBe(false);
    expect(db.meta(PENDING)).toBe(false);

    // A write to the row makes it dirty: it is tried again, and now it works.
    vi.restoreAllMocks();
    db.run(`UPDATE "row" SET data = ? WHERE id = ?`, JSON.stringify({ [w.name]: "fixed" }), bad);
    settle(freshCtx());
    expect(staleCount()).toBe(0);
    expect(ready(new DataGraph(freshCtx()), w.b.id)).toBe(true);
  });

  it("a batch that cannot be loaded is tried row by row, and only the bad row is marked", () => {
    const w = world(30);
    db.run("DELETE FROM row_dirty");
    const bad = w.rows[3];
    const load = DataGraph.prototype.load;
    vi.spyOn(DataGraph.prototype, "load").mockImplementation(function (this: DataGraph, rows, fieldIds) {
      const list = [...rows];
      if (list.some((r) => r.id === bad)) throw new Error("cannot load");
      return load.call(this, list, fieldIds);
    });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    backfill(ctx);
    expect(db.value('SELECT computed_cv FROM "row" WHERE id = ?', bad)).toBe(-(boardVersion(w.b) + 1));
    expect(staleCount()).toBe(1);
    expect(db.meta(PENDING)).toBe(false);
  });
});

describe("propagate", () => {
  /** `n` deals that each link to one client. A change of the client must reach every deal. */
  function linked(n: number) {
    const ws = uid();
    db.insert("workspace", { id: ws, name: "W", created_at: T0, updated_at: T0 });
    const clients = board(ws, "Clients");
    const cname = field(clients, "Name", "text", {}, true);
    const deals = board(ws, "Deals");
    const dname = field(deals, "Name", "text", {}, true);
    const conn = field(deals, "Client", "connection", { target_board_id: clients.id, inverse_field_id: null, two_way: false, multiple: true });
    const client = addRow(clients, { [cname]: "Acme" });
    const rows = Array.from({ length: n }, (_, i) => addRow(deals, { [dname]: `deal ${i}` }));
    for (const r of rows) link(conn, r, client);
    backfill(ctx, 60_000);
    expect(staleCount()).toBe(0);
    return { clients, deals, cname, client, rows };
  }
  const shown = (rowId: string) => String(db.value('SELECT computed FROM "row" WHERE id = ?', rowId));

  it("recomputes the rows that show a changed row when they fit", () => {
    const w = linked(30);
    db.run(`UPDATE "row" SET data = ? WHERE id = ?`, JSON.stringify({ [w.cname]: "Bolt" }), w.client);
    db.run("DELETE FROM row_dirty");
    const before = boardVersion(w.deals);
    expect(propagate(ctx, new Set([w.client]), 100)).toBe(31);
    expect(boardVersion(w.deals)).toBe(before);
    expect(shown(w.rows[0])).toContain("Bolt");
    expect(staleCount()).toBe(0);
  });

  it("does not recompute a level over its limit: its rows wait in row_dirty for the pass (PERF2-1)", () => {
    const w = linked(30);
    db.setMeta(PENDING, false);
    db.run(`UPDATE "row" SET data = ? WHERE id = ?`, JSON.stringify({ [w.cname]: "Bolt" }), w.client);
    db.run("DELETE FROM row_dirty");
    const before = boardVersion(w.deals);
    expect(propagate(ctx, new Set([w.client]), 10)).toBe(1);
    expect(boardVersion(w.deals)).toBe(before);
    expect(Number(db.value("SELECT count(*) FROM row_dirty"))).toBe(30);
    expect(db.meta(PENDING)).toBe(true);
    expect(shown(w.rows[0])).toContain("Acme"); // old, and the dirty mark says so
    // The pass brings the rows up to date.
    backfill(ctx);
    expect(Number(db.value("SELECT count(*) FROM row_dirty"))).toBe(0);
    expect(shown(w.rows[0])).toContain("Bolt");
    expect(shown(w.rows[29])).toContain("Bolt");
    expect(boardVersion(w.deals)).toBe(before);
    expect(ready(new DataGraph(freshCtx()), w.deals.id)).toBe(true);
  });

  it("a query before the pass settles the waiting rows first, so it never reads old values", () => {
    const w = linked(30);
    db.run(`UPDATE "row" SET data = ? WHERE id = ?`, JSON.stringify({ [w.cname]: "Bolt" }), w.client);
    db.run("DELETE FROM row_dirty");
    propagate(ctx, new Set([w.client]), 10);
    expect(ready(new DataGraph(freshCtx()), w.deals.id)).toBe(true);
    expect(shown(w.rows[29])).toContain("Bolt");
  });

  it("gives the boards of a level over the queue limit a new version for the pass", () => {
    const w = linked(30);
    db.setMeta(PENDING, false);
    db.run(`UPDATE "row" SET data = ? WHERE id = ?`, JSON.stringify({ [w.cname]: "Bolt" }), w.client);
    db.run("DELETE FROM row_dirty");
    const before = boardVersion(w.deals);
    expect(propagate(ctx, new Set([w.client]), 10, 20)).toBe(1);
    expect(boardVersion(w.deals)).toBe(before + 1);
    expect(db.meta(PENDING)).toBe(true);
    expect(ready(new DataGraph(freshCtx()), w.deals.id)).toBe(false);
    backfill(ctx);
    expect(shown(w.rows[29])).toContain("Bolt");
    expect(ready(new DataGraph(freshCtx()), w.deals.id)).toBe(true);
  });
});

describe("the job runner with a clock that does not move", () => {
  beforeEach(() => PASSES.clear());

  it("runs MAX_SYNC_JOBS synchronous jobs, then returns, and nextWake asks for an alarm at once", async () => {
    let ran = 0;
    registerJob("t_sync", () => {
      ran++;
    });
    for (let i = 0; i < MAX_SYNC_JOBS * 2 + 5; i++) enqueue(ctx, "t_sync", { i });

    await runDue(runner);
    expect(ran).toBe(MAX_SYNC_JOBS);
    expect(Date.now()).toBe(NOW);
    expect(hasDueJob(freshCtx())).toBe(true);
    // The jobs that are left have a time that is not in the future: the alarm is set again with no wait.
    expect(nextWake(freshCtx())).toBeLessThanOrEqual(Date.now());
    expect(nextWake(freshCtx())).toBeLessThanOrEqual(Date.now() + MIN_GAP_MS);

    await runDue(runner);
    expect(ran).toBe(MAX_SYNC_JOBS * 2);
    await runDue(runner);
    expect(ran).toBe(MAX_SYNC_JOBS * 2 + 5);
    expect(hasDueJob(freshCtx())).toBe(false);
    expect(nextWake(freshCtx())).toBeNull();
  });

  it("counts a job that awaits only resolved promises as synchronous", async () => {
    let ran = 0;
    registerJob("t_async_sync", async () => {
      await Promise.resolve();
      ran++;
    });
    for (let i = 0; i < MAX_SYNC_JOBS + 3; i++) enqueue(ctx, "t_async_sync", { i });
    await runDue(runner);
    expect(ran).toBe(MAX_SYNC_JOBS);
  });

  it("runs MAX_JOBS_PER_ALARM jobs that wait for I/O, then returns", async () => {
    let ran = 0;
    registerJob("t_io", async () => {
      await new Promise((r) => setTimeout(r, 0));
      ran++;
    });
    for (let i = 0; i < MAX_JOBS_PER_ALARM + 10; i++) enqueue(ctx, "t_io", { i });
    await runDue(runner);
    expect(ran).toBe(MAX_JOBS_PER_ALARM);
    expect(nextWake(freshCtx())).toBeLessThanOrEqual(Date.now());
    await runDue(runner);
    expect(ran).toBe(MAX_JOBS_PER_ALARM + 10);
  });

  it("a job that waits for I/O starts the count of synchronous jobs again", async () => {
    const ran: string[] = [];
    registerJob("t_sync", () => {
      ran.push("s");
    });
    registerJob("t_io", async () => {
      await new Promise((r) => setTimeout(r, 0));
      ran.push("io");
    });
    for (let i = 0; i < MAX_SYNC_JOBS - 1; i++) enqueue(ctx, "t_sync", { i });
    enqueue(ctx, "t_io", {});
    for (let i = 0; i < MAX_SYNC_JOBS - 1; i++) enqueue(ctx, "t_sync", { i });
    await runDue(runner);
    expect(ran.length).toBe(2 * MAX_SYNC_JOBS - 1);
  });

  it("a job that fails every time with a frozen clock ends: it does not come back in the same alarm", async () => {
    let ran = 0;
    registerJob("t_fail", () => {
      ran++;
      throw new Error("no");
    });
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    enqueue(ctx, "t_fail", {});
    await runDue(runner);
    expect(ran).toBe(1); // its next attempt is 10 s later
    expect(nextWake(freshCtx())).toBe(Date.now() + 10_000);
  });
});
