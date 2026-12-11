/** The picker's search and the lists of a GitHub connection, as fast paths: a light search that stores nothing
 *  (`Provider.searchLight`, `POST /fields/:id/records/search` → `pending`, then `/records/pick`), lists of several
 *  repositories asked together, one attempt behind a person who waits, and the checks field decided from the
 *  installation's permissions. Nothing goes to the network: `fetch` is the fake (fakeGithub.ts). */
import { Hono } from "hono";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { HonoEnv } from "../src/api/app";
import * as connectionRoutes from "../src/api/routes/connections";
import "../src/integrations";
import { GitHub, checksRefused } from "../src/integrations/github";
import * as connections from "../src/integrations/connections";
import * as crypto from "../src/integrations/crypto";
import { getProvider } from "../src/integrations/registry";
import type { ExternalRecord, IntegrationConnection, User } from "../src/models";
import { ServiceError } from "../src/services/errors";
import { FakeGithub, type FakeInstallation, appKeys } from "./fakeGithub";
import { admin, board, connection, ctx, db, fresh, recordColumn } from "./integrationBaselineWorld";

let gh: FakeGithub;
let keys: Awaited<ReturnType<typeof appKeys>>;
let org: FakeInstallation;
let web: string, api: string;
const github = () => getProvider("github") as GitHub;
const reload = (c: IntegrationConnection) => db.get<IntegrationConnection>("integration_connection", c.id)!;
const apiOf = async (c: IntegrationConnection) => connections.api(ctx(), reload(c));
const calls = (re: RegExp) => gh.log.filter((l) => re.test(`${l.method} ${l.path}${l.op ? ` ${l.op}` : ""}`));
const cachedRows = (c: IntegrationConnection) => db.all<ExternalRecord>("external_record", "SELECT * FROM external_record WHERE connection_id = ?", c.id);

beforeAll(async () => {
  keys = await appKeys();
});

beforeEach(() => {
  fresh();
  gh = new FakeGithub();
  gh.publicKey = keys.publicKey;
  web = gh.addRepo("acme/web").full_name;
  api = gh.addRepo("acme/api", ["bug", "infra"]).full_name;
  org = gh.addInstallation({ id: 500, login: "acme", type: "Organization" }, [web, api]);
  vi.stubGlobal("fetch", gh.fetch);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function ready(names: string[] = [web, api], settings: Record<string, unknown> = {}): Promise<IntegrationConnection> {
  const c = connection("github", "GitHub", { installation_id: String(org.id), repos: names.map((n) => {
    const r = gh.repos.get(n.toLowerCase()) ?? gh.repos.get(n)!;
    return { id: r.id, node_id: r.node_id, name: r.full_name };
  }), repository_selection: "selected", permissions: org.permissions, client_id: gh.app.client_id, app_id: String(gh.app.id), ...settings });
  const t = gh.mint(org.id, null);
  db.run("UPDATE integration_connection SET credentials = ?, tokens = ? WHERE id = ?",
    await crypto.seal(ctx(), { client_secret: gh.app.client_secret, private_key: keys.privatePem, webhook_secret: "whsec" }),
    await crypto.seal(ctx(), { access_token: t.token, expires_at: Math.floor(Date.parse(t.expires_at) / 1000) }), c.id);
  return reload(c);
}

function routes(): Hono<HonoEnv> {
  const user = db.get<User>("user", admin.user_id!)!;
  const app = new Hono<HonoEnv>();
  app.onError((err, c) => {
    if (err instanceof ServiceError) return c.json({ detail: err.message }, err.status as 400);
    throw err;
  });
  app.use("*", async (c, next) => {
    c.set("ctx", ctx());
    c.set("auth", { user, actor: admin });
    await next();
  });
  app.route("/api/v1", connectionRoutes.router);
  return app;
}

const post = async (path: string, body: unknown) => {
  const res = await routes().request(`https://t.example/api/v1${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, json: (await res.json()) as any };
};

describe("the light search", () => {
  it("gives names, coarse statuses and addresses from the light document, and reads no whole record", async () => {
    const c = await ready();
    const open = gh.addIssue(web, { title: "Login fails", pull: true, review: "APPROVED" });
    const draft = gh.addIssue(api, { title: "Login is slow", pull: true, draft: true });
    gh.addIssue(web, { title: "Login issue" });
    const hits = await github().searchLight(await apiOf(c), "PullRequest", "login", 20);
    expect(hits!.map((h) => [h.id, h.name, h.status]).sort()).toEqual([
      [draft.node_id, "acme/api#1 Login is slow", "Draft"],
      // The review is not read: an approved pull request shows Open here.
      [open.node_id, "acme/web#1 Login fails", "Open"],
    ].sort());
    expect(hits!.every((h) => h.url?.startsWith("https://github.com/acme/"))).toBe(true);
    expect(calls(/SearchLight$/)).toHaveLength(1);
    expect(calls(/ (Search|Nodes)$/)).toEqual([]);
    expect(cachedRows(c)).toEqual([]);
  });

  it("leaves a number, an address and the other kinds to the full search", async () => {
    const c = await ready();
    gh.addIssue(web, { title: "Login fails" });
    const p = github(), a = await apiOf(c);
    expect(await p.searchLight(a, "Issue", "#1", 20)).toBeNull();
    expect(await p.searchLight(a, "Issue", `${web}#1`, 20)).toBeNull();
    expect(await p.searchLight(a, "Repository", "web", 20)).toBeNull();
    expect(await p.searchLight(a, "Milestone", "", 20)).toBeNull();
    expect(calls(/graphql/)).toEqual([]);
  });

  it("asks the groups of repositories together and keeps their order", async () => {
    const names = [web, api];
    for (let n = 0; n < 12; n++) names.push(gh.addRepo(`acme/r${n}`).full_name);
    org.repos = names;
    const c = await ready(names);
    const first = gh.addIssue(web, { title: "Crash one" });
    const last = gh.addIssue("acme/r11", { title: "Crash two" });
    const hits = await github().searchLight(await apiOf(c), "Issue", "crash", 20);
    expect(hits!.map((h) => h.id)).toEqual([first.node_id, last.node_id]);
    expect(calls(/SearchLight$/)).toHaveLength(2);
  });
});

describe("POST /fields/:id/records/search with a light search", () => {
  it("answers a cached record from the cache and marks any other hit pending; the pick reads it whole", async () => {
    const c = await ready();
    const b = board("Work");
    const f = recordColumn(b, c, "PullRequest", "PR");
    const known = gh.addIssue(web, { title: "Fix login", pull: true, review: "APPROVED" });
    const fresh2 = gh.addIssue(api, { title: "Fix logout", pull: true });
    // One of the two is in the cache already (a pick read it).
    expect((await post(`/fields/${f.id}/records/pick`, { ids: [known.node_id] })).json).toHaveLength(1);
    gh.log.length = 0;
    const found = await post(`/fields/${f.id}/records/search`, { q: "fix" });
    expect(found.status).toBe(200);
    const by = new Map<string, any>(found.json.map((o: any) => [o.id, o]));
    // The cached record shows its own status (with the review); it is not pending.
    expect(by.get(known.node_id)).toMatchObject({ name: "acme/web#1 Fix login", status: "Approved", missing: false });
    expect(by.get(known.node_id).pending).toBeUndefined();
    expect(by.get(fresh2.node_id)).toMatchObject({ name: "acme/api#1 Fix logout", status: "Open", pending: true, missing: false });
    // Nothing was stored and no record was read.
    expect(cachedRows(c).map((r) => r.external_id)).toEqual([known.node_id]);
    expect(calls(/Nodes$/)).toEqual([]);
    // The pick of the pending hit stores the whole record, so a cell can link it.
    const picked = await post(`/fields/${f.id}/records/pick`, { ids: [fresh2.node_id] });
    expect(picked.json).toEqual([expect.objectContaining({ id: fresh2.node_id, name: "acme/api#1 Fix logout" })]);
    const row = cachedRows(c).find((r) => r.external_id === fresh2.node_id)!;
    expect(row.fields).toMatchObject({ commits: 1, additions: 1 });
  });

  it("a number still reads the record at once", async () => {
    const c = await ready();
    const f = recordColumn(board("Work"), c, "Issue", "Issue");
    const i = gh.addIssue(web, { title: "Login fails" });
    const found = await post(`/fields/${f.id}/records/search`, { q: `${web}#1` });
    expect(found.json).toEqual([expect.objectContaining({ id: i.node_id })]);
    expect(found.json[0].pending).toBeUndefined();
    expect(cachedRows(c).map((r) => r.external_id)).toEqual([i.node_id]);
  });
});

describe("a person waits", () => {
  it("a failed search is not sent again", async () => {
    const c = await ready();
    let sent = 0;
    vi.stubGlobal("fetch", async () => {
      sent++;
      return new Response("Bad gateway", { status: 502 });
    });
    const a = await apiOf(c);
    a.sleeper = async () => undefined;
    await expect(github().searchLight(a, "Issue", "x", 20)).rejects.toThrow();
    expect(sent).toBe(1);
  });

  it("a list of several repositories has the same entries, in the repositories' order", async () => {
    const c = await ready();
    gh.addMilestone(web, { title: "W1" });
    gh.addMilestone(api, { title: "A1" });
    const p = github();
    expect((await p.listChoices(await apiOf(c), "labels")).map((x) => x.value)).toEqual(["bug", "feature", "infra"]);
    expect((await p.listChoices(await apiOf(c), "milestones")).map((x) => [x.value, x.hint])).toEqual([["W1", web], ["A1", api]]);
  });
});

describe("the checks of a pull request", () => {
  it("permissions that name neither Checks nor Commit statuses say no; unknown permissions do not", () => {
    expect(checksRefused({ issues: "write", pull_requests: "write" })).toBe(true);
    expect(checksRefused({ issues: "write", checks: "read" })).toBe(false);
    expect(checksRefused({ statuses: "read" })).toBe(false);
    expect(checksRefused({})).toBe(false);
    expect(checksRefused(null)).toBe(false);
  });

  it("an installation without them is not asked for the field", async () => {
    const c = await ready([web, api], { permissions: { issues: "write", pull_requests: "write", metadata: "read" } });
    const pull = gh.addIssue(web, { title: "Fix", pull: true });
    const bodies: string[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (typeof init?.body === "string") bodies.push(init.body);
      return gh.fetch(input as any, init as any);
    });
    const [rec] = await github().fetch(await apiOf(c), "PullRequest", [pull.node_id]);
    expect(rec.fields.checks).toBeNull(); // unknown, not "None"
    expect(calls(/Nodes$/)).toHaveLength(1);
    expect(bodies.filter((x) => x.includes("query Nodes"))).toHaveLength(1);
    expect(bodies.some((x) => x.includes("statusCheckRollup"))).toBe(false);
  });
});
