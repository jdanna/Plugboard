/** A sign-in to a service finishes only in the browser session that started it (review finding S-H1: a login CSRF).
 *
 *  The attack: a person starts a connect in their own customer A. They make the victim's browser sign in to A with a
 *  sign-in link of A (a second session of the same account), and send that browser to the provider with their state.
 *  The provider (or Plugboard's platform) sends the victim's browser back with the victim's installation or account and
 *  a one-time grant, and the callback page posts it with A's session. Before the fix the user and the nonce passed, and
 *  the victim's installation became a connection of A. Now the state holds a tag of the session that started it
 *  (api/deps.ts `sessionTag`), and only that session finishes it.
 *
 *  Covers: the tag, the attack on a GitHub install through the server's app, the same on "Link GitHub" and on "Create the
 *  GitHub App for me", the other OAuth providers (a new state is bound; a state made before the deploy still finishes),
 *  and a request without a session. The cell path is in saas/connectSessionCells.test.ts. */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { authenticate, sessionCookieValue, sessionTag } from "../src/api/deps";
import { edition, type OAuthApps } from "../src/edition";
import "../src/integrations";
import { EntitySpec, Provider } from "../src/integrations/base";
import * as connections from "../src/integrations/connections";
import { completeLink, startLink } from "../src/integrations/github/identity";
import { completeManifest, startManifest, verifiedManifestWorkspace } from "../src/integrations/github/manifest";
import { PROVIDERS, getProvider } from "../src/integrations/registry";
import type { IntegrationConnection } from "../src/models";
import { type Actor, actor } from "../src/services/actor";
import type { PublicApp } from "../src/services/entitlements";
import { FakeGithub, type FakeInstallation, appKeys } from "./fakeGithub";
import { T0, USER, WS, ctx, db, fresh } from "./integrationBaselineWorld";

const SECRET = "c".repeat(64);
const ANOTHER_SESSION = /started in another browser session/;

let gh: FakeGithub;
let keys: Awaited<ReturnType<typeof appKeys>>;
let org: FakeInstallation;

/** A browser session of Ana: the actor that `authenticate` makes for its cookie, and the session's id. */
function browser(name: string): { actor: Actor; sessionId: string } {
  const sessionId = `sess-${name}`, token = `tok-${name}`;
  const later = new Date(Date.now() + 86_400_000).toISOString();
  db.run("INSERT INTO session (id, expiresAt, token, createdAt, updatedAt, userId) VALUES (?, ?, ?, ?, ?, ?)", sessionId, later, token, T0, T0, USER);
  const cookie = `better-auth.session_token=${sessionCookieValue(ctx(), token)}`;
  const auth = authenticate(ctx(), new Request("https://t.example/api/v1/me", { headers: { cookie } }));
  return { actor: auth.actor, sessionId };
}

beforeAll(async () => {
  keys = await appKeys();
});

beforeEach(() => {
  fresh();
  db.setMeta("secret", SECRET);
  gh = new FakeGithub();
  gh.publicKey = keys.publicKey;
  gh.addUser("victim-gh", [{ id: 900, role: "admin" }]);
  gh.addRepo("victim/secret");
  org = gh.addInstallation({ id: 900, login: "victim", type: "Organization" }, ["victim/secret"]);
  vi.stubGlobal("fetch", gh.fetch);
});

afterEach(() => {
  edition.oauthApps = undefined;
  vi.unstubAllGlobals();
});

describe("the session tag", () => {
  it("is short, does not show the session id, and differs between two sessions of one account", () => {
    const one = browser("one"), two = browser("two");
    expect(one.actor.session).toMatch(/^[A-Za-z0-9_-]{16}$/);
    expect(one.actor.session).toBe(sessionTag(SECRET, one.sessionId));
    expect(one.actor.session).not.toContain(one.sessionId);
    expect(two.actor.user_id).toBe(one.actor.user_id);
    expect(two.actor.session).not.toBe(one.actor.session);
    // The same session gives the same tag on each request.
    const again = authenticate(ctx(), new Request("https://t.example/api/v1/me", { headers: { cookie: `better-auth.session_token=${sessionCookieValue(ctx(), "tok-one")}` } }));
    expect(again.actor.session).toBe(one.actor.session);
  });
});

/** Plugboard's GitHub App (hosted): the platform's callback sends the browser back with the installation and a grant. */
function platformApps(): { claims: Record<string, unknown>[] } {
  const claims: Record<string, unknown>[] = [];
  const apps: OAuthApps = {
    app: () => ({ client_id: gh.app.client_id, redirect_uri: "https://api.example/oauth/github/callback", app_slug: gh.app.slug } as PublicApp),
    token: async () => null,
    revoke: async () => undefined,
    account: () => undefined,
    claim: async (_ctx, _p, claim) => {
      claims.push({ ...claim });
      return Response.json({ ok: true });
    },
    appToken: async (_ctx, _p, request) => Response.json(gh.mint(Number(request.installation_id), request.permissions ?? null), { status: 201 }),
    appInstallation: async (_ctx, _p, iid) => Response.json(gh.restInstallation(gh.installations.get(Number(iid))!)),
  };
  edition.oauthApps = apps;
  return { claims };
}

describe("the attack on a GitHub install (Plugboard's app)", () => {
  it("refuses the victim's browser, signed in to the attacker's account by a sign-in link", async () => {
    const { claims } = platformApps();
    const attacker = browser("attacker");
    const c = await connections.create(ctx(), WS, "github", "GitHub", {}, {}, attacker.actor);
    const state = new URL((await connections.authorizeUrl(ctx(), c, attacker.actor))!).searchParams.get("state")!;

    // The sign-in link gives the victim's browser a session of its own (the same account, another session).
    const victim = browser("victim");
    expect(victim.actor.user_id).toBe(attacker.actor.user_id);
    // GitHub and the platform send the victim's browser back with the victim's installation and the grant.
    const back = { installation_id: String(org.id), grant: "grant-of-the-victim-browser", setup_action: "install" };
    await expect(connections.complete(ctx(), state, "", back, victim.actor)).rejects.toThrow(ANOTHER_SESSION);
    // Nothing was claimed, the connection is not connected, and the state is not spent.
    expect(claims).toEqual([]);
    const now = db.get<IntegrationConnection>("integration_connection", c.id)!;
    expect(now.status).not.toBe("connected");
    expect(now.account_id).toBeNull();
    expect(now.oauth_nonce).toBeTruthy();
  });

  it("finishes in the session that started it", async () => {
    const { claims } = platformApps();
    const ana = browser("ana");
    const c = await connections.create(ctx(), WS, "github", "GitHub", {}, {}, ana.actor);
    const state = new URL((await connections.authorizeUrl(ctx(), c, ana.actor))!).searchParams.get("state")!;
    const done = await connections.complete(ctx(), state, "", { installation_id: String(org.id), grant: "g1", setup_action: "install" }, ana.actor);
    expect(done).toMatchObject({ status: "connected", account_id: "900" });
    expect(claims).toHaveLength(1);
  });

  it("refuses a GitHub state without a session, and a start without one", async () => {
    platformApps();
    const ana = browser("ana");
    const c = await connections.create(ctx(), WS, "github", "GitHub", {}, {}, ana.actor);
    const bare = actor({ type: "user", user_id: USER, label: "Ana" });
    await expect(connections.authorizeUrl(ctx(), c, bare)).rejects.toThrow(/in the browser/);
    // A state without `s` (as made by code that forgot it) does not finish a GitHub install.
    const state = new URL((await connections.authorizeUrl(ctx(), c, ana.actor))!).searchParams.get("state")!;
    const unbound = await withoutSession(state);
    await expect(connections.complete(ctx(), unbound, "", { installation_id: String(org.id), grant: "g1" }, ana.actor)).rejects.toThrow(ANOTHER_SESSION);
  });
});

/** The state with its `s` taken out and signed again (the customer's MAC): a state of the time before the fix. */
async function withoutSession(state: string): Promise<string> {
  const crypto = await import("../src/integrations/crypto");
  const tilde = state.indexOf("~");
  const prefix = tilde >= 0 ? state.slice(0, tilde + 1) : "";
  const signed = state.slice(tilde + 1);
  const data = JSON.parse(new TextDecoder().decode(crypto.unb64url(signed.split(".")[0])));
  delete data.s;
  const payload = crypto.b64url(new TextEncoder().encode(JSON.stringify(data)));
  return `${prefix}${payload}.${await crypto.mac(ctx(), payload)}`;
}

/** An OAuth provider as QuickBooks, Dropbox and Google Drive are: a code and tokens, no app installation. */
class Classic extends Provider {
  constructor() {
    super();
    this.key = "classicoauth";
    this.label = "Classic";
    this.entities = { invoice: new EntitySpec("invoice", "Invoice") };
    this.oauth = { authorizeUrl: "https://auth.example/authorize", tokenUrl: "https://auth.example/token", scopes: ["all"] };
    this.credentialFields = [{ key: "client_id", label: "Client ID", required: true }, { key: "client_secret", label: "Client secret", required: true, secret: true }];
  }
  async authHeaders(): Promise<Record<string, string>> {
    return {};
  }
  async exchangeCode(): Promise<Record<string, any>> {
    return { access_token: "a", refresh_token: "r", expires_at: Date.now() / 1000 + 3600 };
  }
  async accountInfo(): Promise<[string, string]> {
    return ["acct-classic", "Classic account"];
  }
}

describe("QuickBooks, Dropbox and Google Drive", () => {
  beforeEach(() => {
    PROVIDERS.set("classicoauth", new Classic());
  });
  afterEach(() => {
    PROVIDERS.delete("classicoauth");
  });

  const classic = async (by: Actor) => connections.create(ctx(), WS, "classicoauth", "Classic", { client_id: "cid", client_secret: "secret" }, {}, by);

  it("are OAuth providers without an app installation: a state of the time before the fix still finishes", () => {
    for (const key of ["quickbooks", "dropbox", "gdrive"]) expect(getProvider(key).appTokens).toBe(false);
  });

  it("bind a new state to the session: another session is refused, the same one finishes", async () => {
    const ana = browser("ana"), other = browser("other");
    const c = await classic(ana.actor);
    const state = new URL((await connections.authorizeUrl(ctx(), c, ana.actor))!).searchParams.get("state")!;
    await expect(connections.complete(ctx(), state, "the-code", {}, other.actor)).rejects.toThrow(ANOTHER_SESSION);
    expect((await connections.complete(ctx(), state, "the-code", {}, ana.actor)).status).toBe("connected");
  });

  it("finish a state made before the deploy (no session in it), in any session of the person", async () => {
    const ana = browser("ana"), later = browser("later");
    const c = await classic(ana.actor);
    const state = await withoutSession(new URL((await connections.authorizeUrl(ctx(), c, ana.actor))!).searchParams.get("state")!);
    expect((await connections.complete(ctx(), state, "the-code", {}, later.actor)).status).toBe("connected");
  });

  it("make a state without a session for a caller without one, as before", async () => {
    const bare = actor({ type: "user", user_id: USER, label: "Ana" });
    const c = await classic(bare);
    const state = new URL((await connections.authorizeUrl(ctx(), c, bare))!).searchParams.get("state")!;
    expect((await connections.complete(ctx(), state, "the-code", {}, bare)).status).toBe("connected");
  });
});

describe("Link GitHub (Plugboard's app)", () => {
  function linkApps(): { claims: { grant: string; state?: string }[] } {
    const claims: { grant: string; state?: string }[] = [];
    edition.oauthApps = {
      app: () => ({ client_id: gh.app.client_id, redirect_uri: "https://api.example/oauth/github/callback", app_slug: gh.app.slug } as PublicApp),
      token: async () => null,
      revoke: async () => undefined,
      account: () => undefined,
      identityStart: async (_ctx, _p, state) => Response.json({ authorize_url: `https://github.com/login/oauth/authorize?state=${encodeURIComponent(state)}` }),
      identityClaim: async (_ctx, _p, grant, state) => {
        claims.push({ grant, state });
        return Response.json({ id: "4242", login: "victim-gh" });
      },
    };
    return { claims };
  }

  it("refuses the victim's browser and links in the session that started", async () => {
    const { claims } = linkApps();
    const attacker = browser("attacker"), victim = browser("victim");
    ctx().db.insert("integration_connection", { id: "00000000-0000-4000-8000-0000000000c1", workspace_id: WS, provider: "github", name: "GitHub", status: "connected",
      credentials: "", tokens: "", account_id: "500", account_name: "acme", settings: { app: "platform" }, cursor: {}, webhook_token: "ih_link",
      created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z" });
    const state = new URL(await startLink(ctx(), { id: USER }, attacker.actor)).searchParams.get("state")!;
    await expect(completeLink(ctx(), { id: USER }, victim.actor, state, "", { grant: "g-victim" })).rejects.toThrow(/started in another browser session/);
    expect(claims).toEqual([]);
    // The start without a session is refused.
    await expect(startLink(ctx(), { id: USER })).rejects.toThrow(/in the browser/);
    const fresh = new URL(await startLink(ctx(), { id: USER }, attacker.actor)).searchParams.get("state")!;
    const link = await completeLink(ctx(), { id: USER }, attacker.actor, fresh, "", { grant: "g-own" });
    expect(link).toMatchObject({ external_id: "4242" });
    // The claim sends the state, so the platform can compare it with the hash it kept.
    expect(claims).toEqual([{ grant: "g-own", state: fresh }]);
  });
});

describe("Create the GitHub App for me", () => {
  it("refuses the victim's browser before it asks GitHub for the app's keys", async () => {
    const attacker = browser("attacker"), victim = browser("victim");
    const form = await startManifest(ctx(), WS, attacker.actor, { name: "GitHub" });
    const state = new URL(form.action_url).searchParams.get("state")!;
    const code = gh.manifestCode(JSON.parse(form.manifest));
    const before = gh.log.length;
    await expect(completeManifest(ctx(), WS, victim.actor, state, code)).rejects.toThrow(/started in another browser session/);
    expect(gh.log.length).toBe(before);
    expect(db.value("SELECT COUNT(*) FROM integration_connection")).toBe(0);
    await expect(startManifest(ctx(), WS, actor({ type: "user", user_id: USER, label: "Ana" }), {})).rejects.toThrow(/in the browser/);
    const r = await completeManifest(ctx(), WS, attacker.actor, state, code);
    expect(r.connection.provider).toBe("github");
  });

  it("the end's route takes the workspace only from a state whose MAC is right (S-M2)", async () => {
    const ana = browser("ana");
    const state = new URL((await startManifest(ctx(), WS, ana.actor, {})).action_url).searchParams.get("state")!;
    expect(await verifiedManifestWorkspace(ctx(), state)).toBe(WS);
    const crypto = await import("../src/integrations/crypto");
    const forged = crypto.b64url(new TextEncoder().encode(JSON.stringify({ k: "gh_manifest", w: "../automations/x/test?row_id=y&x=", u: USER, n: "n", e: 9e9 })));
    expect(await verifiedManifestWorkspace(ctx(), `${forged}.${state.split(".")[1]}`)).toBeNull();
    // Even with a right MAC, a workspace that is not an id names nothing.
    expect(await verifiedManifestWorkspace(ctx(), `${forged}.${await crypto.mac(ctx(), forged)}`)).toBeNull();
    expect(await verifiedManifestWorkspace(ctx(), "nonsense")).toBeNull();
  });
});
