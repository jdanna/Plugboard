/** A GitHub login that changed hands (review finding S-L2). Ana linked her account when its login was "ana-gh". She
 *  renamed it to "ana-new", and a stranger registered the free login "ana-gh". A link names an account by its id, so:
 *  - "assign people" assigns Ana's account by its current login, never the stranger, and keeps the new login;
 *  - "copy people" does not take the stranger (assignee "ana-gh") for Ana. */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import "../src/automations";
import { runAutomation } from "../src/automations/engine";
import "../src/integrations";
import * as crypto from "../src/integrations/crypto";
import type { Field, IntegrationConnection, Row } from "../src/models";
import { domainEvent } from "../src/services/events";
import * as identities from "../src/services/identities";
import { FakeGithub, type FakeIssue, appKeys } from "./fakeGithub";
import { USER, WS, admin, automation, board, connection, ctx, db, field, fresh, recordColumn, row } from "./integrationBaselineWorld";

let gh: FakeGithub;
let keys: Awaited<ReturnType<typeof appKeys>>;
let B: ReturnType<typeof board>;
let issueCol: Field, people: Field;
let item: Row;
let issue: FakeIssue;
let anaId: number;

beforeAll(async () => {
  keys = await appKeys();
});

beforeEach(async () => {
  fresh();
  gh = new FakeGithub();
  gh.publicKey = keys.publicKey;
  anaId = gh.addUser("ana-gh").id;
  const r = gh.addRepo("acme/web");
  const org = gh.addInstallation({ id: 500, login: "acme", type: "Organization" }, ["acme/web"]);
  vi.stubGlobal("fetch", gh.fetch);
  const c = connection("github", "GitHub", { installation_id: String(org.id), repos: [{ id: r.id, node_id: r.node_id, name: r.full_name }],
    repository_selection: "selected", permissions: org.permissions, client_id: gh.app.client_id, app_id: String(gh.app.id), item_prefix: "WEB" });
  const t = gh.mint(org.id);
  db.run("UPDATE integration_connection SET credentials = ?, tokens = ? WHERE id = ?",
    await crypto.seal(ctx(), { client_secret: gh.app.client_secret, private_key: keys.privatePem, webhook_secret: "whsec" }),
    await crypto.seal(ctx(), { access_token: t.token, expires_at: Math.floor(Date.parse(t.expires_at) / 1000) }), c.id);
  const conn = db.get<IntegrationConnection>("integration_connection", c.id)!;
  B = board("Work");
  issueCol = recordColumn(B, conn, "Issue", "Issue");
  people = field(B, "Owner", "people");
  identities.link(ctx(), admin, USER, "github", String(anaId), "ana-gh");
  // Ana renames her account; a stranger takes the old login.
  const ana = gh.users.get("ana-gh")!;
  gh.users.delete("ana-gh");
  ana.login = "ana-new";
  gh.users.set("ana-new", ana);
  gh.addUser("ana-gh");
  issue = gh.addIssue("acme/web", { title: "Bug", assignees: ["ana-gh"] });
  item = row(B, { [B.name_id]: "Bug", [issueCol.id]: issue.node_id, [people.id]: [USER] }, { group_id: B.group_id });
});

afterEach(() => vi.unstubAllGlobals());

const run = (actions: Record<string, unknown>[]) => runAutomation(ctx(), automation(B, "People", { type: "manual" }, actions),
  domainEvent({ type: "automation.test", workspace_id: WS, board_id: B.id, row_id: item.id, actor: admin }));

describe("a login that changed hands", () => {
  it("assign: Ana's account by its current login, and the link keeps the new login", async () => {
    issue.assignees = [];
    const r = await run([{ type: "github.assign", field_id: issueCol.id, people_field_id: people.id }]);
    expect(r.status).toBe("success");
    expect(issue.assignees).toEqual(["ana-new"]);
    expect(identities.linkOf(ctx(), USER, "github")).toMatchObject({ external_id: String(anaId), login: "ana-new" });
  });

  it("copy people: the stranger with Ana's old login is not Ana", async () => {
    db.run("UPDATE \"row\" SET data = json_set(data, '$.' || ?, json('[]')) WHERE id = ?", people.id, item.id);
    const r = await run([{ type: "github.copy_people", field_id: issueCol.id, who: "assignees", people_field_id: people.id }]);
    expect(r.status).toBe("success");
    expect(db.get<Row>("row", item.id)!.data[people.id] ?? null).toBeNull();
    expect(r.log[1]).toMatchObject({ result: { copied: [], skipped_people: ["ana-gh"] } });
  });

  it("peopleOf matches only account ids", () => {
    expect(identities.peopleOf(ctx(), "github", { ids: [String(anaId)] })).toEqual(new Map([[String(anaId), USER]]));
    expect(identities.peopleOf(ctx(), "github", { ids: ["ana-gh"] }).size).toBe(0);
  });
});
