/** The sync's intervals and counts (migration 17): the shortest poll is 10 minutes and the default 15; while verified
 *  webhooks arrive the poll is at least `HOOKED_POLL_MINUTES`; a provider can say that an answer is a rate limit
 *  (`rateLimitWait`); a failed sync waits until the service's reset (`retryAt`); and each connection counts its requests,
 *  rate limits, syncs and webhooks per day (src/integrations/usage.ts), which its settings show. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Ctx } from "../src/ctx";
import type { Db } from "../src/db/sql";
import type { Env } from "../src/env";
import { type ChangeSet, DEFAULT_POLL_MINUTES, EntitySpec, HOOKED_POLL_MINUTES, IntegrationError, MIN_POLL_MINUTES, Provider, pollMinutes } from "../src/integrations/base";
import * as connections from "../src/integrations/connections";
import { Api, ApiResponse, WaitLater } from "../src/integrations/http";
import "../src/integrations";
import { PROVIDERS, getProvider } from "../src/integrations/registry";
import * as sync from "../src/integrations/sync";
import * as usage from "../src/integrations/usage";
import type { IntegrationConnection } from "../src/models";
import type { TenantDO } from "../src/tenant";
import { memoryDb } from "./sqlite";

let db: Db;
const T0 = "2026-01-01T00:00:00.000Z";
const owner = { background: () => undefined, secret: () => "owner-secret-for-tests-0123456789" } as unknown as TenantDO;
const ctx = () => new Ctx(db, {} as Env, { id: "t1", slug: "t", origin: "https://t.example", status: "active" }, owner);
const WS = "00000000-0000-4000-8000-000000000002";
const CONN = "00000000-0000-4000-8000-000000000003";

/** A provider with webhooks whose one request goes to `https://feed.test/`. A 403 with `x-limit` is its rate limit. */
class Feed extends Provider {
  failWith: IntegrationError | null = null;
  constructor() {
    super();
    this.key = "feedsync";
    this.label = "Feed";
    this.webhooks = true;
    this.limitNote = "Feed allows 10 requests a minute.";
    this.entities = { invoice: new EntitySpec("invoice", "Invoice") };
  }
  async authHeaders(): Promise<Record<string, string>> {
    return {};
  }
  async startCursor(): Promise<Record<string, any>> {
    return { after: "0" };
  }
  rateLimitWait(r: ApiResponse): number | null {
    return r.status === 403 && r.headers.get("x-limit") ? Number(r.headers.get("x-limit")) : null;
  }
  async changes(api: Api, _e: Set<string>, cursor: Record<string, any>): Promise<ChangeSet> {
    if (this.failWith) throw this.failWith;
    const r = await api.request("GET", "https://feed.test/");
    if (r.status !== 200) throw new IntegrationError(`Feed answered ${r.status}`);
    return { changes: [], cursor: { ...cursor, after: "1" }, more: false };
  }
}

let feed: Feed;
let sleeps: number[];
const conn = () => db.get<IntegrationConnection>("integration_connection", CONN)!;
const minutesToNext = (t0: number) => (Date.parse(conn().next_sync_at!) - t0) / 60_000;

function answer(...list: (() => Response)[]): void {
  let n = 0;
  vi.stubGlobal("fetch", vi.fn(async () => list[Math.min(n++, list.length - 1)]()));
}

beforeEach(() => {
  db = memoryDb();
  db.insert("workspace", { id: WS, name: "W", created_at: T0, updated_at: T0 });
  feed = new Feed();
  PROVIDERS.set("feedsync", feed);
  db.insert("integration_connection", { id: CONN, workspace_id: WS, provider: "feedsync", name: "C", status: "connected", credentials: "",
    tokens: "", account_id: "acct", account_name: "Acct", settings: {}, cursor: { after: "0" }, webhook_token: "ih_x", created_at: T0, updated_at: T0 });
  sleeps = [];
  vi.spyOn(Api.prototype, "sleep").mockImplementation(async (s: number) => void sleeps.push(s));
});

afterEach(() => {
  PROVIDERS.delete("feedsync");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("poll intervals", () => {
  it("the default is 15 minutes and nothing is shorter than 10", () => {
    expect(DEFAULT_POLL_MINUTES).toBe(15);
    expect(MIN_POLL_MINUTES).toBe(10);
    expect(connections.POLL_MINUTES[0]).toBe(10);
    expect(pollMinutes({ settings: {} }, feed)).toBe(15);
    expect(pollMinutes({ settings: { poll_minutes: 5 } }, feed)).toBe(10);
    expect(pollMinutes({ settings: { poll_minutes: 60 } }, feed)).toBe(60);
  });

  it("the migration makes a stored 5 (the old default) 15, another value under 10 becomes 10, and keeps the rest", () => {
    for (const [id, minutes] of [["a", 5], ["b", 1], ["c", 60]] as const) {
      db.insert("integration_connection", { id, workspace_id: WS, provider: "feedsync", name: id, settings: { poll_minutes: minutes },
        webhook_token: `ih_${id}`, created_at: T0, updated_at: T0 });
    }
    db.run("DROP TABLE integration_usage");
    db.run("ALTER TABLE integration_connection DROP COLUMN last_hook_at");
    db.run("DROP TABLE update_notice");
    db.run("DELETE FROM _schema WHERE version >= 17");
    db.migrate();
    const poll = (id: string) => db.get<IntegrationConnection>("integration_connection", id)!.settings.poll_minutes;
    expect([poll("a"), poll("b"), poll("c")]).toEqual([15, 10, 60]);
  });

  it("without a webhook the next sync comes after the poll interval", async () => {
    answer(() => new Response("{}"));
    const t0 = Date.now();
    await sync.run(ctx(), CONN);
    expect(minutesToNext(t0)).toBeCloseTo(15, 0);
  });

  it("while verified webhooks arrive the poll is a safety net of 30 minutes; a webhook older than a day does not count", async () => {
    answer(() => new Response("{}"));
    sync.noteHook(ctx(), conn());
    let t0 = Date.now();
    await sync.run(ctx(), CONN);
    expect(minutesToNext(t0)).toBeCloseTo(HOOKED_POLL_MINUTES, 0);
    db.run("UPDATE integration_connection SET last_hook_at = ? WHERE id = ?", new Date(Date.now() - 25 * 3_600_000).toISOString(), CONN);
    t0 = Date.now();
    await sync.run(ctx(), CONN);
    expect(minutesToNext(t0)).toBeCloseTo(15, 0);
  });

  it("an admin's interval longer than 30 minutes counts with webhooks too", async () => {
    answer(() => new Response("{}"));
    db.run("UPDATE integration_connection SET settings = json_set(settings, '$.poll_minutes', 60) WHERE id = ?", CONN);
    sync.noteHook(ctx(), conn());
    const t0 = Date.now();
    await sync.run(ctx(), CONN);
    expect(minutesToNext(t0)).toBeCloseTo(60, 0);
  });
});

describe("rate limits", () => {
  it("an answer that the provider reads as a rate limit is asked again after its wait, and counted", async () => {
    answer(() => new Response("{}", { status: 403, headers: { "x-limit": "3" } }), () => new Response("{}"));
    const api = await Api.open(ctx(), conn(), feed);
    expect((await api.request("GET", "https://feed.test/")).status).toBe(200);
    expect(sleeps).toEqual([3]);
    expect(usage.summary(ctx(), CONN).today).toMatchObject({ requests: 2, limited: 1 });
  });

  it("a wait longer than a minute ends a person's request with the answer at once", async () => {
    answer(() => new Response("{}", { status: 403, headers: { "x-limit": "600" } }));
    const api = await Api.open(ctx(), conn(), feed);
    expect((await api.request("GET", "https://feed.test/")).status).toBe(403);
    expect(sleeps).toEqual([]);
  });

  it("in a sync the same wait ends the sync with WaitLater, for the job to come back after it", async () => {
    answer(() => new Response("{}", { status: 403, headers: { "x-limit": "600" } }));
    await expect(sync.run(ctx(), CONN, { wait: true })).rejects.toBeInstanceOf(WaitLater);
    expect(sleeps).toEqual([]);
  });

  it("a failed sync waits until the reset the service named, when that is later than the backoff", async () => {
    const e = new IntegrationError("Feed's limit is reached");
    e.retryAt = Date.now() + 2 * 3_600_000;
    feed.failWith = e;
    const t0 = Date.now();
    await sync.run(ctx(), CONN);
    expect(minutesToNext(t0)).toBeCloseTo(120, 0);
    expect(conn().last_error).toMatch(/limit is reached/);
  });
});

describe("counts", () => {
  it("a sync writes its requests and itself; a failed sync counts as failed; a webhook counts and sets last_hook_at", async () => {
    answer(() => new Response("{}"));
    await sync.run(ctx(), CONN);
    feed.failWith = new IntegrationError("down");
    await sync.run(ctx(), CONN);
    sync.noteHook(ctx(), conn());
    expect(conn().last_hook_at).not.toBeNull();
    const row = db.one<Record<string, number>>("integration_usage", "SELECT * FROM integration_usage WHERE connection_id = ?", CONN)!;
    expect(row).toMatchObject({ requests: 1, syncs: 1, failed: 1, hooks: 1, limited: 0 });
  });

  it("a flush keeps 30 days and writes nothing for a connection deleted meanwhile", () => {
    db.run(`INSERT INTO integration_usage (connection_id, day, requests) VALUES (?, '2020-01-01', 5)`, CONN);
    usage.note(ctx(), "gone", "requests");
    usage.note(ctx(), CONN, "requests", 2);
    usage.flush(ctx());
    expect(db.raw("SELECT connection_id, requests FROM integration_usage")).toEqual([{ connection_id: CONN, requests: 2 }]);
  });

  it("the admin's view of the connection sums the last 7 days and says how it syncs now", async () => {
    const day = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
    db.run("INSERT INTO integration_usage (connection_id, day, requests, syncs, limited) VALUES (?, ?, 10, 4, 1), (?, ?, 7, 3, 0), (?, ?, 100, 50, 9)",
      CONN, day(0), CONN, day(6), CONN, day(7));
    let out = (await connections.serialize(ctx(), conn(), { admin: true })).sync as Record<string, any>;
    expect(out).toMatchObject({ poll_minutes: 15, effective_minutes: 15, webhooks: "waiting", failures: 0, limit_note: "Feed allows 10 requests a minute." });
    expect(out.usage.week).toMatchObject({ requests: 17, syncs: 7, limited: 1 });
    expect(out.usage.today).toMatchObject({ requests: 10 });
    sync.noteHook(ctx(), conn());
    out = (await connections.serialize(ctx(), conn(), { admin: true })).sync as Record<string, any>;
    expect(out).toMatchObject({ effective_minutes: 30, webhooks: "live" });
    expect((await connections.serialize(ctx(), conn(), { admin: false })).sync).toBeUndefined();
  });
});

describe("the providers' rate-limit answers", () => {
  const res = (status: number, headers: Record<string, string>, body: unknown = {}) =>
    new ApiResponse(status, new Headers(headers), new TextEncoder().encode(JSON.stringify(body)));

  it("GitHub: a retry-after, the reset of an empty limit, a secondary limit without a time; other 403s are no limit", () => {
    const gh = getProvider("github");
    expect(gh.rateLimitWait(res(403, { "retry-after": "30" }), 0)).toBe(30);
    const reset = Math.floor(Date.now() / 1000) + 600;
    expect(gh.rateLimitWait(res(403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) }), 0)).toBeGreaterThan(590);
    expect(gh.rateLimitWait(res(403, {}, { message: "You have exceeded a secondary rate limit" }), 0)).toBe(60);
    expect(gh.rateLimitWait(res(403, { "x-ratelimit-remaining": "4000" }, { message: "Resource not accessible by integration" }), 0)).toBeNull();
    expect(gh.rateLimitWait(res(404, {}), 0)).toBeNull();
  });

  it("Google Drive: 403 rateLimitExceeded and userRateLimitExceeded back off; another 403 is no limit", () => {
    const drive = getProvider("gdrive");
    const err = (reason: string) => ({ error: { errors: [{ reason }], message: reason } });
    expect(drive.rateLimitWait(res(403, {}, err("userRateLimitExceeded")), 2)).toBeGreaterThanOrEqual(4);
    expect(drive.rateLimitWait(res(403, {}, err("rateLimitExceeded")), 0)).toBeLessThan(2);
    expect(drive.rateLimitWait(res(403, {}, err("insufficientPermissions")), 0)).toBeNull();
  });
});
