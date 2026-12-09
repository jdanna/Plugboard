/** Limits that keep integration syncs cheap and correct (src/integrations/sync.ts, connections.ts, providers): a
 *  provider that says "more" without moving on, backoff after failures, a refused key or sign-in that stops the polls,
 *  QuickBooks' changes in one second, and sign-ins and saves that keep what a sync wrote during their awaits. */
import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Ctx } from "../src/ctx";
import type { Db } from "../src/db/sql";
import { type OAuthApps, edition } from "../src/edition";
import type { Env } from "../src/env";
import { type ChangeSet, IntegrationError, EntitySpec, Provider, isoSeconds, recordData, usesPlatformApp } from "../src/integrations/base";
import { registerSteps } from "../src/integrations/automations";
import * as records from "../src/integrations/records";
import * as connections from "../src/integrations/connections";
import * as crypto from "../src/integrations/crypto";
import { Api } from "../src/integrations/http";
import "../src/integrations/providers";
import { PROVIDERS } from "../src/integrations/registry";
import * as sync from "../src/integrations/sync";
import type { IntegrationConnection } from "../src/models";
import type { PublicApp } from "../src/services/entitlements";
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
  edition.oauthApps = undefined;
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

describe("a new record that the cache holds already", () => {
  // A Paddle order fetches its new customer to link it (`relatedMissing`) before the sync stores the customer's own
  // `customer.created`. That change then matches the cache, yet the board that adds an item for each new customer needs it.
  it("still adds its item where an automation asks, once, and tells the rows nothing", async () => {
    registerSteps(fake);
    addConnection();
    const B = "00000000-0000-4000-8000-0000000000b1", F = "00000000-0000-4000-8000-0000000000f1";
    db.insert("board", { id: B, workspace_id: WS, name: "Invoices", kind: "board", position: 0, created_at: T0, updated_at: T0 });
    db.insert("board_group", { id: "00000000-0000-4000-8000-0000000000a1", board_id: B, name: "G", position: 0, created_at: T0, updated_at: T0 });
    db.insert("field", { id: "00000000-0000-4000-8000-0000000000f0", board_id: B, name: "Name", type: "text", config: {}, position: 0, is_primary: true, created_at: T0, updated_at: T0 });
    db.insert("field", { id: F, board_id: B, name: "Invoice", type: "record", config: { connection_id: CONN, provider: fake.key, entity: "invoice" }, position: 1,
      is_primary: false, created_at: T0, updated_at: T0 });
    db.insert("automation", { id: "00000000-0000-4000-8000-0000000000c1", board_id: B, name: "Add new invoices", enabled: true,
      trigger: { type: `${fake.key}.record_created`, field_id: F }, conditions: [], actions: [], created_by: USER, run_count: 0, created_at: T0, updated_at: T0 });
    const rec = recordData("i1", "Invoice 1");
    records.store(ctx(), CONN, "invoice", [rec]);
    fake.next = (c) => ({ changes: [{ entity: "invoice", record: rec, op: "created" }], cursor: { after: String(Number(c.after) + 1) }, more: false });
    const items = () => db.raw<{ v: string }>("SELECT json_extract(data, ?) AS v FROM \"row\" WHERE board_id = ? AND deleted_at IS NULL", `$."${F}"`, B).map((r) => r.v);
    await sync.sync(ctx(), conn(), fake);
    expect(items()).toEqual(["i1"]);
    // Seen again (an overlap of the feed): the board links it already, so no second item.
    await sync.sync(ctx(), conn(), fake);
    expect(items()).toEqual(["i1"]);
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

/** A fake of the hosted platform's OAuth apps (src/edition.ts `oauthApps`): `answer` is the next token answer. */
function fakeApps(app: PublicApp | null = { client_id: "platform-cid", redirect_uri: "https://api.example/oauth/fakeoauth/callback" }) {
  const calls = { token: [] as Record<string, unknown>[], revoke: [] as string[], account: [] as [string, string | null, boolean][] };
  const state = { app, answer: (): Response | null => Response.json({ access_token: "p-access", refresh_token: "p-refresh", expires_in: 3600 }) };
  const apps: OAuthApps = {
    app: () => state.app,
    token: async (_ctx, provider, grant) => {
      calls.token.push({ provider, ...grant });
      return state.answer();
    },
    revoke: async (_ctx, _provider, token) => void calls.revoke.push(token),
    account: (_ctx, c, on) => void calls.account.push([c.id, c.account_id, on]),
  };
  edition.oauthApps = apps;
  return { calls, state };
}

/** An OAuth provider that uses the shared token path (`Provider.tokenRequest`). */
function oauthProvider(): Fake {
  const p = new Fake("fakeoauth");
  p.oauth = { authorizeUrl: "https://auth.example/authorize", tokenUrl: "https://auth.example/token", revokeUrl: "https://auth.example/revoke", scopes: ["all"] };
  p.credentialFields = [{ key: "client_id", label: "Client ID", required: true }, { key: "client_secret", label: "Client secret", required: true, secret: true },
    { key: "folder", label: "Folder" }];
  p.webhooks = true;
  p.accountInfo = async () => ["acct-1", "Acct"];
  PROVIDERS.set(p.key, p);
  fake = p;
  return p;
}

const fetched = () => (globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0]));

describe("a connection on the server's OAuth app", () => {
  async function connect(): Promise<{ c: IntegrationConnection; apps: ReturnType<typeof fakeApps>; state: string; url: URL }> {
    oauthProvider();
    const apps = fakeApps();
    stubFetch(() => new Response("{}", { status: 500 }));
    const c = await connections.create(ctx(), WS, "fakeoauth", "Mine", {}, {}, admin);
    const url = new URL((await connections.authorizeUrl(ctx(), c, admin))!);
    return { c, apps, state: url.searchParams.get("state")!, url };
  }
  const row = (id: string) => db.get<IntegrationConnection>("integration_connection", id)!;

  it("signs in with the app's client id and redirect address, and a state that starts with the slug", async () => {
    const { c, url, state } = await connect();
    expect(usesPlatformApp(c)).toBe(true);
    expect(c.settings.client_id).toBeUndefined();
    expect(await crypto.unseal(ctx(), c.credentials)).toEqual({});
    expect(url.searchParams.get("client_id")).toBe("platform-cid");
    expect(url.searchParams.get("redirect_uri")).toBe("https://api.example/oauth/fakeoauth/callback");
    expect(state.startsWith("t~")).toBe(true);
    const shown = await connections.serialize(ctx(), c, { admin: true });
    expect(shown).toMatchObject({ platform_app: true, webhook_url: null });
  });

  it("spends the code through the hook, keeps no secret, and registers the account", async () => {
    const { c, apps, state } = await connect();
    const done = await connections.complete(ctx(), state, "the-code", {}, admin);
    expect(apps.calls.token).toEqual([{ provider: "fakeoauth", grant: "authorization_code", code: "the-code" }]);
    expect(fetched()).toEqual([]);
    expect(done.status).toBe("connected");
    expect(await crypto.unseal(ctx(), row(c.id).tokens)).toMatchObject({ access_token: "p-access", refresh_token: "p-refresh" });
    expect(apps.calls.account).toEqual([[c.id, "acct-1", true]]);
    // A second sign-in that changes nothing says it again.
    const again = new URL((await connections.authorizeUrl(ctx(), row(c.id), admin))!).searchParams.get("state")!;
    await connections.complete(ctx(), again, "code-2", {}, admin);
    expect(apps.calls.account).toEqual([[c.id, "acct-1", true], [c.id, "acct-1", true]]);
  });

  it("refuses a state with another workspace's slug, and a provider error in the token answer", async () => {
    const { c, apps, state } = await connect();
    await expect(connections.complete(ctx(), "other~" + state.slice(2), "code", {}, admin)).rejects.toThrow(/another workspace/);
    expect(apps.calls.token).toEqual([]);
    apps.state.answer = () => Response.json({ error: "invalid_grant", error_description: "bad code" }, { status: 400 });
    await expect(connections.complete(ctx(), state, "code", {}, admin)).rejects.toThrow(/bad code/);
    expect(row(c.id).status).toBe("pending");
    expect(apps.calls.account).toEqual([]);
  });

  it("saves its settings without a client id, and drops app keys that are sent", async () => {
    const { c, apps, state } = await connect();
    await connections.complete(ctx(), state, "code", {}, admin);
    await connections.update(ctx(), row(c.id), { name: "Renamed", credentials: { folder: "/in" }, settings: { usable_by: "members" }, actor: admin });
    await connections.update(ctx(), row(c.id), { credentials: { client_id: "mine", client_secret: "s" }, actor: admin });
    const now = row(c.id);
    expect(now).toMatchObject({ name: "Renamed", status: "connected" });
    expect(now.settings).toMatchObject({ app: "platform", folder: "/in", usable_by: "members" });
    expect(now.settings.client_id).toBeUndefined();
    expect(await crypto.unseal(ctx(), now.credentials)).toEqual({});
    expect(apps.calls.token.length).toBe(1);
  });

  async function connected(tokens: Record<string, unknown> = { access_token: "old", refresh_token: "r1", expires_at: 1 }): Promise<ReturnType<typeof fakeApps>> {
    oauthProvider();
    const apps = fakeApps();
    stubFetch(() => new Response("{}", { status: 500 }));
    addConnection({ settings: { app: "platform", poll_minutes: 10 }, tokens: await crypto.seal(ctx(), tokens) });
    return apps;
  }

  it("refreshes through the hook and keeps the refresh token that the answer leaves out", async () => {
    const apps = await connected();
    apps.state.answer = () => Response.json({ access_token: "fresh", expires_in: 3600 });
    const api = await connections.api(ctx(), conn());
    expect(api.creds).toMatchObject({ client_id: "platform-cid" });
    expect(api.creds.client_secret).toBeUndefined();
    expect(await api.accessToken()).toBe("fresh");
    expect(apps.calls.token).toEqual([{ provider: "fakeoauth", grant: "refresh_token", refresh_token: "r1" }]);
    expect(await crypto.unseal(ctx(), conn().tokens)).toMatchObject({ access_token: "fresh", refresh_token: "r1" });
    expect(fetched()).toEqual([]);
  });

  it("needs a new sign-in only when the provider refuses the grant", async () => {
    const apps = await connected();
    const refresh = async () => (await connections.api(ctx(), conn())).refresh({ force: true });
    apps.state.answer = () => Response.json({ error: "app_unavailable" }, { status: 403 });
    await expect(refresh()).rejects.toThrow(/not available/);
    apps.state.answer = () => Response.json({ error: "rate_limited" }, { status: 429 });
    await expect(refresh()).rejects.toThrow(/Too many/);
    apps.state.answer = () => null; // no PLATFORM_URL or secret
    await expect(refresh()).rejects.toThrow(/not set up/);
    apps.state.answer = () => new Response("Bad gateway", { status: 502 });
    await expect(refresh()).rejects.toThrow(/did not answer/);
    apps.state.answer = () => {
      throw new TypeError("network");
    };
    await expect(refresh()).rejects.toThrow(/Couldn't reach/);
    expect(conn()).toMatchObject({ status: "connected", last_error: null });
    apps.state.answer = () => Response.json({ error: "invalid_grant", error_description: "Token revoked" }, { status: 400 });
    await expect(refresh()).rejects.toThrow(/needs reconnecting/);
    expect(conn().status).toBe("needs_reauth");
    expect(conn().last_error).toMatch(/Token revoked/);
  });

  it("fails softly when the app is gone: the sync backs off, and a new sign-in is refused with the reason", async () => {
    const apps = await connected();
    apps.state.app = null;
    fake.next = async () => {
      await (await connections.api(ctx(), conn())).accessToken();
      return { changes: [], cursor: {}, more: false };
    };
    await sync.run(ctx(), CONN);
    expect(conn().status).toBe("connected");
    expect(conn().last_error).toMatch(/app is not available/);
    expect(conn().cursor.failures).toBe(1);
    expect(apps.calls.token).toEqual([]);
    await expect(connections.authorizeUrl(ctx(), conn(), admin)).rejects.toThrow(/app is not available/);
    // A new connection needs its own keys again.
    fake.multipleConnections = true;
    await expect(connections.create(ctx(), WS, "fakeoauth", "New", {}, {}, admin)).rejects.toThrow(/'Client ID' is required/);
  });

  it("revokes through the hook and unregisters the account when it is removed", async () => {
    const apps = await connected();
    await connections.disconnect(ctx(), conn(), admin);
    expect(apps.calls.revoke).toEqual(["r1"]);
    expect(apps.calls.account).toEqual([[CONN, "acct", false]]);
    expect(conn()).toBeUndefined();
    expect(fetched()).toEqual([]);
  });
});

describe("a connection with its own app keys, beside the server's app", () => {
  it("never calls the hook, and keeps its own redirect address, state and webhook URL", async () => {
    oauthProvider();
    const apps = fakeApps();
    stubFetch((url) => (url === "https://auth.example/token"
      ? Response.json({ access_token: "own-access", refresh_token: "own-refresh", expires_in: 3600 }) : new Response("{}", { status: 200 })));
    const c = await connections.create(ctx(), WS, "fakeoauth", "Own", { client_id: "own-cid", client_secret: "own-secret" }, {}, admin);
    expect(usesPlatformApp(c)).toBe(false);
    const url = new URL((await connections.authorizeUrl(ctx(), c, admin))!);
    expect(url.searchParams.get("client_id")).toBe("own-cid");
    expect(url.searchParams.get("redirect_uri")).toBe("https://t.example/integrations/callback");
    const state = url.searchParams.get("state")!;
    expect(state).not.toContain("~");
    const done = await connections.complete(ctx(), state, "code", {}, admin);
    expect(await connections.serialize(ctx(), done, { admin: true })).toMatchObject({ platform_app: false,
      webhook_url: `https://t.example/api/integrations/hooks/${done.webhook_token}`, credentials: { client_id: "own-cid" } });
    const api = await connections.api(ctx(), done);
    await api.refresh({ force: true });
    await connections.disconnect(ctx(), db.get<IntegrationConnection>("integration_connection", c.id)!, admin);
    expect(apps.calls).toEqual({ token: [], revoke: [], account: [] });
    expect(fetched()).toEqual(["https://auth.example/token", "https://auth.example/token", "https://auth.example/revoke"]);
  });

  it("the Worker's own app variables win over the server's app", async () => {
    oauthProvider();
    fakeApps();
    const env = { FAKEOAUTH_CLIENT_ID: "env-cid", FAKEOAUTH_CLIENT_SECRET: "env-secret" } as unknown as Env;
    const withEnv = new Ctx(db, env, { id: "t1", slug: "t", origin: "https://t.example", status: "active" }, owner);
    const c = await connections.create(withEnv, WS, "fakeoauth", "Env", {}, {}, admin);
    expect(usesPlatformApp(c)).toBe(false);
    expect(new URL((await connections.authorizeUrl(withEnv, c, admin))!).searchParams.get("client_id")).toBe("env-cid");
  });
});

describe("what the catalog says about a provider's app", () => {
  const app: PublicApp = { client_id: "p", redirect_uri: "https://api.example/cb", environment: "production" };
  const required = (d: Record<string, unknown>) => (d.credential_fields as { key: string; required?: boolean }[]).filter((f) => f.required).map((f) => f.key);

  it("server_app: with the server's app or the Worker's variables, never without OAuth", () => {
    const qb = PROVIDERS.get("quickbooks")!;
    expect(qb.describe({} as Env)).toMatchObject({ server_app: false });
    expect(required(qb.describe({} as Env))).toEqual(["client_id", "client_secret", "environment"]);
    // The server's app also names the environment and receives the webhooks.
    expect(qb.platformFields).toEqual(["client_id", "client_secret", "environment", "webhook_verifier"]);
    expect(qb.describe({} as Env, app)).toMatchObject({ server_app: true });
    expect(required(qb.describe({} as Env, app))).toEqual([]);
    // The Worker's variables give no environment: it is still asked.
    const env = { QUICKBOOKS_CLIENT_ID: "c", QUICKBOOKS_CLIENT_SECRET: "s" } as unknown as Env;
    expect(qb.describe(env)).toMatchObject({ server_app: true });
    expect(required(qb.describe(env))).toEqual(["environment"]);
    expect(required(qb.describe(env, app))).toEqual(["environment"]);
    expect(PROVIDERS.get("dropbox")!.describe({} as Env, app)).toMatchObject({ server_app: true });
    expect(PROVIDERS.get("slack")!.describe({} as Env, app)).toMatchObject({ server_app: false });
  });

  it("QuickBooks takes the environment from the server's app and asks no verifier", async () => {
    edition.oauthApps = { app: () => app, token: async () => null, revoke: async () => undefined, account: () => undefined };
    const c = await connections.create(ctx(), WS, "quickbooks", "", { webhook_verifier: "v" }, {}, admin);
    expect(c.settings).toMatchObject({ app: "platform", environment: "production" });
    expect(await crypto.unseal(ctx(), c.credentials)).toEqual({});
    const api = await Api.open(ctx(), c, PROVIDERS.get("quickbooks")!);
    expect(api.creds).toMatchObject({ client_id: "p", environment: "production" });
  });
});

describe("the keys a webhook's signature is checked with", () => {
  it("include the Worker's own app secret where the connection has none", async () => {
    const dropbox = PROVIDERS.get("dropbox")!;
    const env = { DROPBOX_CLIENT_ID: "env-id", DROPBOX_CLIENT_SECRET: "env-secret" } as unknown as Env;
    const withEnv = new Ctx(db, env, { id: "t1", slug: "t", origin: "https://t.example", status: "active" }, owner);
    fake = dropbox as unknown as Fake;
    const onEnv = addConnection({ settings: {} });
    expect(await connections.webhookCreds(withEnv, onEnv, dropbox)).toMatchObject({ client_id: "env-id", client_secret: "env-secret" });
    const body = new TextEncoder().encode('{"list_folder":{"accounts":["a"]}}');
    const sig = createHmac("sha256", "env-secret").update(body).digest("hex");
    expect(await dropbox.verifyWebhook(await connections.webhookCreds(withEnv, onEnv, dropbox), { "x-dropbox-signature": sig }, body)).toBe(true);
    // The connection's own secret wins.
    const own = { ...onEnv, settings: { client_id: "own" }, credentials: await crypto.seal(withEnv, { client_secret: "own-secret" }) };
    expect(await connections.webhookCreds(withEnv, own, dropbox)).toMatchObject({ client_id: "own", client_secret: "own-secret" });
    // A connection on the server's app has no key here: the server receives the webhooks.
    fakeApps();
    const platform = { ...onEnv, settings: { app: "platform" } };
    const creds = await connections.webhookCreds(withEnv, platform, dropbox);
    expect(creds.client_secret).toBeUndefined();
    expect(await dropbox.verifyWebhook(creds, { "x-dropbox-signature": sig }, body)).toBe(false);
  });
});
