/** Who can name items with a pull request (review finding S-M1). Anyone can open a pull request in a public repository
 *  (a fork). Before the fix, a stranger's pull request whose description said "fixes WEB-1 … fixes WEB-50" started the
 *  "names the item" automations of 50 items at each edit. Now only pull requests of the repository's owner, the
 *  organization's members and the repository's collaborators (GitHub's `authorAssociation`) name items, unless the
 *  connection's setting `outside_pulls` is "yes". The record keeps `author_association`. */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import "../src/automations";
import { TRIGGERS } from "../src/automations/triggers";
import "../src/integrations";
import type { GitHub } from "../src/integrations/github";
import { authorNamesItems, itemKeyFields } from "../src/integrations/github/graphql";
import * as connections from "../src/integrations/connections";
import * as crypto from "../src/integrations/crypto";
import { getProvider } from "../src/integrations/registry";
import * as sync from "../src/integrations/sync";
import type { IntegrationConnection, Row } from "../src/models";
import { RECORD_NAMED } from "../src/services/events";
import { FakeGithub, type FakeInstallation, type FakeIssue, appKeys } from "./fakeGithub";
import { WS, admin, automation, board, connection, ctx, db, fresh, row } from "./integrationBaselineWorld";

let gh: FakeGithub;
let keys: Awaited<ReturnType<typeof appKeys>>;
let org: FakeInstallation;
let web: string;
const github = () => getProvider("github") as GitHub;
const reload = (c: IntegrationConnection) => db.get<IntegrationConnection>("integration_connection", c.id)!;

beforeAll(async () => {
  keys = await appKeys();
});

beforeEach(() => {
  fresh();
  gh = new FakeGithub();
  gh.publicKey = keys.publicKey;
  gh.addUser("ana-gh", [{ id: 500, role: "admin" }]);
  web = gh.addRepo("acme/web").full_name;
  org = gh.addInstallation({ id: 500, login: "acme", type: "Organization" }, [web]);
  vi.stubGlobal("fetch", gh.fetch);
});

afterEach(() => vi.unstubAllGlobals());

async function ready(settings: Record<string, unknown> = {}): Promise<IntegrationConnection> {
  const r = gh.repos.get(web)!;
  const c = connection("github", "GitHub", { installation_id: String(org.id), repos: [{ id: r.id, node_id: r.node_id, name: r.full_name }],
    repository_selection: "selected", permissions: org.permissions, client_id: gh.app.client_id, app_id: String(gh.app.id), item_prefix: "WEB", ...settings });
  const t = gh.mint(org.id);
  db.run("UPDATE integration_connection SET credentials = ?, tokens = ?, cursor = ? WHERE id = ?",
    await crypto.seal(ctx(), { client_secret: gh.app.client_secret, private_key: keys.privatePem, webhook_secret: "whsec" }),
    await crypto.seal(ctx(), { access_token: t.token, expires_at: Math.floor(Date.parse(t.expires_at) / 1000) }),
    JSON.stringify({ start: new Date(Date.now() - 60_000).toISOString(), polled_at: new Date().toISOString() }), c.id);
  return reload(c);
}

describe("a pull request from outside the repository", () => {
  let conn: IntegrationConnection;
  let items: Row[];

  beforeEach(async () => {
    conn = await ready();
    const B = board("Work");
    items = Array.from({ length: 50 }, (_, i) => row(B, { [B.name_id]: `Item ${i + 1}` }, { group_id: B.group_id }));
    automation(B, "Named", { type: "github.record_named", connection_id: conn.id, when: "any" }, [{ type: "add_comment", body: "x" }]);
  });

  const named = () => db.raw<{ payload: string }>("SELECT payload FROM job WHERE kind = 'run_automations'")
    .map((j) => JSON.parse(j.payload).event).filter((e) => e.type === RECORD_NAMED);
  const fork = (association: string): FakeIssue => gh.addIssue(web, { pull: true, author: "stranger", association, title: "Typo",
    body: items.map((r) => `fixes WEB-${r.number}`).join("\n") });
  const hookSync = async (pr: FakeIssue) => {
    sync.addHints(ctx(), reload(conn), { nodes: [pr.node_id], events: ["pull_request.opened"] });
    return sync.sync(ctx(), reload(conn), github());
  };
  const fieldsOf = (pr: FakeIssue) => db.one<{ fields: Record<string, unknown> }>("external_record", "SELECT fields FROM external_record WHERE external_id = ?", pr.node_id)!.fields;

  it("names no item: a fork pull request that names 50 items starts no automation", async () => {
    for (const association of ["NONE", "CONTRIBUTOR", "FIRST_TIME_CONTRIBUTOR", "FIRST_TIMER", "MANNEQUIN"]) {
      const pr = fork(association);
      await hookSync(pr);
      expect(named(), association).toEqual([]);
      expect(fieldsOf(pr)).toMatchObject({ author: "stranger", author_association: association, item_keys: null, closes_keys: null, item_rows: null, closes_rows: null });
    }
  });

  it("a member, an owner and a collaborator name the items", async () => {
    for (const association of ["MEMBER", "OWNER", "COLLABORATOR"]) {
      db.run("DELETE FROM job");
      const pr = fork(association);
      await hookSync(pr);
      expect(named(), association).toHaveLength(50);
      expect(fieldsOf(pr).author_association).toBe(association);
    }
  });

  it("the connection's setting also counts people outside the repository", async () => {
    await connections.update(ctx(), reload(conn), { settings: { outside_pulls: "yes" }, actor: admin });
    expect(reload(conn).settings.outside_pulls).toBe("yes");
    const pr = fork("NONE");
    await hookSync(pr);
    expect(named()).toHaveLength(50);
  });
});

describe("the setting and the rule", () => {
  it("a new connection says no; a save takes yes or no only", async () => {
    const c = await connections.create(ctx(), WS, "github", "GitHub", { app_id: "1", app_slug: "x", client_id: "Iv1.x", client_secret: "s",
      private_key: "-----BEGIN PRIVATE KEY-----\nAA==\n-----END PRIVATE KEY-----" }, {}, admin);
    expect(c.settings.outside_pulls).toBe("no");
    await expect(connections.update(ctx(), reload(c), { settings: { outside_pulls: "maybe" }, actor: admin })).rejects.toThrow(/Pull requests that name items/);
    const shown = await connections.serialize(ctx(), reload(c), { admin: true });
    expect((shown.connection_settings as Record<string, unknown>).outside_pulls).toBe("no");
    expect((github().describe().connection_fields as { key: string }[]).map((f) => f.key)).toEqual(["item_prefix", "outside_pulls"]);
  });

  it("the trigger's help says who names items", () => {
    expect(TRIGGERS.get("github.record_named")?.description).toMatch(/owner, the organization's members and the repository's collaborators/);
  });

  it("the rule: the three associations of people of the repository, nothing unknown", () => {
    expect(["OWNER", "MEMBER", "COLLABORATOR", "member"].map((a) => authorNamesItems(a, {}))).toEqual([true, true, true, true]);
    expect([null, undefined, "", "NONE", "CONTRIBUTOR"].map((a) => authorNamesItems(a, {}))).toEqual([false, false, false, false, false]);
    expect(authorNamesItems("NONE", { outsiders: true })).toBe(true);
    const opts = { prefixes: ["WEB"] };
    expect(itemKeyFields({ title: "WEB-1", association: "NONE" }, opts).item_keys).toBeNull();
    expect(itemKeyFields({ title: "WEB-1", association: "MEMBER" }, opts).item_keys).toBe("WEB-1");
  });
});
