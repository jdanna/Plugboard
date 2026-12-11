/** GitHub steps that name people (integrations/github/people.ts): assign, ask for a review, and copy people to a People
 *  column. People are GitHub accounts only through a link (services/identities.ts); the others are named in the run's
 *  log and skipped. Against the fake GitHub. */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import "../src/automations";
import { ACTIONS } from "../src/automations/actions";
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
let prCol: Field, issueCol: Field, people: Field;
let item: Row;
let pr: FakeIssue, issue: FakeIssue;
let ben: { id: number; login: string };

beforeAll(async () => {
  keys = await appKeys();
});

beforeEach(async () => {
  fresh();
  gh = new FakeGithub();
  gh.publicKey = keys.publicKey;
  gh.addUser("ana-gh");
  ben = gh.addUser("ben-gh");
  gh.addUser("cy-gh"); // no Plugboard person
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
  prCol = recordColumn(B, conn, "PullRequest", "Pull request");
  issueCol = recordColumn(B, conn, "Issue", "Issue");
  people = field(B, "Owner", "people");
  pr = gh.addIssue("acme/web", { pull: true, title: "Login", assignees: ["ana-gh", "cy-gh"], reviewers: ["ben-gh", "acme/core"], author: "ben-gh" });
  issue = gh.addIssue("acme/web", { title: "Bug" });
  item = row(B, { [B.name_id]: "Login", [prCol.id]: pr.node_id, [issueCol.id]: issue.node_id, [people.id]: [USER, MEMBER] }, { group_id: B.group_id });
  // Ana linked her account; Ben signs in with GitHub.
  identities.link(ctx(), admin, USER, "github", String(gh.users.get("ana-gh")!.id), "ana-gh");
  db.insert("account", { id: "acc-ben", accountId: String(ben.id), providerId: "github", userId: MEMBER, createdAt: T0, updatedAt: T0 });
});

afterEach(() => vi.unstubAllGlobals());

const run = (actions: Record<string, unknown>[]) => runAutomation(ctx(), automation(B, "People", { type: "manual" }, actions),
  domainEvent({ type: "automation.test", workspace_id: WS, board_id: B.id, row_id: item.id, actor: admin }));
const itemNow = () => db.get<Row>("row", item.id)!;

describe("the people steps", () => {
  it("are GitHub's steps, and only the copy changes nothing in GitHub", () => {
    expect(ACTIONS.get("github.assign")!.writes).toBe(true);
    expect(ACTIONS.get("github.request_review")!.writes).toBe(true);
    expect(ACTIONS.get("github.copy_people")!.writes).toBe(false);
    expect(ACTIONS.get("github.copy_people")!.describe()).toMatchObject({ settings: expect.arrayContaining([
      expect.objectContaining({ key: "people_field_id", type: "field", field_types: ["people"], required: true })]) });
  });

  it("assign: the People column's linked people (a sign-in counts) and typed logins", async () => {
    const r = await run([{ type: "github.assign", field_id: issueCol.id, people_field_id: people.id, logins: "@cy-gh, not a login!" }]);
    expect(r.status).toBe("success");
    expect(issue.assignees).toEqual(["ana-gh", "ben-gh", "cy-gh"]);
    expect(r.log[1]).toMatchObject({ result: { assigned: ["ana-gh", "ben-gh", "cy-gh"], skipped_names: ["not a login!"] } });
    // Ben's link has no login: GitHub named it by the account's id.
    expect(gh.log.filter((l) => l.path === `/user/${ben.id}`)).toHaveLength(1);
  });

  it("a person without a link is named in the log and skipped; nobody left stops the step", async () => {
    identities.unlink(ctx(), admin, USER, "github");
    db.run("DELETE FROM account");
    const r = await run([{ type: "github.assign", field_id: issueCol.id, people_field_id: people.id }, { type: "add_comment", body: "after" }]);
    expect(r.log[1]).toMatchObject({ result: { stopped: "No one to assign: Ana, Ben have no linked GitHub account" } });
    expect(issue.assignees).toEqual([]);
    identities.link(ctx(), admin, USER, "github", String(gh.users.get("ana-gh")!.id), "ana-gh");
    const r2 = await run([{ type: "github.assign", field_id: issueCol.id, people_field_id: people.id }]);
    expect(r2.log[1]).toMatchObject({ result: { assigned: ["ana-gh"], skipped_people: ["Ben"] } });
  });

  it("ask for a review: people and teams of a pull request", async () => {
    const r = await run([{ type: "github.request_review", field_id: prCol.id, people_field_id: people.id, logins: "acme/web-team" }]);
    expect(r.status).toBe("success");
    expect(r.log[1]).toMatchObject({ result: { requested: ["ana-gh", "ben-gh", "acme/web-team"] } });
    expect(gh.log.filter((l) => l.method === "POST" && /requested_reviewers$/.test(l.path))).toHaveLength(1);
    expect(pr.reviewers).toEqual(expect.arrayContaining(["ana-gh", "ben-gh"]));
  });

  it("copy people: the pull request's assignees, author or reviewers into the People column; nothing written in GitHub", async () => {
    const before = gh.log.filter((l) => l.method !== "GET" && l.path !== "/graphql").length;
    let r = await run([{ type: "github.copy_people", field_id: prCol.id, who: "assignees", people_field_id: people.id }]);
    expect(r.status).toBe("success");
    expect(itemNow().data[people.id]).toEqual([USER]);
    expect(r.log[1]).toMatchObject({ result: { copied: ["Ana"], skipped_people: ["cy-gh"] } });
    r = await run([{ type: "github.copy_people", field_id: prCol.id, who: "author", people_field_id: people.id, mode: "add" }]);
    expect(itemNow().data[people.id]).toEqual([USER, MEMBER]);
    r = await run([{ type: "github.copy_people", field_id: prCol.id, who: "reviewers", people_field_id: people.id }]);
    expect(itemNow().data[people.id]).toEqual([MEMBER]); // the team is not a person
    expect(gh.log.filter((l) => l.method !== "GET" && l.path !== "/graphql")).toHaveLength(before);
    // An issue has no reviewers.
    r = await run([{ type: "github.copy_people", field_id: issueCol.id, who: "reviewers", people_field_id: people.id }]);
    expect(r.status).toBe("failed");
  });

  it("copy people refuses a column that is not a People column", async () => {
    const r = await run([{ type: "github.copy_people", field_id: prCol.id, who: "assignees", people_field_id: B.name_id }]);
    expect(r.status).toBe("failed");
    expect(JSON.stringify(r.log)).toContain("The People column no longer exists");
  });
});
