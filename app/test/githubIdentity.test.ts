/** People linked to their GitHub accounts (github-integration-plan.md, section 4.12; services/identities.ts,
 *  integrations/github/identity.ts): link with own app keys (PKCE, no token kept), link through the server's app (a
 *  one-time grant), unlink, a GitHub sign-in counts as a link (the copy of the links in a cell: saas/githubIdentityCopy.test.ts). */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type OAuthApps, edition } from "../src/edition";
import "../src/integrations";
import { canLink, completeLink, isLinkState, linkWay, startLink } from "../src/integrations/github/identity";
import * as crypto from "../src/integrations/crypto";
import type { IntegrationConnection } from "../src/models";
import * as identities from "../src/services/identities";
import { FakeGithub, type FakeInstallation, appKeys } from "./fakeGithub";
import { MEMBER, T0, USER, admin as worldAdmin, connection, ctx, db, fresh, member as worldMember } from "./integrationBaselineWorld";
/** A person in the browser: a sign-in to a service is bound to the browser session (connectSession.test.ts). */
const admin = { ...worldAdmin, session: "session-of-ana" };
const member = { ...worldMember, session: "session-of-ben" };

let gh: FakeGithub;
let keys: Awaited<ReturnType<typeof appKeys>>;
let org: FakeInstallation;
let ana: { id: number; login: string };

beforeAll(async () => {
  keys = await appKeys();
});

beforeEach(() => {
  fresh();
  gh = new FakeGithub();
  gh.publicKey = keys.publicKey;
  ana = gh.addUser("ana-gh");
  gh.addRepo("acme/web");
  org = gh.addInstallation({ id: 500, login: "acme", type: "Organization" }, ["acme/web"]);
  vi.stubGlobal("fetch", gh.fetch);
});

afterEach(() => {
  edition.oauthApps = undefined;
  vi.unstubAllGlobals();
});

/** A connected GitHub connection with its own app keys. */
async function ownConnection(): Promise<IntegrationConnection> {
  const c = connection("github", "GitHub", { installation_id: String(org.id), client_id: gh.app.client_id, app_id: String(gh.app.id), app_slug: gh.app.slug });
  db.run("UPDATE integration_connection SET credentials = ? WHERE id = ?",
    await crypto.seal(ctx(), { client_secret: gh.app.client_secret, private_key: keys.privatePem, webhook_secret: "whsec" }), c.id);
  return db.get<IntegrationConnection>("integration_connection", c.id)!;
}

const signInAccount = (userId: string, accountId: string) => db.insert("account", { id: `acc-${accountId}`, accountId, providerId: "github", userId,
  createdAt: T0, updatedAt: T0 });

describe("Link GitHub with own app keys", () => {
  it("is not offered without a GitHub app", () => {
    expect(linkWay(ctx(), USER)).toBeNull();
    return expect(startLink(ctx(), { id: USER }, admin)).rejects.toThrow(/No GitHub app/);
  });

  it("asks GitHub with PKCE, reads GET /user, revokes the token, and keeps only the account", async () => {
    await ownConnection();
    expect(linkWay(ctx(), USER)).toBe("own");
    const url = new URL(await startLink(ctx(), { id: USER }, admin));
    expect(`${url.origin}${url.pathname}`).toBe("https://github.com/login/oauth/authorize");
    expect(url.searchParams.get("client_id")).toBe(gh.app.client_id);
    expect(url.searchParams.get("redirect_uri")).toBe("https://t.example/integrations/callback");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    const state = url.searchParams.get("state")!;
    expect(isLinkState(state)).toBe(true);
    expect(state).not.toContain("~"); // own keys: the browser comes back to this server, not through the platform

    // Another person cannot finish it.
    const code = gh.codeFor("ana-gh", url.searchParams.get("code_challenge"));
    await expect(completeLink(ctx(), { id: MEMBER }, member, state, code, {})).rejects.toThrow(/started by someone else/);
    const link = await completeLink(ctx(), { id: USER }, admin, state, code, {});
    expect(link).toMatchObject({ user_id: USER, external_id: String(ana.id), login: "ana-gh", source: "link" });
    expect(gh.log.filter((l) => l.method === "GET" && l.path === "/user")).toHaveLength(1);
    expect(gh.log.filter((l) => l.method === "DELETE" && /^\/applications\/.*\/token$/.test(l.path))).toHaveLength(1);
    expect(gh.userTokens.size).toBe(0);
    expect(JSON.stringify(db.raw("SELECT * FROM integration_identity"))).not.toContain("ghu_");
    expect(db.value("SELECT COUNT(*) FROM audit_event WHERE action = 'identity.linked'")).toBe(1);
    // The state is spent.
    await expect(completeLink(ctx(), { id: USER }, admin, state, gh.codeFor("ana-gh", url.searchParams.get("code_challenge")), {})).rejects.toThrow(/expired or was already used/);
  });

  it("refuses a code without the right verifier, a changed state, and a cancel", async () => {
    await ownConnection();
    const url = new URL(await startLink(ctx(), { id: USER }, admin));
    const state = url.searchParams.get("state")!;
    await expect(completeLink(ctx(), { id: USER }, admin, state, gh.codeFor("ana-gh", "another-challenge"), {})).rejects.toThrow(/GitHub refused the sign-in/);
    const again = new URL(await startLink(ctx(), { id: USER }, admin)).searchParams.get("state")!;
    await expect(completeLink(ctx(), { id: USER }, admin, `${again.slice(0, -2)}xx`, "c", {})).rejects.toThrow(/expired/);
    const third = new URL(await startLink(ctx(), { id: USER }, admin)).searchParams.get("state")!;
    await expect(completeLink(ctx(), { id: USER }, admin, third, "", { error: "access_denied" })).rejects.toThrow(/canceled/);
    expect(identities.linkOf(ctx(), USER, "github")).toBeNull();
  });
});

describe("Link GitHub through the server's app (hosted)", () => {
  it("the server makes the address and the browser comes back with a one-time grant", async () => {
    const starts: string[] = [];
    const grants = new Map([["grant-1", { id: "583231", login: "octocat" }]]);
    edition.oauthApps = {
      app: () => ({ client_id: "Iv1.platform", redirect_uri: "https://api.example/oauth/github/callback", app_slug: "plugboard" }),
      identityStart: async (_ctx: unknown, provider: string, state: string) => {
        expect(provider).toBe("github");
        starts.push(state);
        return Response.json({ authorize_url: `https://github.com/login/oauth/authorize?state=${encodeURIComponent(state)}` });
      },
      identityClaim: async (_ctx: unknown, _p: string, grant: string) => {
        const a = grants.get(grant);
        grants.delete(grant);
        return a ? Response.json(a) : Response.json({ error: "grant_unknown" }, { status: 404 });
      },
    } as unknown as OAuthApps;
    expect(linkWay(ctx(), USER)).toBe("platform");
    // No workspace of the person is connected to GitHub: no link.
    expect(await canLink(ctx(), USER)).toBe(false);
    await expect(startLink(ctx(), { id: USER }, admin)).rejects.toThrow(/None of your workspaces is connected to GitHub/);
    connection("github", "GitHub", { app: "platform", installation_id: "77" });
    expect(await canLink(ctx(), USER)).toBe(true);
    await startLink(ctx(), { id: USER }, admin);
    const state = starts[0];
    expect(state.startsWith("t~")).toBe(true); // the server reads the slug
    const link = await completeLink(ctx(), { id: USER }, admin, state, "", { grant: "grant-1" });
    expect(link).toMatchObject({ external_id: "583231", login: "octocat", source: "link" });
    expect(gh.log).toEqual([]); // the tenant itself never called GitHub

    await startLink(ctx(), { id: USER }, admin);
    await expect(completeLink(ctx(), { id: USER }, admin, starts[1], "", { grant: "grant-1" })).rejects.toThrow(/expired or was already used/);
    await startLink(ctx(), { id: USER }, admin);
    await expect(completeLink(ctx(), { id: USER }, admin, starts[2], "", { error: "app_unavailable" })).rejects.toThrow(/refused the link/);
  });
});

describe("links", () => {
  it("unlink removes the person's own link; a GitHub sign-in stays a link", () => {
    identities.link(ctx(), admin, USER, "github", "11", "ana-gh");
    signInAccount(MEMBER, "22");
    expect(identities.linksOf(ctx(), "github").map((l) => [l.user_id, l.external_id, l.source])).toEqual([[MEMBER, "22", "signin"], [USER, "11", "link"]]);
    // By account id only: a login can change hands (githubLoginReuse.test.ts).
    expect(identities.peopleOf(ctx(), "github", { ids: ["22", "11"] })).toEqual(new Map([["22", MEMBER], ["11", USER]]));
    expect(identities.unlink(ctx(), admin, USER, "github")).toBe(true);
    expect(identities.unlink(ctx(), member, MEMBER, "github")).toBe(false);
    expect(identities.linkOf(ctx(), MEMBER, "github")).toMatchObject({ external_id: "22", source: "signin" });
    expect(identities.linkOf(ctx(), USER, "github")).toBeNull();
  });

  it("one account belongs to one person; a new link of the same person replaces the old one", () => {
    identities.link(ctx(), admin, USER, "github", "11", "ana-gh");
    expect(() => identities.link(ctx(), member, MEMBER, "github", "11", "ana-gh")).toThrow(/Another person/);
    signInAccount(MEMBER, "33");
    expect(() => identities.link(ctx(), admin, USER, "github", "33", null)).toThrow(/Another person/);
    identities.link(ctx(), admin, USER, "github", "44", "ana-new");
    expect(db.raw("SELECT user_id, external_id, login FROM integration_identity")).toEqual([{ user_id: USER, external_id: "44", login: "ana-new" }]);
    expect(() => identities.link(ctx(), admin, USER, "github", "not an id", null)).toThrow(/not valid/);
  });
});
