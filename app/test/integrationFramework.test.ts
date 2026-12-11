/** The generic parts of the integrations framework that a GitHub App needs (github-integration-plan.md, section 5): F1
 *  tokens from an app (`Provider.appTokens`) and the install flow, F3 import filters that a provider defines, F4 webhook
 *  hints in the sync cursor, F6 choices with a context. A small fake provider stands in for GitHub. The last part checks
 *  that an OAuth provider's refresh still makes the same calls. */
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HonoEnv } from "../src/api/app";
import * as connectionRoutes from "../src/api/routes/connections";
import { Ctx } from "../src/ctx";
import type { Db } from "../src/db/sql";
import { type AppTokenRequest, type OAuthApps, edition } from "../src/edition";
import type { Env } from "../src/env";
import {
  type ChangeSet, type Choice, EntitySpec, IntegrationError, Provider, type RecordData, type SyncHints, describeImport, importSpec,
} from "../src/integrations/base";
import * as connections from "../src/integrations/connections";
import * as crypto from "../src/integrations/crypto";
import { Api } from "../src/integrations/http";
import * as imports from "../src/integrations/imports";
import "../src/integrations/providers";
import { PROVIDERS, getProvider, register } from "../src/integrations/registry";
import * as sync from "../src/integrations/sync";
import type { IntegrationConnection, User } from "../src/models";
import { actor } from "../src/services/actor";
import { ServiceError } from "../src/services/errors";
import type { PublicApp } from "../src/services/entitlements";
import type { TenantDO } from "../src/tenant";
import { memoryDb } from "./sqlite";

let db: Db;
const T0 = "2026-01-01T00:00:00.000Z";
const owner = { background: () => undefined, secret: () => "owner-secret-for-tests-0123456789" } as unknown as TenantDO;
const ctx = () => new Ctx(db, {} as Env, { id: "t1", slug: "t", origin: "https://t.example", status: "active" }, owner);
const USER = "00000000-0000-4000-8000-000000000001";
const OTHER = "00000000-0000-4000-8000-000000000009";
const WS = "00000000-0000-4000-8000-000000000002";
const CONN = "00000000-0000-4000-8000-000000000003";
/** A person in the browser: a sign-in to a service is bound to the browser session (connectSession.test.ts). */
const admin = actor({ type: "user", user_id: USER, label: "Ana", session: "session-of-ana" });
const now = () => Math.floor(Date.now() / 1000);

/** A GitHub-like provider: tokens from its app, an install in place of a code exchange, hints, a provider filter. */
class AppFake extends Provider {
  own: AppTokenRequest[] = [];
  installs: { code: string; params: Record<string, string> }[] = [];
  order: string[] = [];
  seen: Record<string, any>[] = [];
  contexts: Record<string, string>[] = [];
  wheres: Record<string, any>[] = [];
  next: (cursor: Record<string, any>) => ChangeSet | Promise<ChangeSet> = (c) => {
    const { hints: _read, ...rest } = c;
    return { changes: [], cursor: rest, more: false };
  };

  constructor(key = "fakeapp") {
    super();
    this.key = key;
    this.label = "Fakehub";
    this.appTokens = true;
    this.readsHints = true;
    this.webhooks = true;
    this.oauth = { authorizeUrl: "https://hub.example/login/oauth/authorize", tokenUrl: "https://hub.example/login/oauth/access_token", scopes: [],
      accountParam: "installation_id" };
    this.credentialFields = [{ key: "client_id", label: "Client ID", required: true }, { key: "client_secret", label: "Client secret", required: true, secret: true }];
    this.entities = { issue: new EntitySpec("issue", "Issue", { statuses: { Open: "green", Closed: "slate" } }) };
    this.choices = { repos: "Repositories", labels: "Labels" };
    this.imports = [importSpec("issues", "Issues", "One item per issue.", "issue", { filters: ["statuses"],
      extraFilters: [{ key: "repos", label: "Repositories", choices: "repos", multiple: true }, { key: "milestone", label: "Milestone", choices: "labels", multiple: false }] })];
  }

  signInUrl(api: Api, _redirectUri: string, state: string): string {
    const slug = api.platform ? (api.app as PublicApp & { app_slug?: string })?.app_slug : "own-app";
    return `https://hub.example/apps/${slug}/installations/new?${new URLSearchParams({ state })}`;
  }

  async finishInstall(api: Api, code: string, params: Record<string, string>): Promise<void> {
    this.order.push("finish");
    this.installs.push({ code, params });
    api.settings.installation_id = params.installation_id;
    api.settings.repos = [{ id: 1, name: "o/r" }];
    api.settings.usable_by = "members"; // reserved: never taken from an install
  }

  async accountInfo(): Promise<[string | null, string]> {
    return ["acct-9", "octo-org"];
  }

  routingAccount(conn: Pick<IntegrationConnection, "account_id" | "settings">): string | null {
    return String((conn.settings ?? {}).installation_id ?? "") || null;
  }

  async appToken(_api: Api, request: AppTokenRequest): Promise<Record<string, any>> {
    this.own.push(request);
    return this.appTokenFrom({ token: "own-token", expires_at: new Date(Date.now() + 3600_000).toISOString() });
  }

  async startCursor(): Promise<Record<string, any>> {
    return { since: "0" };
  }

  async changes(_api: Api, _e: Set<string>, cursor: Record<string, any>): Promise<ChangeSet> {
    this.seen.push(structuredClone(cursor));
    return this.next(cursor);
  }

  verifyWebhook(): boolean {
    return true;
  }

  webhookHints(_headers: Record<string, string>, body: Uint8Array): SyncHints | null {
    const data = JSON.parse(new TextDecoder().decode(body)) as { nodes?: string[] };
    return data.nodes ? { nodes: data.nodes, events: ["issues.edited"] } : null;
  }

  async listChoices(_api: Api, kind: string, context: Record<string, string> = {}): Promise<Choice[]> {
    this.contexts.push(context);
    return [{ value: "o/r", label: kind, hint: "" }];
  }

  async listRecords(_api: Api, _entity: string, where: Record<string, any>): Promise<[RecordData[], any]> {
    this.wheres.push(where);
    return [[], null];
  }

  async countRecords(_api: Api, _entity: string, where: Record<string, any>): Promise<number | null> {
    this.wheres.push(where);
    return 0;
  }
}

let fake: AppFake;

/** A fake of the hosted platform (src/edition.ts `oauthApps`) with the app-token calls. */
function fakeApps() {
  const calls = { appToken: [] as Record<string, unknown>[], appInstallation: [] as string[], claim: [] as Record<string, unknown>[],
    account: [] as [string, string | null, boolean][], token: 0 };
  const state = {
    app: { client_id: "platform-cid", redirect_uri: "https://api.example/oauth/fakeapp/callback", app_slug: "plugboard-test" } as PublicApp | null,
    token: (): Response | null => Response.json({ token: "p-token", expires_at: new Date(Date.now() + 3600_000).toISOString(), permissions: {} }, { status: 201 }),
    claim: (): Response | null => Response.json({ ok: true }),
  };
  const apps: OAuthApps = {
    app: () => state.app,
    token: async () => {
      calls.token++;
      return null;
    },
    revoke: async () => undefined,
    account: (_ctx, c, on) => void calls.account.push([c.id, c.account_id, on]),
    appToken: async (_ctx, provider, request) => {
      calls.appToken.push({ provider, ...request });
      return state.token();
    },
    appInstallation: async (_ctx, _provider, id) => {
      calls.appInstallation.push(id);
      return Response.json({ id: Number(id), account: { id: 9, login: "octo-org" } });
    },
    claim: async (_ctx, provider, claim) => {
      fake.order.push("claim");
      calls.claim.push({ provider, ...claim });
      return state.claim();
    },
  };
  edition.oauthApps = apps;
  return { calls, state };
}

function stubFetch(answer: (url: string, init: RequestInit) => Response): ReturnType<typeof vi.fn> {
  const f = vi.fn(async (url: string, init: RequestInit) => answer(String(url), init));
  vi.stubGlobal("fetch", f);
  return f;
}

function addConnection(values: Partial<IntegrationConnection> = {}): IntegrationConnection {
  db.insert("integration_connection", { id: CONN, workspace_id: WS, provider: fake.key, name: "C", status: "connected", credentials: "",
    tokens: "", account_id: "acct-9", account_name: "octo-org", settings: { poll_minutes: 10, installation_id: "77" }, cursor: { since: "5" },
    webhook_token: "ih_x", created_at: T0, updated_at: T0, ...values });
  return conn();
}

const conn = () => db.get<IntegrationConnection>("integration_connection", CONN)!;
const stored = async () => crypto.unseal(ctx(), conn().tokens);
const bearer = (f: ReturnType<typeof vi.fn>, i: number) => ((f.mock.calls[i][1] as RequestInit).headers as Record<string, string>).Authorization;

beforeEach(() => {
  db = memoryDb();
  db.insert("user", { id: USER, name: "Ana", email: "ana@x.test", emailVerified: 1, createdAt: T0, updatedAt: T0 });
  db.insert("user", { id: OTHER, name: "Bo", email: "bo@x.test", emailVerified: 1, createdAt: T0, updatedAt: T0 });
  db.insert("workspace", { id: WS, name: "W", created_at: T0, updated_at: T0 });
  db.insert("workspace_member", { id: "00000000-0000-4000-8000-000000000004", workspace_id: WS, user_id: USER, role: "admin", created_at: T0 });
  db.insert("workspace_member", { id: "00000000-0000-4000-8000-000000000005", workspace_id: WS, user_id: OTHER, role: "admin", created_at: T0 });
  fake = register(new AppFake());
});

afterEach(() => {
  for (const k of ["fakeapp", "fakeoauth", "fakeplain", "badfilter"]) PROVIDERS.delete(k);
  edition.oauthApps = undefined;
  vi.unstubAllGlobals();
});

describe("F1: tokens from an app, through the server's app", () => {
  it("makes the first token when the first request needs one, and keeps it with its expiry", async () => {
    const apps = fakeApps();
    addConnection({ settings: { app: "platform", installation_id: "77", poll_minutes: 10 } });
    const f = stubFetch(() => new Response("{}", { status: 200 }));
    const api = await connections.api(ctx(), conn());
    expect(api.platform).toBe(true);
    expect((await api.request("GET", "https://hub.example/x")).status).toBe(200);
    expect(apps.calls.appToken).toEqual([{ provider: "fakeapp", installation_id: "77" }]);
    expect(bearer(f, 0)).toBe("Bearer p-token");
    const t = await stored();
    expect(t.access_token).toBe("p-token");
    expect(Math.abs(t.expires_at - (now() + 3600))).toBeLessThan(5);
    expect(apps.calls.token).toBe(0); // never the OAuth refresh grant
  });

  it("asks for a new token before the kept one expires, and not while it is fresh", async () => {
    const apps = fakeApps();
    addConnection({ settings: { app: "platform", installation_id: "77" }, tokens: await crypto.seal(ctx(), { access_token: "fresh", expires_at: now() + 3600 }) });
    const f = stubFetch(() => new Response("{}", { status: 200 }));
    await (await connections.api(ctx(), conn())).request("GET", "https://hub.example/x");
    expect(apps.calls.appToken).toEqual([]);
    expect(bearer(f, 0)).toBe("Bearer fresh");
    db.run("UPDATE integration_connection SET tokens = ? WHERE id = ?", await crypto.seal(ctx(), { access_token: "old", expires_at: now() + 30 }), CONN);
    await (await connections.api(ctx(), conn())).request("GET", "https://hub.example/x");
    expect(apps.calls.appToken).toHaveLength(1);
    expect(bearer(f, 1)).toBe("Bearer p-token");
  });

  it("asks for a new token once after a 401, then gives the answer back", async () => {
    const apps = fakeApps();
    addConnection({ settings: { app: "platform", installation_id: "77" }, tokens: await crypto.seal(ctx(), { access_token: "revoked", expires_at: now() + 3600 }) });
    let n = 0;
    const f = stubFetch(() => new Response("{}", { status: n++ === 0 ? 401 : 200 }));
    const api = await connections.api(ctx(), conn());
    expect((await api.request("GET", "https://hub.example/x")).status).toBe(200);
    expect(apps.calls.appToken).toHaveLength(1);
    expect([bearer(f, 0), bearer(f, 1)]).toEqual(["Bearer revoked", "Bearer p-token"]);
    // Always 401: one new token, then the 401 goes back to the provider.
    n = -100;
    stubFetch(() => new Response("{}", { status: 401 }));
    db.run("UPDATE integration_connection SET tokens = ? WHERE id = ?", await crypto.seal(ctx(), { access_token: "x", expires_at: now() + 3600 }), CONN);
    expect((await (await connections.api(ctx(), conn())).request("GET", "https://hub.example/x")).status).toBe(401);
    expect(apps.calls.appToken).toHaveLength(2);
    // The stream path (downloads) does the same.
    stubFetch(() => new Response("{}", { status: 200 }));
    expect((await (await connections.api(ctx(), conn())).stream("GET", "https://hub.example/f")).status).toBe(200);
  });

  it("the server's own refusals never need a new sign-in; a removed installation does", async () => {
    const apps = fakeApps();
    addConnection({ settings: { app: "platform", installation_id: "77" } });
    const refresh = async () => (await connections.api(ctx(), conn())).refresh({ force: true });
    const refusals: [() => Response | null, RegExp][] = [
      [() => Response.json({ error: "app_unavailable" }, { status: 403 }), /not available/],
      [() => Response.json({ error: "rate_limited" }, { status: 429 }), /Too many/],
      [() => Response.json({ error: "provider_unreachable" }, { status: 502 }), /did not answer/],
      [() => Response.json({ error: "invalid_request" }, { status: 400 }), /did not answer/],
      [() => new Response("Bad gateway", { status: 502 }), /did not answer/],
      [() => null, /not set up/],
      [() => {
        throw new TypeError("network");
      }, /Couldn't reach/],
      // The provider's own refusal that is not about the installation (a secondary rate limit): it passes too.
      [() => Response.json({ message: "You have exceeded a secondary rate limit" }, { status: 403 }), /refused a token \(HTTP 403\)/],
    ];
    for (const [answer, message] of refusals) {
      apps.state.token = answer;
      await expect(refresh()).rejects.toThrow(message);
      expect(conn()).toMatchObject({ status: "connected" });
    }
    apps.state.token = () => Response.json({ message: "Not Found" }, { status: 404 });
    await expect(refresh()).rejects.toThrow(/needs reconnecting/);
    expect(conn().status).toBe("needs_reauth");
    db.run("UPDATE integration_connection SET status = 'connected' WHERE id = ?", CONN);
    apps.state.token = () => Response.json({ error: "installation_unknown" }, { status: 403 });
    await expect(refresh()).rejects.toThrow(/connect again/);
    expect(conn().status).toBe("needs_reauth");
  });

  it("reads the installation through the server's app", async () => {
    const apps = fakeApps();
    addConnection({ settings: { app: "platform", installation_id: "77" } });
    const api = await connections.api(ctx(), conn());
    expect(await fake.appInstallation(api, "77")).toMatchObject({ account: { login: "octo-org" } });
    expect(apps.calls.appInstallation).toEqual(["77"]);
  });
});

describe("F1: tokens from an app, with the connection's own app keys", () => {
  it("the provider makes the token (no server on a self-hosted server)", async () => {
    addConnection({ settings: { client_id: "own", installation_id: "77" } });
    const f = stubFetch(() => new Response("{}", { status: 200 }));
    await (await connections.api(ctx(), conn())).request("GET", "https://hub.example/x");
    expect(fake.own).toEqual([{ installation_id: "77" }]);
    expect(bearer(f, 0)).toBe("Bearer own-token");
  });

  it("beside the server's app, never calls it", async () => {
    const apps = fakeApps();
    addConnection({ settings: { client_id: "own", installation_id: "77" } });
    stubFetch(() => new Response("{}", { status: 200 }));
    await (await connections.api(ctx(), conn())).request("GET", "https://hub.example/x");
    expect(fake.own).toHaveLength(1);
    expect(apps.calls.appToken).toEqual([]);
  });

  it("a connection without an installation needs a new sign-in", async () => {
    addConnection({ settings: { client_id: "own" } });
    await expect((await connections.api(ctx(), conn())).refresh({ force: true })).rejects.toThrow(/needs reconnecting/);
    expect(conn().status).toBe("needs_reauth");
  });
});

describe("F1: the install flow", () => {
  async function start(): Promise<{ c: IntegrationConnection; state: string; url: URL }> {
    const c = await connections.create(ctx(), WS, "fakeapp", "Hub", {}, {}, admin);
    const url = new URL((await connections.authorizeUrl(ctx(), c, admin))!);
    return { c, state: url.searchParams.get("state")!, url };
  }

  it("on the server's app: the install address, the claim with the grant, then the provider finishes", async () => {
    const apps = fakeApps();
    const { c, state, url } = await start();
    expect(url.origin + url.pathname).toBe("https://hub.example/apps/plugboard-test/installations/new");
    expect(state.startsWith("t~")).toBe(true);
    const done = await connections.complete(ctx(), state, "", { installation_id: "77", grant: "g1", setup_action: "install" }, admin);
    expect(fake.order).toEqual(["claim", "finish"]);
    expect(apps.calls.claim).toEqual([{ provider: "fakeapp", account_id: "77", connection_id: c.id, grant: "g1" }]);
    expect(fake.installs).toEqual([{ code: "", params: { installation_id: "77", grant: "g1", setup_action: "install" } }]);
    expect(done).toMatchObject({ status: "connected", account_id: "acct-9", account_name: "octo-org" });
    expect(done.settings).toMatchObject({ app: "platform", installation_id: "77", repos: [{ id: 1, name: "o/r" }], usable_by: "admins" });
    // The routing report names the installation (`routingAccount`), not the account.
    expect(apps.calls.account).toEqual([[c.id, "77", true]]);
    await connections.disconnect(ctx(), done, admin);
    expect(apps.calls.account).toEqual([[c.id, "77", true], [c.id, "77", false]]);
  });

  it("refuses without a grant, with a grant the server does not know, and for another person, before any claim", async () => {
    const apps = fakeApps();
    let { state } = await start();
    await expect(connections.complete(ctx(), state, "", { installation_id: "77" }, admin)).rejects.toThrow(/expired or was not started here/);
    ({ state } = await start());
    apps.state.claim = () => Response.json({ error: "installation_unknown" }, { status: 403 });
    await expect(connections.complete(ctx(), state, "", { installation_id: "77", grant: "g1" }, admin)).rejects.toThrow(/expired or was not started here/);
    ({ state } = await start());
    const bo = actor({ type: "user", user_id: OTHER, label: "Bo", session: "session-of-bo" });
    await expect(connections.complete(ctx(), state, "", { installation_id: "77", grant: "g1" }, bo)).rejects.toThrow(/someone else/);
    expect(apps.calls.claim).toHaveLength(1); // only the second
    expect(fake.installs).toEqual([]);
    expect(conn()).toBeUndefined(); // CONN is not the created id
  });

  it("with own app keys: no server, no claim; the provider gets the code", async () => {
    const apps = fakeApps();
    const c = await connections.create(ctx(), WS, "fakeapp", "Own", { client_id: "own-cid", client_secret: "s" }, {}, admin);
    const url = new URL((await connections.authorizeUrl(ctx(), c, admin))!);
    expect(url.pathname).toBe("/apps/own-app/installations/new");
    const state = url.searchParams.get("state")!;
    expect(state).not.toContain("~");
    await expect(connections.complete(ctx(), state, "", { installation_id: "77" }, admin)).rejects.toThrow(/canceled/);
    const again = new URL((await connections.authorizeUrl(ctx(), c, admin))!).searchParams.get("state")!;
    const done = await connections.complete(ctx(), again, "c1", { installation_id: "77", setup_action: "install" }, admin);
    expect(fake.installs).toEqual([{ code: "c1", params: { installation_id: "77", setup_action: "install" } }]);
    expect(done.settings).toMatchObject({ installation_id: "77", client_id: "own-cid" });
    expect(apps.calls).toMatchObject({ claim: [], appToken: [], account: [] });
  });

  it("gives clear texts for the codes of the server's callback; other providers keep their text", async () => {
    fakeApps();
    const { state } = await start();
    expect(await connections.callbackRefusal(ctx(), state, "not_an_owner")).toBe("Ask an owner of the Fakehub organization to connect it");
    expect(await connections.callbackRefusal(ctx(), state, "installation_requested")).toMatch(/sent your request to an owner/);
    expect(await connections.callbackRefusal(ctx(), state, "something_new")).toBe("The sign-in was canceled or refused (something_new)");
    fake.callbackError = (code) => (code === "not_an_owner" ? "Own text" : null);
    expect(await connections.callbackRefusal(ctx(), state, "not_an_owner")).toBe("Own text");
    expect(await connections.callbackRefusal(ctx(), "nonsense", "not_an_owner")).toBe("The sign-in was canceled or refused (not_an_owner)");
    const oauth = new AppFake("fakeoauth");
    oauth.appTokens = false;
    PROVIDERS.set(oauth.key, oauth);
    const c = await connections.create(ctx(), WS, "fakeoauth", "O", { client_id: "x", client_secret: "y" }, {}, admin);
    const s = new URL((await connections.authorizeUrl(ctx(), c, admin))!).searchParams.get("state")!;
    expect(await connections.callbackRefusal(ctx(), s, "access_denied")).toBe("The sign-in was canceled or refused (access_denied)");
  });

  it("the registry refuses appTokens without oauth", () => {
    const p = new AppFake("fakeplain");
    p.oauth = null;
    expect(() => register(p)).toThrow(/appTokens needs oauth/);
  });
});

/** What a sync request with hints does, from the shared parts: the hosted RPC (src/saas/oauthApps.ts `queueSyncs`, tested
 *  in saas/queueSyncs.test.ts) and a connection's own webhook address both add the hints, then queue a sync. The
 *  export of the self-hosted edition leaves out every saas/ folder, so this file does not import it. */
function queueSyncs(c: Ctx, ids: string[], hints?: unknown): number {
  return c.db.tx(() => {
    let queued = 0;
    for (const id of ids) {
      const now = connections.getConnection(c, id);
      if (!now || now.status !== "connected") continue;
      if (hints !== undefined) sync.addHints(c, now, hints);
      if (sync.requestSync(c, now)) queued++;
    }
    return queued;
  });
}

describe("F4: webhook hints in the sync cursor", () => {
  const hints = (): Record<string, any> | undefined => (conn().cursor as Record<string, any>).hints;

  it("adds them as sets, idempotent, capped", () => {
    addConnection();
    const c = ctx();
    expect(c.db.tx(() => sync.addHints(c, conn(), { nodes: ["a", "b", "a"], events: ["issues.opened"] }))).toBe(true);
    expect(hints()).toEqual({ nodes: ["a", "b"], events: ["issues.opened"], refs: [] });
    expect(c.db.tx(() => sync.addHints(c, conn(), { nodes: ["b", "a"], events: ["issues.opened"] }))).toBe(false);
    expect(c.db.tx(() => sync.addHints(c, conn(), { nodes: [], events: [], refs: ["o/r@abc"] }))).toBe(true);
    expect(hints()).toEqual({ nodes: ["a", "b"], events: ["issues.opened"], refs: ["o/r@abc"] });
    expect(conn().cursor).toMatchObject({ since: "5" });
    const many = Array.from({ length: 600 }, (_, i) => `n${i}`);
    c.db.tx(() => sync.addHints(c, conn(), { nodes: many, events: Array.from({ length: 80 }, (_, i) => `e${i}`), refs: Array.from({ length: 150 }, (_, i) => `r${i}`) }));
    expect(hints()!.nodes).toHaveLength(sync.HINT_LIMITS.nodes);
    expect(hints()!.events).toHaveLength(sync.HINT_LIMITS.events);
    expect(hints()!.refs).toHaveLength(sync.HINT_LIMITS.refs);
    expect(hints()!.nodes.slice(0, 3)).toEqual(["a", "b", "n0"]);
    expect(hints()!.overflow).toBe(true);
  });

  it("drops what is not a short text, and keeps nothing for bad input", () => {
    addConnection();
    const c = ctx();
    expect(c.db.tx(() => sync.addHints(c, conn(), { nodes: [1, null, "x".repeat(301), "ok"], events: "issues" }))).toBe(true);
    expect(hints()).toEqual({ nodes: ["ok"], events: [], refs: [] });
    expect(c.db.tx(() => sync.addHints(c, conn(), "nonsense"))).toBe(false);
    expect(c.db.tx(() => sync.addHints(c, conn(), { nodes: [] }))).toBe(false);
  });

  it("keeps no hints for a provider that does not read them, or a connection that is not connected", () => {
    fake.readsHints = false;
    addConnection();
    queueSyncs(ctx(), [CONN], { nodes: ["a"], events: [] });
    expect(hints()).toBeUndefined();
    fake.readsHints = true;
    db.run("UPDATE integration_connection SET status = 'needs_reauth' WHERE id = ?", CONN);
    queueSyncs(ctx(), [CONN], { nodes: ["a"], events: [] });
    expect(hints()).toBeUndefined();
  });

  it("a good sync gives them to the provider and takes out what it read; a failed sync keeps them", async () => {
    addConnection();
    queueSyncs(ctx(), [CONN], { nodes: ["a", "b"], events: ["issues.edited"] });
    fake.next = () => {
      throw new IntegrationError("Fakehub is down");
    };
    await sync.run(ctx(), CONN);
    expect(conn().last_error).toBe("Fakehub is down");
    expect(hints()).toEqual({ nodes: ["a", "b"], events: ["issues.edited"], refs: [] });
    // The provider reads "a", leaves "b", and a webhook adds "c" while the sync waits for the service.
    fake.next = (c) => {
      const c2 = ctx();
      c2.db.tx(() => sync.addHints(c2, conn(), { nodes: ["c"], events: [] }));
      return { changes: [], cursor: { since: "6", hints: { nodes: ["b"], events: [], refs: [] } }, more: true };
    };
    await sync.run(ctx(), CONN);
    expect(fake.seen[1]).toEqual({ since: "5", hints: { nodes: ["a", "b"], events: ["issues.edited"], refs: [] } });
    expect(hints()).toEqual({ nodes: ["c", "b"], events: [], refs: [] });
    expect(conn().cursor).toMatchObject({ since: "6", more_rounds: 1 });
    // It reads them all: none are left.
    fake.next = (c) => ({ changes: [], cursor: { since: c.since }, more: false });
    await sync.run(ctx(), CONN);
    expect(hints()).toBeUndefined();
    expect(conn().cursor).toMatchObject({ since: "6" });
    expect(conn().last_error).toBeNull();
  });

  it("a provider that says more but neither moves nor reads its hints is stuck, as before", async () => {
    addConnection();
    queueSyncs(ctx(), [CONN], { nodes: ["a"], events: [] });
    fake.next = (c) => ({ changes: [], cursor: { ...c }, more: true });
    await sync.run(ctx(), CONN);
    expect(conn().last_error).toMatch(/did not move on/);
    expect(hints()).toEqual({ nodes: ["a"], events: [], refs: [] });
  });

  it("the connection's own webhook address adds the provider's hints (self-hosted, own keys)", async () => {
    addConnection();
    const app = new Hono<HonoEnv>();
    app.use("*", async (c, next) => {
      c.set("ctx", ctx());
      await next();
    });
    app.route("/api", connectionRoutes.publicRouter);
    const res = await app.request("https://t.example/api/integrations/hooks/ih_x", { method: "POST", body: JSON.stringify({ nodes: ["n1", "n2"] }) });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, queued: true });
    expect(hints()).toEqual({ nodes: ["n1", "n2"], events: ["issues.edited"], refs: [] });
  });
});

describe("F3: import filters that the provider defines", () => {
  it("are described only when an import has some", () => {
    expect(describeImport(fake.imports[0]).extra_filters).toEqual([
      { key: "repos", label: "Repositories", choices: "repos", multiple: true }, { key: "milestone", label: "Milestone", choices: "labels", multiple: false }]);
    for (const p of PROVIDERS.values()) {
      // GitHub came later and has provider filters. Every provider of before stays without the key.
      if (p !== fake && p.key !== "github") for (const spec of p.imports) expect("extra_filters" in describeImport(spec)).toBe(false);
    }
  });

  it("a filter whose list depends on other filters names them in /meta (GitHub: labels of the chosen repositories)", () => {
    expect(describeImport(fake.imports[0]).extra_filters).toEqual(expect.not.arrayContaining([expect.objectContaining({ context: expect.anything() })]));
    const issues = describeImport(getProvider("github").importSpec("issues")).extra_filters as Record<string, unknown>[];
    expect(issues.find((f) => f.key === "labels")).toEqual({ key: "labels", label: "Labels", choices: "labels", multiple: true, context: ["repositories"] });
    expect(issues.find((f) => f.key === "repositories")).not.toHaveProperty("context");
  });

  it("the registry checks their keys and lists", () => {
    const bad = (extra: NonNullable<ReturnType<typeof importSpec>["extraFilters"]>) => {
      const p = new AppFake("badfilter");
      p.imports = [importSpec("issues", "Issues", "", "issue", { extraFilters: extra })];
      return () => register(p);
    };
    expect(bad([{ key: "statuses", label: "S", choices: "repos", multiple: true }])).toThrow(/taken or not valid/);
    expect(bad([{ key: "parents", label: "S", choices: "repos", multiple: true }])).toThrow(/taken or not valid/);
    expect(bad([{ key: "repos", label: "R", choices: "nope", multiple: true }])).toThrow(/one of the provider's choices/);
    expect(bad([{ key: "repos", label: "R", choices: "repos", multiple: true }, { key: "repos", label: "R", choices: "repos", multiple: true }])).toThrow(/unique/);
    expect(bad([{ key: "milestone", label: "M", choices: "labels", multiple: false, context: ["repos"] }])).toThrow(/depends on a filter/);
    expect(bad([{ key: "repos", label: "R", choices: "repos", multiple: true, context: ["repos"] }])).toThrow(/depends on a filter/);
    expect(bad([{ key: "repos", label: "R", choices: "repos", multiple: true }])).not.toThrow();
  });

  it("are checked when chosen and reach listRecords and countRecords in the filter object", async () => {
    addConnection({ settings: { client_id: "own", installation_id: "77" } });
    expect(() => imports.choose(fake, "issues", { extra: { nope: ["x"] } })).toThrow(/no filter 'nope'/);
    expect(() => imports.choose(fake, "issues", { extra: { milestone: ["a", "b"] } })).toThrow(/choose one/);
    expect(() => imports.choose(fake, "issues", { extra: { repos: [3] } })).toThrow(/text/);
    expect(() => imports.choose(fake, "issues", { extra: { repos: Array.from({ length: 101 }, (_, i) => `r${i}`) } })).toThrow(/up to 100/);
    const choice = imports.choose(fake, "issues", { statuses: ["Open"], extra: { repos: ["o/r", " o/s ", "o/r", ""], milestone: ["v1"] } });
    expect(choice.extra).toEqual({ repos: ["o/r", "o/s"], milestone: "v1" });
    expect(imports.choose(fake, "issues", { extra: { repos: [] } }).extra).toEqual({});
    stubFetch(() => new Response("{}", { status: 200 }));
    await imports.preview(ctx(), conn(), choice);
    expect(fake.wheres).toEqual([
      { statuses: ["Open"], repos: ["o/r", "o/s"], milestone: "v1" }, { statuses: ["Open"], repos: ["o/r", "o/s"], milestone: "v1" }]);
    // Imports without them: the filter object is as before.
    expect(imports.whereOfChoice(imports.choose(getProvider("quickbooks"), "invoices", { statuses: ["Paid"] }))).toEqual({ statuses: ["Paid"] });
  });
});

describe("F6: choices with a context", () => {
  function routes(user: User): Hono<HonoEnv> {
    const app = new Hono<HonoEnv>();
    app.onError((err, c) => {
      if (err instanceof ServiceError) return c.json({ detail: err.message }, err.status as 400);
      throw err;
    });
    app.use("*", async (c, next) => {
      c.set("ctx", ctx());
      c.set("auth", { user, actor: actor({ type: "user", user_id: user.id, label: user.name }) });
      await next();
    });
    app.route("/api/v1", connectionRoutes.router);
    return app;
  }

  it("the route passes the query's short keys to listChoices; no query gives an empty context", async () => {
    addConnection({ settings: { client_id: "own", installation_id: "77" } });
    const user = db.get<User>("user", USER)!;
    const res = await routes(user).request(`https://t.example/api/v1/connections/${CONN}/choices/labels?repo=o%2Fr&Bad-Key=x&n=1`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([{ value: "o/r", label: "labels", hint: "" }]);
    await routes(user).request(`https://t.example/api/v1/connections/${CONN}/choices/repos`);
    expect(fake.contexts).toEqual([{ repo: "o/r", n: "1" }, {}]);
  });

  it("the context keeps at most 10 short keys of short values", () => {
    const q = new URLSearchParams([...Array.from({ length: 12 }, (_, i) => [`k${i}`, "v"]), ["long", "x".repeat(501)]] as [string, string][]);
    expect(Object.keys(connectionRoutes.choiceContext(q))).toHaveLength(10);
    expect(connectionRoutes.choiceContext(new URLSearchParams({ long: "x".repeat(501), ok: "y" }))).toEqual({ ok: "y" });
  });
});

describe("an OAuth provider's refresh is unchanged", () => {
  /** An OAuth provider on the shared token path, with its own app keys. */
  function oauthProvider(): Provider {
    const p = new AppFake("fakeoauth");
    p.appTokens = false;
    p.readsHints = false;
    p.oauth = { authorizeUrl: "https://auth.example/authorize", tokenUrl: "https://auth.example/token", scopes: ["all"] };
    PROVIDERS.set(p.key, p);
    return p;
  }

  it("posts the refresh grant to the token address with the app's keys, once, and stores the answer", async () => {
    const p = oauthProvider();
    const apps = fakeApps();
    db.insert("integration_connection", { id: CONN, workspace_id: WS, provider: p.key, name: "C", status: "connected",
      credentials: await crypto.seal(ctx(), { client_secret: "sec" }), tokens: await crypto.seal(ctx(), { access_token: "old", refresh_token: "r1", expires_at: 1 }),
      account_id: "a", account_name: "A", settings: { client_id: "cid" }, cursor: {}, webhook_token: "ih_x", created_at: T0, updated_at: T0 });
    const f = stubFetch((url) => (url === "https://auth.example/token"
      ? Response.json({ access_token: "a2", refresh_token: "r2", expires_in: 3600 }) : new Response("{}", { status: 200 })));
    const api = await Api.open(ctx(), conn(), p);
    expect(await api.accessToken()).toBe("a2");
    expect(f.mock.calls).toHaveLength(1);
    const [url, init] = f.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://auth.example/token");
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual({ Authorization: `Basic ${btoa("cid:sec")}`, Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" });
    expect(String(init.body)).toBe("grant_type=refresh_token&refresh_token=r1");
    expect(await stored()).toMatchObject({ access_token: "a2", refresh_token: "r2" });
    expect(apps.calls.appToken).toEqual([]);
    // A 401 refreshes once, through the same call.
    let n = 0;
    stubFetch((url) => (url === "https://auth.example/token" ? Response.json({ access_token: "a3", expires_in: 3600 }) : new Response("{}", { status: n++ ? 200 : 401 })));
    expect((await api.request("GET", "https://auth.example/data")).status).toBe(200);
    expect(await stored()).toMatchObject({ access_token: "a3", refresh_token: "r2" });
    expect(apps.calls.appToken).toEqual([]);
  });

  it("a provider without a token is not connected yet, as before", async () => {
    const p = oauthProvider();
    addConnection({ provider: p.key, settings: { client_id: "cid" } });
    await expect((await Api.open(ctx(), conn(), p)).accessToken()).rejects.toThrow(/isn't connected yet/);
  });
});
