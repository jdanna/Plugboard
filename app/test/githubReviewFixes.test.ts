/** The fixes of the GitHub review (findings B1 to B14): each test shows the correct behavior. The first five were the
 *  reviewer's proofs of the bugs. The parts with workspace cells (B5, B6) are in saas/githubCells.test.ts. */
import { describe, expect, it, vi } from "vitest";
import { Labels } from "../src/integrations/github/actions";
import { notApplied } from "../src/integrations/github/applied";
import { coreHintsWanted } from "../src/integrations/github/hintFilter";
import { COUNT_QUERIES, HOOKED_POLL_MINUTES, markUnreachable, UNREACHABLE } from "../src/integrations/github";
import { RESERVED_PREFIXES, defaultPrefix } from "../src/integrations/github/keys";
import { prefixSettings } from "../src/integrations/github/namedItems";
import { RELEASE_READ_WAITS } from "../src/integrations/github/stage3";
import * as crypto from "../src/integrations/crypto";
import * as sync from "../src/integrations/sync";
import type { IntegrationConnection, Row } from "../src/models";
import { automation, board, ctx, db, recordColumn, row } from "./integrationBaselineWorld";
import { apiOf, cached, calls, github, hintsOf, ready, reload, runSteps, useWorld, world } from "./githubStage3World";

useWorld();

const polledLongAgo = (c: IntegrationConnection) => db.run(
  "UPDATE integration_connection SET cursor = json_set(cursor, '$.polled_at', ?) WHERE id = ?", new Date(Date.now() - 3 * 3600_000).toISOString(), c.id);
const rowsOf = (boardId: string) => db.all<Row>("row", `SELECT * FROM "row" WHERE board_id = ? AND deleted_at IS NULL ORDER BY number`, boardId);
const cursorOf = (c: IntegrationConnection) => reload(c).cursor as Record<string, any>;
/** The names of a board's items. */
const namesOf = (B: { id: string; name_id: string }) => rowsOf(B.id).map((r) => (r.data as Record<string, unknown>)[B.name_id]);
/** The sync that a sync with more to read asks for at once (its poll is not due by time). */
const followUp = async (c: IntegrationConnection) => {
  db.run("UPDATE integration_connection SET cursor = json_set(cursor, '$.polled_at', ?) WHERE id = ?", new Date(Date.now() - 60_000).toISOString(), c.id);
  await sync.sync(ctx(), reload(c), github());
};

/** A board whose items link issues, with one linked issue of acme/web. */
async function linkedIssue(title = "Linked") {
  const c = await ready();
  const B = board("Tasks");
  const col = recordColumn(B, c, "Issue", "Issue").id;
  const issue = world.gh.addIssue(world.web, { title });
  row(B, { [B.name_id]: "T", [col]: issue.node_id }, { group_id: B.group_id });
  await sync.sync(ctx(), reload(c), github());
  return { c, B, col, issue };
}

/** The connection without webhooks: own keys without a webhook secret. */
async function unhooked(c: IntegrationConnection): Promise<IntegrationConnection> {
  db.run("UPDATE integration_connection SET credentials = ? WHERE id = ?",
    await crypto.seal(ctx(), { client_secret: world.gh.app.client_secret, private_key: world.keys.privatePem }), c.id);
  return reload(c);
}

describe("B1: a webhook of a record during a running sync", () => {
  it("keeps the hint that came while the sync read the record: the next sync reads the second edit", async () => {
    const { gh } = world;
    const { c, issue } = await linkedIssue("Before");
    gh.edit(issue, { title: "First" });
    sync.addHints(ctx(), reload(c), { nodes: [issue.node_id], events: ["issues.edited"] });
    let fired = false;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const r = await gh.fetch(input, init);
      if (!fired && String(input instanceof Request ? input.url : input).endsWith("/graphql")) {
        fired = true;
        gh.edit(issue, { title: "Second" });
        sync.addHints(ctx(), reload(c), { nodes: [issue.node_id], events: ["issues.edited"] });
      }
      return r;
    });
    await sync.sync(ctx(), reload(c), github());
    expect(fired).toBe(true);
    expect(cursorOf(c).hints?.nodes).toEqual([issue.node_id]);
    vi.stubGlobal("fetch", gh.fetch);
    await sync.sync(ctx(), reload(c), github());
    expect(cached(c, issue.node_id)!.display).toBe("acme/web#1 Second");
    expect(cursorOf(c).hints).toBeUndefined();
  });
});

describe("B2: a page of 100 issues with one updated_at", () => {
  it("reads the next page of the same second, then the later change", async () => {
    const { gh } = world;
    const { c, issue } = await linkedIssue();
    const bulk = Array.from({ length: 101 }, (_, n) => gh.addIssue(world.web, { title: `Bulk ${n}` }));
    const T = gh.bulkEdit(bulk);
    gh.edit(issue, { title: "Changed later" });
    for (let n = 0; n < 4 && cached(c, issue.node_id)!.display !== "acme/web#1 Changed later"; n++) {
      polledLongAgo(c);
      await sync.sync(ctx(), reload(c), github());
    }
    expect(cached(c, issue.node_id)!.display).toBe("acme/web#1 Changed later");
    expect(Date.parse(cursorOf(c).repos[world.web].since)).toBeGreaterThan(Date.parse(T));
    expect(cursorOf(c).repos[world.web].page).toBeUndefined();
    // The second page was asked with the same `since` and `page=2`.
    expect(calls(/GET \/repos\/acme\/web\/issues\?.*page=2/).length).toBeGreaterThan(0);
  });
});

describe("B4: the sync interval of a connection with webhooks", () => {
  it("an idle connection with webhooks wakes for its poll only (30 minutes); without webhooks every 15 minutes (the default)", async () => {
    const { c } = await linkedIssue();
    polledLongAgo(c);
    let t0 = Date.now();
    await sync.sync(ctx(), reload(c), github());
    let next = Date.parse(reload(c).next_sync_at!) - t0;
    expect(next).toBeGreaterThan((HOOKED_POLL_MINUTES - 1) * 60_000);
    expect(next).toBeLessThanOrEqual((HOOKED_POLL_MINUTES + 1) * 60_000);
    const plain = await unhooked(c);
    polledLongAgo(plain);
    t0 = Date.now();
    await sync.sync(ctx(), reload(plain), github());
    next = Date.parse(reload(plain).next_sync_at!) - t0;
    expect(next).toBeGreaterThan(14 * 60_000);
    expect(next).toBeLessThan(16 * 60_000);
  });

  it("a sync of a webhook between two polls waits only until the poll is due", async () => {
    const { c, issue } = await linkedIssue();
    // The poll is due in 20 minutes: more than the poll interval (15), less than the interval with webhooks (30).
    db.run("UPDATE integration_connection SET cursor = json_set(cursor, '$.polled_at', ?) WHERE id = ?", new Date(Date.now() - 10 * 60_000).toISOString(), c.id);
    sync.addHints(ctx(), reload(c), { nodes: [issue.node_id], events: ["issues.edited"] });
    const t0 = Date.now();
    await sync.sync(ctx(), reload(c), github());
    const next = Date.parse(reload(c).next_sync_at!) - t0;
    expect(next).toBeGreaterThan(19 * 60_000);
    expect(next).toBeLessThanOrEqual(21 * 60_000);
  });
});

describe("PERF2-3: the linked ids of a record column", () => {
  it("are read from the board only after a write", async () => {
    const { c, B, col } = await linkedIssue();
    const scans = () => spy.mock.calls.filter(([q]) => String(q).includes('SELECT DISTINCT json_extract(data, ?) AS v FROM "row"')).length;
    const spy = vi.spyOn(db, "raw");
    await sync.sync(ctx(), reload(c), github()); // the first sync may refresh the token during its awaits
    spy.mockClear();
    await sync.sync(ctx(), reload(c), github());
    await sync.sync(ctx(), reload(c), github());
    expect(scans()).toBe(0);
    // A new link is seen at the next sync.
    const other = world.gh.addIssue(world.web, { title: "Other" });
    row(B, { [B.name_id]: "U", [col]: other.node_id }, { group_id: B.group_id });
    await sync.sync(ctx(), reload(c), github());
    expect(scans()).toBe(1);
    expect(cached(c, other.node_id)).toBeDefined();
    spy.mockRestore();
  });
});

describe("PERF2-3: the rows that link a changed record", () => {
  it("are not read from the board when no row links the record; a linked record's change still reaches its row", async () => {
    const { gh } = world;
    const c = await ready();
    const B = board("Issues");
    const col = recordColumn(B, c, "Issue", "Issue").id;
    automation(B, "Add new", { type: "github.record_created", field_id: col, filters: { repositories: [world.web] } }, [{ type: "github.record_item", field_id: col }]);
    await sync.sync(ctx(), reload(c), github());
    await sync.sync(ctx(), reload(c), github()); // the token is kept now: no write during the awaits
    const looks = () => spy.mock.calls.filter(([q]) => String(q).includes("AND json_extract(data, ?) IN (SELECT value FROM json_each(?))")).length;
    const spy = vi.spyOn(db, "raw");
    gh.addIssue(world.web, { title: "Fresh" });
    polledLongAgo(c);
    await sync.sync(ctx(), reload(c), github());
    expect(namesOf(B)).toContain("acme/web#1 Fresh");
    expect(looks()).toBe(0);
    // The item now links the record: its next change reads the board, and the row hears it.
    spy.mockClear();
    const rec = cached(c, gh.issues.find((i) => i.title === "Fresh")!.node_id)!;
    gh.edit(gh.issues.find((i) => i.title === "Fresh")!, { title: "Fresh 2" });
    sync.addHints(ctx(), reload(c), { nodes: [rec.external_id], events: ["issues.edited"] });
    await sync.sync(ctx(), reload(c), github());
    expect(looks()).toBe(1);
    expect(cached(c, rec.external_id)!.display).toBe("acme/web#1 Fresh 2");
    spy.mockRestore();
  });
});

describe("PERF2-9: the pull requests of the other repositories (pollNamed)", () => {
  it("asks the repositories together and reads the pull requests of each, in the repositories' order", async () => {
    const { gh } = world;
    const c = await unhooked(await ready());
    const B = board("Named");
    automation(B, "Named", { type: "github.record_named", connection_id: c.id, when: "any" }, [{ type: "add_comment", body: "x" }]);
    await sync.sync(ctx(), reload(c), github());
    const onApi = gh.addIssue(world.api, { pull: true, title: "On api" });
    const onWeb = gh.addIssue(world.web, { pull: true, title: "On web" });
    polledLongAgo(c);
    // Both requests are in flight before the first answer comes back.
    let open = 0, most = 0;
    const real = gh.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const pulls = /\/pulls\?/.test(String(input instanceof Request ? input.url : input));
      if (pulls) most = Math.max(most, ++open);
      try {
        if (pulls) await new Promise((r) => setTimeout(r, 5));
        return await real(input, init);
      } finally {
        if (pulls) open--;
      }
    });
    await sync.sync(ctx(), reload(c), github());
    expect(most).toBe(2);
    expect(cached(c, onApi.node_id)).toBeDefined();
    expect(cached(c, onWeb.node_id)).toBeDefined();
    expect(calls(/^GET \/repos\/acme\/(api|web)\/pulls\?/).map((l) => l.path.split("/")[3]).slice(-2).sort()).toEqual(["api", "web"]);
  });
});

describe("B5: the rest of a full repository", () => {
  it("is read by the next sync of the round, not after the poll interval", async () => {
    const { gh } = world;
    const { c, issue } = await linkedIssue();
    polledLongAgo(c);
    await sync.sync(ctx(), reload(c), github());
    for (let n = 0; n < 150; n++) gh.addIssue(world.web, { title: `New ${n}` });
    gh.edit(issue, { title: "Changed later" });
    polledLongAgo(c);
    await sync.sync(ctx(), reload(c), github());
    expect(cursorOf(c).poll_next).toBeDefined(); // more to read: the round is not done
    await followUp(c);
    expect(cached(c, issue.node_id)!.display).toBe("acme/web#1 Changed later");
    expect(cursorOf(c).poll_next).toBeUndefined();
    expect(cursorOf(c).poll_again).toBeUndefined();
  });

  it("a full repository does not hold back the others of the round", async () => {
    const { gh } = world;
    const c = await ready();
    const B = board("All issues");
    const col = recordColumn(B, c, "Issue", "Issue").id;
    automation(B, "Add new", { type: "github.record_created", field_id: col }, [{ type: "github.record_item", field_id: col }]);
    await sync.sync(ctx(), reload(c), github());
    polledLongAgo(c);
    await sync.sync(ctx(), reload(c), github());
    for (let n = 0; n < 250; n++) gh.addIssue(world.web, { title: `Web ${n}` });
    gh.addIssue(world.api, { title: "Api one" });
    polledLongAgo(c);
    await sync.sync(ctx(), reload(c), github());
    // acme/api comes in the first sync, though acme/web has two more pages.
    expect(namesOf(B)).toContain("acme/api#1 Api one");
    expect(rowsOf(B.id).length).toBeLessThan(251);
    for (let n = 0; n < 4 && cursorOf(c).poll_next !== undefined; n++) await followUp(c);
    expect(rowsOf(B.id).length).toBe(251);
  });
});

describe("B5: webhooks of repositories that nobody watches", () => {
  it("are not wanted: no sync, no alarm; a cached record, an add-new automation or an installation event is", async () => {
    const { gh, org } = world;
    const { c, B, col, issue } = await linkedIssue();
    const other = gh.addIssue(world.api, { title: "Other" });
    const p = github();
    expect(p.hintsWanted(ctx(), reload(c), hintsOf(await gh.webhook(other, "edited", org.id, "whsec")))).toBe(false);
    expect(p.hintsWanted(ctx(), reload(c), hintsOf(await gh.webhook(issue, "edited", org.id, "whsec")))).toBe(true);
    expect(p.hintsWanted(ctx(), reload(c), hintsOf(await gh.installationHook("suspend", org.id, "whsec")))).toBe(true);
    // A new issue of acme/web is not wanted either: nothing adds items for it.
    const fresh = gh.addIssue(world.web, { title: "New" });
    expect(p.hintsWanted(ctx(), reload(c), hintsOf(await gh.webhook(fresh, "opened", org.id, "whsec")))).toBe(false);
    // An add-new automation for acme/api wants acme/api's issues only.
    automation(B, "Add new", { type: "github.record_created", field_id: col, filters: { repositories: [world.api] } }, [{ type: "github.record_item", field_id: col }]);
    expect(p.hintsWanted(ctx(), reload(c), hintsOf(await gh.webhook(other, "edited", org.id, "whsec")))).toBe(true);
    expect(p.hintsWanted(ctx(), reload(c), hintsOf(await gh.webhook(fresh, "opened", org.id, "whsec")))).toBe(false);
    // The pull requests of acme/web are not wanted: the automation adds issues.
    const pull = gh.addIssue(world.web, { pull: true, title: "PR" });
    expect(p.hintsWanted(ctx(), reload(c), hintsOf(await gh.webhook(pull, "opened", org.id, "whsec")))).toBe(false);
  });

  it("a commit's status is wanted only for the head of a cached pull request", async () => {
    const { gh, org } = world;
    const c = await ready();
    const B = board("Pulls");
    const col = recordColumn(B, c, "PullRequest", "Pull").id;
    const pull = gh.addIssue(world.web, { pull: true, title: "PR", head_sha: "b".repeat(40) });
    row(B, { [B.name_id]: "P", [col]: pull.node_id }, { group_id: B.group_id });
    await sync.sync(ctx(), reload(c), github());
    expect(github().hintsWanted(ctx(), reload(c), hintsOf(await gh.statusHook(world.web, "b".repeat(40), org.id, "whsec")))).toBe(true);
    expect(github().hintsWanted(ctx(), reload(c), hintsOf(await gh.statusHook(world.web, "c".repeat(40), org.id, "whsec")))).toBe(false);
  });

  it("PERF2-4: a burst of status webhooks reads the cached heads once, and a new head counts after a write", async () => {
    const { gh, org } = world;
    const c = await ready();
    const B = board("Pulls");
    const col = recordColumn(B, c, "PullRequest", "Pull").id;
    const pull = gh.addIssue(world.web, { pull: true, title: "PR", head_sha: "b".repeat(40) });
    row(B, { [B.name_id]: "P", [col]: pull.node_id }, { group_id: B.group_id });
    await sync.sync(ctx(), reload(c), github());
    const conn = reload(c);
    const hooks = await Promise.all(["c", "d", "e"].map(async (x) => hintsOf(await gh.statusHook(world.web, x.repeat(40), org.id, "whsec"))));
    const spy = vi.spyOn(db, "raw");
    for (const h of hooks) expect(github().hintsWanted(ctx(), conn, h)).toBe(false);
    expect(spy.mock.calls.filter(([q]) => String(q).includes("head_sha")).length).toBe(1);
    spy.mockRestore();
    const next = gh.addIssue(world.web, { pull: true, title: "PR 2", head_sha: "d".repeat(40) });
    sync.observed(ctx(), reload(c), "PullRequest", await github().fetch(await apiOf(c), "PullRequest", [next.node_id]));
    expect(github().hintsWanted(ctx(), conn, hooks[1])).toBe(true);
  });

  it("PERF2-4: an issue named by number is wanted only when it is cached", async () => {
    const { issue, c } = await linkedIssue();
    const n = Number(cached(c, issue.node_id)!.fields.number);
    expect(coreHintsWanted(ctx(), reload(c), { nodes: [], events: ["issues.deleted"], refs: [`acme/web#${n}`] })).toBe(true);
    expect(coreHintsWanted(ctx(), reload(c), { nodes: [], events: ["issues.deleted"], refs: [`ACME/Web#${n}`] })).toBe(true);
    expect(coreHintsWanted(ctx(), reload(c), { nodes: [], events: ["issues.deleted"], refs: [`acme/web#${n + 50}`] })).toBe(false);
  });

  it("a repository that the connection does not know yet is read when anything adds items", async () => {
    const c = await ready();
    const B = board("Issues");
    const col = recordColumn(B, c, "Issue", "Issue").id;
    automation(B, "Add new", { type: "github.record_created", field_id: col, filters: { repositories: ["acme/new"] } }, [{ type: "github.record_item", field_id: col }]);
    expect(coreHintsWanted(ctx(), reload(c), { nodes: ["I_9", "R_unknown"], events: ["issues.opened"] })).toBe(true);
  });

  it("a names-the-item automation polls only the repositories of cached pull requests", async () => {
    const { gh } = world;
    const c = await ready({ item_prefix: "WEB" });
    const B = board("Items");
    automation(B, "Named", { type: "github.record_named", connection_id: c.id }, []);
    const named = db.value("SELECT COUNT(*) FROM automation WHERE json_extract(trigger, '$.type') = 'github.record_named'");
    expect(named).toBe(1);
    expect(github().watched(await apiOf(c), new Map())).toEqual([]);
    const pull = gh.addIssue(world.api, { pull: true, title: "WEB-1 fix" });
    sync.observed(ctx(), reload(c), "PullRequest", await github().fetch(await apiOf(c), "PullRequest", [pull.node_id]));
    expect(github().watched(await apiOf(c), new Map())).toEqual([world.api]);
  });
});

describe("B7: a label name with a comma", () => {
  it("the add-new filter matches an issue with the label 'bug, urgent'", () => {
    const rec = { id: "x", display: "x", status: "Open", version: null, deleted: false,
      fields: { repo: world.web, labels: "bug, urgent", labels_list: ["bug, urgent"], state: "open" } };
    expect(github().matches("Issue", rec, { labels: ["bug, urgent"] })).toBe(true);
    expect(github().matches("Issue", rec, { labels: ["bug"] })).toBe(false);
    // A record cached before the list existed: the text, split.
    const old = { ...rec, fields: { repo: world.web, labels: "bug, urgent", state: "open" } };
    expect(github().matches("Issue", old, { labels: ["bug"] })).toBe(true);
  });

  it("the Labels step adds one label 'bug, urgent' when the repository has it, else two labels", async () => {
    const { gh } = world;
    gh.repos.get(world.web)!.labels.push({ name: "bug, urgent", description: "" });
    const { B, col, issue } = await linkedIssue();
    const item = rowsOf(B.id)[0];
    let run = await runSteps(B, item.id, [{ type: Labels.key, field_id: col, action: "add", labels: "bug, urgent" }]);
    expect(run.status).toBe("success");
    expect(gh.issue(issue.node_id)!.labels).toEqual(["bug, urgent"]);
    const second = gh.addIssue(world.web, { title: "Second" });
    db.run(`UPDATE "row" SET data = json_set(data, '$."${col}"', ?) WHERE id = ?`, second.node_id, item.id);
    run = await runSteps(B, item.id, [{ type: Labels.key, field_id: col, action: "add", labels: "bug, feature" }]);
    expect(run.status).toBe("success");
    expect(gh.issue(second.node_id)!.labels).toEqual(["bug", "feature"]);
  });
});

describe("B8: reserved item key prefixes", () => {
  it("a default prefix is never one that names no item (SHA-256, GPT-4, PR-12)", () => {
    expect(defaultPrefix("Shared")).not.toBe("SHA");
    expect(defaultPrefix("Aesthetics")).not.toBe("AES");
    expect(defaultPrefix("Growth Product Team")).not.toBe("GPT");
    expect(defaultPrefix("Product Roadmap")).not.toBe("PR");
    for (const name of ["Shared", "Aesthetics", "Growth Product Team", "Product Roadmap", "Request For Comments"]) {
      expect(RESERVED_PREFIXES.has(defaultPrefix(name))).toBe(false);
    }
    expect(defaultPrefix("Website")).toBe("WEB");
    expect(defaultPrefix("Web Team")).toBe("WT");
  });

  it("a person cannot choose one; a connection that has one keeps it", async () => {
    const c = await ready({ item_prefix: "WEB" });
    expect(() => prefixSettings(ctx(), c, { item_prefix: "sha" }, c.settings, false)).toThrow(/reserved/);
    expect(prefixSettings(ctx(), c, { item_prefix: "PR" }, { item_prefix: "PR" }, false).item_prefix).toBe("PR");
  });
});

describe("B9: a renamed repository", () => {
  /** GitHub renames acme/web to acme/site; the connection learns it from its list of repositories. */
  async function rename(c: IntegrationConnection): Promise<IntegrationConnection> {
    const { gh, org } = world;
    const r = gh.repos.get(world.web)!;
    gh.repos.delete(world.web);
    r.full_name = "acme/site";
    gh.repos.set("acme/site", r);
    for (const i of gh.issues) if (i.repo === world.web) i.repo = "acme/site";
    org.repos = org.repos.map((n) => (n === world.web ? "acme/site" : n));
    sync.addHints(ctx(), reload(c), { nodes: [r.node_id], events: ["repository.renamed"] });
    await sync.sync(ctx(), reload(c), github());
    return reload(c);
  }

  it("an add-new filter by the old name still matches, and its repository is still polled", async () => {
    const { gh } = world;
    const c0 = await ready();
    const B = board("Issues");
    const col = recordColumn(B, c0, "Issue", "Issue").id;
    automation(B, "Add new", { type: "github.record_created", field_id: col, filters: { repositories: [world.web] } }, [{ type: "github.record_item", field_id: col }]);
    await sync.sync(ctx(), reload(c0), github());
    const c = await rename(c0);
    expect((c.settings.repos as { name: string }[]).map((r) => r.name)).toContain("acme/site");
    expect(github().watched(await apiOf(c), new Map())).toEqual(["acme/site"]);
    gh.addIssue("acme/site", { title: "After the rename" });
    polledLongAgo(c);
    await sync.sync(ctx(), reload(c), github());
    expect(namesOf(B)).toContain("acme/site#1 After the rename");
  });

  it("the Labels step's repository setting by the old name still applies", async () => {
    const { gh } = world;
    const { c: c0, B, col, issue } = await linkedIssue();
    await rename(c0);
    const run = await runSteps(B, rowsOf(B.id)[0].id, [{ type: Labels.key, field_id: col, action: "add", labels: "bug", repo: world.web }]);
    expect(run.status).toBe("success");
    expect(gh.issue(issue.node_id)!.labels).toEqual(["bug"]);
  });
});

describe("B10: a repository taken out of the installation's selection", () => {
  it("its records are out of reach, not deleted", async () => {
    const { org } = world;
    const { c, issue } = await linkedIssue();
    org.repos = org.repos.filter((n) => n !== world.web);
    sync.addHints(ctx(), reload(c), { nodes: [issue.node_id], events: ["issues.edited"] });
    await sync.sync(ctx(), reload(c), github());
    expect(cached(c, issue.node_id)!.deleted).toBeFalsy();
    expect(calls(/POST \/graphql Nodes/).length).toBeGreaterThan(0);
  });

  it("a NOT_FOUND answer for its records is not a deletion either: the repository list is read again first (INTG-2)", async () => {
    const { gh, org } = world;
    gh.hideUnreachable = true;
    const { c, issue } = await linkedIssue();
    org.repos = org.repos.filter((n) => n !== world.web);
    sync.addHints(ctx(), reload(c), { nodes: [issue.node_id], events: ["issues.edited"] });
    const before = calls(/GET \/installation\/repositories/).length;
    await sync.sync(ctx(), reload(c), github());
    expect(cached(c, issue.node_id)!.deleted).toBeFalsy();
    expect(calls(/GET \/installation\/repositories/).length).toBeGreaterThan(before);
    // "Refresh from GitHub" (`fetch`) gives no record for it.
    expect(await github().fetch(await apiOf(reload(c)), "Issue", [issue.node_id])).toEqual([]);
  });

  it("a NOT_FOUND node of a repository that the installation still reaches is a deletion", async () => {
    const { gh } = world;
    gh.hideUnreachable = true;
    const { c, issue } = await linkedIssue();
    gh.issues.splice(gh.issues.indexOf(issue), 1);
    sync.addHints(ctx(), reload(c), { nodes: [issue.node_id], events: ["issues.deleted"] });
    await sync.sync(ctx(), reload(c), github());
    expect(cached(c, issue.node_id)!.deleted).toBeTruthy();
  });

  it("only NOT_FOUND is a deletion", () => {
    const nodes = markUnreachable([null, null, { id: "x" }], [
      { type: "FORBIDDEN", path: ["nodes", 0], message: "Resource not accessible by integration" },
      { type: "NOT_FOUND", path: ["nodes", 1], message: "Could not resolve" },
    ]);
    expect(nodes[0]).toBe(UNREACHABLE);
    expect(nodes[1]).toBeNull();
    expect(nodes[2]).toEqual({ id: "x" });
  });
});

describe("B11: the deletion of an old issue with a legacy node id", () => {
  it("marks the cached issue deleted through its number", async () => {
    const { gh, org } = world;
    const c = await ready();
    const B = board("Tasks");
    const col = recordColumn(B, c, "Issue", "Issue").id;
    const old = gh.addIssue(world.web, { title: "Old", legacy_node_id: "MDU6SXNzdWUxMjM0NTY3ODk=" });
    row(B, { [B.name_id]: "T", [col]: old.node_id }, { group_id: B.group_id });
    await sync.sync(ctx(), reload(c), github());
    expect(cached(c, old.node_id)!.deleted).toBeFalsy();
    const hook = await gh.webhook(old, "deleted", org.id, "whsec");
    gh.issues.splice(gh.issues.indexOf(old), 1);
    const hints = hintsOf(hook);
    expect(hints.nodes).toContain("MDU6SXNzdWUxMjM0NTY3ODk=");
    expect(hints.refs).toEqual([`${world.web}#${old.number}`]);
    expect(github().hintsWanted(ctx(), reload(c), hints)).toBe(true);
    sync.addHints(ctx(), reload(c), hints);
    await sync.sync(ctx(), reload(c), github());
    expect(cached(c, old.node_id)!.deleted).toBeTruthy();
  });
});

describe("B12: a repository with more than 100 milestones", () => {
  it("a milestone by its title on a later page, and the poll of a change there", async () => {
    const { gh } = world;
    const c = await ready();
    const all = Array.from({ length: 130 }, (_, n) => gh.addMilestone(world.web, { title: `Sprint ${n + 1}`, due_on: new Date(Date.UTC(2027, 0, 1 + n)).toISOString() }));
    const late = all[119];
    const B = board("Milestones");
    const col = recordColumn(B, c, "Milestone", "Milestone").id;
    row(B, { [B.name_id]: "M", [col]: late.node_id }, { group_id: B.group_id });
    const issues = board("Issues");
    const icol = recordColumn(issues, c, "Issue", "Issue").id;
    const issue = gh.addIssue(world.web, { title: "Task" });
    row(issues, { [issues.name_id]: "T", [icol]: issue.node_id }, { group_id: issues.group_id });
    await sync.sync(ctx(), reload(c), github());
    await github().update(await apiOf(c), "Issue", issue.node_id, { milestone: "Sprint 120" });
    expect(gh.issue(issue.node_id)!.milestone).toBe(late.number);
    Object.assign(late, { title: "Sprint 120 (moved)", updated_at: new Date(gh.clock += 1000).toISOString() });
    polledLongAgo(c);
    await sync.sync(ctx(), reload(c), github());
    expect(cached(c, late.node_id)!.display).toContain("Sprint 120 (moved)");
    expect(calls(/MilestonesByUpdate/).length).toBeGreaterThan(0);
  });
});

describe("B14: smaller findings", () => {
  it("an issue that gets the filter's label after it was made gets its item then", async () => {
    const { gh } = world;
    const c = await ready();
    const B = board("Bugs");
    const col = recordColumn(B, c, "Issue", "Issue").id;
    automation(B, "Add new", { type: "github.record_created", field_id: col, filters: { labels: ["bug"] } }, [{ type: "github.record_item", field_id: col }]);
    await sync.sync(ctx(), reload(c), github());
    const issue = gh.addIssue(world.web, { title: "Not yet a bug" });
    polledLongAgo(c);
    await sync.sync(ctx(), reload(c), github());
    expect(rowsOf(B.id)).toEqual([]);
    gh.edit(issue, { labels: ["bug"] });
    polledLongAgo(c);
    await sync.sync(ctx(), reload(c), github());
    expect(namesOf(B)).toEqual(["acme/web#1 Not yet a bug"]);
  });

  it("the release step reads the release through GraphQL again when the first read finds nothing", async () => {
    const { gh } = world;
    const c = await ready();
    const B = board("Releases");
    const col = recordColumn(B, c, "Release", "Release").id;
    const item = row(B, { [B.name_id]: "R" }, { group_id: B.group_id });
    const waits = [...RELEASE_READ_WAITS];
    RELEASE_READ_WAITS.splice(0, RELEASE_READ_WAITS.length, 0, 0, 0);
    let misses = 1;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      if (misses > 0 && req.url.endsWith("/graphql") && (await req.clone().text()).includes("Nodes")) {
        misses--;
        return new Response(JSON.stringify({ data: { nodes: [null] }, errors: [{ type: "NOT_FOUND", path: ["nodes", 0], message: "Could not resolve" }] }), { headers: { "content-type": "application/json" } });
      }
      return gh.fetch(req);
    });
    try {
      const run = await runSteps(B, item.id, [{ type: "github.create_release", connection_id: c.id, repo: world.web, tag: "v9.0.0", field_id: col }]);
      expect(run.status).toBe("success");
    } finally {
      RELEASE_READ_WAITS.splice(0, RELEASE_READ_WAITS.length, ...waits);
      vi.stubGlobal("fetch", gh.fetch);
    }
    const id = String(db.value(`SELECT json_extract(data, '$."${col}"') FROM "row" WHERE id = ?`, item.id));
    expect(cached(c, id)!.version).not.toBeNull();
  });

  it("the steps name what GitHub did not apply", () => {
    const after = { id: "x", display: "x", status: null, version: "v", deleted: false, fields: { assignees: "ana", assignees_list: undefined, type: null } };
    expect(notApplied({ assignees_add: ["ana", "ben"] }, after)).toMatchObject({ not_applied: { assignees: ["ben"] } });
    expect(notApplied({ type: "Bug" }, after)).toMatchObject({ not_applied: { type: "Bug" } });
    expect(notApplied({ assignees_add: ["ANA"] }, after)).toEqual({});
  });

  it("the count of an import stops at a few search requests on a large installation", async () => {
    const c = await ready();
    const many = Array.from({ length: COUNT_QUERIES * 10 + 1 }, (_, n) => ({ id: n + 1, node_id: `R_many${n}`, name: `acme/r${n}` }));
    db.run("UPDATE integration_connection SET settings = json_set(settings, '$.repos', json(?)) WHERE id = ?", JSON.stringify(many), c.id);
    const before = calls(/search/).length;
    expect(await github().countRecords(await apiOf(c), "Issue", {})).toBeNull();
    expect(calls(/search/).length).toBe(before);
  });

  it("'#123' is looked up in every repository, or the person types owner/repo#123", async () => {
    const c = await ready();
    const parse = (api: unknown, v: string) => (github() as unknown as { parseRef(api: unknown, v: string): { repos: string[] } }).parseRef(api, v);
    expect(parse(await apiOf(c), "#1").repos).toEqual([world.web, world.api]);
    const many = Array.from({ length: 11 }, (_, n) => ({ id: n + 1, node_id: `R_many${n}`, name: `acme/r${n}` }));
    db.run("UPDATE integration_connection SET settings = json_set(settings, '$.repos', json(?)) WHERE id = ?", JSON.stringify(many), c.id);
    const api = await apiOf(c);
    expect(() => parse(api, "#1")).toThrow(/owner\/repo#123/);
    expect(parse(api, "acme/r3#1").repos).toEqual(["acme/r3"]);
  });
});

describe("test gaps of the fake", () => {
  it("the fake refuses a duplicate_issue_id that is not a REST id, and a milestone by its title", async () => {
    const { gh } = world;
    const issue = gh.addIssue(world.web, { title: "A" });
    const other = gh.addIssue(world.web, { title: "B" });
    const c = await ready();
    const api = await apiOf(c);
    await expect(github().call(api, "PATCH", `/repos/${world.web}/issues/${issue.number}`, { json: { state: "closed", state_reason: "duplicate", duplicate_issue_id: other.number } }))
      .rejects.toThrow(/duplicate_issue_id/);
    await expect(github().call(api, "PATCH", `/repos/${world.web}/issues/${issue.number}`, { json: { milestone: "v1.0" } })).rejects.toThrow(/milestone/);
    await github().call(api, "PATCH", `/repos/${world.web}/issues/${issue.number}`, { json: { state: "closed", state_reason: "duplicate", duplicate_issue_id: other.id } });
  });

  it("a secondary rate limit ends the sync with a wait (the job comes back later) and keeps the hints for the next one", async () => {
    const { gh } = world;
    const { c, issue } = await linkedIssue();
    sync.addHints(ctx(), reload(c), { nodes: [issue.node_id], events: ["issues.edited"] });
    gh.secondaryLimit(/\/graphql/);
    await expect(sync.sync(ctx(), reload(c), github())).rejects.toThrow(/GitHub asked Plugboard to wait 60 seconds/);
    expect(cursorOf(c).hints?.nodes).toEqual([issue.node_id]);
  });

  it("the GraphQL documents name their operation and declare each variable they use", async () => {
    const { gh } = world;
    const { c } = await linkedIssue();
    await github().listChoices(await apiOf(c), "labels", { repositories: world.web });
    expect(gh.documents.length).toBeGreaterThan(0);
    for (const d of gh.documents) {
      expect(d.op).toMatch(/^[A-Z]\w+$/);
      const head = d.query.slice(0, d.query.indexOf("{")), body = d.query.slice(d.query.indexOf("{"));
      const declared = new Set([...head.matchAll(/\$(\w+)/g)].map((m) => m[1]));
      const used = new Set([...body.matchAll(/\$(\w+)/g)].map((m) => m[1]));
      for (const v of used) expect(declared.has(v), `${d.op} uses $${v}`).toBe(true);
      for (const v of Object.keys(d.variables)) expect(declared.has(v), `${d.op} sends ${v}`).toBe(true);
    }
  });
});
