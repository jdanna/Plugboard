/** A People column's token in the assignees of "Create a record" and "Update the linked record" gives the people's
 *  linked GitHub accounts, not their names (Provider.peopleFields, RemoteAction.peopleValues). Against the fake GitHub. */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import "../src/automations";
import { runAutomation } from "../src/automations/engine";
import "../src/integrations";
import * as crypto from "../src/integrations/crypto";
import type { Field, IntegrationConnection, Row } from "../src/models";
import { domainEvent } from "../src/services/events";
import * as identities from "../src/services/identities";
import { FakeGithub, type FakeInstallation, type FakeIssue, appKeys } from "./fakeGithub";
import { MEMBER, T0, USER, WS, admin, automation, board, connection, ctx, db, field, fresh, recordColumn, row } from "./integrationBaselineWorld";

let gh: FakeGithub;
let keys: Awaited<ReturnType<typeof appKeys>>;
let org: FakeInstallation;
let conn: IntegrationConnection;
let B: ReturnType<typeof board>;
let issueCol: Field, people: Field, text: Field;
let item: Row;
let issue: FakeIssue;

beforeAll(async () => {
  keys = await appKeys();
});

beforeEach(async () => {
  fresh();
  gh = new FakeGithub();
  gh.publicKey = keys.publicKey;
  gh.addUser("ana-gh");
  const ben = gh.addUser("ben-gh");
  gh.addUser("cy-gh");
  const r = gh.addRepo("acme/web");
  org = gh.addInstallation({ id: 500, login: "acme", type: "Organization" }, ["acme/web"]);
  vi.stubGlobal("fetch", gh.fetch);
  const c = connection("github", "GitHub", { installation_id: String(org.id), repos: [{ id: r.id, node_id: r.node_id, name: r.full_name }],
    repository_selection: "selected", permissions: org.permissions, client_id: gh.app.client_id, app_id: String(gh.app.id), item_prefix: "WEB" });
  const t = gh.mint(org.id);
  db.run("UPDATE integration_connection SET credentials = ?, tokens = ? WHERE id = ?",
    await crypto.seal(ctx(), { client_secret: gh.app.client_secret, private_key: keys.privatePem, webhook_secret: "whsec" }),
    await crypto.seal(ctx(), { access_token: t.token, expires_at: Math.floor(Date.parse(t.expires_at) / 1000) }), c.id);
  conn = db.get<IntegrationConnection>("integration_connection", c.id)!;
  B = board("Work");
  issueCol = recordColumn(B, conn, "Issue", "Issue");
  people = field(B, "Owner", "people");
  text = field(B, "Extra", "text");
  issue = gh.addIssue("acme/web", { title: "Bug", assignees: ["cy-gh"] });
  item = row(B, { [B.name_id]: "Login", [people.id]: [USER, MEMBER], [text.id]: "cy-gh" }, { group_id: B.group_id });
  identities.link(ctx(), admin, USER, "github", String(gh.users.get("ana-gh")!.id), "ana-gh");
  db.insert("account", { id: "acc-ben", accountId: String(ben.id), providerId: "github", userId: MEMBER, createdAt: T0, updatedAt: T0 });
});

afterEach(() => vi.unstubAllGlobals());

const run = (actions: Record<string, unknown>[]) => runAutomation(ctx(), automation(B, "People", { type: "manual" }, actions),
  domainEvent({ type: "automation.test", workspace_id: WS, board_id: B.id, row_id: item.id, actor: admin }));
const link = () => db.run("UPDATE row SET data = json_set(data, ?, ?) WHERE id = ?", `$."${issueCol.id}"`, issue.node_id, item.id);
const created = () => [...gh.issues.values()].find((i) => i.title === "Login")!;

describe("a People column's token in assignees", () => {
  it("create: {Owner} gives the linked GitHub logins", async () => {
    const r = await run([{ type: "github.record_create", field_id: issueCol.id, values: { repo: "acme/web", title: "{Name}", assignees: "{Owner}" } }]);
    expect(r.log[1]?.error ?? null).toBeNull();
    expect(r.status).toBe("success");
    expect(created().assignees).toEqual(["ana-gh", "ben-gh"]);
  });

  it("create: {@Owner}, a typed login and a text column's token work together", async () => {
    const r = await run([{ type: "github.record_create", field_id: issueCol.id, values: { repo: "acme/web", title: "{Name}", assignees: "{@Owner}, {Extra}" } }]);
    expect(r.status).toBe("success");
    expect(created().assignees).toEqual(["ana-gh", "ben-gh", "cy-gh"]);
  });

  it("a person without a linked account is left out and named in the log", async () => {
    db.run("DELETE FROM account WHERE id = 'acc-ben'");
    const r = await run([{ type: "github.record_create", field_id: issueCol.id, values: { repo: "acme/web", title: "{Name}", assignees: "{Owner}" } }]);
    expect(r.status).toBe("success");
    expect(created().assignees).toEqual(["ana-gh"]);
    expect(r.log[1]).toMatchObject({ result: { skipped_people: [expect.any(String)], skipped_reason: expect.stringContaining("Link GitHub") } });
  });

  it("an empty People column sends no assignee", async () => {
    db.run("UPDATE row SET data = json_remove(data, ?) WHERE id = ?", `$."${people.id}"`, item.id);
    const r = await run([{ type: "github.record_create", field_id: issueCol.id, values: { repo: "acme/web", title: "{Name}", assignees: "{Owner}" } }]);
    expect(r.status).toBe("success");
    expect(created().assignees).toEqual([]);
  });

  it("the step 'assign people': a People token in the GitHub users box goes through the links", async () => {
    link();
    const r = await run([{ type: "github.assign", field_id: issueCol.id, logins: "{Owner}, {Extra}" }]);
    expect(r.status).toBe("success");
    expect([...issue.assignees].sort()).toEqual(["ana-gh", "ben-gh", "cy-gh"]);
  });

  it("a pull request's 'ask for review' takes a People token", async () => {
    const pulls = recordColumn(B, conn, "PullRequest", "Pull request");
    const pr = gh.addIssue("acme/web", { pull: true, title: "Change", author: "cy-gh" });
    db.run("UPDATE row SET data = json_set(data, ?, ?) WHERE id = ?", `$."${pulls.id}"`, pr.node_id, item.id);
    const r = await run([{ type: "github.record_update", field_id: pulls.id, values: { reviewers_add: "{Owner}" } }]);
    expect(r.log[1]?.error ?? null).toBeNull();
    expect([...pr.reviewers].sort()).toEqual(["ana-gh", "ben-gh"]);
  });

  it("update: assignees replace all, and 'add assignees' keeps the others", async () => {
    link();
    let r = await run([{ type: "github.record_update", field_id: issueCol.id, values: { assignees_add: "{Owner}" } }]);
    expect(r.status).toBe("success");
    expect([...issue.assignees].sort()).toEqual(["ana-gh", "ben-gh", "cy-gh"]);
    r = await run([{ type: "github.record_update", field_id: issueCol.id, values: { assignees: "{Owner}" } }]);
    expect(r.status).toBe("success");
    expect([...issue.assignees].sort()).toEqual(["ana-gh", "ben-gh"]);
  });
});
