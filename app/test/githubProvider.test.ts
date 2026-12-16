/** The GitHub provider (src/integrations/github) against a fake GitHub (fakeGithub.ts): connecting by both ways, tokens,
 *  search, reading, imports, writes, the own steps, hints and the poll, a removed installation, a read-only connection,
 *  and the cap of repositories per sync. Nothing goes to the network: `fetch` is the fake. */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import "../src/automations";
import { runAutomation } from "../src/automations/engine";
import { type OAuthApps, edition } from "../src/edition";
import "../src/integrations";
import { GitHub, POLL_REPOS, githubBases, readOnlyPermissions } from "../src/integrations/github";
import * as connections from "../src/integrations/connections";
import * as crypto from "../src/integrations/crypto";
import * as imports from "../src/integrations/imports";
import { getProvider } from "../src/integrations/registry";
import * as sync from "../src/integrations/sync";
import type { AutomationRun, ExternalRecord, IntegrationConnection, Row } from "../src/models";
import { ROW_UPDATED, domainEvent } from "../src/services/events";
import type { PublicApp } from "../src/services/entitlements";
import { FakeGithub, type FakeInstallation, appKeys } from "./fakeGithub";
import { WS, admin as worldAdmin, automation, board, connection, ctx, db, fresh, recordColumn, row } from "./integrationBaselineWorld";
/** A person in the browser: a sign-in to a service is bound to the browser session (connectSession.test.ts). */
const admin = { ...worldAdmin, session: "session-of-ana" };

let gh: FakeGithub;
let keys: Awaited<ReturnType<typeof appKeys>>;
let org: FakeInstallation;
let web: string, api: string;
const github = () => getProvider("github") as GitHub;
const reload = (c: IntegrationConnection) => db.get<IntegrationConnection>("integration_connection", c.id)!;
const cached = (c: IntegrationConnection, rid: string) => db.one<ExternalRecord>("external_record",
  "SELECT * FROM external_record WHERE connection_id = ? AND external_id = ?", c.id, rid);
const calls = (re: RegExp) => gh.log.filter((l) => re.test(`${l.method} ${l.path}${l.op ? ` ${l.op}` : ""}`));

beforeAll(async () => {
  keys = await appKeys();
});

beforeEach(() => {
  fresh();
  gh = new FakeGithub();
  gh.publicKey = keys.publicKey;
  gh.addUser("ana-gh", [{ id: 500, role: "admin" }]);
  gh.addUser("bo-gh", [{ id: 500, role: "member" }]);
  web = gh.addRepo("acme/web").full_name;
  api = gh.addRepo("acme/api", ["bug", "infra"]).full_name;
  org = gh.addInstallation({ id: 500, login: "acme", type: "Organization" }, [web, api]);
  vi.stubGlobal("fetch", gh.fetch);
});

afterEach(() => {
  edition.oauthApps = undefined;
  vi.unstubAllGlobals();
});

/** Own app keys: a connection made and signed in as `login`. */
async function connectOwn(login = "ana-gh", extra: Record<string, unknown> = {}): Promise<IntegrationConnection> {
  const c = await connections.create(ctx(), WS, "github", "GitHub", {
    app_id: String(gh.app.id), app_slug: gh.app.slug, client_id: gh.app.client_id, client_secret: gh.app.client_secret,
    private_key: keys.privatePem, webhook_secret: "whsec", ...extra,
  }, {}, admin);
  const url = new URL((await connections.authorizeUrl(ctx(), c, admin))!);
  expect(`${url.origin}${url.pathname}`).toBe(`https://github.com/apps/${gh.app.slug}/installations/new`);
  return connections.complete(ctx(), url.searchParams.get("state")!, gh.codeFor(login), { installation_id: String(org.id), setup_action: "install" }, admin);
}

/** A connection that is already signed in (no install flow), with a token made by the fake. */
async function ready(settings: Record<string, unknown> = {}): Promise<IntegrationConnection> {
  const c = connection("github", "GitHub", { installation_id: String(org.id), repos: [web, api].map((n) => {
    const r = gh.repos.get(n)!;
    return { id: r.id, node_id: r.node_id, name: r.full_name };
  }), repository_selection: "selected", permissions: org.permissions, client_id: gh.app.client_id, app_id: String(gh.app.id), ...settings });
  const t = gh.mint(org.id, settings.read_only ? readOnlyPermissions(org.permissions) : null);
  db.run("UPDATE integration_connection SET credentials = ?, tokens = ?, cursor = ? WHERE id = ?",
    await crypto.seal(ctx(), { client_secret: gh.app.client_secret, private_key: keys.privatePem, webhook_secret: "whsec" }),
    await crypto.seal(ctx(), { access_token: t.token, expires_at: Math.floor(Date.parse(t.expires_at) / 1000) }),
    JSON.stringify({ start: new Date(Date.now() - 60_000).toISOString() }), c.id);
  return reload(c);
}

const apiOf = async (c: IntegrationConnection) => connections.api(ctx(), reload(c));

describe("connecting with own app keys", () => {
  it("checks the person's claim, keeps the installation and its repositories, and revokes the person's token", async () => {
    const c = await connectOwn();
    expect(c).toMatchObject({ status: "connected", account_id: "500", account_name: "acme" });
    expect(c.settings).toMatchObject({ installation_id: String(org.id), repository_selection: "selected", account_login: "acme", account_type: "Organization" });
    expect((c.settings.repos as { name: string }[]).map((r) => r.name)).toEqual([web, api]);
    expect(calls(/^GET \/user\/memberships\/orgs/)).toHaveLength(1);
    expect(calls(/^DELETE \/applications\/.*\/token/)).toHaveLength(1);
    expect(gh.userTokens.size).toBe(0);
    // The app JWT made the installation token (the fake checks its signature).
    expect(calls(/^POST \/app\/installations\/\d+\/access_tokens/).length).toBeGreaterThan(0);
    expect(c.settings.writable).toEqual(["Issue", "Milestone", "PullRequest"]);
    const details = github().connectionDetails(ctx(), c)!;
    expect(details.facts.slice(0, 2)).toEqual([{ label: "Account", value: "acme (organization)" }, { label: "Repositories", value: "Only select repositories" }]);
    // Stage 3: this installation has no Actions or Contents permission yet (githubStage3Permissions.test.ts).
    expect(details.facts.slice(2).map((f) => f.label)).toEqual(["Not available until approved"]);
    expect(details.link?.url).toMatch(/\/organizations\/acme\/settings\/installations\/\d+$/);
  });

  it("refuses a person who is not an admin of the organization", async () => {
    await expect(connectOwn("bo-gh")).rejects.toThrow(/Ask an owner of the GitHub organization acme/);
    expect(calls(/^DELETE \/applications\/.*\/token/)).toHaveLength(1); // revoked on refusal too
  });

  it("refuses an installation that the person does not reach, and a suspended one", async () => {
    gh.addUser("eve-gh");
    await expect(connectOwn("eve-gh")).rejects.toThrow(/no installation of this app that you can reach/);
    org.suspended_at = new Date().toISOString();
    await expect(connectOwn("ana-gh")).rejects.toThrow(/suspended/);
  });

  it("makes a new token after the old one expired", async () => {
    const c = await ready();
    gh.shift = 2 * 3600_000; // GitHub's clock moved on: the kept token is refused
    const before = calls(/access_tokens/).length;
    const recs = await github().fetch(await apiOf(c), "Repository", [gh.repos.get(web)!.node_id]);
    expect(recs[0]).toMatchObject({ display: web });
    expect(calls(/access_tokens/).length).toBe(before + 1);
    expect(gh.log.filter((l) => l.status === 401)).toHaveLength(1);
  });
});

describe("connecting through the server's app (hosted)", () => {
  it("installs through the app's page, and every token comes from the server", async () => {
    const asked: Record<string, unknown>[] = [];
    const apps: OAuthApps = {
      app: () => ({ client_id: gh.app.client_id, redirect_uri: "https://api.example/oauth/github/callback", app_slug: gh.app.slug } as PublicApp),
      token: async () => null,
      revoke: async () => undefined,
      account: () => undefined,
      claim: async () => Response.json({ ok: true }),
      appToken: async (_ctx, _p, request) => {
        asked.push({ ...request });
        return Response.json(gh.mint(Number(request.installation_id), request.permissions ?? null), { status: 201 });
      },
      appInstallation: async (_ctx, _p, iid) => Response.json(gh.restInstallation(gh.installations.get(Number(iid))!)),
    };
    edition.oauthApps = apps;
    const c = await connections.create(ctx(), WS, "github", "GitHub", {}, {}, admin);
    expect(c.settings.app).toBe("platform");
    const url = new URL((await connections.authorizeUrl(ctx(), c, admin))!);
    // The server's app starts with GitHub's sign-in, which returns also when the app is installed already.
    expect(url.pathname).toBe("/login/oauth/authorize");
    expect(url.searchParams.get("client_id")).toBeTruthy();
    const done = await connections.complete(ctx(), url.searchParams.get("state")!, "", { installation_id: String(org.id), grant: "g1", setup_action: "install" }, admin);
    expect(done).toMatchObject({ status: "connected", account_id: "500", account_name: "acme" });
    expect(asked).toEqual([{ installation_id: String(org.id) }]);
    // No JWT and no user token on this way.
    expect(calls(/^POST \/app\/|\/user/)).toEqual([]);
    expect(github().connectionDetails(ctx(), done)?.link?.url).toMatch(/settings\/installations/);
  });
});

describe("reading", () => {
  it("search: a number or an address skips the search API; words use it", async () => {
    const c = await ready();
    const i1 = gh.addIssue(web, { title: "Login fails" });
    gh.addIssue(api, { title: "Login is slow" });
    const p = github();
    const a = await apiOf(c);
    expect((await p.search(a, "Issue", "#1", 10)).map((r) => r.id)).toContain(i1.node_id);
    expect((await p.search(a, "Issue", `${web}#1`, 10)).map((r) => r.id)).toEqual([i1.node_id]);
    expect((await p.search(a, "Issue", `https://github.com/${web}/issues/1`, 10)).map((r) => r.id)).toEqual([i1.node_id]);
    expect(calls(/Search$/)).toEqual([]);
    expect((await p.search(a, "Issue", "login", 10)).map((r) => r.display).sort()).toEqual(["acme/api#1 Login is slow", "acme/web#1 Login fails"]);
    expect(calls(/Search$/)).toHaveLength(1);
  });

  it("fetch: 100 ids a request, a batch GitHub refuses is halved, an id that is gone is deleted", async () => {
    const c = await ready();
    const many = Array.from({ length: 130 }, (_, n) => gh.addIssue(web, { title: `T${n}` }).node_id);
    gh.maxNodes = 50;
    const recs = await github().fetch(await apiOf(c), "Issue", [...many, "I_gone"]);
    expect(recs).toHaveLength(131);
    expect(recs.filter((r) => r.deleted).map((r) => r.id)).toEqual(["I_gone"]);
    expect(recs[0]).toMatchObject({ status: "Open", fields: { repo: web, number: 1, title: "T0" } });
    expect(calls(/Nodes$/).every((l) => l.status === 200)).toBe(true);
  });

  it("imports issues with the filters repositories and labels, and counts them first", async () => {
    const c = await ready();
    gh.addIssue(web, { title: "A bug", labels: ["bug"] });
    gh.addIssue(web, { title: "A feature", labels: ["feature"] });
    gh.addIssue(web, { title: "Closed bug", labels: ["bug"], state: "closed", state_reason: "completed" });
    gh.addIssue(api, { title: "Other repo bug", labels: ["bug"] });
    const choice = imports.choose(github(), "issues", { statuses: ["Open"], extra: { repositories: [web], labels: ["bug"] }, addNew: true });
    const preview = await imports.preview(ctx(), reload(c), choice);
    expect(preview.count).toBe(1);
    const result = await imports.run(ctx(), admin, reload(c), choice, { board: null, name: "Bugs" });
    const rows = db.all<Row>("row", `SELECT * FROM "row" WHERE board_id = ? AND parent_row_id IS NULL ORDER BY number`, String(result.board_id));
    expect(rows).toHaveLength(1);
    const rid = Object.values(rows[0].data).find((v) => typeof v === "string" && v.startsWith("I_"));
    expect(cached(c, String(rid))).toMatchObject({ display: "acme/web#1 A bug", status: "Open" });
    // The "Add new" automation keeps the filters: a new bug of the other repository is not its business.
    const trigger = db.value<string>("SELECT trigger FROM automation WHERE board_id = ? AND json_extract(trigger, '$.type') = 'github.record_created'", String(result.board_id));
    expect(JSON.parse(String(trigger))).toMatchObject({ filters: { repositories: [web], labels: ["bug"] } });
    const recs = await github().fetch(await apiOf(c), "Issue", [gh.addIssue(api, { labels: ["bug"] }).node_id, gh.addIssue(web, { labels: ["bug"] }).node_id]);
    expect(recs.map((r) => github().matches("Issue", r, { repositories: [web], labels: ["bug"] }))).toEqual([false, true]);
  });

  it("imports pull requests, milestones with their issues, and repositories with their milestones", async () => {
    const c = await ready();
    const m1 = gh.addMilestone(web, { title: "v1" });
    gh.addIssue(web, { title: "In v1", milestone: m1.number });
    gh.addIssue(web, { title: "Not in it" });
    gh.addIssue(web, { title: "PR 1", pull: true });
    gh.addMilestone(api, { title: "api v1" });
    const pulls = await imports.run(ctx(), admin, reload(c), imports.choose(github(), "pull_requests", { extra: { repositories: [web] } }), { board: null, name: "PRs" });
    expect(pulls.items).toBe(1);
    const ms = await imports.run(ctx(), admin, reload(c), imports.choose(github(), "milestones", { child: "issues", extra: { repositories: [web] } }), { board: null, name: "M" });
    expect([ms.items, ms.subitems]).toEqual([1, 1]);
    const repos = await imports.run(ctx(), admin, reload(c), imports.choose(github(), "repositories", { child: "milestones" }), { board: null, name: "R" });
    expect([repos.items, repos.subitems]).toEqual([2, 2]);
    expect(await github().countRecords(await apiOf(c), "Repository", {})).toBe(2);
  });

  it("lists repositories, labels of one repository, milestones and issue types", async () => {
    const c = await ready();
    gh.addMilestone(api, { title: "Q1" });
    const p = github(), a = await apiOf(c);
    expect((await p.listChoices(a, "repositories")).map((x) => x.value)).toEqual([web, api]);
    expect((await p.listChoices(a, "labels", { repo: api })).map((x) => x.value)).toEqual(["bug", "infra"]);
    expect((await p.listChoices(a, "labels")).map((x) => x.value)).toEqual(["bug", "feature", "infra"]);
    expect((await p.listChoices(a, "milestones", { repo: api })).map((x) => x.value)).toEqual(["Q1"]);
    expect((await p.listChoices(a, "issue_types", { repo: web })).map((x) => x.value)).toEqual(["Bug", "Task"]);
  });
});

describe("writing", () => {
  it("creates an issue and changes it: lists in part, a close reason, a duplicate, a milestone by its title", async () => {
    const c = await ready();
    gh.addMilestone(web, { title: "v2" });
    const other = gh.addIssue(web, { title: "The first report" });
    const p = github(), a = await apiOf(c);
    const made = await p.create(a, "Issue", { repo: web, title: "New one", body: "Text", labels: "bug", milestone: "v2" }, []);
    expect(made).toMatchObject({ status: "Open", fields: { repo: web, title: "New one", labels: "bug", milestone: "v2" } });
    const changed = await p.update(a, "Issue", made.id, { labels_add: "feature", labels_remove: "bug", assignees_add: "ana-gh" });
    expect(changed.fields).toMatchObject({ labels: "feature", assignees: "ana-gh" });
    const dup = await p.update(a, "Issue", made.id, { state_reason: "duplicate", duplicate_of: "#1" });
    expect(dup.status).toBe("Duplicate");
    expect(gh.issue(made.id)).toMatchObject({ state: "closed", state_reason: "duplicate" });
    expect(calls(/^PATCH .*\/issues\/2$/)).toHaveLength(1);
    await expect(p.update(a, "Issue", other.node_id, { state_reason: "later" })).rejects.toThrow(/not a close reason/);
    const ms = await p.create(a, "Milestone", { repo: web, title: "v3", due: "2027-01-31" }, []);
    expect(ms.fields).toMatchObject({ title: "v3", due: "2027-01-31" });
    await expect(p.update(a, "Issue", other.node_id, { milestone: "v9" })).rejects.toThrow(/no milestone 'v9'/);
  });

  it("a read-only connection reads through GraphQL with a read-only token, and refuses every write before it is sent", async () => {
    const c = await ready({ read_only: true });
    const i = gh.addIssue(web);
    const p = github(), a = await apiOf(c);
    expect(p.appTokenRequest(a)).toMatchObject({ permissions: { issues: "read", pull_requests: "read", metadata: "read" } });
    expect((await p.fetch(a, "Issue", [i.node_id]))[0].fields.title).toBe("Issue 1");
    const before = gh.log.length;
    await expect(p.update(a, "Issue", i.node_id, { title: "x" })).rejects.toThrow(/read-only/i);
    await expect(p.comment(a, "Issue", i.node_id, "hi")).rejects.toThrow(/read-only/i);
    await expect(p.create(a, "Issue", { repo: web, title: "x" }, [])).rejects.toThrow(/read-only/i);
    expect(gh.log.slice(before).filter((l) => l.method !== "GET" && l.path !== "/graphql")).toEqual([]);
  });
});

describe("a change of the read-only setting (INTG-3)", () => {
  it("drops the kept token, so a write after read-only is turned off gets a token with write permissions", async () => {
    const c = await ready({ read_only: true });
    const i = gh.addIssue(web);
    expect((await github().fetch(await apiOf(c), "Issue", [i.node_id]))[0].fields.title).toBe("Issue 1");
    await connections.update(ctx(), reload(c), { settings: { read_only: false }, actor: admin });
    const before = calls(/access_tokens/).length;
    await github().update(await apiOf(c), "Issue", i.node_id, { title: "Changed" });
    expect(gh.issue(i.node_id)!.title).toBe("Changed");
    expect(calls(/access_tokens/).length).toBe(before + 1);
  });

  it("keeps the token when the setting does not change", async () => {
    const c = await ready();
    const kept = reload(c).tokens;
    await connections.update(ctx(), reload(c), { name: "Other name", actor: admin });
    expect(reload(c).tokens).toBe(kept);
  });
});

describe("the own steps", () => {
  async function stepWorld() {
    const c = await ready();
    const B = board("Tasks");
    const col = recordColumn(B, c, "Issue", "Issue").id;
    const issue = gh.addIssue(web, { title: "Fix it", labels: ["bug"] });
    const item = row(B, { [B.name_id]: "Task @ana-gh #1", [col]: issue.node_id }, { group_id: B.group_id });
    const runStep = (actions: Record<string, unknown>[]) => runAutomation(ctx(), automation(B, "A", { type: "row_updated" }, actions),
      domainEvent({ type: ROW_UPDATED, workspace_id: WS, board_id: B.id, row_id: item.id, actor: admin, data: { changes: [] } })) as Promise<AutomationRun>;
    return { c, col, issue, runStep };
  }

  it("github.comment escapes the values, not the template, and adds a link to the item", async () => {
    const { c, col, issue, runStep } = await stepWorld();
    const run = await runStep([{ type: "github.comment", field_id: col, body: "**Done:** {Name}", link_row: true }]);
    expect(run.error).toBeNull();
    expect(issue.comments[0].body).toMatch(/^\*\*Done:\*\* Task @\u200bana-gh #\u200b1\n\n\[Open in Plugboard\]\(https:\/\/t\.example\/.+\)$/);
    expect(cached(c, issue.node_id)?.fields).toMatchObject({ comments: 1 });
  });

  it("github.set_state closes with a reason and reopens", async () => {
    const { col, issue, runStep } = await stepWorld();
    expect((await runStep([{ type: "github.set_state", field_id: col, state: "close", reason: "not_planned" }])).error).toBeNull();
    expect(issue).toMatchObject({ state: "closed", state_reason: "not_planned" });
    expect((await runStep([{ type: "github.set_state", field_id: col, state: "reopen" }])).error).toBeNull();
    expect(issue.state).toBe("open");
  });

  it("github.labels adds and removes, and leaves a record of another repository alone", async () => {
    const { col, issue, runStep } = await stepWorld();
    await runStep([{ type: "github.labels", field_id: col, action: "add", labels: "urgent, feature" }]);
    expect(issue.labels).toEqual(["bug", "urgent", "feature"]);
    await runStep([{ type: "github.labels", field_id: col, action: "remove", labels: "bug" }]);
    expect(issue.labels).toEqual(["urgent", "feature"]);
    const before = gh.log.length;
    await runStep([{ type: "github.labels", field_id: col, action: "remove", labels: "urgent", repo: api }]);
    expect(issue.labels).toEqual(["urgent", "feature"]);
    expect(gh.log.slice(before).filter((l) => l.method !== "GET" && l.path !== "/graphql")).toEqual([]);
  });

  it("record_create makes an issue from the item's values", async () => {
    const { col, runStep } = await stepWorld();
    const B2 = board("New");
    const c = db.one<IntegrationConnection>("integration_connection", "SELECT * FROM integration_connection")!;
    const col2 = recordColumn(B2, c, "Issue", "Issue").id;
    const item = row(B2, { [B2.name_id]: "From Plugboard" }, { group_id: B2.group_id });
    const r = await runAutomation(ctx(), automation(B2, "Make", { type: "row_updated" }, [{ type: "github.record_create", field_id: col2,
      values: { repo: web, title: "{Name}" } }]), domainEvent({ type: ROW_UPDATED, workspace_id: WS, board_id: B2.id, row_id: item.id, actor: admin, data: { changes: [] } }));
    expect(r.error).toBeNull();
    const made = gh.issues.find((i) => i.title === "From Plugboard")!;
    expect(db.get<Row>("row", item.id)!.data[col2]).toBe(made.node_id);
    void col;
    void runStep;
  });
});

describe("hints and the poll", () => {
  async function linked() {
    const c = await ready();
    const B = board("Tasks");
    const col = recordColumn(B, c, "Issue", "Issue").id;
    const issue = gh.addIssue(web, { title: "Before" });
    row(B, { [B.name_id]: "T", [col]: issue.node_id }, { group_id: B.group_id });
    await sync.sync(ctx(), reload(c), github()); // the first round: reads the linked record
    return { c, issue, B, col };
  }
  const polledLongAgo = (c: IntegrationConnection) => db.run(
    "UPDATE integration_connection SET cursor = json_set(cursor, '$.polled_at', ?) WHERE id = ?", new Date(Date.now() - 3 * 3600_000).toISOString(), c.id);

  it("a hint brings the change in one sync, without a poll while the poll is not due", async () => {
    const { c, issue } = await linked();
    gh.edit(issue, { title: "After" });
    sync.addHints(ctx(), reload(c), { nodes: [issue.node_id], events: ["issues.edited"] });
    const before = gh.log.length;
    const changed = await sync.sync(ctx(), reload(c), github());
    expect(changed.map((x) => x.rec.display)).toEqual(["acme/web#1 After"]);
    expect(gh.log.slice(before).map((l) => l.op ?? l.path)).toEqual(["Nodes"]);
  });

  it("the poll finds a change without a hint; an unchanged repository costs a 304 and no record read", async () => {
    const { c, issue } = await linked();
    gh.edit(issue, { title: "Polled" });
    polledLongAgo(c);
    expect((await sync.sync(ctx(), reload(c), github())).map((x) => x.rec.display)).toEqual(["acme/web#1 Polled"]);
    for (let n = 0; n < 2; n++) {
      polledLongAgo(c);
      const before = gh.log.length;
      expect(await sync.sync(ctx(), reload(c), github())).toEqual([]);
      expect(gh.log.slice(before).filter((l) => l.op === "Nodes")).toEqual([]);
    }
    expect(gh.log.at(-1)).toMatchObject({ method: "GET", status: 304 });
    // Only the linked repository is polled.
    expect(calls(new RegExp(`/repos/${api}/issues`))).toEqual([]);
  });

  it("an uninstalled or suspended installation marks the connection", async () => {
    for (const event of ["installation.deleted", "installation.suspend"]) {
      const { c } = await linked();
      sync.addHints(ctx(), reload(c), { nodes: [], events: [event] });
      await sync.run(ctx(), c.id);
      expect(reload(c).status).toBe("needs_reauth");
      db.run("DELETE FROM integration_connection WHERE id = ?", c.id);
    }
  });

  it("installation_repositories reads the repositories again", async () => {
    const { c } = await linked();
    const extra = gh.addRepo("acme/docs").full_name;
    org.repos.push(extra);
    sync.addHints(ctx(), reload(c), { nodes: [], events: ["installation_repositories.added"] });
    await sync.sync(ctx(), reload(c), github());
    expect((reload(c).settings.repos as { name: string }[]).map((r) => r.name)).toEqual([web, api, extra]);
  });

  it("a repository that joins the installation is a new record, and an add-new automation adds its item", async () => {
    const c = await ready();
    const B = board("Repositories");
    const col = recordColumn(B, c, "Repository", "Repository").id;
    automation(B, "Add new", { type: "github.record_created", field_id: col }, [{ type: "github.record_item", field_id: col }]);
    const old = gh.addRepo("acme/docs");
    org.repos.push(old.full_name);
    const items = () => db.raw<{ id: string }>("SELECT id FROM row WHERE board_id = ?", B.id).length;
    // The daily read of the list finds it: no webhook.
    db.run("UPDATE integration_connection SET cursor = json_remove(cursor, '$.repos_at', '$.polled_at') WHERE id = ?", c.id);
    await sync.run(ctx(), c.id);
    expect(reload(c).settings.repos_added).toEqual([old.node_id]);
    expect((reload(c).cursor as Record<string, unknown>).repos_done).toEqual([old.node_id]);
    expect(cached(c, old.node_id)).toBeTruthy();
    expect(items()).toBe(1);
    // The next good sync forgets it and adds nothing again.
    sync.addHints(ctx(), reload(c), { nodes: [], events: ["installation_repositories.added"] });
    await sync.run(ctx(), c.id);
    expect(reload(c).settings.repos_added).toEqual([]);
    expect(items()).toBe(1);
  });

  it("polls at most 20 repositories in one sync, then says more", async () => {
    const names = Array.from({ length: 25 }, (_, n) => gh.addRepo(`acme/r${String(n).padStart(2, "0")}`).full_name);
    org.repos = names;
    const c = await ready({ repos: names.map((n) => ({ id: gh.repos.get(n)!.id, node_id: gh.repos.get(n)!.node_id, name: n })) });
    const B = board("New issues");
    const col = recordColumn(B, c, "Issue", "Issue").id;
    automation(B, "Add new", { type: "github.record_created", field_id: col }, [{ type: "github.record_item", field_id: col }]);
    const before = gh.log.length;
    await sync.sync(ctx(), reload(c), github());
    expect(gh.log.slice(before).filter((l) => /^\/repos\/.*\/issues\?/.test(l.path))).toHaveLength(POLL_REPOS);
    expect(reload(c).cursor).toMatchObject({ poll_next: POLL_REPOS });
  });

  it("verifies the webhook signature and its installation, and reads its hints", async () => {
    const { c, issue } = await linked();
    const p = github();
    const hook = await gh.webhook(issue, "edited", org.id, "whsec");
    const creds = { webhook_secret: "whsec", installation_id: String(org.id) };
    expect(await p.verifyWebhook(creds, hook.headers, new TextEncoder().encode(hook.body))).toBe(true);
    expect(await p.verifyWebhook({ ...creds, webhook_secret: "other" }, hook.headers, new TextEncoder().encode(hook.body))).toBe(false);
    expect(await p.verifyWebhook({ ...creds, installation_id: "1" }, hook.headers, new TextEncoder().encode(hook.body))).toBe(false);
    expect(p.webhookHints(hook.headers, new TextEncoder().encode(hook.body))).toMatchObject({ nodes: [issue.node_id, gh.repos.get(web)!.node_id], events: ["issues.edited"] });
    void c;
  });
});

describe("addresses", () => {
  it("only MODE=dev takes the development base addresses", () => {
    const vars = { GITHUB_API_BASE: "http://127.0.0.1:9999/api", GITHUB_WEB_BASE: "http://127.0.0.1:9999" };
    expect(githubBases({ MODE: "dev", ...vars })).toEqual({ api: "http://127.0.0.1:9999/api", web: "http://127.0.0.1:9999" });
    for (const MODE of ["saas", "selfhost", undefined]) expect(githubBases({ MODE, ...vars })).toEqual({ api: "https://api.github.com", web: "https://github.com" });
  });

  it("isWrite: GraphQL queries read, mutations and other methods write", () => {
    const p = github();
    expect(p.isWrite("POST", "https://api.github.com/graphql", { query: "query Nodes { viewer { login } }" })).toBe(false);
    expect(p.isWrite("POST", "https://api.github.com/graphql", { query: "mutation { addStar }" })).toBe(true);
    expect(p.isWrite("GET", "https://api.github.com/repos/a/b/issues")).toBe(false);
    expect(p.isWrite("PATCH", "https://api.github.com/repos/a/b/issues/1")).toBe(true);
  });
});

