/** When a customer's job alarm rings (src/jobs.ts `nextWake`): at the next due schedule or integration sync, never every
 *  30 seconds just to look. Runs the real schema on Node's SQLite through a small stand-in for the Durable Object's
 *  `SqlStorage`. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as schedule from "../src/automations/schedule";
import { Ctx } from "../src/ctx";
import { Db } from "../src/db/sql";
import type { Env } from "../src/env";
import * as sync from "../src/integrations/sync";
import { PROVIDERS } from "../src/integrations/registry";
import type { Provider } from "../src/integrations/base";
import { MIN_GAP_MS, PASSES, type Pass, nextWake, registerPass, runDue } from "../src/jobs";
import type { TenantDO } from "../src/tenant";
import { memoryDb } from "./sqlite";

const owner = { background: () => undefined } as unknown as TenantDO;
let db: Db;
const ctx = () => new Ctx(db, {} as Env, { id: "t1", slug: "t", origin: "https://t.example", status: "active" }, owner);
const runner = { ctx, after: () => undefined };
const saved = new Map(PASSES);

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function addAutomation(id: string, values: { next_run_at?: string | null; updated_at?: string; enabled?: number; trigger?: object }): void {
  const now = iso(Date.now());
  db.run(`INSERT INTO automation (id, board_id, name, enabled, "trigger", next_run_at, created_at, updated_at) VALUES (?, 'b1', 'a', ?, ?, ?, ?, ?)`,
    id, values.enabled ?? 1, JSON.stringify(values.trigger ?? { type: "schedule", schedule: { mode: "interval", every: 15, unit: "minutes" } }),
    values.next_run_at ?? null, now, values.updated_at ?? now);
}

function addConnection(id: string, provider: string, nextSync: string | null, status = "connected"): void {
  const now = iso(Date.now());
  db.run(`INSERT INTO integration_connection (id, workspace_id, provider, name, status, webhook_token, next_sync_at, created_at, updated_at)
          VALUES (?, 'w1', ?, 'c', ?, ?, ?, ?, ?)`, id, provider, status, `tok-${id}`, nextSync, now, now);
}

beforeEach(() => {
  db = memoryDb();
  db.run("INSERT INTO board (id, workspace_id, name, created_at, updated_at) VALUES ('b1', 'w1', 'Board', ?, ?)", iso(Date.now()), iso(Date.now()));
  PASSES.clear();
  // The real due functions and passes, without the modules' other imports (retention, exports).
  registerPass({ name: "schedules", everySeconds: 30, due: schedule.nextDue, run: async (c) => void (await schedule.duePass(c)) });
  registerPass({ name: "integrations", everySeconds: 30, pausable: true, due: (c) => sync.nextDue(c), run: (c) => void sync.duePass(c) });
  registerPass({ name: "retention", everySeconds: 3600, run: () => undefined });
  PROVIDERS.set("records", { entities: { invoice: {} } } as unknown as Provider);
  PROVIDERS.set("notify_only", { entities: {} } as unknown as Provider);
});

afterEach(() => {
  vi.useRealTimers();
  PASSES.clear();
  for (const [k, v] of saved) PASSES.set(k, v);
  PROVIDERS.delete("records");
  PROVIDERS.delete("notify_only");
});

describe("an idle customer", () => {
  it("wakes for the hourly pass only, not every 30 seconds", async () => {
    await runDue(runner);
    const at = nextWake(ctx())!;
    expect(at - Date.now()).toBeGreaterThan(59 * 60_000);
  });

  it("ignores connections that aren't connected or have nothing to sync", async () => {
    addConnection("c1", "notify_only", null);
    addConnection("c2", "records", null, "needs_reauth");
    await runDue(runner);
    expect(nextWake(ctx())! - Date.now()).toBeGreaterThan(59 * 60_000);
  });
});

describe("scheduled automations", () => {
  it("wake the customer at the next firing", async () => {
    await runDue(runner);
    const fire = Date.now() + 7 * 60_000;
    addAutomation("a1", { next_run_at: iso(fire) });
    expect(nextWake(ctx())).toBe(fire);
  });

  it("queue the firing when it is due, then wait for the next one", async () => {
    await runDue(runner);
    addAutomation("a1", { next_run_at: iso(Date.now() - 1000) });
    // A pass runs again only after MIN_GAP_MS. The test moves the clock, so it does not wait.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + MIN_GAP_MS + 50 });
    await runDue(runner);
    expect(db.value("SELECT COUNT(*) FROM job WHERE kind = 'run_schedule'")).toBe(1);
    const next = Date.parse(db.value<string>("SELECT next_run_at FROM automation WHERE id = 'a1'")!);
    expect(next).toBeGreaterThan(Date.now());
    // The queued firing is due now; after it, the next firing.
    db.run("UPDATE job SET status = 'done'");
    // The next firing, or MIN_GAP_MS after this run when the firing is sooner than that (a minute that is about to turn).
    const wake = nextWake(ctx())!;
    expect(wake).toBeGreaterThanOrEqual(next);
    expect(wake).toBeLessThanOrEqual(Math.max(next, Date.now() + MIN_GAP_MS));
  });

  it("without a time yet (a copied board) run the pass at once", async () => {
    await runDue(runner);
    await new Promise((r) => setTimeout(r, 5));
    addAutomation("a1", { next_run_at: null });
    expect(nextWake(ctx())! - Date.now()).toBeLessThanOrEqual(MIN_GAP_MS);
  });

  it("that can get no time (invalid) don't wake the customer again", async () => {
    addAutomation("a1", { next_run_at: null, trigger: { type: "schedule", schedule: { mode: "interval", every: 1, unit: "minutes" } } });
    await new Promise((r) => setTimeout(r, 5));
    await runDue(runner);
    expect(db.value("SELECT next_run_at FROM automation")).toBeNull();
    expect(nextWake(ctx())! - Date.now()).toBeGreaterThan(59 * 60_000);
  });

  it("switched off don't count", async () => {
    await runDue(runner);
    addAutomation("a1", { next_run_at: iso(Date.now() + 60_000), enabled: 0 });
    expect(nextWake(ctx())! - Date.now()).toBeGreaterThan(59 * 60_000);
  });

  it("wait while the customer is suspended", async () => {
    await runDue(runner);
    addAutomation("a1", { next_run_at: iso(Date.now() + 60_000) });
    // The record the platform sets on the hosted service (src/saas/platform.ts `setLifecycle`).
    db.setMeta("lifecycle", { status: "suspended", deadline: null, reason: "test", updated_at: new Date().toISOString() });
    expect(nextWake(ctx())! - Date.now()).toBeGreaterThan(59 * 60_000);
  });
});

describe("integration syncs", () => {
  it("wake the customer at the next sync", async () => {
    await runDue(runner);
    const at = Date.now() + 4 * 60_000;
    addConnection("c1", "records", iso(at));
    expect(nextWake(ctx())).toBe(at);
  });

  it("a new connection syncs at once", async () => {
    await runDue(runner);
    addConnection("c1", "records", null);
    expect(nextWake(ctx())! - Date.now()).toBeLessThanOrEqual(MIN_GAP_MS);
  });
});

describe("a pass that fails", () => {
  it("tries again after everySeconds, not in a loop", async () => {
    const failing: Pass = { name: "broken", everySeconds: 120, due: () => Date.now() - 1, run: () => { throw new Error("down"); } };
    registerPass(failing);
    await runDue(runner);
    expect(nextWake(ctx())! - Date.now()).toBeGreaterThan(110_000);
  });
});

describe("writes", () => {
  it("are counted, so a request that changes a schedule sets the alarm again", () => {
    const c = ctx();
    addAutomation("a1", { next_run_at: iso(Date.now() + 60_000) });
    expect(c.db.writes).toBeGreaterThan(c.writesAtStart);
  });
});
