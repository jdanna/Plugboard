/** The pure GitHub modules (app/src/integrations/github/): the entity specs and imports, the normalizers of GraphQL and
 *  REST answers (fixtures in test/fixtures/github/, in GitHub's documented shapes), statuses, transitions, the search
 *  and list helpers, the GraphQL read check and the Markdown escape. Keys, hints and the JWT have their own files. */
import { describe, expect, it } from "vitest";
import { FIELD_TYPES, IMPORT_FILTERS, type RecordData } from "../src/integrations/base";
import { ENTITIES, IMPORT_PROVIDER_FILTERS, IMPORTS, STAGE3_IMPORTS } from "../src/integrations/github/entities";
import { NODES_QUERY, cutBody, issueFromRest, issueStates, milestoneFromRest, milestoneStates, nodesQuery, normalizeNode, pullFromRest,
  pullStates, recordsOfNodes, releaseFromRest, repoOfUrl, repoVars, repositoryFromRest, searchQueries, webhookRecord,
  workflowRunFromNode, workflowRunFromRest } from "../src/integrations/github/graphql";
import { isGithubWrite, isGraphqlRead } from "../src/integrations/github/isWrite";
import { escapeValue } from "../src/integrations/github/markdown";
import { githubStatus, githubTransitions, joinList, splitList } from "../src/integrations/github/status";
import nodesFixture from "./fixtures/github/graphql-nodes.json";
import rest from "./fixtures/github/rest.json";

const NOW = new Date("2026-12-10T12:00:00Z");
const OPTS = { now: NOW, prefixes: ["WEB", "OPS"], origins: ["https://acme.plugboard.cc/"] };
const nodes = nodesFixture.response.data.nodes as unknown[];
const norm = (i: number) => normalizeNode(nodes[i], OPTS)!;

describe("entity specs and imports", () => {
  it("use only the framework's field kinds", () => {
    for (const e of Object.values(ENTITIES)) for (const f of e.fields) expect(FIELD_TYPES, `${e.key}.${f.key}`).toContain(f.kind);
  });

  it("have unique field keys, and status fields of kind status", () => {
    for (const e of Object.values(ENTITIES)) {
      const keys = e.fields.map((f) => f.key);
      expect(new Set(keys).size, e.key).toBe(keys.length);
      if (Object.keys(e.statuses).length) expect(e.field("status")?.kind).toBe("status");
    }
  });

  it("give each status a palette color", () => {
    const palette = ["teal", "blue", "violet", "pink", "red", "orange", "amber", "lime", "green", "cyan", "slate"];
    for (const e of Object.values(ENTITIES)) for (const c of Object.values(e.statuses)) expect(palette).toContain(c);
  });

  it("list statuses in their display order", () => {
    expect(Object.keys(ENTITIES.Issue.statuses)).toEqual(["Open", "Done", "Not planned", "Duplicate"]);
    expect(Object.keys(ENTITIES.PullRequest.statuses)).toEqual(["Draft", "Open", "Changes requested", "Approved", "Merged", "Closed"]);
    expect(Object.keys(ENTITIES.Milestone.statuses)).toEqual(["Open", "Overdue", "Closed"]);
    expect(Object.keys(ENTITIES.WorkflowRun.statuses)).toEqual(["Queued", "In progress", "Succeeded", "Failed", "Cancelled", "Skipped"]);
    expect(Object.keys(ENTITIES.Release.statuses)).toEqual(["Draft", "Pre-release", "Published"]);
  });

  it("mark creatable and updatable kinds as the plan says", () => {
    const flags = Object.fromEntries(Object.values(ENTITIES).map((e) => [e.key, [e.creatable, e.updatable]]));
    expect(flags).toEqual({ Repository: [false, false], Issue: [true, true], PullRequest: [false, true], Milestone: [true, true],
      WorkflowRun: [false, false], Release: [true, false] });
    expect(ENTITIES.Issue.field("labels_add")?.readable).toBe(false);
    expect(ENTITIES.PullRequest.field("reviewers_add")?.readable).toBe(false);
    expect(ENTITIES.Release.field("target")?.readable).toBe(false);
    for (const k of ["review", "reviewers", "checks", "closes", "item_keys", "closes_keys", "head_sha"]) expect(ENTITIES.PullRequest.readField(k), k).not.toBeNull();
    for (const k of ["parent_id", "sub_issues_done", "sub_issues_total", "type"]) expect(ENTITIES.Issue.readField(k), k).not.toBeNull();
  });

  it("pass the registry's import checks (fields, filters, statuses, subitems, related)", () => {
    for (const spec of [...IMPORTS, ...STAGE3_IMPORTS]) {
      const e = ENTITIES[spec.entity];
      const readable = new Set(e.fields.filter((f) => f.readable).map((f) => f.key));
      for (const k of [...spec.fields, ...spec.groupBy]) expect(readable.has(k), `${spec.key}: ${k}`).toBe(true);
      for (const f of spec.filters) expect(IMPORT_FILTERS).toContain(f);
      for (const s of spec.defaultStatuses) expect(e.statuses).toHaveProperty([s]);
      for (const c of spec.children) {
        // Subitems of the same kind only with `sameKind` (plan F5: the sub-issues of an issue import).
        if (c.entity === spec.entity) expect(c.sameKind, `${spec.key}/${c.key}`).toBe(true);
        for (const k of c.fields) expect(ENTITIES[c.entity].field(k), `${spec.key}/${c.key}: ${k}`).not.toBeNull();
      }
      for (const r of spec.related) expect(ENTITIES[r.entity]).toBeDefined();
    }
    expect(IMPORT_PROVIDER_FILTERS.issues.map((f) => f.key)).toEqual(["repositories", "labels"]);
    expect(IMPORT_PROVIDER_FILTERS.pull_requests.map((f) => f.key)).toEqual(["repositories"]);
    expect(IMPORTS.find((i) => i.key === "issues")!.defaultStatuses).toEqual(["Open"]);
    expect(IMPORTS.find((i) => i.key === "pull_requests")!.defaultStatuses).toEqual(["Draft", "Open", "Changes requested", "Approved"]);
  });
});

describe("GraphQL normalization", () => {
  it("reads a repository", () => {
    const { entity, record } = norm(0);
    expect(entity).toBe("Repository");
    expect(record).toMatchObject({ id: "R_kgDOMG9xTg", display: "acme-co/widgets", status: null, version: "2026-12-09T17:03:12Z", deleted: false });
    expect(record.fields).toMatchObject({ full_name: "acme-co/widgets", description: "The widget service", url: "https://github.com/acme-co/widgets",
      private: true, archived: false, default_branch: "main", language: "TypeScript", topics: "widgets, api", open_issues: 14,
      open_pull_requests: 3, stars: 42, pushed: "2026-12-09", database_id: "812345678", owner: "acme-co", name: "widgets" });
  });

  it("reads an issue", () => {
    const { entity, record } = norm(1);
    expect(entity).toBe("Issue");
    expect(record.display).toBe("acme-co/widgets#123 Login fails on Safari");
    expect(record.status).toBe("Done");
    expect(record.fields).toMatchObject({ repo: "acme-co/widgets", repo_id: "R_kgDOMG9xTg", number: 123, state: "closed", state_reason: "completed",
      status: "Done", author: "sam", assignees: "alex, priya", labels: "bug, help wanted", milestone: "v1.2", milestone_id: "MI_kwDOMG9xTs4Asu5Q",
      type: "Bug", parent_id: "I_kwDOMG9xTs6hAaAa", sub_issues_done: 1, sub_issues_total: 3, comments: 5, created: "2026-12-01",
      updated: "2026-12-08", closed: "2026-12-08", url: "https://github.com/acme-co/widgets/issues/123", database_id: "3712345678" });
  });

  it("reads a pull request, with review, checks, closing issues and item keys", () => {
    const { entity, record } = norm(2);
    expect(entity).toBe("PullRequest");
    expect(record.display).toBe("acme-co/widgets#130 WEB-120: fix the login");
    expect(record.status).toBe("Changes requested");
    expect(record.fields).toMatchObject({ state: "open", draft: false, head: "web-120-fix-login", base: "main",
      head_sha: "6dcb09b5b57875f334f61aebed695e2e4193db5e", review: "Changes requested", reviewers: "priya, acme-co/web", checks: "Failing",
      closes: "#123, acme-co/docs#9", closes_ids: "I_kwDOMG9xTs6hAbCd, I_kwDOMG9xTs6hOther", item_keys: "WEB-120, WEB-121, WEB-7",
      closes_keys: "WEB-121", item_rows: "0b6c2a52-4f3e-4f0a-9b51-2f6d6d2e7a10", closes_rows: null, additions: 120, deletions: 30,
      changed_files: 4, commits: 3, merged: null, merged_by: null, open_hours: null, milestone_id: "MI_kwDOMG9xTs4Asu5Q" });
  });

  it("leaves item keys null without prefixes or origins", () => {
    const record = normalizeNode(nodes[2], { now: NOW })!.record;
    expect(record.fields).toMatchObject({ item_keys: null, closes_keys: null, item_rows: null, closes_rows: null });
  });

  it("maps null review and checks to None, and fields not asked for to null", () => {
    const pr = { ...(nodes[2] as object), reviewDecision: null, statusCheckRollup: null } as Record<string, unknown>;
    expect(normalizeNode(pr, OPTS)!.record.fields).toMatchObject({ review: "None", checks: "None" });
    delete pr.reviewDecision;
    delete pr.statusCheckRollup;
    expect(normalizeNode(pr, OPTS)!.record.fields).toMatchObject({ review: null, checks: null });
    for (const [state, label] of [["SUCCESS", "Passing"], ["ERROR", "Failing"], ["FAILURE", "Failing"], ["PENDING", "Pending"], ["EXPECTED", "Pending"]]) {
      expect(normalizeNode({ ...pr, statusCheckRollup: { state } }, OPTS)!.record.fields.checks).toBe(label);
    }
  });

  it("counts hours open of a merged pull request only", () => {
    const pr = { ...(nodes[2] as object), pullState: "MERGED", merged: true, mergedAt: "2026-12-06T10:30:00Z", closedAt: "2026-12-06T10:30:00Z",
      mergedBy: { login: "priya" } };
    const r = normalizeNode(pr, OPTS)!.record;
    expect(r.status).toBe("Merged");
    expect(r.fields).toMatchObject({ open_hours: 26.5, merged: "2026-12-06", merged_by: "priya" });
  });

  it("reads a milestone, counting issues and pull requests, and marks it Overdue by date", () => {
    const { entity, record } = norm(3);
    expect(entity).toBe("Milestone");
    expect(record).toMatchObject({ display: "acme-co/widgets: v1.2", status: "Overdue" });
    expect(record.fields).toMatchObject({ title: "v1.2", description: "The December release", due: "2026-12-08", state: "open", number: 4,
      open_issues: 4, closed_issues: 8, progress: 66, url: "https://github.com/acme-co/widgets/milestone/4" });
    expect(normalizeNode(nodes[3], { now: new Date("2026-12-08T23:00:00Z") })!.record.status).toBe("Open");
  });

  it("reads a workflow run", () => {
    const { entity, record } = norm(4);
    expect(entity).toBe("WorkflowRun");
    expect(record).toMatchObject({ display: "acme-co/widgets CI #512", status: "Failed" });
    expect(record.fields).toMatchObject({ repo: "acme-co/widgets", workflow: "CI", title: "Fix the login", number: 512, branch: "main",
      event: "push", actor: "alex", commit: "6dcb09b5b57875f334f61aebed695e2e4193db5e", started: "2026-12-09", minutes: 7.5, attempt: 1,
      database_id: "12345678901" });
  });

  it("reads a release", () => {
    const { entity, record } = norm(5);
    expect(entity).toBe("Release");
    expect(record).toMatchObject({ display: "acme-co/widgets Widgets 1.2", status: "Pre-release" });
    expect(record.fields).toMatchObject({ name: "Widgets 1.2", tag: "v1.2.0", notes: "## Changes\n- Login works on Safari", published: "2026-12-09", author: "priya" });
  });

  it("gives null for a null node, an unknown kind, or a node without an id", () => {
    expect(normalizeNode(null)).toBeNull();
    expect(normalizeNode({ __typename: "Discussion", id: "D_1" })).toBeNull();
    expect(normalizeNode({ __typename: "Issue" })).toBeNull();
  });

  it("zips a nodes answer with the ids asked for: null and other kinds are gone", () => {
    const issues = recordsOfNodes("Issue", nodesFixture.ids, nodes);
    expect(issues.map((r) => [r.id, r.deleted])).toEqual([["R_kgDOMG9xTg", true], ["I_kwDOMG9xTs6hAbCd", false], ["PR_kwDOMG9xTs6Dv1Xy", true],
      ["MI_kwDOMG9xTs4Asu5Q", true], ["WFR_kwLOMG9xTs8AAAAC3_Xu1Q", true], ["RE_kwDOMG9xTs4LLv2x", true], ["I_kwDOMG9xTs6hGone", true]]);
    // A legacy id asked for: the record has the id that GraphQL gives.
    const [r] = recordsOfNodes("Issue", ["MDU6SXNzdWUzNzEyMzQ1Njc4"], [nodes[1]]);
    expect(r.id).toBe("I_kwDOMG9xTs6hAbCd");
  });

  it("cuts a body to 2,000 characters, never in a surrogate pair", () => {
    expect(cutBody("x".repeat(2_500))!.length).toBe(2_000);
    expect(cutBody("x".repeat(1_999) + "😀")).toBe("x".repeat(1_999));
    expect(cutBody("")).toBeNull();
    expect(normalizeNode({ ...(nodes[1] as object), body: "y".repeat(5_000) })!.record.fields.body.length).toBe(2_000);
  });

  it("asks for checks and stage 3 kinds only when told", () => {
    expect(NODES_QUERY).toContain("statusCheckRollup");
    expect(NODES_QUERY).toContain("... on WorkflowRun");
    const small = nodesQuery({ checks: false, stage3: false });
    expect(small).not.toContain("statusCheckRollup");
    expect(small).not.toContain("WorkflowRun");
    expect(small).not.toContain("fragment ReleaseFields");
  });
});

describe("REST normalization", () => {
  it("reads an issue of the issues list", () => {
    const x = issueFromRest(rest.issues[0], { now: NOW });
    expect(x).toMatchObject({ entity: "Issue", node: "MDU6SXNzdWUzNzEyMzQ1Njc4", partial: false, updatedAt: "2026-12-08T11:00:00Z" });
    expect(x.record.status).toBe("Not planned");
    expect(x.record.fields).toMatchObject({ repo: "acme-co/widgets", number: 123, state: "closed", state_reason: "not_planned",
      labels: "bug, wontfix", assignees: "alex", milestone: "v1.2", milestone_id: "MI_kwDOMG9xTs4Asu5Q", type: "Bug", parent_id: null,
      sub_issues_done: 2, sub_issues_total: 2, comments: 5, database_id: "3712345678" });
  });

  it("marks a pull request of the issues list as a partial PullRequest", () => {
    const x = issueFromRest(rest.issues[1], { now: NOW, repo: { full_name: "acme-co/widgets", node_id: "R_kgDOMG9xTg" } });
    expect(x).toMatchObject({ entity: "PullRequest", node: "PR_kwDOMG9xTs6Dv1Xy", partial: true });
    expect(x.record.status).toBe("Merged");
    expect(x.record.fields).toMatchObject({ state: "merged", merged: "2026-12-09", repo_id: "R_kgDOMG9xTg", body: null });
  });

  it("reads a pull request (REST or webhook)", () => {
    const r = pullFromRest(rest.pull, OPTS);
    expect(r).toMatchObject({ id: "PR_kwDOMG9xTs6Dv1Xy", status: "Merged" });
    expect(r.fields).toMatchObject({ repo: "acme-co/widgets", repo_id: "R_kgDOMG9xTg", reviewers: "priya, acme-co/web", head: "web-120-fix-login",
      merged_by: "priya", open_hours: 104.5, item_keys: "WEB-120", closes_keys: "WEB-120", commits: 3, labels: "bug", milestone: "v1.2" });
  });

  it("reads a milestone", () => {
    const r = milestoneFromRest(rest.milestone, { now: NOW });
    expect(r).toMatchObject({ display: "acme-co/widgets: v1.2", status: "Closed" });
    expect(r.fields).toMatchObject({ repo: "acme-co/widgets", due: "2026-12-15", open_issues: 0, closed_issues: 12, progress: 100, state: "closed" });
  });

  it("reads a repository without the counts it cannot split", () => {
    const r = repositoryFromRest(rest.repositories.repositories[0], { now: NOW });
    expect(r).toMatchObject({ id: "R_kgDOMG9xTg", display: "acme-co/widgets" });
    expect(r.fields).toMatchObject({ archived: true, private: true, description: null, topics: "widgets, api", open_issues: null,
      open_pull_requests: null, stars: 42, database_id: "812345678" });
  });

  it("gives no minutes for a time that is not a run time", () => {
    // GitHub changed an old run again months later: 151 days are not a run time.
    const old = workflowRunFromRest({ ...rest.workflow_run, status: "completed", conclusion: "success", run_started_at: "2026-07-11T10:00:00Z",
      updated_at: "2026-12-09T20:51:12Z" }, { now: NOW });
    expect(old.fields.minutes).toBeNull();
    const node = { __typename: "WorkflowRun", id: "WFR_1", runNumber: 7, runAttempt: 1, url: "https://github.com/acme-co/widgets/actions/runs/1",
      createdAt: "2026-12-09T16:00:00Z", updatedAt: "2026-12-09T16:03:00Z", checkSuite: { status: "COMPLETED", conclusion: "SUCCESS" } };
    expect(workflowRunFromNode(node, { now: NOW }).fields.minutes).toBe(3);
    expect(workflowRunFromNode({ ...node, createdAt: "2026-07-11T10:00:00Z" }, { now: NOW }).fields.minutes).toBeNull();
    // GraphQL has only the first attempt's start, so a re-run has no minutes from it.
    expect(workflowRunFromNode({ ...node, runAttempt: 2 }, { now: NOW }).fields.minutes).toBeNull();
  });

  it("reads a running workflow run without a clock value", () => {
    const r = workflowRunFromRest(rest.workflow_run, { now: NOW });
    expect(r.status).toBe("In progress");
    expect(r.fields).toMatchObject({ actor: "sam", attempt: 2, minutes: null, started: "2026-12-09", repo_id: "R_kgDOMG9xTg", database_id: "12345678901" });
    const done = workflowRunFromRest({ ...rest.workflow_run, status: "completed", conclusion: "success", updated_at: "2026-12-09T16:04:00Z" }, { now: NOW });
    expect(done).toMatchObject({ status: "Succeeded", fields: { minutes: 3 } });
  });

  it("reads a draft release", () => {
    const r = releaseFromRest(rest.release, { now: NOW });
    expect(r).toMatchObject({ display: "acme-co/widgets v1.3.0", status: "Draft" });
    expect(r.fields).toMatchObject({ repo: "acme-co/widgets", tag: "v1.3.0", notes: "Draft notes", published: null });
  });

  it("reads the record of a webhook body", () => {
    const repo = { full_name: "acme-co/widgets", node_id: "R_kgDOMG9xTg" };
    expect(webhookRecord("issues", { action: "closed", issue: rest.issues[0], repository: repo }, { now: NOW })).toMatchObject({
      entity: "Issue", partial: false, record: { status: "Not planned", fields: { repo_id: "R_kgDOMG9xTg" } } });
    expect(webhookRecord("pull_request", { pull_request: rest.pull, repository: repo })).toMatchObject({ entity: "PullRequest", partial: true });
    expect(webhookRecord("milestone", { milestone: rest.milestone, repository: repo })!.record.fields.repo_id).toBe("R_kgDOMG9xTg");
    expect(webhookRecord("release", { release: rest.release, repository: repo })!.entity).toBe("Release");
    expect(webhookRecord("workflow_run", { workflow_run: rest.workflow_run })!.entity).toBe("WorkflowRun");
    expect(webhookRecord("status", { sha: "x" })).toBeNull();
    expect(webhookRecord("issues", null)).toBeNull();
  });

  it("reads the repository of an address", () => {
    expect(repoOfUrl("https://api.github.com/repos/acme-co/widgets/issues/1")).toBe("acme-co/widgets");
    expect(repoOfUrl("https://github.com/acme-co/widgets")).toBe("acme-co/widgets");
    expect(repoOfUrl("https://example.com/acme-co/widgets")).toBeNull();
    expect(repoVars("acme-co/widgets")).toEqual({ owner: "acme-co", name: "widgets" });
    expect(repoVars("widgets")).toBeNull();
  });
});

describe("statuses", () => {
  const today = "2026-12-10";
  it("of an issue", () => {
    expect(githubStatus("Issue", { state: "open" }, today)).toBe("Open");
    expect(githubStatus("Issue", { state: "open", state_reason: "reopened" }, today)).toBe("Open");
    expect(githubStatus("Issue", { state: "closed", state_reason: "completed" }, today)).toBe("Done");
    expect(githubStatus("Issue", { state: "closed", state_reason: null }, today)).toBe("Done");
    expect(githubStatus("Issue", { state: "closed", state_reason: "not_planned" }, today)).toBe("Not planned");
    expect(githubStatus("Issue", { state: "closed", state_reason: "duplicate" }, today)).toBe("Duplicate");
    expect(githubStatus("Issue", {}, today)).toBeNull();
  });

  it("of a pull request, in the order Merged, Closed, Draft, Changes requested, Approved, Open", () => {
    const s = (fields: Record<string, unknown>) => githubStatus("PullRequest", fields, today);
    expect(s({ state: "merged", draft: true, review: "Changes requested" })).toBe("Merged");
    expect(s({ state: "closed", draft: true, review: "Approved" })).toBe("Closed");
    expect(s({ state: "open", draft: true, review: "Changes requested" })).toBe("Draft");
    expect(s({ state: "open", draft: false, review: "Changes requested" })).toBe("Changes requested");
    expect(s({ state: "open", draft: false, review: "Approved" })).toBe("Approved");
    expect(s({ state: "open", draft: false, review: "Review required" })).toBe("Open");
    expect(s({ state: "open", draft: false, review: "None" })).toBe("Open");
    expect(s({ state: "open", draft: false, review: null })).toBe("Open");
  });

  it("of a milestone, Overdue only before today and while open", () => {
    expect(githubStatus("Milestone", { state: "open", due: "2026-12-09" }, today)).toBe("Overdue");
    expect(githubStatus("Milestone", { state: "open", due: "2026-12-10" }, today)).toBe("Open");
    expect(githubStatus("Milestone", { state: "open", due: null }, today)).toBe("Open");
    expect(githubStatus("Milestone", { state: "closed", due: "2026-01-01" }, today)).toBe("Closed");
  });

  it("of a workflow run", () => {
    const s = (run_status: string, conclusion: string | null = null) => githubStatus("WorkflowRun", { run_status, conclusion }, today);
    expect([s("queued"), s("requested"), s("waiting"), s("pending")]).toEqual(["Queued", "Queued", "Queued", "Queued"]);
    expect(s("in_progress")).toBe("In progress");
    expect(s("completed", "success")).toBe("Succeeded");
    expect([s("completed", "failure"), s("completed", "timed_out"), s("completed", "startup_failure"), s("completed", "action_required")])
      .toEqual(["Failed", "Failed", "Failed", "Failed"]);
    expect(s("completed", "cancelled")).toBe("Cancelled");
    expect([s("completed", "skipped"), s("completed", "neutral"), s("completed", "stale")]).toEqual(["Skipped", "Skipped", "Skipped"]);
    expect(githubStatus("WorkflowRun", {}, today)).toBeNull();
  });

  it("of a release", () => {
    expect(githubStatus("Release", { draft: true, prerelease: true }, today)).toBe("Draft");
    expect(githubStatus("Release", { draft: false, prerelease: true }, today)).toBe("Pre-release");
    expect(githubStatus("Release", { draft: false, prerelease: false }, today)).toBe("Published");
    expect(githubStatus("Repository", {}, today)).toBeNull();
  });
});

describe("transitions", () => {
  const snap = (status: string | null, fields: Record<string, unknown>) => ({ status, fields });
  const issue = (over: Record<string, unknown> = {}) => ({ state: "open", assignees: "alex", labels: "bug", milestone_id: "M1", ...over });
  const pr = (over: Record<string, unknown> = {}) => ({ state: "open", draft: false, reviewers: null, checks: "Pending", assignees: null, labels: null,
    milestone_id: null, ...over });

  it("give the status events, also for a new record", () => {
    expect(githubTransitions("Issue", null, snap("Done", issue({ state: "closed" })))).toEqual(["closed"]);
    expect(githubTransitions("Issue", snap("Open", issue()), snap("Not planned", issue({ state: "closed" })))).toEqual(["not_planned"]);
    expect(githubTransitions("Issue", snap("Open", issue()), snap("Duplicate", issue({ state: "closed" })))).toEqual(["duplicate"]);
    expect(githubTransitions("Milestone", snap("Open", {}), snap("Overdue", {}))).toEqual(["overdue"]);
    expect(githubTransitions("Milestone", snap("Overdue", {}), snap("Closed", {}))).toEqual(["closed"]);
    expect(githubTransitions("WorkflowRun", snap("In progress", {}), snap("Failed", {}))).toEqual(["failed"]);
    expect(githubTransitions("WorkflowRun", null, snap("Succeeded", {}))).toEqual(["succeeded"]);
    expect(githubTransitions("Release", snap("Draft", {}), snap("Published", {}))).toEqual(["published"]);
    expect(githubTransitions("Release", snap("Draft", {}), snap("Pre-release", {}))).toEqual(["prereleased"]);
    expect(githubTransitions("Issue", snap("Done", issue()), snap("Done", issue()))).toEqual([]);
    expect(githubTransitions("Nothing", null, snap("Done", {}))).toEqual([]);
  });

  it("give no field events for a new record", () => {
    expect(githubTransitions("Issue", null, snap("Open", issue()))).toEqual([]);
    expect(githubTransitions("PullRequest", null, snap("Open", pr({ checks: "Failing", reviewers: "priya" })))).toEqual([]);
  });

  it("of an issue: reopened, assigned, labeled, milestoned", () => {
    expect(githubTransitions("Issue", snap("Done", issue({ state: "closed" })), snap("Open", issue()))).toEqual(["reopened"]);
    expect(githubTransitions("Issue", snap("Open", issue()), snap("Open", issue({ assignees: "alex, priya" })))).toEqual(["assigned"]);
    expect(githubTransitions("Issue", snap("Open", issue()), snap("Open", issue({ assignees: null })))).toEqual(["assigned"]);
    expect(githubTransitions("Issue", snap("Open", issue()), snap("Open", issue({ labels: "bug, ui" })))).toEqual(["labeled"]);
    expect(githubTransitions("Issue", snap("Open", issue()), snap("Open", issue({ milestone_id: "M2" })))).toEqual(["milestoned"]);
    expect(githubTransitions("Issue", snap("Open", issue()), snap("Open", issue({ milestone_id: null })))).toEqual(["milestoned"]);
    // The same set in another order or case is no change.
    expect(githubTransitions("Issue", snap("Open", issue({ labels: "bug, ui" })), snap("Open", issue({ labels: "UI,bug" })))).toEqual([]);
  });

  it("of a pull request: the status events", () => {
    expect(githubTransitions("PullRequest", snap("Open", pr()), snap("Approved", pr()))).toEqual(["approved"]);
    expect(githubTransitions("PullRequest", snap("Open", pr()), snap("Changes requested", pr()))).toEqual(["changes_requested"]);
    expect(githubTransitions("PullRequest", snap("Approved", pr()), snap("Merged", pr({ state: "merged" })))).toEqual(["merged"]);
    expect(githubTransitions("PullRequest", snap("Open", pr()), snap("Closed", pr({ state: "closed" })))).toEqual(["closed"]);
    expect(githubTransitions("PullRequest", snap("Closed", pr({ state: "closed" })), snap("Open", pr()))).toEqual(["reopened"]);
  });

  it("of a pull request: ready, review requested, checks", () => {
    expect(githubTransitions("PullRequest", snap("Draft", pr({ draft: true })), snap("Open", pr()))).toEqual(["ready"]);
    expect(githubTransitions("PullRequest", snap("Draft", pr({ draft: true })), snap("Closed", pr({ state: "closed" })))).toEqual(["closed"]);
    expect(githubTransitions("PullRequest", snap("Open", pr()), snap("Open", pr({ reviewers: "priya" })))).toEqual(["review_requested"]);
    expect(githubTransitions("PullRequest", snap("Open", pr({ reviewers: "priya, sam" })), snap("Open", pr({ reviewers: "sam" })))).toEqual([]);
    expect(githubTransitions("PullRequest", snap("Open", pr()), snap("Open", pr({ checks: "Failing" })))).toEqual(["checks_failed"]);
    expect(githubTransitions("PullRequest", snap("Open", pr({ checks: "Failing" })), snap("Open", pr({ checks: "Passing" })))).toEqual(["checks_passed"]);
    expect(githubTransitions("PullRequest", snap("Open", pr({ checks: "None" })), snap("Open", pr({ checks: "Passing" })))).toEqual(["checks_passed"]);
    expect(githubTransitions("PullRequest", snap("Open", pr({ checks: null })), snap("Open", pr({ checks: "Failing" })))).toEqual([]);
    expect(githubTransitions("PullRequest", snap("Open", pr({ checks: "Failing" })), snap("Open", pr({ checks: "Failing" })))).toEqual([]);
  });

  it("give several events of one change, without repeats", () => {
    const out = githubTransitions("PullRequest", snap("Draft", pr({ draft: true, checks: "Pending" })),
      snap("Approved", pr({ checks: "Passing", reviewers: "priya", labels: "bug" })));
    expect(out).toEqual(["approved", "labeled", "ready", "review_requested", "checks_passed"]);
  });

  it("split and join lists", () => {
    expect(splitList(" a, b ,,c ")).toEqual(["a", "b", "c"]);
    expect(splitList(null)).toEqual([]);
    expect(joinList([])).toBeNull();
    expect(joinList(["a", "b"])).toBe("a, b");
  });
});

describe("list and search helpers", () => {
  it("map import statuses to GraphQL states", () => {
    expect(issueStates(["Open"])).toEqual(["OPEN"]);
    expect(issueStates(["Done", "Not planned"])).toEqual(["CLOSED"]);
    expect(issueStates(["Open", "Done"])).toBeNull();
    expect(issueStates([])).toBeNull();
    expect(pullStates(["Draft", "Open", "Changes requested", "Approved"])).toEqual(["OPEN"]);
    expect(pullStates(["Merged", "Closed"])).toEqual(["CLOSED", "MERGED"]);
    expect(pullStates(["Open", "Merged", "Closed"])).toBeNull();
    expect(milestoneStates(["Open", "Overdue"])).toEqual(["OPEN"]);
    expect(milestoneStates(["Closed"])).toEqual(["CLOSED"]);
  });

  it("build search queries per group of repositories", () => {
    const repos = Array.from({ length: 12 }, (_, i) => `acme-co/r${i}`);
    const qs = searchQueries("Issue", { statuses: ["Open"], since: "2026-11-01", labels: ["bug", "help wanted"] }, [...repos, "not a repo"]);
    expect(qs).toHaveLength(2);
    expect(qs[0]).toBe(`is:issue is:open updated:>=2026-11-01 label:bug,"help wanted" ${repos.slice(0, 10).map((r) => `repo:${r}`).join(" ")}`);
    expect(qs[1]).toBe("is:issue is:open updated:>=2026-11-01 label:bug,\"help wanted\" repo:acme-co/r10 repo:acme-co/r11");
    expect(searchQueries("Issue", {}, [])).toEqual([]);
  });

  it("say the states that search can say", () => {
    const q = (entity: "Issue" | "PullRequest", statuses: string[]) => searchQueries(entity, { statuses }, ["a/b"])[0];
    expect(q("Issue", ["Done"])).toBe("is:issue is:closed reason:completed repo:a/b");
    expect(q("Issue", ["Not planned"])).toBe('is:issue is:closed reason:"not planned" repo:a/b');
    expect(q("Issue", ["Done", "Duplicate"])).toBe("is:issue is:closed repo:a/b");
    expect(q("Issue", ["Open", "Done"])).toBe("is:issue repo:a/b");
    expect(q("PullRequest", ["Draft"])).toBe("is:pr is:open draft:true repo:a/b");
    expect(q("PullRequest", ["Draft", "Open", "Approved"])).toBe("is:pr is:open repo:a/b");
    expect(q("PullRequest", ["Merged"])).toBe("is:pr is:merged repo:a/b");
    expect(q("PullRequest", ["Closed"])).toBe("is:pr is:closed is:unmerged repo:a/b");
    expect(q("PullRequest", ["Merged", "Closed"])).toBe("is:pr is:closed repo:a/b");
    expect(q("PullRequest", ["Open", "Merged"])).toBe("is:pr repo:a/b");
  });
});

describe("GraphQL reads and writes", () => {
  const URL = "https://api.github.com/graphql";
  it("reads a query, a shorthand query and a query after fragments", () => {
    expect(isGraphqlRead({ query: "query Nodes($ids: [ID!]!) { nodes(ids: $ids) { id } }" })).toBe(true);
    expect(isGraphqlRead({ query: "{ viewer { login } }" })).toBe(true);
    expect(isGraphqlRead(JSON.stringify({ query: NODES_QUERY, variables: { ids: ["x"] } }))).toBe(true);
    expect(isGraphqlRead(new TextEncoder().encode(JSON.stringify({ query: "  # a comment with mutation\n query { a }" })))).toBe(true);
    expect(isGraphqlRead({ query: 'query Q($s: String = "mutation { x }") { a(s: $s) }' })).toBe(true);
    expect(isGraphqlRead({ query: 'query { a(text: """\nmutation { b }\n""") }' })).toBe(true);
  });

  it("counts a mutation, a subscription and an unreadable body as writes", () => {
    expect(isGraphqlRead({ query: "mutation { addComment(input: {subjectId: \"x\", body: \"y\"}) { clientMutationId } }" })).toBe(false);
    expect(isGraphqlRead({ query: "query A { a } mutation B { b }", operationName: "A" })).toBe(false);
    expect(isGraphqlRead({ query: "subscription { a }" })).toBe(false);
    expect(isGraphqlRead({ query: "fragment F on X { a }" })).toBe(false);
    expect(isGraphqlRead("not json")).toBe(false);
    expect(isGraphqlRead({})).toBe(false);
    expect(isGraphqlRead(null)).toBe(false);
  });

  it("decides a request with its body", () => {
    expect(isGithubWrite("GET", "https://api.github.com/repos/a/b/issues")).toBe(false);
    expect(isGithubWrite("POST", URL, { query: "{ a }" })).toBe(false);
    expect(isGithubWrite("post", URL, { query: "mutation { a }" })).toBe(true);
    expect(isGithubWrite("POST", URL)).toBe(true);
    expect(isGithubWrite("POST", "https://api.github.com/repos/a/b/issues", { query: "{ a }" })).toBe(true);
    expect(isGithubWrite("PATCH", "https://api.github.com/repos/a/b/issues/1")).toBe(true);
  });
});

describe("Markdown escape of board values", () => {
  const Z = "​";
  it("stops mentions of people and teams", () => {
    expect(escapeValue("ask @alex")).toBe(`ask @${Z}alex`);
    expect(escapeValue("@acme-co/web please")).toBe(`@${Z}acme-co/web please`);
    expect(escapeValue("(@sam)")).toBe(`(@${Z}sam)`);
  });

  it("stops issue references", () => {
    expect(escapeValue("fixes #123")).toBe(`fixes #${Z}123`);
    expect(escapeValue("see acme-co/widgets#12")).toBe(`see acme-co/widgets#${Z}12`);
    expect(escapeValue("GH-45 and gh-46")).toBe(`GH${Z}-45 and gh${Z}-46`);
    expect(escapeValue("#1")).toBe(`#${Z}1`);
  });

  it("keeps what is no mention or reference", () => {
    for (const text of ["joe@example.com", "# Heading", "#hashtag", "a#1", "price: 5 @ 3", "`code`", "WEB-120", ""]) {
      expect(escapeValue(text)).toBe(text);
    }
    // An entity is broken, so it shows as typed (githubMarkdown.test.ts: GitHub would decode it into a sign).
    expect(escapeValue("&#123;")).toBe(`&${Z}#${Z}123;`);
    expect(escapeValue(null)).toBe("");
  });

  it("reads the same and is idempotent", () => {
    const once = escapeValue("@alex fixes #12 for @acme/web, GH-3");
    expect(escapeValue(once)).toBe(once);
    expect(once.replaceAll(Z, "")).toBe("@alex fixes #12 for @acme/web, GH-3");
  });
});

/** The normalizers' output fits the specs: every readable field of a kind is a key of its records. */
describe("records carry their spec's fields", () => {
  const records: [string, RecordData][] = nodes.slice(0, 6).map((n) => {
    const x = normalizeNode(n, OPTS)!;
    return [x.entity, x.record];
  });
  for (const [entity, record] of records) {
    it(entity, () => {
      for (const f of ENTITIES[entity].fields.filter((x) => x.readable)) expect(record.fields, `${entity}.${f.key}`).toHaveProperty([f.key]);
    });
  }
});
