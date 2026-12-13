/** GitHub stage 3 (github-integration-plan.md): workflow runs and releases end to end through webhook hints and the
 *  poll, the cost rule (a repository that nobody watches costs nothing), and the installation's permissions (no Actions:
 *  no runs and no error; an owner's approval reads them again; the connection page's notice). */
import { describe, expect, it } from "vitest";
import * as sync from "../src/integrations/sync";
import type { IntegrationConnection, Row } from "../src/models";
import { automation, board, ctx, db, recordColumn, row } from "./integrationBaselineWorld";
import { apiOf, cached, calls, github, hintsOf, ready, reload, useWorld, world } from "./githubStage3World";

useWorld();

const s3PolledLongAgo = (c: IntegrationConnection) => db.run(
  "UPDATE integration_connection SET cursor = json_set(cursor, '$.s3.polled_at', ?, '$.polled_at', ?) WHERE id = ?",
  new Date(Date.now() - 3 * 3600_000).toISOString(), new Date(Date.now() - 3 * 3600_000).toISOString(), c.id);
const rowsOf = (boardId: string) => db.all<Row>("row", `SELECT * FROM "row" WHERE board_id = ? AND deleted_at IS NULL ORDER BY number`, boardId);

/** A board of failed runs with its "add new" automation (as the import of failed runs makes it). */
function failedRunsBoard(c: IntegrationConnection, repos: string[] | null = null) {
  const B = board("Failed runs");
  const col = recordColumn(B, c, "WorkflowRun", "Run").id;
  automation(B, "Add new", { type: "github.record_created", field_id: col, statuses: ["Failed"], ...(repos ? { filters: { repositories: repos } } : {}) },
    [{ type: "github.record_item", field_id: col }]);
  return { B, col };
}

describe("workflow runs through webhook hints", () => {
  it("a workflow_run webhook of a new failed run adds its item through the add-new automation", async () => {
    const { gh, org, web } = world;
    const c = await ready();
    const { B, col } = failedRunsBoard(c);
    await sync.sync(ctx(), reload(c), github()); // the first round
    const run = gh.addRun(web, { status: "completed", conclusion: "failure", title: "Fix the build" });
    const hints = hintsOf(await gh.runHook(run, "completed", org.id, "whsec"));
    expect(hints.events).toEqual(["workflow_run.completed"]);
    expect(github().hintsWanted(ctx(), reload(c), hints)).toBe(true);
    sync.addHints(ctx(), reload(c), hints);
    const changed = await sync.sync(ctx(), reload(c), github());
    expect(changed.map((x) => [x.entity, x.rec.status, x.events[0]])).toContainEqual(["WorkflowRun", "Failed", "created"]);
    expect(cached(c, run.node_id)?.fields).toMatchObject({ repo: web, workflow: "CI", workflow_file: "ci.yml", branch: "main", number: 1,
      run_status: "completed", conclusion: "failure", attempt: 1 });
    expect(rowsOf(B.id).map((r) => r.data[col])).toEqual([run.node_id]);
    expect(reload(c).last_error).toBeNull();
  });

  it("an old run that GitHub changed again shows the time of its jobs, not the time to its last change", async () => {
    const { gh, org, web } = world;
    const c = await ready();
    failedRunsBoard(c);
    // Made in July, changed again in December: 151 days from its start to its last change, but 3 minutes of work.
    const run = gh.addRun(web, { status: "completed", conclusion: "failure", created_at: "2026-07-11T10:00:00Z", updated_at: "2026-12-09T20:51:12Z" });
    gh.jobs.set(run.id, [
      { run_attempt: run.run_attempt, created_at: "2026-07-11T10:00:00Z", started_at: "2026-07-11T10:00:05Z", completed_at: "2026-07-11T10:02:00Z" },
      { run_attempt: run.run_attempt, created_at: "2026-07-11T10:00:01Z", started_at: "2026-07-11T10:00:09Z", completed_at: "2026-07-11T10:03:00Z" },
    ]);
    const [rec] = await github().fetch(await apiOf(c), "WorkflowRun", [run.node_id]);
    expect(rec.fields.minutes).toBe(3);
    // Without jobs to read, the value is empty: 151 days are not a run time.
    gh.jobs.delete(run.id);
    const [bare] = await github().fetch(await apiOf(c), "WorkflowRun", [run.node_id]);
    expect(bare.fields.minutes).toBeNull();
    void org;
  });

  it("a run that is first seen in progress gets its item when it fails, and a run that succeeds gets none", async () => {
    const { gh, org, web } = world;
    const c = await ready();
    const { B, col } = failedRunsBoard(c);
    await sync.sync(ctx(), reload(c), github());
    const bad = gh.addRun(web, { status: "in_progress", conclusion: null });
    const good = gh.addRun(web, { status: "in_progress", conclusion: null });
    for (const r of [bad, good]) sync.addHints(ctx(), reload(c), hintsOf(await gh.runHook(r, "in_progress", org.id, "whsec")));
    await sync.sync(ctx(), reload(c), github());
    expect(rowsOf(B.id)).toEqual([]);
    gh.editRun(bad, { status: "completed", conclusion: "timed_out" });
    gh.editRun(good, { status: "completed", conclusion: "success" });
    for (const r of [bad, good]) sync.addHints(ctx(), reload(c), hintsOf(await gh.runHook(r, "completed", org.id, "whsec")));
    const changed = await sync.sync(ctx(), reload(c), github());
    expect(changed.find((x) => x.rec.external_id === bad.node_id)?.events).toContain("failed");
    expect(changed.find((x) => x.rec.external_id === good.node_id)?.events).toContain("succeeded");
    expect(rowsOf(B.id).map((r) => r.data[col])).toEqual([bad.node_id]);
  });

  it("a release webhook brings the release; a sub_issues webhook reads the sub-issue and its parent again", async () => {
    const { gh, org, api } = world;
    const c = await ready();
    const B = board("Releases");
    const relCol = recordColumn(B, c, "Release", "Release").id;
    const issueCol = recordColumn(B, c, "Issue", "Issue").id;
    const rel = gh.addRelease(api, { draft: true, tag: "v2.0.0", name: "Two" });
    const parent = gh.addIssue(api, { title: "Epic" });
    const child = gh.addIssue(api, { title: "Part" });
    row(B, { [B.name_id]: "R", [relCol]: rel.node_id, [issueCol]: parent.node_id }, { group_id: B.group_id });
    row(B, { [B.name_id]: "C", [issueCol]: child.node_id }, { group_id: B.group_id });
    await sync.sync(ctx(), reload(c), github());
    expect(cached(c, rel.node_id)?.status).toBe("Draft");
    gh.editRelease(rel, { draft: false, published_at: new Date().toISOString() });
    const relHints = hintsOf(await gh.releaseHook(rel, "published", org.id, "whsec"));
    sync.addHints(ctx(), reload(c), relHints);
    const changed = await sync.sync(ctx(), reload(c), github());
    // The sync read the release first as a linked record outside the feed, so the feed's first sight of it is "created".
    expect(changed.find((x) => x.rec.external_id === rel.node_id)?.events).toEqual(["created", "published"]);
    gh.setParent(child, parent);
    const subHints = hintsOf(await gh.subIssueHook(parent, child, "sub_issue_added", org.id, "whsec"));
    expect(subHints.nodes.slice(0, 2)).toEqual([child.node_id, parent.node_id]);
    sync.addHints(ctx(), reload(c), subHints);
    await sync.sync(ctx(), reload(c), github());
    expect(cached(c, child.node_id)?.fields).toMatchObject({ parent_id: parent.node_id });
    expect(cached(c, parent.node_id)?.fields).toMatchObject({ sub_issues_total: 1, sub_issues_done: 0 });
  });
});

describe("the poll of runs and releases", () => {
  it("polls only the watched repositories of each kind, with ETags: a quiet repository costs a 304 and no record read", async () => {
    const { gh, web, api } = world;
    const c = await ready();
    const linkedRun = gh.addRun(web, { status: "in_progress", conclusion: null });
    const B = board("Runs");
    const col = recordColumn(B, c, "WorkflowRun", "Run").id;
    row(B, { [B.name_id]: "R", [col]: linkedRun.node_id }, { group_id: B.group_id });
    const R = board("New releases");
    const relCol = recordColumn(R, c, "Release", "Release").id;
    automation(R, "Add new", { type: "github.record_created", field_id: relCol, filters: { repositories: [api] } }, [{ type: "github.record_item", field_id: relCol }]);
    await sync.sync(ctx(), reload(c), github()); // reads the linked run: its repository is known from now on
    expect(cached(c, linkedRun.node_id)?.status).toBe("In progress");
    s3PolledLongAgo(c);
    await sync.sync(ctx(), reload(c), github());
    // Runs: only acme/web (a row links a run there). Releases: only acme/api (the automation's filter).
    expect(calls(new RegExp(`^GET /repos/${web}/actions/runs\\?`))).toHaveLength(1);
    expect(calls(new RegExp(`^GET /repos/${api}/actions/runs`))).toEqual([]);
    expect(calls(new RegExp(`^GET /repos/${api}/releases`)).map((l) => l.status)).toEqual([200, 304]); // both syncs; the second one's ETag
    expect(calls(new RegExp(`^GET /repos/${web}/releases`))).toEqual([]);
    // A change found by the poll alone (no webhook).
    gh.editRun(linkedRun, { status: "completed", conclusion: "failure" });
    const rel = gh.addRelease(api, { tag: "v9.0.0" });
    s3PolledLongAgo(c);
    const changed = await sync.sync(ctx(), reload(c), github());
    expect(changed.find((x) => x.rec.external_id === linkedRun.node_id)?.events).toContain("failed");
    expect(rowsOf(R.id).map((r) => r.data[relCol])).toEqual([rel.node_id]);
    // Nothing changed: 304s, no record read.
    s3PolledLongAgo(c);
    const before = gh.log.length;
    expect(await sync.sync(ctx(), reload(c), github())).toEqual([]);
    const after = gh.log.slice(before);
    expect(after.filter((l) => /\/(actions\/runs|releases)\?/.test(l.path)).map((l) => l.status)).toEqual([304, 304]);
    expect(after.filter((l) => l.op === "Nodes")).toEqual([]);
  });

  it("a long run's end is read when more runs started since than the poll's pages hold (GAPE-15)", async () => {
    const { gh, web } = world;
    const c = await ready();
    const B = board("Runs");
    const col = recordColumn(B, c, "WorkflowRun", "Run").id;
    const long = gh.addRun(web, { status: "in_progress", conclusion: null, title: "Deploy" });
    row(B, { [B.name_id]: "Deploy", [col]: long.node_id }, { group_id: B.group_id });
    await sync.sync(ctx(), reload(c), github());
    expect(cached(c, long.node_id)?.status).toBe("In progress");
    for (let n = 0; n < 520; n++) gh.addRun(web, { status: "completed", conclusion: "success" });
    gh.editRun(long, { status: "completed", conclusion: "failure" });
    s3PolledLongAgo(c);
    const before = gh.log.length;
    const changed = await sync.sync(ctx(), reload(c), github());
    expect(changed.find((x) => x.rec.external_id === long.node_id)?.events).toContain("failed");
    expect(gh.log.slice(before).filter((l) => l.path.startsWith(`/repos/${web}/actions/runs?`)).length).toBe(5);
    expect(reload(c).cursor.s3.runs[web].more).toBe(true);
  });

  it("the run window moves on to the oldest run that is not done", async () => {
    const { gh, web } = world;
    const c = await ready();
    failedRunsBoard(c);
    await sync.sync(ctx(), reload(c), github());
    gh.addRun(web, { status: "queued", conclusion: null, created_at: "2026-12-01T10:00:00Z" });
    gh.addRun(web, { status: "completed", conclusion: "success", created_at: "2026-12-09T10:00:00Z" });
    s3PolledLongAgo(c);
    db.run("UPDATE integration_connection SET cursor = json_set(cursor, '$.s3.runs', json(?)) WHERE id = ?", JSON.stringify({ [web]: { day: "2026-11-30" } }), c.id);
    await sync.sync(ctx(), reload(c), github());
    expect(reload(c).cursor.s3.runs[web].day).toBe("2026-12-01");
  });
});

describe("the cost rule: a repository that nobody watches costs nothing", () => {
  it("without a column of runs, a workflow_run hint is not wanted and the sync makes no request about runs", async () => {
    const { gh, org, web } = world;
    const c = await ready();
    const run = gh.addRun(web, { status: "completed", conclusion: "failure" });
    const hints = hintsOf(await gh.runHook(run, "completed", org.id, "whsec"));
    expect(github().hintsWanted(ctx(), reload(c), hints)).toBe(false);
    s3PolledLongAgo(c);
    const before = gh.log.length;
    await sync.sync(ctx(), reload(c), github());
    expect(gh.log.slice(before).filter((l) => /actions|releases/.test(l.path))).toEqual([]);
  });

  it("with a column that links runs of one repository, hints of the other repository are not wanted", async () => {
    const { gh, org, web, api } = world;
    const c = await ready();
    const mine = gh.addRun(web, { status: "completed", conclusion: "failure" });
    const B = board("Runs");
    const col = recordColumn(B, c, "WorkflowRun", "Run").id;
    row(B, { [B.name_id]: "R", [col]: mine.node_id }, { group_id: B.group_id });
    await sync.sync(ctx(), reload(c), github());
    const other = gh.addRun(api, { status: "completed", conclusion: "failure" });
    const fresh = gh.addRun(web, { status: "completed", conclusion: "failure" });
    expect(github().hintsWanted(ctx(), reload(c), hintsOf(await gh.runHook(other, "completed", org.id, "whsec")))).toBe(false);
    expect(github().hintsWanted(ctx(), reload(c), hintsOf(await gh.runHook(fresh, "completed", org.id, "whsec")))).toBe(true);
    // An add-new automation for every repository wants them all; one for acme/api only wants acme/api's.
    const { B: F } = failedRunsBoard(c, [api]);
    expect(github().hintsWanted(ctx(), reload(c), hintsOf(await gh.runHook(other, "completed", org.id, "whsec")))).toBe(true);
    void F;
    // Other record events follow their own rule (hintFilter.ts): an issue that nothing watches is not wanted; the
    // installation's events always are.
    expect(github().hintsWanted(ctx(), reload(c), { nodes: [], events: ["issues.edited"], refs: [] })).toBe(false);
    expect(github().hintsWanted(ctx(), reload(c), { nodes: [], events: ["installation_repositories.added"], refs: [] })).toBe(true);
  });
});

describe("the installation's permissions", () => {
  useWorld({ stage3: false });

  it("without Actions and Contents: no runs or releases are read, no error, and the connection page asks for the approval", async () => {
    const { gh, web } = world;
    const c = await ready();
    expect(c.settings.writable).toEqual(["Issue", "Milestone", "PullRequest"]);
    const run = gh.addRun(web, { status: "completed", conclusion: "failure" });
    failedRunsBoard(c);
    const B = board("Linked");
    const col = recordColumn(B, c, "WorkflowRun", "Run").id;
    row(B, { [B.name_id]: "R", [col]: run.node_id }, { group_id: B.group_id });
    sync.addHints(ctx(), reload(c), { nodes: [run.node_id], events: ["workflow_run.completed"], refs: [] });
    await sync.sync(ctx(), reload(c), github());
    expect(reload(c).last_error).toBeNull();
    expect(calls(/actions|releases/)).toEqual([]);
    expect(cached(c, run.node_id)?.deleted ?? 1).toBeTruthy(); // never read: kept as missing, not an error
    const details = github().connectionDetails(ctx(), reload(c))!;
    expect(details.facts.at(-1)).toMatchObject({ label: "Not available until approved" });
    expect(details.facts.at(-1)!.value).toMatch(/Workflow runs.*Actions: read and write.*Releases \(Contents: read and write\)/);
    expect(details.link).toEqual({ label: "Approve the new permissions in GitHub", url: `${gh.webBase}/organizations/acme/settings/installations/${world.org.id}` });
  });

  it("installation.new_permissions_accepted reads the permissions again: the kinds and the writes follow them", async () => {
    const { gh, org } = world;
    const c = await ready();
    gh.grant(org.id);
    sync.addHints(ctx(), reload(c), { nodes: [], events: ["installation.new_permissions_accepted"], refs: [] });
    await sync.sync(ctx(), reload(c), github());
    const now = reload(c);
    expect(now.settings.permissions).toMatchObject({ actions: "write", contents: "write" });
    expect(now.settings.writable).toEqual(["Issue", "Milestone", "PullRequest", "Release", "WorkflowRun", "workflows"]);
    const details = github().connectionDetails(ctx(), now)!;
    expect(details.facts.map((f) => f.label)).not.toContain("Not available until approved");
    expect(details.link?.label).toBe("Change repositories in GitHub");
  });

  it("with Actions read only, runs are read and the notice still asks for write", async () => {
    const { gh, org, web } = world;
    gh.grant(org.id, { actions: "read", contents: "write" });
    const c = await ready();
    const run = gh.addRun(web);
    expect((await github().fetch(await apiOf(c), "WorkflowRun", [run.node_id]))[0].status).toBe("Succeeded");
    expect(github().connectionDetails(ctx(), c)!.facts.at(-1)!.value).toMatch(/^Workflow runs, and the step that starts a workflow \(Actions/);
  });
});
