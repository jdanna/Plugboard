/** GitHub's records as Plugboard shows them (github-integration-plan.md sections 4.5, 4.6 and 4.8): the `EntitySpec`s,
 *  their statuses and events, and the import specs. Pure data: the provider class (written apart) plugs these in.
 *
 *  Field rules:
 *  - Lists (labels, assignees, reviewers) are text with ", " between values, until a list kind exists (plan F2).
 *  - Dates are ISO days (`YYYY-MM-DD`, UTC), as the framework's `date` kind expects.
 *  - An "input" field (`readable: false`) is a value that steps write and records do not carry (the Scope pattern).
 *  - Records also carry fields that no spec names (`state` of a pull request, `closes_ids`, `item_rows`…). Status and
 *    transitions read them. Lookups do not show them. */
import { EntitySpec, type ImportSpec, type RemoteField, importSpec, remoteField } from "../base";

type Opts = Partial<RemoteField>;
const f = (key: string, label: string, kind = "text", opts: Opts = {}) => remoteField(key, label, kind, opts);
const w = (key: string, label: string, kind = "text", opts: Opts = {}) => remoteField(key, label, kind, { writable: true, ...opts });
/** A value a step writes that the record does not carry. */
const input = (key: string, label: string, kind = "text", opts: Opts = {}) => remoteField(key, label, kind, { writable: true, readable: false, ...opts });

// ── Status labels (one place, so the status code and the specs agree) ──

export const ISSUE_STATUS = { open: "Open", done: "Done", notPlanned: "Not planned", duplicate: "Duplicate" } as const;
export const PR_STATUS = { draft: "Draft", open: "Open", changes: "Changes requested", approved: "Approved", merged: "Merged", closed: "Closed" } as const;
export const MILESTONE_STATUS = { open: "Open", overdue: "Overdue", closed: "Closed" } as const;
export const RUN_STATUS = { queued: "Queued", running: "In progress", succeeded: "Succeeded", failed: "Failed", cancelled: "Cancelled", skipped: "Skipped" } as const;
export const RELEASE_STATUS = { draft: "Draft", prerelease: "Pre-release", published: "Published" } as const;

/** The pull request's `review` field (from GraphQL `reviewDecision`; null there is "None"). */
export const REVIEW = { approved: "Approved", changes: "Changes requested", required: "Review required", none: "None" } as const;
/** The pull request's `checks` field (from GraphQL `statusCheckRollup.state`; a null rollup is "None"). */
export const CHECKS = { passing: "Passing", failing: "Failing", pending: "Pending", none: "None" } as const;

// ── Shared field groups ──

const LIST_HINT = "Separate values with commas. Replaces every value.";
const repoField = () => w("repo", "Repository", "text", { required: true, hint: "owner/name: one of the connection's repositories" });
const people = () => [
  w("assignees", "Assignees", "text", { hint: `GitHub logins, or the token of a People column (the people's linked GitHub accounts). ${LIST_HINT}` }),
  input("assignees_add", "Add assignees", "text", { hint: "GitHub logins separated by commas, or the token of a People column" }),
  input("assignees_remove", "Remove assignees", "text", { hint: "GitHub logins separated by commas, or the token of a People column" }),
  w("labels", "Labels", "text", { hint: `Label names. ${LIST_HINT}` }),
  input("labels_add", "Add labels", "text", { hint: "Label names, separated by commas" }),
  input("labels_remove", "Remove labels", "text", { hint: "Label names, separated by commas" }),
  w("milestone", "Milestone", "text", { hint: "The milestone's title or number. An empty value removes it." }),
  f("milestone_id", "Milestone ID"),
];

export const REPOSITORY = new EntitySpec("Repository", "Repository", {
  fields: [f("full_name", "Repository"), f("description", "Description"), f("url", "Address", "url"), f("private", "Private", "bool"),
    f("archived", "Archived", "bool"), f("default_branch", "Default branch"), f("language", "Language"), f("topics", "Topics"),
    f("open_issues", "Open issues", "number"), f("open_pull_requests", "Open pull requests", "number"), f("stars", "Stars", "number"),
    f("pushed", "Last push", "date")],
});

export const ISSUE = new EntitySpec("Issue", "Issue", { creatable: true, updatable: true,
  fields: [repoField(), f("number", "Number", "number"), w("title", "Title", "text", { required: true }),
    w("body", "Description", "text", { hint: "Markdown. Records keep the first 2,000 characters." }),
    f("status", "Status", "status"),
    w("state", "State", "text", { hint: "open or closed" }),
    w("state_reason", "Close reason", "text", { hint: "completed, not_planned or duplicate (with Duplicate of)" }),
    input("duplicate_of", "Duplicate of", "text", { hint: "The other issue: #123 or owner/repo#123" }),
    f("author", "Opened by"), ...people(),
    w("type", "Issue type", "text", { hint: "The type's name (Bug, Task, Feature…). GitHub ignores it without push access." }),
    f("parent_id", "Parent issue ID"), f("sub_issues_done", "Sub-issues done", "number"), f("sub_issues_total", "Sub-issues", "number"),
    f("comments", "Comments", "number"), f("created", "Opened", "date"), f("updated", "Changed", "date"), f("closed", "Closed", "date"),
    f("url", "Address", "url"), f("repo_id", "Repository ID")],
  statuses: { [ISSUE_STATUS.open]: "blue", [ISSUE_STATUS.done]: "green", [ISSUE_STATUS.notPlanned]: "slate", [ISSUE_STATUS.duplicate]: "slate" },
  events: { closed: ISSUE_STATUS.done, not_planned: ISSUE_STATUS.notPlanned, duplicate: ISSUE_STATUS.duplicate, reopened: "Reopened",
    assigned: "Assignees changed", labeled: "Labels changed", milestoned: "Milestone changed" },
});

export const PULL_REQUEST = new EntitySpec("PullRequest", "Pull request", { updatable: true,
  fields: [repoField(), f("number", "Number", "number"), w("title", "Title"),
    w("body", "Description", "text", { hint: "Markdown. Records keep the first 2,000 characters." }),
    f("status", "Status", "status"), w("state", "State", "text", { hint: "open or closed (merged is read only)" }),
    f("author", "Opened by"), f("draft", "Draft", "bool"), f("head", "Branch"), f("base", "Into"), f("head_sha", "Head commit"),
    f("review", "Review"), f("reviewers", "Reviewers asked"),
    input("reviewers_add", "Ask for review", "text", { hint: "GitHub logins or org/team names separated by commas, or the token of a People column" }),
    f("checks", "Checks"), ...people(),
    f("closes", "Closes issues"), f("item_keys", "Items named"), f("closes_keys", "Items it closes"),
    f("additions", "Lines added", "number"), f("deletions", "Lines removed", "number"), f("changed_files", "Files", "number"),
    f("commits", "Commits", "number"), f("created", "Opened", "date"), f("updated", "Changed", "date"), f("merged", "Merged", "date"),
    f("closed", "Closed", "date"), f("merged_by", "Merged by"), f("open_hours", "Hours open", "number"), f("url", "Address", "url"),
    f("repo_id", "Repository ID")],
  statuses: { [PR_STATUS.draft]: "slate", [PR_STATUS.open]: "blue", [PR_STATUS.changes]: "orange", [PR_STATUS.approved]: "teal",
    [PR_STATUS.merged]: "violet", [PR_STATUS.closed]: "red" },
  events: { ready: "Ready for review", changes_requested: PR_STATUS.changes, approved: PR_STATUS.approved, merged: PR_STATUS.merged,
    closed: PR_STATUS.closed, reopened: "Reopened", review_requested: "Review requested", checks_failed: "Checks failed",
    checks_passed: "Checks passed", assigned: "Assignees changed", labeled: "Labels changed", milestoned: "Milestone changed" },
});

export const MILESTONE = new EntitySpec("Milestone", "Milestone", { creatable: true, updatable: true,
  fields: [repoField(), w("title", "Title", "text", { required: true }), w("description", "Description"), w("due", "Due date", "date"),
    f("status", "Status", "status"), w("state", "State", "text", { hint: "open or closed" }), f("number", "Number", "number"),
    f("open_issues", "Open", "number"), f("closed_issues", "Closed", "number"), f("progress", "Progress", "number"),
    f("url", "Address", "url"), f("repo_id", "Repository ID")],
  statuses: { [MILESTONE_STATUS.open]: "blue", [MILESTONE_STATUS.overdue]: "red", [MILESTONE_STATUS.closed]: "green" },
  events: { closed: MILESTONE_STATUS.closed, overdue: MILESTONE_STATUS.overdue },
});

/** Stage 3. Read only. */
export const WORKFLOW_RUN = new EntitySpec("WorkflowRun", "Workflow run", { searchable: false,
  fields: [f("repo", "Repository"), f("workflow", "Workflow"), f("workflow_file", "Workflow file"), f("title", "Title"), f("number", "Run number", "number"), f("branch", "Branch"),
    f("event", "Started by event"), f("actor", "Started by"), f("commit", "Commit"), f("status", "Status", "status"),
    f("started", "Started", "date"), f("minutes", "Minutes", "number"), f("attempt", "Attempt", "number"), f("url", "Address", "url"),
    f("repo_id", "Repository ID")],
  statuses: { [RUN_STATUS.queued]: "slate", [RUN_STATUS.running]: "blue", [RUN_STATUS.succeeded]: "green", [RUN_STATUS.failed]: "red",
    [RUN_STATUS.cancelled]: "amber", [RUN_STATUS.skipped]: "slate" },
  events: { failed: RUN_STATUS.failed, succeeded: RUN_STATUS.succeeded },
});

/** Stage 3. Steps create drafts only; `target` is an input (GraphQL has no target branch of a release). */
export const RELEASE = new EntitySpec("Release", "Release", { creatable: true, searchable: false,
  fields: [repoField(), w("name", "Name"), w("tag", "Tag", "text", { required: true }),
    input("target", "Target", "text", { hint: "The branch or commit the new tag points to. Empty: the default branch." }),
    w("notes", "Notes", "text", { hint: "Markdown. Records keep the first 2,000 characters." }), f("status", "Status", "status"),
    f("published", "Published", "date"), f("author", "Author"), f("url", "Address", "url"), f("repo_id", "Repository ID")],
  statuses: { [RELEASE_STATUS.draft]: "slate", [RELEASE_STATUS.prerelease]: "amber", [RELEASE_STATUS.published]: "green" },
  events: { published: RELEASE_STATUS.published, prereleased: RELEASE_STATUS.prerelease },
});

/** Stage 1 and 2 kinds. */
export const CORE_ENTITIES = { Repository: REPOSITORY, Issue: ISSUE, PullRequest: PULL_REQUEST, Milestone: MILESTONE };
/** Every kind, stage 3 included. */
export const ENTITIES: Record<string, EntitySpec> = { ...CORE_ENTITIES, WorkflowRun: WORKFLOW_RUN, Release: RELEASE };
/** SQL for "a record of any kind". A lookup of `external_record` by connection and id needs it: the table's index is
 *  (connection, kind, id), and without the kind SQLite reads every record of the connection. */
export const ANY_KIND_SQL = `entity IN (${Object.keys(ENTITIES).map((k) => `'${k}'`).join(", ")})`;

/** GraphQL `__typename` → entity key (the same names). */
export const TYPENAMES: Record<string, string> = { Repository: "Repository", Issue: "Issue", PullRequest: "PullRequest",
  Milestone: "Milestone", WorkflowRun: "WorkflowRun", Release: "Release" };

// ── Imports (section 4.8) ──

/** A filter the provider defines, in the shape the framework gets (plan F3): `choices` names a `Provider.choices` list
 *  that `listChoices` reads. `where[key]` then holds the chosen values. */
export interface ProviderFilter {
  key: string;
  label: string;
  choices: string;
  multiple: boolean;
  /** Keys of other filters whose chosen values the list depends on: the web page sends them as the list's context
   *  (`?repositories=a,b`). Absent: none. */
  context?: string[];
}

export const GITHUB_FILTERS: Record<"repositories" | "labels" | "workflow" | "branch", ProviderFilter> = {
  repositories: { key: "repositories", label: "Repositories", choices: "repositories", multiple: true },
  labels: { key: "labels", label: "Labels", choices: "labels", multiple: true, context: ["repositories"] },
  // Stage 3: a workflow by its file name (ci.yml), and a branch by its name.
  workflow: { key: "workflow", label: "Workflow", choices: "workflows", multiple: false },
  branch: { key: "branch", label: "Branch", choices: "branches", multiple: false },
};

/** The provider filters of each import, by import key. The assembler adds them to the import specs when `ImportSpec`
 *  takes them. `IMPORTS[].filters` holds only the framework's own filters today, so the registry accepts them. */
export const IMPORT_PROVIDER_FILTERS: Record<string, ProviderFilter[]> = {
  issues: [GITHUB_FILTERS.repositories, GITHUB_FILTERS.labels],
  pull_requests: [GITHUB_FILTERS.repositories],
  milestones: [GITHUB_FILTERS.repositories],
  releases: [GITHUB_FILTERS.repositories],
  workflow_runs: [GITHUB_FILTERS.repositories, GITHUB_FILTERS.workflow, GITHUB_FILTERS.branch],
};

/** Stage 3: the sub-issues of each imported issue, as subitems (one level). A sub-issue that the import also finds as an
 *  issue comes in once, as the subitem (`sameKind`, plan F5). */
export const SUB_ISSUES_CHILD = { key: "sub_issues", label: "Their sub-issues", entity: "Issue", parentField: "parent_id",
  fields: ["status", "assignees", "labels"], sameKind: true };

const repoAndMilestone = [{ field: "milestone_id", entity: "Milestone", label: "Milestone" }, { field: "repo_id", entity: "Repository", label: "Repository" }];

export const IMPORTS: ImportSpec[] = [
  importSpec("issues", "Issues", "One item per issue, with its status, assignees, labels and milestone.", "Issue", {
    fields: ["number", "status", "assignees", "labels", "milestone", "updated"], groupBy: ["status", "repo", "milestone", "assignees"],
    filters: ["statuses", "since"], sinceLabel: "Changed on or after", defaultStatuses: [ISSUE_STATUS.open], related: repoAndMilestone,
    children: [SUB_ISSUES_CHILD] }),
  importSpec("pull_requests", "Pull requests", "One item per pull request, with its status, review and checks.", "PullRequest", {
    fields: ["number", "status", "author", "review", "checks", "base", "updated"], groupBy: ["status", "repo", "author"],
    filters: ["statuses", "since"], sinceLabel: "Changed on or after",
    defaultStatuses: [PR_STATUS.draft, PR_STATUS.open, PR_STATUS.changes, PR_STATUS.approved], related: repoAndMilestone }),
  importSpec("milestones", "Milestones", "One item per milestone, with its due date and progress; optionally its issues as subitems.", "Milestone", {
    fields: ["due", "status", "open_issues", "closed_issues", "progress"], groupBy: ["status", "repo"], filters: ["statuses"],
    defaultStatuses: [MILESTONE_STATUS.open, MILESTONE_STATUS.overdue],
    children: [{ key: "issues", label: "Their issues", entity: "Issue", parentField: "milestone_id", fields: ["status", "assignees", "labels"] }],
    related: [{ field: "repo_id", entity: "Repository", label: "Repository" }] }),
  importSpec("repositories", "Repositories", "One item per repository the connection reaches; optionally its milestones as subitems.", "Repository", {
    fields: ["description", "open_issues", "open_pull_requests", "pushed"], groupBy: ["language"], filters: ["active"],
    children: [{ key: "milestones", label: "Their milestones", entity: "Milestone", parentField: "repo_id", fields: ["due", "status", "progress"] }] }),
];

/** Stage 3 imports. */
export const STAGE3_IMPORTS: ImportSpec[] = [
  importSpec("releases", "Releases", "One item per release, with its tag and status.", "Release", {
    fields: ["tag", "status", "published"], groupBy: ["repo"], filters: ["since"], sinceLabel: "Created on or after",
    related: [{ field: "repo_id", entity: "Repository", label: "Repository" }] }),
  importSpec("workflow_runs", "Workflow runs", "One item per workflow run, with its status, branch and time. By default, only failed runs.", "WorkflowRun", {
    fields: ["workflow", "status", "branch", "number", "actor", "started", "minutes"], groupBy: ["workflow", "status", "repo", "branch"],
    filters: ["statuses", "since"], sinceLabel: "Started on or after", defaultStatuses: [RUN_STATUS.failed], newStatuses: true,
    related: [{ field: "repo_id", entity: "Repository", label: "Repository" }] }),
];
