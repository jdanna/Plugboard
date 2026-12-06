/** Limits that keep integration syncs cheap and correct (src/integrations/sync.ts, connections.ts, providers): a
 *  provider that says "more" without moving on, backoff after failures, a refused key or sign-in that stops the polls,
 *  QuickBooks' changes in one second, and sign-ins and saves that keep what a sync wrote during their awaits. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Ctx } from "../src/ctx";
import type { Db } from "../src/db/sql";
import type { Env } from "../src/env";
import { type ChangeSet, IntegrationError, EntitySpec, Provider, isoSeconds } from "../src/integrations/base";
import * as connections from "../src/integrations/connections";
import * as crypto from "../src/integrations/crypto";
import { Api } from "../src/integrations/http";
import "../src/integrations/providers";
import { PROVIDERS } from "../src/integrations/registry";
import * as sync from "../src/integrations/sync";
import type { IntegrationConnection } from "../src/models";
import { actor } from "../src/services/actor";
import type { TenantDO } from "../src/tenant";
import { memoryDb } from "./sqlite";

let db: Db;
const T0 = "2026-01-01T00:00:00.000Z";
const owner = { background: () => undefined, secret: () => "owner-secret-for-tests-0123456789" } as unknown as TenantDO;
const ctx = () => new Ctx(db, {} as Env, { id: "t1", slug: "t", origin: "https://t.example", status: "active" }, owner);
const USER = "00000000-0000-4000-8000-000000000001";
const WS = "00000000-0000-4000-8000-000000000002";
const CONN = "00000000-0000-4000-8000-000000000003";
const admin = actor({ type: "user", user_id: USER, label: "Ana" });

/** A provider whose feed the test writes: `next(cursor)` answers each sync. */
class Fake extends Provider {
  seen: Record<string, any>[] = [];
  next: (cursor: Record<string, any>) => ChangeSet | Promise<ChangeSet> = (c) => ({ changes: [], cursor: c, more: false });
  constructor(key: string) {
    super();
    this.key = key;
    this.label = "Fake";
    this.pollMinutes = 10;
    this.entities = { invoice: new EntitySpec("invoice", "Invoice") };
  }
  async authHeaders(): Promise<Record<string, string>> {
    return {};
  }
  async startCursor(): Promise<Record<string, any>> {
    return { after: "0" };
  }
  async changes(_api: Api, _e: Set<string>, cursor: Record<string, any>): Promise<ChangeSet> {
    this.seen.push({ ...cursor });
    return this.next(cursor);
  }
}

let fake: Fake;

function addConnection(values: Partial<IntegrationConnection> = {}): IntegrationConnection {
  db.insert("integration_connection", { id: CONN, workspace_id: WS, provider: fake.key, name: "C", status: "connected", credentials: "",
    tokens: "", account_id: "acct", account_name: "Acct", settings: { poll_minutes: 10 }, cursor: { after: "5" }, webhook_token: "ih_x",
    created_at: T0, updated_at: T0, ...values });
  return conn();
}

const conn = () => db.get<IntegrationConnection>("integration_connection", CONN)!;
const minutesAhead = (iso: string | null) => Math.round((Date.parse(iso!) - Date.now()) / 60_000);

beforeEach(() => {
  db = memoryDb();
  db.insert("user", { id: USER, name: "Ana", email: "ana@x.test", emailVerified: 1, createdAt: T0, updatedAt: T0 });
  db.insert("workspace", { id: WS, name: "W", created_at: T0, updated_at: T0 });
  db.insert("workspace_member", { id: "00000000-0000-4000-8000-000000000004", workspace_id: WS, user_id: USER, role: "admin", created_at: T0 });
  fake = new Fake("fakesync");
  PROVIDERS.set(fake.key, fake);
});

afterEach(() => {
  PROVIDERS.delete("fakesync");
  PROVIDERS.delete("fakeoauth");
  vi.unstubAllGlobals();
});

describe("a provider that says it has more changes", () => {
  it("with the same cursor: the next sync is at the poll interval, and the connection says why", async () => {
    addConnection();
    fake.next = (c) => ({ changes: [], cursor: { ...c, at: isoSeconds() }, more: true });
    await sync.run(ctx(), CONN);
    expect(minutesAhead(conn().next_sync_at)).toBe(10);
    expect(conn().last_error).toMatch(/did not move on/);
  });

  it("with a cursor that moves: syncs at once, at most MAX_MORE_ROUNDS times in a row", async () => {
    addConnection();
    fake.next = (c) => ({ changes: [], cursor: { after: String(Number(c.after) + 1), at: isoSeconds() }, more: true });
    let fast = 0;
    for (let i = 0; i < sync.MAX_MORE_ROUNDS + 5; i++) {
      await sync.run(ctx(), CONN);
      if (minutesAhead(conn().next_sync_at) > 0) break;
      fast++;
      expect(conn().last_error).toBeNull();
    }
    expect(fast).toBe(sync.MAX_MORE_ROUNDS - 1);
    expect(minutesAhead(conn().next_sync_at)).toBe(10);
    expect(conn().last_error).toMatch(/many changes/);
    // The count starts again: the next poll may read fast again.
    expect(conn().cursor.more_rounds).toBeUndefined();
    // The provider never sees what the sync keeps for itself.
    expect(fake.seen.every((c) => !("more_rounds" in c) && !("failures" in c))).toBe(true);
  });
});

describe("a sync that fails", () => {
  it("waits longer after each failure in a row, up to MAX_BACKOFF_MINUTES, and starts again after a success", async () => {
    addConnection();
    fake.next = () => {
      throw new IntegrationError("The service is down");
    };
    const waits: number[] = [];
    for (let i = 0; i < 7; i++) {
      await sync.run(ctx(), CONN);
      waits.push(minutesAhead(conn().next_sync_at));
    }
    expect(waits).toEqual([10, 20, 40, 80, 160, 240, 240]);
    expect(conn().last_error).toBe("The service is down");
    expect(conn().cursor).toMatchObject({ after: "5", failures: 7 });
    // The provider gets its own cursor without the count.
    expect(fake.seen.at(-1)).toEqual({ after: "5" });
    fake.next = (c) => ({ changes: [], cursor: { after: String(Number(c.after) + 1) }, more: false });
    await sync.run(ctx(), CONN);
    expect(conn().last_error).toBeNull();
    expect(conn().cursor.failures).toBeUndefined();
    expect(minutesAhead(conn().next_sync_at)).toBe(10);
  });

  it("a connection without a cursor that failed before starts at the provider's start cursor", async () => {
    addConnection({ cursor: { failures: 2 } as IntegrationConnection["cursor"] });
    await sync.run(ctx(), CONN);
    // The count is no position: the provider's start cursor was used.
    expect(fake.seen).toEqual([{ after: "0" }]);
  });
});

/** Stubs `fetch`: `answer(url, init)` gives the response. */
function stubFetch(answer: (url: string, init: RequestInit) => Response): void {
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => answer(String(url), init)));
}

async function openApi(providerKey: string, values: Partial<IntegrationConnection>): Promise<[Api, Provider]> {
  const provider = PROVIDERS.get(providerKey)!;
  db.insert("integration_connection", { id: CONN, workspace_id: WS, provider: providerKey, name: "C", status: "connected", credentials: "",
    tokens: "", account_id: "123", account_name: "Acct", settings: {}, cursor: {}, webhook_token: "ih_x", created_at: T0, updated_at: T0, ...values });
  const api = await Api.open(ctx(), conn(), provider);
  api.sleeper = async () => undefined;
  return [api, provider];
}

describe("a refused key or sign-in stops the polls", () => {
  it("Paddle: 401 marks the connection needs_reauth; the integrations pass then skips it", async () => {
    const [api, paddle] = await openApi("paddle", { credentials: await crypto.seal(ctx(), { api_key: "pdl_live_x" }) });
    stubFetch(() => new Response(JSON.stringify({ error: { code: "authentication_failed", detail: "revoked" } }), { status: 401 }));
    await expect((paddle as unknown as { call: (a: Api, m: string, p: string) => Promise<unknown> }).call(api, "GET", "/events")).rejects.toThrow(/refused/);
    expect(conn().status).toBe("needs_reauth");
    expect(conn().last_error).toMatch(/enter a new one/);
    expect(sync.nextDue(ctx())).toBeNull();
  });

  it("Paddle: 403 on a write leaves the connection connected", async () => {
    const [api, paddle] = await openApi("paddle", { credentials: await crypto.seal(ctx(), { api_key: "pdl_live_x" }) });
    stubFetch(() => new Response(JSON.stringify({ error: { code: "forbidden", detail: "no" } }), { status: 403 }));
    await expect((paddle as unknown as { call: (a: Api, m: string, p: string) => Promise<unknown> }).call(api, "POST", "/customers")).rejects.toThrow();
    expect(conn().status).toBe("connected");
  });

  it("QuickBooks: 401 after the token refresh marks the connection needs_reauth", async () => {
    const tokens = { access_token: "a1", refresh_token: "r1", expires_at: Math.floor(Date.now() / 1000) + 3600 };
    const [api, qb] = await openApi("quickbooks", { tokens: await crypto.seal(ctx(), tokens),
      credentials: await crypto.seal(ctx(), { client_secret: "s" }), settings: { client_id: "c", environment: "sandbox" } });
    stubFetch((url) => (url.includes("/oauth2/")
      ? new Response(JSON.stringify({ access_token: "a2", refresh_token: "r2", expires_in: 3600 }), { status: 200 })
      : new Response(JSON.stringify({ Fault: { Error: [{ Message: "AuthenticationFailed" }] } }), { status: 401 })));
    await expect((qb as unknown as { call: (a: Api, m: string, p: string) => Promise<unknown> }).call(api, "GET", "query")).rejects.toThrow();
    expect(conn().status).toBe("needs_reauth");
  });
});

describe("QuickBooks' Change Data Capture", () => {
  it("moves the cursor one second on when a full page has only changes of that second", async () => {
    const [api, qb] = await openApi("quickbooks", { tokens: await crypto.seal(ctx(), { access_token: "a", expires_at: Math.floor(Date.now() / 1000) + 3600 }) });
    const since = isoSeconds(new Date(Date.now() - 3600_000));
    const page = Array.from({ length: 1000 }, (_, i) => ({ Id: String(i + 1), MetaData: { CreateTime: since, LastUpdatedTime: since } }));
    stubFetch(() => new Response(JSON.stringify({ CDCResponse: [{ QueryResponse: [{ Invoice: page }] }] }), { status: 200 }));
    const cs = await qb.changes(api, new Set(["Invoice"]), { since }, new Map());
    expect(cs.more).toBe(true);
    expect(cs.cursor.since).toBe(isoSeconds(new Date(Date.parse(since) + 1000)));
  });
});

describe("saving a connection", () => {
  it("keeps the cursor a sync wrote and the settings another admin saved during the check of the credentials", async () => {
    fake.credentialFields = [{ key: "api_key", label: "Key", secret: true, required: true }];
    fake.accountInfo = async () => {
      // During the awaits: a sync moves the cursor, another admin saves the poll interval.
      db.run(`UPDATE integration_connection SET cursor = '{"after":"99"}', last_sync_at = ?, settings = json_set(settings, '$.poll_minutes', 30)
              WHERE id = ?`, T0, CONN);
      return ["acct", "Acct"];
    };
    const c = addConnection({ credentials: await crypto.seal(ctx(), { api_key: "old" }), settings: { poll_minutes: 10, usable_by: "admins" } });
    await connections.update(ctx(), c, { name: "New name", credentials: { api_key: "new" }, settings: { usable_by: "members" }, actor: admin });
    const now = conn();
    expect(now.cursor).toEqual({ after: "99" });
    expect(now.last_sync_at).toBe(T0);
    expect(now.settings).toMatchObject({ poll_minutes: 30, usable_by: "members" });
    expect(now.name).toBe("New name");
    expect((await crypto.unseal(ctx(), now.credentials)).api_key).toBe("new");
    expect(now.status).toBe("connected");
  });

  it("without new credentials, does not write the status or the error back", async () => {
    const c = addConnection();
    db.run("UPDATE integration_connection SET status = 'needs_reauth', last_error = 'refused' WHERE id = ?", CONN);
    await connections.update(ctx(), c, { name: "Other", actor: admin });
    expect(conn()).toMatchObject({ name: "Other", status: "needs_reauth", last_error: "refused" });
  });
});

describe("an OAuth sign-in", () => {
  it("writes its tokens and keeps the cursor and settings that changed during its awaits", async () => {
    const oauth = new Fake("fakeoauth");
    oauth.oauth = { authorizeUrl: "https://auth.example/authorize", tokenUrl: "https://auth.example/token", scopes: [] } as unknown as Provider["oauth"];
    oauth.exchangeCode = async () => ({ access_token: "new", refresh_token: "r", expires_at: Math.floor(Date.now() / 1000) + 3600 });
    oauth.accountInfo = async () => {
      db.run(`UPDATE integration_connection SET cursor = '{"after":"42"}', settings = json_set(settings, '$.poll_minutes', 30) WHERE id = ?`, CONN);
      return ["acct", "Acct"];
    };
    oauth.writeAccess = async () => new Set(["invoice"]);
    PROVIDERS.set(oauth.key, oauth);
    fake = oauth;
    const c = addConnection({ status: "needs_reauth", cursor: { after: "7", failures: 3 } as IntegrationConnection["cursor"],
      settings: { client_id: "cid", poll_minutes: 10 }, tokens: await crypto.seal(ctx(), { access_token: "old" }) });
    const url = new URL((await connections.authorizeUrl(ctx(), c, admin))!);
    const done = await connections.complete(ctx(), url.searchParams.get("state")!, "code", {}, admin);
    const now = conn();
    expect(now.status).toBe("connected");
    expect(now.cursor).toEqual({ after: "42" });
    expect(now.settings).toMatchObject({ client_id: "cid", poll_minutes: 30, writable: ["invoice"] });
    expect((await crypto.unseal(ctx(), now.tokens)).access_token).toBe("new");
    expect(now.oauth_nonce).toBeNull();
    expect(done.cursor).toEqual({ after: "42" });
  });
});
