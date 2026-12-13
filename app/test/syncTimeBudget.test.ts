/** PERF2-2: one slow or rate-limited service does not hold the object's job loop. A sync and a column refresh wait at
 *  most `SYNC_MAX_WAIT` seconds between attempts and stop at `SYNC_BUDGET_MS`; a longer `Retry-After` ends the job with
 *  a `Defer`, and the other jobs run meanwhile (src/integrations/http.ts, sync.ts, index.ts). */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Ctx } from "../src/ctx";
import type { Db } from "../src/db/sql";
import type { Env } from "../src/env";
import { type ChangeSet, EntitySpec, IntegrationError, Provider } from "../src/integrations/base";
import { Api, WaitLater } from "../src/integrations/http";
import "../src/integrations";
import { PROVIDERS } from "../src/integrations/registry";
import * as sync from "../src/integrations/sync";
import { registerJob, runDue } from "../src/jobs";
import type { IntegrationConnection } from "../src/models";
import { enqueue } from "../src/services/events";
import type { TenantDO } from "../src/tenant";
import { memoryDb } from "./sqlite";

let db: Db;
const T0 = "2026-01-01T00:00:00.000Z";
const owner = { background: () => undefined, secret: () => "owner-secret-for-tests-0123456789" } as unknown as TenantDO;
const ctx = () => new Ctx(db, {} as Env, { id: "t1", slug: "t", origin: "https://t.example", status: "active" }, owner);
const runner = { ctx, after: () => undefined };
const WS = "00000000-0000-4000-8000-000000000002";
const CONN = "00000000-0000-4000-8000-000000000003";

/** A provider whose one request goes to `https://slow.test/feed`. */
class Slow extends Provider {
  constructor() {
    super();
    this.key = "slowsync";
    this.label = "Slow";
    this.pollMinutes = 10;
    this.entities = { invoice: new EntitySpec("invoice", "Invoice") };
  }
  async authHeaders(): Promise<Record<string, string>> {
    return {};
  }
  async startCursor(): Promise<Record<string, any>> {
    return { after: "0" };
  }
  async changes(api: Api, _e: Set<string>, cursor: Record<string, any>): Promise<ChangeSet> {
    const r = await api.request("GET", "https://slow.test/feed");
    if (r.status !== 200) throw new IntegrationError(`Slow answered ${r.status}`);
    return { changes: [], cursor: { ...cursor, after: "1" }, more: false };
  }
}

const conn = () => db.get<IntegrationConnection>("integration_connection", CONN)!;
let order: string[];
let sleeps: number[];

beforeEach(() => {
  db = memoryDb();
  db.insert("workspace", { id: WS, name: "W", created_at: T0, updated_at: T0 });
  PROVIDERS.set("slowsync", new Slow());
  db.insert("integration_connection", { id: CONN, workspace_id: WS, provider: "slowsync", name: "C", status: "connected", credentials: "",
    tokens: "", account_id: "acct", account_name: "Acct", settings: {}, cursor: { after: "0" }, webhook_token: "ih_x", created_at: T0, updated_at: T0 });
  order = [];
  sleeps = [];
  // Waits of the Api end at once; the test records them.
  vi.spyOn(Api.prototype, "sleep").mockImplementation(async (s: number) => void sleeps.push(s));
  registerJob("t_other", () => void order.push("other"));
});

afterEach(() => {
  PROVIDERS.delete("slowsync");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function answer(fn: () => Response): void {
  vi.stubGlobal("fetch", vi.fn(async () => {
    order.push("fetch");
    return fn();
  }));
}

describe("a 429 with Retry-After: 60", () => {
  it("defers the sync job without a wait; a job queued after it runs before the sync's next try", async () => {
    answer(() => new Response("{}", { status: 429, headers: { "Retry-After": "60" } }));
    sync.requestSync(ctx(), conn());
    enqueue(ctx(), "t_other", {});
    await runDue(runner);
    expect(sleeps).toEqual([]); // no wait of 60 seconds in the job loop
    expect(order).toEqual(["fetch", "other"]);
    const job = db.one<{ status: string; run_at: string; attempts: number; last_error: string }>("job",
      "SELECT status, run_at, attempts, last_error FROM job WHERE kind = 'integration_sync'")!;
    expect(job.status).toBe("pending");
    expect(Date.parse(job.run_at) - Date.now()).toBeGreaterThan(55_000);
    expect(job.last_error).toMatch(/wait 60 seconds/);
    expect(conn().last_error).toBeNull(); // not a failure yet
    expect(conn().cursor).toMatchObject({ after: "0" }); // the cursor is kept: the next try asks again
  });

  it("the last attempt stores the wait as the connection's error and backs off", async () => {
    answer(() => new Response("{}", { status: 429, headers: { "Retry-After": "60" } }));
    sync.requestSync(ctx(), conn());
    db.run("UPDATE job SET attempts = max_attempts - 1 WHERE kind = 'integration_sync'");
    await runDue(runner);
    expect(db.value("SELECT COUNT(*) FROM job WHERE kind = 'integration_sync'")).toBe(0);
    expect(conn().last_error).toMatch(/wait 60 seconds/);
    expect(conn().cursor).toMatchObject({ failures: 1 });
  });

  it("a short Retry-After is waited for, and the sync goes on", async () => {
    let n = 0;
    answer(() => (n++ ? new Response("{}") : new Response("{}", { status: 429, headers: { "Retry-After": "2" } })));
    await sync.run(ctx(), CONN, { wait: true });
    expect(sleeps).toEqual([2]);
    expect(conn().cursor).toMatchObject({ after: "1" });
  });
});

describe("the limits of a sync's Api", () => {
  it("two attempts for each request, and a deadline", async () => {
    answer(() => new Response("{}", { status: 503 }));
    await sync.run(ctx(), CONN);
    expect(order.filter((x) => x === "fetch")).toHaveLength(sync.SYNC_ATTEMPTS);
    expect(conn().last_error).toMatch(/Slow answered 503/);
  });

  it("a request after the deadline is not sent", async () => {
    answer(() => new Response("{}"));
    const api = sync.jobLimits(await Api.open(ctx(), conn(), PROVIDERS.get("slowsync")!));
    api.deadline = Date.now() + 500;
    const e = await api.request("GET", "https://slow.test/feed").catch((x: unknown) => x);
    expect(e).toBeInstanceOf(WaitLater);
    // The service asked for nothing: the message says that the sync ran out of time.
    expect((e as WaitLater).message).toMatch(/sync with .* ran out of time; it tries again later/);
    expect((e as WaitLater).message).not.toMatch(/asked Plugboard to wait/);
    expect(order).toEqual([]);
  });

  it("a wait that passes the deadline throws WaitLater", async () => {
    answer(() => new Response("{}", { status: 502, headers: { "Retry-After": "3" } }));
    const api = sync.jobLimits(await Api.open(ctx(), conn(), PROVIDERS.get("slowsync")!));
    api.deadline = Date.now() + 2000;
    const e = await api.request("GET", "https://slow.test/feed").catch((x: unknown) => x);
    expect(e).toBeInstanceOf(WaitLater);
    expect((e as WaitLater).message).toMatch(/ran out of time/);
    expect(sleeps).toEqual([]);
  });

  it("an Api without limits keeps the old waits (a step, a picker)", async () => {
    let n = 0;
    answer(() => (n++ < 2 ? new Response("{}", { status: 429, headers: { "Retry-After": "60" } }) : new Response("{}")));
    const api = await Api.open(ctx(), conn(), PROVIDERS.get("slowsync")!);
    expect((await api.request("GET", "https://slow.test/feed")).status).toBe(200);
    expect(sleeps).toEqual([60, 60]);
  });
});
