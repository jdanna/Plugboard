/** Item keys of GitHub connections (github-integration-plan.md, section 4.11, stage 2; integrations/github/namedItems.ts):
 *  the prefix per connection, pull requests that name items through the real provider and the fake GitHub, the events of
 *  pull requests (reviews and checks, also from hints that name only a commit), and the shared branch names. */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import shared from "../../shared-cases/github-branch-names.json";
import "../src/automations";
import { runAutomation } from "../src/automations/engine";
import "../src/integrations";
import { GitHub } from "../src/integrations/github";
import { branchName } from "../src/integrations/github/keys";
import { PULL_HEADS_QUERY, pullsOfRefs, splitRef } from "../src/integrations/github/namedItems";
import * as connections from "../src/integrations/connections";
import * as crypto from "../src/integrations/crypto";
import { getProvider } from "../src/integrations/registry";
import * as sync from "../src/integrations/sync";
import type { IntegrationConnection, Row } from "../src/models";
import { RECORD_CHANGED, RECORD_NAMED, eventFromDict } from "../src/services/events";
import { FakeGithub, type FakeInstallation, type FakeIssue, appKeys } from "./fakeGithub";
import { T0, WS, admin, automation, board, connection, ctx, db, fresh, id, recordColumn, row, subitems } from "./integrationBaselineWorld";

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
  db.run("UPDATE workspace SET name = 'Website' WHERE id = ?", WS);
  gh = new FakeGithub();
  gh.publicKey = keys.publicKey;
  gh.addUser("ana-gh", [{ id: 500, role: "admin" }]);
  web = gh.addRepo("acme/web").full_name;
  org = gh.addInstallation({ id: 500, login: "acme", type: "Organization" }, [web]);
  vi.stubGlobal("fetch", gh.fetch);
});

afterEach(() => vi.unstubAllGlobals());

/** A signed-in connection with a token of the fake. */
async function ready(settings: Record<string, unknown> = {}): Promise<IntegrationConnection> {
  const r = gh.repos.get(web)!;
  const c = connection("github", "GitHub", { installation_id: String(org.id), repos: [{ id: r.id, node_id: r.node_id, name: r.full_name }],
    repository_selection: "selected", permissions: org.permissions, client_id: gh.app.client_id, app_id: String(gh.app.id), ...settings });
  const t = gh.mint(org.id);
  db.run("UPDATE integration_connection SET credentials = ?, tokens = ?, cursor = ? WHERE id = ?",
    await crypto.seal(ctx(), { client_secret: gh.app.client_secret, private_key: keys.privatePem, webhook_secret: "whsec" }),
    await crypto.seal(ctx(), { access_token: t.token, expires_at: Math.floor(Date.parse(t.expires_at) / 1000) }),
    JSON.stringify({ start: new Date(Date.now() - 60_000).toISOString(), polled_at: new Date().toISOString() }), c.id);
  return reload(c);
}

describe("the item key prefix of a connection", () => {
  const own = { app_id: "1", app_slug: "x", client_id: "Iv1.x", client_secret: "s", private_key: "-----BEGIN PRIVATE KEY-----\nAA==\n-----END PRIVATE KEY-----" };

  it("a new connection gets one from the workspace's name, never one that another GitHub connection uses", async () => {
    const a = await connections.create(ctx(), WS, "github", "A", own, {}, admin);
    expect(a.settings.item_prefix).toBe("WEB");
    const b = await connections.create(ctx(), WS, "github", "B", own, {}, admin);
    expect(b.settings.item_prefix).toBe("WEBS");
    const c = await connections.create(ctx(), WS, "github", "C", own, { item_prefix: "ops" }, admin);
    expect(c.settings.item_prefix).toBe("OPS");
    expect((await connections.serialize(ctx(), reload(c), { admin: true })).connection_settings).toEqual({ item_prefix: "OPS", outside_pulls: "no" });
  });

  it("refuses a prefix that is not 2 to 10 letters, or that another GitHub connection of the workspace uses", async () => {
    const a = await connections.create(ctx(), WS, "github", "A", own, {}, admin);
    const b = await connections.create(ctx(), WS, "github", "B", own, {}, admin);
    for (const bad of ["W", "W1", "WEB-", "ABCDEFGHIJK", "Ünï"]) {
      await expect(connections.update(ctx(), reload(b), { settings: { item_prefix: bad }, actor: admin })).rejects.toThrow(/2 to 10 letters/);
    }
    await expect(connections.update(ctx(), reload(b), { settings: { item_prefix: "web" }, actor: admin })).rejects.toThrow(/uses WEB/);
    await connections.update(ctx(), reload(b), { settings: { item_prefix: " app " }, actor: admin });
    expect(reload(b).settings.item_prefix).toBe("APP");
    // Its own prefix again is fine; an empty value keeps it.
    await connections.update(ctx(), reload(a), { settings: { item_prefix: "WEB", poll_minutes: 10 }, actor: admin });
    await connections.update(ctx(), reload(a), { settings: { item_prefix: "" }, actor: admin });
    expect(reload(a).settings).toMatchObject({ item_prefix: "WEB", poll_minutes: 10 });
    // Another provider has no prefix.
    expect(getProvider("slack").connectionFields).toEqual([]);
  });

  it("the board's detail names the prefixes of connected connections (the item view's Copy key)", async () => {
    await ready({ item_prefix: "WEB" });
    connection("github", "Pending", { item_prefix: "OPS" }, { status: "pending" });
    expect(connections.itemKeyPrefixes(ctx(), WS)).toEqual([expect.objectContaining({ prefix: "WEB", provider: "github" })]);
  });
});

describe("pull requests name items by key", () => {
  let B: ReturnType<typeof board>, S: ReturnType<typeof subitems>;
  let item: Row, second: Row, sub: Row, elsewhere: Row;
  let conn: IntegrationConnection;
  let subPr: string;

  beforeEach(async () => {
    conn = await ready({ item_prefix: "WEB" });
    B = board("Work");
    S = subitems(B);
    subPr = recordColumn(S, conn, "PullRequest", "PR").id;
    item = row(B, { [B.name_id]: "Fix the login" }, { group_id: B.group_id });
    second = row(B, { [B.name_id]: "Signup" }, { group_id: B.group_id });
    sub = row(S, { [S.name_id]: "A subitem" }, { parent_row_id: item.id });
    const ws2 = id();
    db.insert("workspace", { id: ws2, name: "W2", created_at: T0, updated_at: T0 });
    const b2 = id();
    db.insert("board", { id: b2, workspace_id: ws2, name: "Theirs", kind: "board", position: 0, created_at: T0, updated_at: T0 });
    elsewhere = row({ id: b2 }, {});
  });

  const names = (rid: string) => ({ [item.id]: "item", [second.id]: "second", [sub.id]: "sub", [elsewhere.id]: "elsewhere" })[rid] ?? rid;
  /** The `record.named` events of the queued jobs: [item, first, closes, events]. */
  const namedJobs = () => db.raw<{ payload: string }>("SELECT payload FROM job WHERE kind = 'run_automations' ORDER BY id")
    .map((j) => JSON.parse(j.payload).event).filter((e) => e.type === RECORD_NAMED).map((e) => [names(e.row_id), e.data.first, e.data.closes, e.data.events]);
  const hookSync = async (pr: FakeIssue) => {
    sync.addHints(ctx(), reload(conn), { nodes: [pr.node_id], events: ["pull_request.edited"] });
    return sync.sync(ctx(), reload(conn), github());
  };

  it("a branch names the item: first, then not first; a closing word in a merged pull request closes it", async () => {
    automation(B, "Named", { type: "github.record_named", connection_id: conn.id, when: "any" }, [{ type: "add_comment", body: "x" }]);
    const pr = gh.addIssue(web, { pull: true, head: `web-${item.number}-fix-the-login`, title: "Fix the login" });
    await hookSync(pr);
    expect(namedJobs()).toEqual([["item", true, false, ["created"]]]);
    const rec = db.one<{ fields: string }>("external_record", "SELECT fields FROM external_record WHERE external_id = ?", pr.node_id)!;
    expect(rec.fields).toMatchObject({ item_keys: `WEB-${item.number}`, closes_keys: null });

    db.run("DELETE FROM job");
    gh.edit(pr, { title: "Fix the login, part 2" });
    await hookSync(pr);
    expect(namedJobs()).toEqual([["item", false, false, ["updated"]]]);

    db.run("DELETE FROM job");
    gh.edit(pr, { body: `Fixes WEB-${second.number}`, merged: true, state: "closed" });
    await hookSync(pr);
    expect(namedJobs()).toEqual([["item", false, false, ["updated", "merged"]], ["second", true, true, ["updated", "merged"]]]);
  });

  it("a subitem's key, another workspace's key and another prefix name nothing", async () => {
    automation(B, "Named", { type: "github.record_named", connection_id: conn.id, when: "any" }, [{ type: "add_comment", body: "x" }]);
    const pr = gh.addIssue(web, { pull: true, title: `WEB-${sub.number} WEB-${elsewhere.number} OPS-${item.number} WEB-999999` });
    await hookSync(pr);
    expect(namedJobs()).toEqual([]);
  });

  it("after a change of the prefix, the old keys name nothing", async () => {
    automation(B, "Named", { type: "github.record_named", connection_id: conn.id, when: "any" }, [{ type: "add_comment", body: "x" }]);
    await connections.update(ctx(), reload(conn), { settings: { item_prefix: "APP" }, actor: admin });
    const pr = gh.addIssue(web, { pull: true, title: `WEB-${item.number}` });
    await hookSync(pr);
    expect(namedJobs()).toEqual([]);
    gh.edit(pr, { title: `APP-${item.number}` });
    await hookSync(pr);
    expect(namedJobs()).toEqual([["item", true, false, ["updated"]]]);
  });

  it("add as a subitem: one subitem for the pull request, not a second at the next change", async () => {
    const aid = automation(B, "Sub", { type: "github.record_named", connection_id: conn.id, when: "any" }, [{ type: "github.named_subitem", field_id: subPr }]);
    const pr = gh.addIssue(web, { pull: true, title: `WEB-${item.number} the login` });
    const runJobs = async () => {
      for (const j of db.raw<{ payload: string }>("SELECT payload FROM job WHERE kind = 'run_automations' ORDER BY id")) {
        const e = JSON.parse(j.payload).event;
        if (e.type === RECORD_NAMED) expect((await runAutomation(ctx(), aid, eventFromDict(e))).status).toBe("success");
      }
      db.run("DELETE FROM job");
    };
    await hookSync(pr);
    await runJobs();
    gh.edit(pr, { title: `WEB-${item.number} the login, again` });
    await hookSync(pr);
    await runJobs();
    const kids = db.raw<{ data: string }>(`SELECT data FROM "row" WHERE parent_row_id = ? AND deleted_at IS NULL ORDER BY number`, item.id)
      .map((r) => JSON.parse(r.data)[subPr] ?? null);
    expect(kids).toEqual([null, pr.node_id]);
  });
});

describe("events of pull requests", () => {
  let B: ReturnType<typeof board>;
  let item: Row;
  let conn: IntegrationConnection;
  let col: string;
  let pr: FakeIssue;

  beforeEach(async () => {
    conn = await ready({ item_prefix: "WEB" });
    B = board("Work");
    col = recordColumn(B, conn, "PullRequest", "Pull request").id;
    item = row(B, { [B.name_id]: "Fix the login" }, { group_id: B.group_id });
    automation(B, "Changed", { type: "github.record_changed", field_id: col }, [{ type: "add_comment", body: "x" }]);
    automation(B, "Named", { type: "github.record_named", connection_id: conn.id, when: "any" }, [{ type: "add_comment", body: "x" }]);
    pr = gh.addIssue(web, { pull: true, title: `WEB-${item.number}`, draft: true, head_sha: "b".repeat(40), checks: "PENDING" });
    db.run(`UPDATE "row" SET data = json_set(data, '$."${col}"', ?) WHERE id = ?`, pr.node_id, item.id);
    await sync.sync(ctx(), reload(conn), github()); // the first round reads the linked record
    db.run("DELETE FROM job");
  });

  /** The events of the queued jobs, per type. */
  const events = () => {
    const out: Record<string, string[]> = { changed: [], named: [] };
    for (const j of db.raw<{ payload: string }>("SELECT payload FROM job WHERE kind = 'run_automations' ORDER BY id")) {
      const e = JSON.parse(j.payload).event;
      if (e.type === RECORD_CHANGED) out.changed.push(...e.data.events);
      if (e.type === RECORD_NAMED) out.named.push(...e.data.events);
    }
    db.run("DELETE FROM job");
    return out;
  };
  const deliver = async (hook: { headers: Record<string, string>; body: string }) => {
    const hints = github().webhookHints(hook.headers, new TextEncoder().encode(hook.body));
    expect(hints).not.toBeNull();
    sync.addHints(ctx(), reload(conn), hints);
    await sync.sync(ctx(), reload(conn), github());
  };

  it("ready, review_requested, changes_requested and approved reach record.changed and record.named", async () => {
    gh.edit(pr, { draft: false, reviewers: ["bo-gh"] });
    await deliver(await gh.webhook(pr, "ready_for_review", org.id, "whsec"));
    let e = events();
    expect(e.changed).toEqual(expect.arrayContaining(["ready", "review_requested"]));
    expect(e.named).toEqual(e.changed);

    gh.edit(pr, { review: "CHANGES_REQUESTED" });
    await deliver(await gh.reviewHook(pr, org.id, "whsec", "changes_requested"));
    e = events();
    expect(e.changed).toContain("changes_requested");
    expect(e.named).toEqual(e.changed);

    gh.edit(pr, { review: "APPROVED" });
    await deliver(await gh.reviewHook(pr, org.id, "whsec"));
    e = events();
    expect(e.changed).toContain("approved");
    expect(e.named).toEqual(e.changed);
  });

  it("a status or a check suite names only the commit: the cached pull request of that head is read again", async () => {
    gh.edit(pr, { checks: "FAILURE" });
    await deliver(await gh.statusHook(web, "b".repeat(40), org.id, "whsec"));
    let e = events();
    expect(e.changed).toContain("checks_failed");
    expect(e.named).toContain("checks_failed");
    expect(gh.log.filter((l) => l.op === "PullHeads")).toHaveLength(0); // found in the cache

    gh.edit(pr, { checks: "SUCCESS" });
    await deliver(await gh.checkSuiteHook(web, "b".repeat(40), org.id, "whsec"));
    e = events();
    expect(e.changed).toContain("checks_passed");
    expect(e.named).toContain("checks_passed");
  });

  it("a commit that no cached pull request has: one query of the repository's open pull requests finds it", async () => {
    const other = gh.addIssue(web, { pull: true, title: `WEB-${item.number} more`, head_sha: "c".repeat(40), checks: "PENDING" });
    gh.edit(other, { checks: "FAILURE" });
    await deliver(await gh.statusHook(web, "c".repeat(40), org.id, "whsec"));
    expect(gh.log.filter((l) => l.op === "PullHeads")).toHaveLength(1);
    expect(db.value("SELECT COUNT(*) FROM external_record WHERE external_id = ?", other.node_id)).toBe(1);
    // It is new to the cache: no "checks failed" yet, but it names the item for the first time.
    const named = db.raw<{ payload: string }>("SELECT payload FROM job WHERE kind = 'run_automations'").map((j) => JSON.parse(j.payload).event)
      .filter((x) => x.type === RECORD_NAMED && x.data.external_id === other.node_id);
    expect(named.map((x) => x.data.first)).toEqual([true]);
  });

  it("refs: only `owner/repo@sha` of a repository the connection reaches", async () => {
    expect(splitRef(`${web}@${"b".repeat(40)}`)).toEqual({ repo: web, sha: "b".repeat(40) });
    expect(splitRef("acme/web@xyz")).toBeNull();
    const api = await connections.api(ctx(), reload(conn));
    const asked: string[] = [];
    const ask = async (q: string) => {
      asked.push(q);
      return { data: null };
    };
    expect(await pullsOfRefs(api, [`other/repo@${"b".repeat(40)}`], [web], ask)).toEqual([]);
    expect(await pullsOfRefs(api, [`${web}@${"b".repeat(40)}`], [web], ask)).toEqual([pr.node_id]);
    expect(asked).toEqual([]);
    expect(await pullsOfRefs(api, [`${web}@${"d".repeat(40)}`], [web], ask)).toEqual([]);
    expect(asked).toEqual([PULL_HEADS_QUERY]);
  });
});

describe("branch names (shared-cases/github-branch-names.json)", () => {
  it("gives the shared cases", () => {
    for (const c of shared.cases) expect(branchName(c.prefix, c.number, c.name)).toBe(c.branch);
  });
});
