/** The generic GitHub steps "Create a record" and "Update the linked record" against the fake GitHub (INTG-1): board
 *  values in an issue title, a description or release notes pass `escapeValue`, and the template's own text stays as written. */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import "../src/automations";
import { runAutomation } from "../src/automations/engine";
import "../src/integrations";
import * as crypto from "../src/integrations/crypto";
import { getProvider } from "../src/integrations/registry";
import type { Field, IntegrationConnection, Row } from "../src/models";
import { domainEvent } from "../src/services/events";
import { FakeGithub, type FakeInstallation, appKeys } from "./fakeGithub";
import { WS, admin, automation, board, connection, ctx, db, field, fresh, recordColumn, row } from "./integrationBaselineWorld";

/** Values that GitHub reads as a mention or an issue reference without the escape. */
const BYPASSES = [
  "@org/everyone", "fixes other/repo#5", "&#64;org/team", "&#35;12", "o/r&#35;5", "&commat;org/team", "GH-7",
  "https://github.com/o/r/issues/5", "x`@alex`", "(`#12`)",
];
const Z = "​";

/** What GitHub reads as a mention or a reference after it decodes the entities (a stand-in for GitHub's own reading). */
function live(text: string): string[] {
  const decoded = text.replace(/&#x([0-9a-f]+);/gi, (_m, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_m, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&commat;/g, "@").replace(/&num;/g, "#");
  const out: string[] = [];
  for (const m of decoded.matchAll(/(?<![A-Za-z0-9_])@[A-Za-z0-9][A-Za-z0-9-]*(\/[A-Za-z0-9_.-]+)?/g)) out.push(m[0]);
  for (const m of decoded.matchAll(/(?<![A-Za-z0-9_])(?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?#\d+/g)) out.push(m[0]);
  for (const m of decoded.matchAll(/\bGH-\d+/gi)) out.push(m[0]);
  for (const m of decoded.matchAll(/https?:\/\/github\.com\/[^\s/]+\/[^\s/]+\/(?:issues|pull|discussions)\/\d+/g)) out.push(m[0]);
  return out;
}

let gh: FakeGithub;
let keys: Awaited<ReturnType<typeof appKeys>>;
let org: FakeInstallation;
let conn: IntegrationConnection;
let B: ReturnType<typeof board>;
let issueCol: Field, milestoneCol: Field, text: Field;
let item: Row;

beforeAll(async () => {
  keys = await appKeys();
});

beforeEach(async () => {
  fresh();
  gh = new FakeGithub();
  gh.publicKey = keys.publicKey;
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
  milestoneCol = recordColumn(B, conn, "Milestone", "Milestone");
  text = field(B, "Description", "text");
  item = row(B, { [B.name_id]: "Login" }, { group_id: B.group_id });
});

afterEach(() => vi.unstubAllGlobals());

const run = (actions: Record<string, unknown>[]) => runAutomation(ctx(), automation(B, "Generic", { type: "manual" }, actions),
  domainEvent({ type: "automation.test", workspace_id: WS, board_id: B.id, row_id: item.id, actor: admin }));
const setCells = (values: Record<string, string>) => {
  for (const [k, v] of Object.entries(values)) db.run("UPDATE row SET data = json_set(data, ?, ?) WHERE id = ?", `$."${k}"`, v, item.id);
};

describe("board values in the generic GitHub steps (INTG-1)", () => {
  it("create: a cell value in the title and the body names nobody and links no issue", async () => {
    for (const value of BYPASSES) {
      setCells({ [text.id]: value, [B.name_id]: `Bug ${value}` });
      const r = await run([{ type: "github.record_create", field_id: issueCol.id, values: { repo: "acme/web", title: "{Name}", body: "{Description}" } }]);
      expect(r.status, value).toBe("success");
      const made = [...gh.issues.values()].at(-1)!;
      expect(live(made.body), value).toEqual([]);
      expect(live(made.title), value).toEqual([]);
      expect(made.body.replaceAll(Z, ""), value).toBe(value);
    }
  });

  it("create: the template's own text stays as written", async () => {
    setCells({ [text.id]: "@org/everyone" });
    const r = await run([{ type: "github.record_create", field_id: issueCol.id,
      values: { repo: "acme/web", title: "{Name}", body: "cc @acme/triage, see #1\n\n{Description}" } }]);
    expect(r.status).toBe("success");
    const made = [...gh.issues.values()].at(-1)!;
    expect(made.body.startsWith("cc @acme/triage, see #1")).toBe(true);
    expect(live(made.body)).toEqual(["@acme/triage", "#1"]);
  });

  it("update: a cell value in the body of a linked issue is escaped", async () => {
    const issue = gh.addIssue("acme/web", { title: "Old" });
    setCells({ [issueCol.id]: issue.node_id, [text.id]: "fixes other/repo#5 @org/everyone" });
    const r = await run([{ type: "github.record_update", field_id: issueCol.id, values: { body: "{Description}", title: "{Description}" } }]);
    expect(r.log[1]?.error ?? null).toBeNull();
    expect(live(issue.body)).toEqual([]);
    expect(live(issue.title)).toEqual([]);
  });

  it("a milestone's description is escaped", async () => {
    setCells({ [text.id]: "@org/everyone #3" });
    const r = await run([{ type: "github.record_create", field_id: milestoneCol.id,
      values: { repo: "acme/web", title: "M1", description: "{Description}" } }]);
    expect(r.status).toBe("success");
    const m = gh.milestones.at(-1)!;
    expect(live(m.description)).toEqual([]);
    expect(m.description.replaceAll(Z, "")).toBe("@org/everyone #3");
  });

  it("a milestone's title and a release's name stay as written: GitHub shows them as plain text", async () => {
    setCells({ [text.id]: "Sprint #12" });
    const r = await run([{ type: "github.record_create", field_id: milestoneCol.id, values: { repo: "acme/web", title: "{Description}" } }]);
    expect(r.status).toBe("success");
    expect(gh.milestones.at(-1)!.title).toBe("Sprint #12");
    const provider = getProvider("github")!;
    expect(provider.valueEscape("Release", "name")).toBeNull();
    expect(provider.valueEscape("Milestone", "title")).toBeNull();
    expect(provider.valueEscape("Issue", "title")).not.toBeNull();
    expect(provider.valueEscape("Release", "notes")).not.toBeNull();
  });

  it("labels are not escaped", async () => {
    setCells({ [text.id]: "#1 urgent" });
    const r = await run([{ type: "github.record_create", field_id: issueCol.id, values: { repo: "acme/web", title: "T", labels: "{Description}" } }]);
    expect(r.status).toBe("success");
    expect([...gh.issues.values()].at(-1)!.labels).toEqual(["#1 urgent"]);
  });
});
