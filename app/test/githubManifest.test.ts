/** "Create the GitHub App for me" (integrations/github/manifest.ts): the manifest, the conversion of GitHub's code into
 *  the app's keys (the PKCS#1 key stored as PKCS#8), the new connection, and its install. Against the fake GitHub. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../src/integrations";
import * as connections from "../src/integrations/connections";
import * as crypto from "../src/integrations/crypto";
import { MANIFEST_EVENTS, completeManifest, manifestWorkspace, startManifest } from "../src/integrations/github/manifest";
import type { IntegrationConnection } from "../src/models";
import { FakeGithub } from "./fakeGithub";
import { WS, admin as worldAdmin, ctx, db, fresh, member as worldMember } from "./integrationBaselineWorld";
/** A person in the browser: a sign-in to a service is bound to the browser session (connectSession.test.ts). */
const admin = { ...worldAdmin, session: "session-of-ana" };
const member = { ...worldMember, session: "session-of-ben" };

let gh: FakeGithub;

beforeEach(() => {
  fresh();
  gh = new FakeGithub();
  gh.addUser("ana-gh", [{ id: 500, role: "admin" }]);
  gh.addRepo("acme/web");
  vi.stubGlobal("fetch", gh.fetch);
});

afterEach(() => vi.unstubAllGlobals());

describe("Create the GitHub App for me", () => {
  it("posts a manifest with the callback, the hook address, the permissions and only events an app can name", async () => {
    const form = await startManifest(ctx(), WS, admin, { organization: "acme", name: "Our GitHub" });
    const url = new URL(form.action_url);
    expect(`${url.origin}${url.pathname}`).toBe("https://github.com/organizations/acme/settings/apps/new");
    expect(manifestWorkspace(url.searchParams.get("state")!)).toBe(WS);
    const m = JSON.parse(form.manifest);
    expect(m).toMatchObject({
      url: "https://t.example", redirect_url: "https://t.example/integrations/callback", callback_urls: ["https://t.example/integrations/callback"],
      request_oauth_on_install: true, public: false,
      default_permissions: { issues: "write", pull_requests: "write", metadata: "read", checks: "read", statuses: "read", actions: "write", contents: "write" },
      hook_attributes: { url: expect.stringMatching(/^https:\/\/t\.example\/api\/integrations\/hooks\/ih_[A-Za-z0-9_-]+$/), active: true },
    });
    expect(m.setup_url).toBeUndefined();
    expect(m.name.length).toBeLessThanOrEqual(34);
    for (const e of ["installation", "installation_repositories", "github_app_authorization"]) expect(m.default_events).not.toContain(e);
    expect(m.default_events).toEqual(MANIFEST_EVENTS);
    const personal = new URL((await startManifest(ctx(), WS, admin, {})).action_url);
    expect(personal.pathname).toBe("/settings/apps/new");
    await expect(startManifest(ctx(), WS, admin, { organization: "not an org!" })).rejects.toThrow(/Organization/);
  });

  it("converts the code into a connection with the app's keys, sealed, and installs the app", async () => {
    const form = await startManifest(ctx(), WS, admin, { name: "Our GitHub", usable_by: "members" });
    const state = new URL(form.action_url).searchParams.get("state")!;
    const manifest = JSON.parse(form.manifest);
    const code = gh.manifestCode(manifest);
    // Another person cannot finish it.
    await expect(completeManifest(ctx(), WS, member, state, code)).rejects.toThrow(/started by someone else/);
    const r = await completeManifest(ctx(), WS, admin, state, code);
    const conn = db.get<IntegrationConnection>("integration_connection", r.connection.id)!;
    expect(conn).toMatchObject({ provider: "github", name: "Our GitHub", status: "pending" });
    expect(conn.settings).toMatchObject({ app_id: String(gh.app.id), app_slug: gh.app.slug, client_id: gh.app.client_id, usable_by: "members" });
    expect(conn.settings.item_prefix).toMatch(/^[A-Z]{2,10}$/);
    expect(connections.webhookUrl(ctx(), conn)).toBe(manifest.hook_attributes.url);
    const sealed = await crypto.unseal(ctx(), conn.credentials);
    expect(sealed.client_secret).toBe(gh.app.client_secret);
    expect(sealed.webhook_secret).toMatch(/^whsec-/);
    expect(sealed.private_key).toMatch(/^-----BEGIN PRIVATE KEY-----\n[\s\S]+\n-----END PRIVATE KEY-----$/);
    expect(JSON.stringify(conn)).not.toContain(gh.app.client_secret);
    const install = new URL(r.authorize_url!);
    expect(`${install.origin}${install.pathname}`).toBe(`https://github.com/apps/${gh.app.slug}/installations/new`);
    // The code and the state are spent.
    await expect(completeManifest(ctx(), WS, admin, state, code)).rejects.toThrow(/expired or was already used/);

    // The admin installs the app; the stored key signs the app's JWT that GitHub checks.
    const inst = gh.addInstallation({ id: 500, login: "acme", type: "Organization" }, ["acme/web"]);
    const done = await connections.complete(ctx(), install.searchParams.get("state")!, gh.codeFor("ana-gh"), { installation_id: String(inst.id), setup_action: "install" }, admin);
    expect(done).toMatchObject({ status: "connected", account_name: "acme" });
    expect(gh.log.some((l) => /access_tokens$/.test(l.path) && l.status === 201)).toBe(true);
  });

  it("refuses a code that GitHub does not know, and a state of another workspace", async () => {
    const form = await startManifest(ctx(), WS, admin, {});
    const state = new URL(form.action_url).searchParams.get("state")!;
    await expect(completeManifest(ctx(), "00000000-0000-4000-8000-00000000ffff", admin, state, "mcode1")).rejects.toThrow(/expired/);
    await expect(completeManifest(ctx(), WS, admin, state, "mcode-unknown")).rejects.toThrow(/refused the new app's code/);
    expect(db.value("SELECT COUNT(*) FROM integration_connection")).toBe(0);
  });

  it("a new start deletes the setups whose time is over (INTG-8)", async () => {
    const count = () => db.value<number>("SELECT COUNT(*) FROM _meta WHERE key LIKE 'gh_manifest:%'");
    await startManifest(ctx(), WS, admin, {});
    expect(count()).toBe(1);
    db.run("UPDATE _meta SET value = json_set(value, '$.e', 1) WHERE key LIKE 'gh_manifest:%'");
    db.setMeta("gh_manifestx", "keep"); // another key: not a setup
    await startManifest(ctx(), WS, admin, {});
    expect(count()).toBe(1);
    expect(db.meta("gh_manifestx")).toBe("keep");
  });

  it("a conversion without an answer keeps the setup for one more try, and names the app (INTG-8)", async () => {
    const form = await startManifest(ctx(), WS, admin, { app_name: "Plugboard Acme" });
    const state = new URL(form.action_url).searchParams.get("state")!;
    const code = gh.manifestCode(JSON.parse(form.manifest));
    const real = gh.fetch;
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("network");
    });
    await expect(completeManifest(ctx(), WS, admin, state, code)).rejects.toThrow(/Couldn't reach GitHub.*“Plugboard Acme”/);
    vi.stubGlobal("fetch", async () => new Response("{}", { status: 502 }));
    await expect(completeManifest(ctx(), WS, admin, state, code)).rejects.toThrow(/HTTP 502.*Try again/);
    vi.stubGlobal("fetch", real);
    const r = await completeManifest(ctx(), WS, admin, state, code);
    expect(r.connection.provider).toBe("github");
    await expect(completeManifest(ctx(), WS, admin, state, code)).rejects.toThrow(/expired or was already used/);
  });

  it("a refused code after a try without an answer names the app that GitHub can hold (INTG-8)", async () => {
    const form = await startManifest(ctx(), WS, admin, { app_name: "Plugboard Acme" });
    const state = new URL(form.action_url).searchParams.get("state")!;
    const real = gh.fetch;
    vi.stubGlobal("fetch", async () => new Response("{}", { status: 503 }));
    await expect(completeManifest(ctx(), WS, admin, state, "mcode-unknown")).rejects.toThrow(/HTTP 503/);
    vi.stubGlobal("fetch", real);
    await expect(completeManifest(ctx(), WS, admin, state, "mcode-unknown")).rejects.toThrow(/refused the new app's code.*“Plugboard Acme”.*delete it/);
  });
});
