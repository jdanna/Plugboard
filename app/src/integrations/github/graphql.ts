/** GitHub's GraphQL documents and the pure normalizers of its answers (github-integration-plan.md sections 4.5 and 4.7).
 *  Every field below was checked against GitHub's public schema (docs.github.com/public/fpt/schema.docs.graphql,
 *  2026-12-10).
 *
 *  Rules:
 *  - Records are keyed by the GraphQL `id`. Send `X-Github-Next-Global-ID: 1` (GRAPHQL_HEADERS), so every `id` comes
 *    in the new format. Ids are opaque strings: tell kinds apart by `__typename`, never by a prefix.
 *  - REST and webhook `node_id` values can be in the legacy format for old objects. A REST record's id is that value,
 *    so it can differ from the GraphQL id of the same object. Use REST answers to learn what changed, then read the
 *    records with `nodes(ids:)` (it takes both formats). The REST normalizers mark a record `partial` when GraphQL has
 *    fields that REST lacks.
 *  - Fragments on different kinds alias a field whose type differs (`issueState`, `pullState`, `milestoneState`,
 *    `repoName`): GraphQL refuses one response name with two types in a `nodes` selection.
 *  - A `null` in `nodes` is a record that is gone or that the installation no longer reaches.
 *  - Values that would change at each read (hours open of an open pull request, minutes of a running workflow) are
 *    null until the record is done: the sync compares content, and a clock value would look like a change. */
import { type RecordData, recordData } from "../base";
import { CHECKS, REVIEW, TYPENAMES } from "./entities";
import { parseKeys } from "./keys";
import { githubStatus, joinList } from "./status";

export const GRAPHQL_URL = "https://api.github.com/graphql";
export const GRAPHQL_HEADERS: Record<string, string> = { "X-Github-Next-Global-ID": "1" };
/** The most ids one `nodes` request asks for. The schema names no limit; on an error, halve the batch. */
export const NODES_BATCH = 100;
/** The cache keeps this much of a body. */
export const BODY_MAX = 2_000;
/** Lists of a record (assignees, labels, reviewers, closing issues) read at most this many values. */
const LIST = { people: 20, labels: 50, reviewers: 20, closes: 20, topics: 20 };

// ── Fragments ──

const REPOSITORY_FIELDS = `fragment RepositoryFields on Repository {
  __typename id fullDatabaseId nameWithOwner repoName: name owner { login } description url isPrivate isArchived
  defaultBranchRef { name } primaryLanguage { name }
  repositoryTopics(first: ${LIST.topics}) { nodes { topic { name } } }
  openIssues: issues(states: [OPEN]) { totalCount }
  openPullRequests: pullRequests(states: [OPEN]) { totalCount }
  stargazerCount pushedAt updatedAt
}`;

const ISSUE_FIELDS = `fragment IssueFields on Issue {
  __typename id fullDatabaseId number title body url issueState: state stateReason createdAt updatedAt closedAt
  author { login }
  assignees(first: ${LIST.people}) { nodes { login } }
  labels(first: ${LIST.labels}) { nodes { name } }
  milestone { id number title }
  issueType { name }
  parent { id }
  subIssuesSummary { completed total }
  comments { totalCount }
  repository { id nameWithOwner }
}`;

/** `review` and `checks`: stage 2 (`reviewDecision`, `statusCheckRollup`; the second needs the Checks and Commit
 *  statuses permissions). Without them the fields stay null (unknown), not "None". */
function pullFields(opts: { checks: boolean }): string {
  return `fragment PullRequestFields on PullRequest {
  __typename id fullDatabaseId number title body url pullState: state isDraft merged mergedAt createdAt updatedAt closedAt
  author { login } authorAssociation mergedBy { login }
  headRefName baseRefName headRefOid additions deletions changedFiles
  commits { totalCount }
  assignees(first: ${LIST.people}) { nodes { login } }
  labels(first: ${LIST.labels}) { nodes { name } }
  milestone { id number title }
  reviewDecision
  reviewRequests(first: ${LIST.reviewers}) { nodes { requestedReviewer { __typename
    ... on User { login } ... on Bot { login } ... on Mannequin { login } ... on Team { combinedSlug } ... on EnterpriseTeam { slug } } } }
  ${opts.checks ? "statusCheckRollup { state }\n  " : ""}closingIssuesReferences(first: ${LIST.closes}) { nodes { id number repository { nameWithOwner } } }
  repository { id nameWithOwner }
}`;
}

/** Open and closed counts hold issues and pull requests: GitHub's milestone page counts both. REST `open_issues` is
 *  read the same way (not verified in the docs: check it with a real milestone in stage 0). */
const MILESTONE_FIELDS = `fragment MilestoneFields on Milestone {
  __typename id number title description url milestoneState: state dueOn closedAt createdAt updatedAt
  openIssues: issues(states: [OPEN]) { totalCount }
  closedIssues: issues(states: [CLOSED]) { totalCount }
  openPullRequests: pullRequests(states: [OPEN]) { totalCount }
  closedPullRequests: pullRequests(states: [CLOSED, MERGED]) { totalCount }
  repository { id nameWithOwner }
}`;

/** GraphQL has no status, branch or start time on a run itself: they come from its check suite, and the start is the
 *  run's `createdAt`. */
const WORKFLOW_RUN_FIELDS = `fragment WorkflowRunFields on WorkflowRun {
  __typename id runNumber runAttempt event displayTitle url createdAt updatedAt
  workflow { name }
  file { path }
  checkSuite { status conclusion branch { name } commit { oid } creator { login } repository { id nameWithOwner } }
}`;

const RELEASE_FIELDS = `fragment ReleaseFields on Release {
  __typename id name tagName description url isDraft isPrerelease publishedAt createdAt updatedAt
  author { login }
  repository { id nameWithOwner }
}`;

const PAGE = "pageInfo { hasNextPage endCursor }";

/** The `nodes(ids:)` query for every kind, told apart by `__typename`. Variables: `ids` ([ID!]!). `checks`: ask for
 *  `statusCheckRollup` (default true). `stage3`: workflow runs and releases (default true). */
export function nodesQuery(opts: { checks?: boolean; stage3?: boolean } = {}): string {
  const stage3 = opts.stage3 ?? true;
  const parts = ["... on Repository { ...RepositoryFields }", "... on Issue { ...IssueFields }", "... on PullRequest { ...PullRequestFields }",
    "... on Milestone { ...MilestoneFields }", ...(stage3 ? ["... on WorkflowRun { ...WorkflowRunFields }", "... on Release { ...ReleaseFields }"] : [])];
  return [`query Nodes($ids: [ID!]!) {\n  nodes(ids: $ids) {\n    __typename\n    ${parts.join("\n    ")}\n  }\n}`,
    REPOSITORY_FIELDS, ISSUE_FIELDS, pullFields({ checks: opts.checks ?? true }), MILESTONE_FIELDS,
    ...(stage3 ? [WORKFLOW_RUN_FIELDS, RELEASE_FIELDS] : [])].join("\n");
}

export const NODES_QUERY = nodesQuery();

/** Issues and pull requests that a search finds (pickers), with its `issueCount`. Variables: `q` (String!), `first`
 *  (1 to 100), `after`. GitHub's search gives at most 1,000 results. */
export const SEARCH_QUERY = [`query Search($q: String!, $first: Int!, $after: String) {
  search(query: $q, type: ISSUE, first: $first, after: $after) {
    issueCount ${PAGE}
    nodes { __typename ... on Issue { ...IssueFields } ... on PullRequest { ...PullRequestFields } }
  }
}`, ISSUE_FIELDS, pullFields({ checks: true })].join("\n");

/** The same search for a picker: only what a list of hits shows. The full fragments cost GitHub up to 20 times the
 *  time for pull requests (`commits`, `additions`, `reviewDecision`). The aliases are those of the full fragments, so
 *  the normalizers read these nodes too. Variables: `q`, `first`. */
export const SEARCH_LIGHT_QUERY = `query SearchLight($q: String!, $first: Int!) {
  search(query: $q, type: ISSUE, first: $first) {
    nodes {
      __typename
      ... on Issue { id number title url issueState: state stateReason repository { id nameWithOwner } }
      ... on PullRequest { id number title url pullState: state isDraft repository { id nameWithOwner } }
    }
  }
}`;

/** Only the count of a search (an import's preview). Variables: `q`. */
export const COUNT_QUERY = `query Count($q: String!) {
  search(query: $q, type: ISSUE, first: 1) { issueCount }
}`;

/** Issues of a repository, newest change first. Variables: `owner`, `name`, `first`, `after`, `states` ([IssueState!]
 *  or null), `labels` ([String!] or null: any of them), `since` (DateTime or null: changed since). */
export const REPO_ISSUES_QUERY = [`query RepoIssues($owner: String!, $name: String!, $first: Int!, $after: String, $states: [IssueState!], $labels: [String!], $since: DateTime) {
  repository(owner: $owner, name: $name) {
    issues(first: $first, after: $after, states: $states, labels: $labels, filterBy: { since: $since }, orderBy: { field: UPDATED_AT, direction: DESC }) {
      totalCount ${PAGE} nodes { ...IssueFields }
    }
  }
}`, ISSUE_FIELDS].join("\n");

/** Pull requests of a repository, newest change first (no `since` filter in GraphQL: stop at the first older one).
 *  Variables: `owner`, `name`, `first`, `after`, `states` ([PullRequestState!] or null), `labels`. */
export function repoPullsQuery(opts: { checks?: boolean } = {}): string {
  return [`query RepoPulls($owner: String!, $name: String!, $first: Int!, $after: String, $states: [PullRequestState!], $labels: [String!]) {
  repository(owner: $owner, name: $name) {
    pullRequests(first: $first, after: $after, states: $states, labels: $labels, orderBy: { field: UPDATED_AT, direction: DESC }) {
      totalCount ${PAGE} nodes { ...PullRequestFields }
    }
  }
}`, pullFields({ checks: opts.checks ?? true })].join("\n");
}

export const REPO_PULLS_QUERY = repoPullsQuery();

/** Milestones of a repository, by due date. Variables: `owner`, `name`, `first`, `after`, `states` ([MilestoneState!]
 *  or null), `query` (title text or null: pickers). */
export const REPO_MILESTONES_QUERY = [`query RepoMilestones($owner: String!, $name: String!, $first: Int!, $after: String, $states: [MilestoneState!], $query: String) {
  repository(owner: $owner, name: $name) {
    milestones(first: $first, after: $after, states: $states, query: $query, orderBy: { field: DUE_DATE, direction: ASC }) {
      totalCount ${PAGE} nodes { ...MilestoneFields }
    }
  }
}`, MILESTONE_FIELDS].join("\n");

/** Releases of a repository, newest first. Variables: `owner`, `name`, `first`, `after`. */
export const REPO_RELEASES_QUERY = [`query RepoReleases($owner: String!, $name: String!, $first: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    releases(first: $first, after: $after, orderBy: { field: CREATED_AT, direction: DESC }) {
      totalCount ${PAGE} nodes { ...ReleaseFields }
    }
  }
}`, RELEASE_FIELDS].join("\n");

/** One repository by name. Variables: `owner`, `name`. */
export const REPOSITORY_QUERY = [`query Repo($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) { ...RepositoryFields }
}`, REPOSITORY_FIELDS].join("\n");

/** Labels of a repository (choices). Variables: `owner`, `name`, `first`, `after`, `query`. */
export const LABELS_QUERY = `query Labels($owner: String!, $name: String!, $first: Int!, $after: String, $query: String) {
  repository(owner: $owner, name: $name) {
    labels(first: $first, after: $after, query: $query) { ${PAGE} nodes { name color description } }
  }
}`;

/** The issues of one milestone (an import's subitems). Variables: `id` (the milestone), `first`, `after`. */
export const MILESTONE_ISSUES_QUERY = [`query MilestoneIssues($id: ID!, $first: Int!, $after: String) {
  node(id: $id) {
    ... on Milestone { issues(first: $first, after: $after, orderBy: { field: UPDATED_AT, direction: DESC }) { ${PAGE} nodes { ...IssueFields } } }
  }
}`, ISSUE_FIELDS].join("\n");

/** The sub-issues of one issue (an import's subitems, stage 3). Variables: `id` (the parent issue), `first`, `after`. */
export const SUB_ISSUES_QUERY = [`query SubIssues($id: ID!, $first: Int!, $after: String) {
  node(id: $id) {
    ... on Issue { subIssues(first: $first, after: $after) { ${PAGE} nodes { ...IssueFields } } }
  }
}`, ISSUE_FIELDS].join("\n");

/** A query without the issue's type (`issueType`): the permission that field needs is not documented, so a connection
 *  that GitHub refuses it reads without it (the field then stays null). */
export function withoutIssueType(query: string): string {
  return query.replace(/\n\s*issueType \{ name \}/g, "");
}

/** Issue types of a repository (choices). Variables: `owner`, `name`. The permission it needs is not documented. */
export const ISSUE_TYPES_QUERY = `query IssueTypes($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    issueTypes(first: 25) { nodes { id name description isEnabled } }
  }
}`;

// ── Variables for lists and searches ──

/** `owner/name` → the variables `owner` and `name`; null when it is not that shape. */
export function repoVars(fullName: string): { owner: string; name: string } | null {
  const m = /^([A-Za-z0-9_.-]{1,100})\/([A-Za-z0-9_.-]{1,100})$/.exec(String(fullName ?? "").trim());
  return m ? { owner: m[1], name: m[2] } : null;
}

const uniq = <T>(xs: T[]) => [...new Set(xs)].sort() as T[];

/** Import statuses → GraphQL `IssueState`s; null: no filter (none given, or every state). */
export function issueStates(statuses: string[] | null | undefined): string[] | null {
  if (!statuses?.length) return null;
  const out = uniq(statuses.map((s) => (s === "Open" ? "OPEN" : "CLOSED")));
  return out.length === 2 ? null : out;
}

/** Import statuses → `PullRequestState`s; null: no filter. */
export function pullStates(statuses: string[] | null | undefined): string[] | null {
  if (!statuses?.length) return null;
  const out = uniq(statuses.map((s) => (s === "Merged" ? "MERGED" : s === "Closed" ? "CLOSED" : "OPEN")));
  return out.length === 3 ? null : out;
}

/** Import statuses → `MilestoneState`s; null: no filter. */
export function milestoneStates(statuses: string[] | null | undefined): string[] | null {
  if (!statuses?.length) return null;
  const out = uniq(statuses.map((s) => (s === "Closed" ? "CLOSED" : "OPEN")));
  return out.length === 2 ? null : out;
}

/** Repositories per search query. GitHub limits a query to 256 characters "not including operators or qualifiers" and
 *  to five AND, OR or NOT operators; whether many `repo:` qualifiers have a limit is not documented. */
export const SEARCH_REPOS = 10;

const quoteTerm = (v: string) => (/^[A-Za-z0-9_.\-/]+$/.test(v) ? v : `"${v.replace(/"/g, "")}"`);

/** Search queries (one per SEARCH_REPOS repositories) for issues or pull requests under an import's filters: `statuses`
 *  (labels of the entity), `since` (an ISO day: changed on or after; `sinceAt` the time it starts), `labels` (any of them). `repos`: `owner/name` of
 *  the repositories to search (the `repositories` filter, else every repository of the connection). The counts of the
 *  queries add up. A mix of statuses that search cannot say gives no state qualifier, so the count is "about". */
export function searchQueries(entity: "Issue" | "PullRequest", where: { statuses?: string[] | null; since?: string | null; sinceAt?: string | null; labels?: string[] | null },
  repos: string[]): string[] {
  const terms = [entity === "Issue" ? "is:issue" : "is:pr"];
  const s = new Set(where.statuses ?? []);
  const only = (...xs: string[]) => s.size > 0 && [...s].every((x) => xs.includes(x));
  const exactly = (x: string) => s.size === 1 && s.has(x);
  if (entity === "Issue") {
    if (only("Open")) terms.push("is:open");
    else if (exactly("Done")) terms.push("is:closed", "reason:completed");
    else if (exactly("Not planned")) terms.push("is:closed", 'reason:"not planned"');
    else if (only("Done", "Not planned", "Duplicate")) terms.push("is:closed");
  } else {
    if (exactly("Draft")) terms.push("is:open", "draft:true");
    else if (only("Draft", "Open", "Changes requested", "Approved")) terms.push("is:open");
    else if (exactly("Merged")) terms.push("is:merged");
    else if (exactly("Closed")) terms.push("is:closed", "is:unmerged");
    else if (only("Merged", "Closed")) terms.push("is:closed");
  }
  // `sinceAt` (the reader's local midnight, an ISO time with Z) when the import has it: search takes a time too.
  if (where.sinceAt) terms.push(`updated:>=${where.sinceAt}`);
  else if (where.since && /^\d{4}-\d{2}-\d{2}$/.test(String(where.since).slice(0, 10))) terms.push(`updated:>=${String(where.since).slice(0, 10)}`);
  const labels = (where.labels ?? []).map((l) => String(l).trim()).filter(Boolean);
  if (labels.length) terms.push(`label:${labels.map(quoteTerm).join(",")}`);
  const names = [...new Set(repos.filter((r) => repoVars(r)))];
  const out: string[] = [];
  for (let i = 0; i < names.length; i += SEARCH_REPOS) out.push([...terms, ...names.slice(i, i + SEARCH_REPOS).map((r) => `repo:${r}`)].join(" "));
  return out;
}

// ── Normalizing ──

/** `now`: the time of the read (default: now). `prefixes` and `origins`: what names an item in a pull request (keys.ts);
 *  without them, `item_keys` and `closes_keys` stay null. */
export interface NormalizeOpts {
  now?: Date;
  prefixes?: Iterable<string>;
  origins?: Iterable<string>;
  /** Pull requests of people outside the repository also name items (the connection's setting `outside_pulls`). */
  outsiders?: boolean;
}

/** The authors of a pull request whose keys name items: GitHub's `authorAssociation` (enum CommentAuthorAssociation)
 *  of the owner of the repository, a member of its organization, and a collaborator. Anyone else can open a pull request
 *  in a public repository (a fork): without this rule, a stranger's pull request that says "fixes WEB-1 … fixes WEB-50"
 *  would start the automations of 50 items. */
export const NAMING_ASSOCIATIONS = ["OWNER", "MEMBER", "COLLABORATOR"];

/** Whether a pull request of an author with this association may name items. An unknown association does not. */
export function authorNamesItems(association: unknown, opts: Pick<NormalizeOpts, "outsiders">): boolean {
  return opts.outsiders === true || NAMING_ASSOCIATIONS.includes(String(association ?? "").toUpperCase());
}

type Node = Record<string, any>;

const obj = (v: unknown): Node | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Node) : null);
const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const lower = (v: unknown): string | null => (typeof v === "string" && v ? v.toLowerCase() : null);
/** An ISO timestamp → its UTC day. */
export const day = (v: unknown): string | null => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : null);
const nodesOf = (conn: unknown): Node[] => ((obj(conn)?.nodes ?? []) as unknown[]).map(obj).filter((n): n is Node => n !== null);
const total = (conn: unknown): number | null => num(obj(conn)?.totalCount);
const login = (actor: unknown): string | null => str(obj(actor)?.login);
const todayOf = (now: Date) => now.toISOString().slice(0, 10);
const tenths = (x: number) => Math.round(x * 10) / 10;

/** A body as the cache keeps it: the first BODY_MAX characters (never half of a surrogate pair). */
export function cutBody(v: unknown): string | null {
  const s = str(v);
  if (s === null || s.length <= BODY_MAX) return s;
  const cut = s.slice(0, BODY_MAX);
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
}

/** Hours between two timestamps, to a tenth; null when one is missing. */
function hours(from: unknown, to: unknown): number | null {
  const a = Date.parse(String(from ?? "")), b = Date.parse(String(to ?? ""));
  return Number.isNaN(a) || Number.isNaN(b) ? null : tenths(Math.max(0, b - a) / 3_600_000);
}

const display = (repo: string | null, number: unknown, title: unknown) =>
  `${repo ?? ""}${num(number) !== null ? `#${number}` : ""} ${String(title ?? "")}`.trim();

function finish(entity: string, id: string, shown: string, fields: Record<string, any>, version: string | null, now: Date): RecordData {
  const status = githubStatus(entity, fields, todayOf(now));
  if (status !== null) fields.status = status;
  return recordData(id, shown, { fields, status, version });
}

function repoParts(node: Node): { repo: string | null; repo_id: string | null } {
  const r = obj(node.repository);
  return { repo: str(r?.nameWithOwner), repo_id: str(r?.id) };
}

const REVIEWS: Record<string, string> = { APPROVED: REVIEW.approved, CHANGES_REQUESTED: REVIEW.changes, REVIEW_REQUIRED: REVIEW.required };
const ROLLUP: Record<string, string> = { SUCCESS: CHECKS.passing, ERROR: CHECKS.failing, FAILURE: CHECKS.failing, PENDING: CHECKS.pending, EXPECTED: CHECKS.pending };

/** A requested reviewer: a person's login, or a team as `org/team`. */
function reviewer(r: unknown): string | null {
  const x = obj(r);
  if (!x) return null;
  return str(x.login) ?? str(x.combinedSlug) ?? str(x.slug);
}

export function issueFromNode(node: Node, opts: NormalizeOpts = {}): RecordData {
  const now = opts.now ?? new Date();
  const { repo, repo_id } = repoParts(node);
  const milestone = obj(node.milestone), summary = obj(node.subIssuesSummary);
  const fields: Record<string, any> = {
    repo, repo_id, number: num(node.number), title: str(node.title), body: cutBody(node.body), state: lower(node.issueState ?? node.state),
    state_reason: lower(node.stateReason), author: login(node.author),
    assignees: joinList(nodesOf(node.assignees).map(login).filter((x): x is string => x !== null)),
    labels: joinList(nodesOf(node.labels).map((l) => str(l.name)).filter((x): x is string => x !== null)),
    labels_list: nodesOf(node.labels).map((l) => str(l.name)).filter((x): x is string => x !== null),
    milestone: str(milestone?.title), milestone_id: str(milestone?.id), type: str(obj(node.issueType)?.name),
    parent_id: str(obj(node.parent)?.id), sub_issues_done: num(summary?.completed), sub_issues_total: num(summary?.total),
    comments: total(node.comments), created: day(node.createdAt), updated: day(node.updatedAt), closed: day(node.closedAt),
    url: str(node.url), database_id: str(node.fullDatabaseId),
  };
  return finish("Issue", String(node.id), display(repo, node.number, node.title), fields, str(node.updatedAt), now);
}

export function pullFromNode(node: Node, opts: NormalizeOpts = {}): RecordData {
  const now = opts.now ?? new Date();
  const { repo, repo_id } = repoParts(node);
  const milestone = obj(node.milestone);
  const state = lower(node.pullState ?? node.state);
  const closing = nodesOf(node.closingIssuesReferences);
  const fields: Record<string, any> = {
    repo, repo_id, number: num(node.number), title: str(node.title), body: cutBody(node.body), state,
    author: login(node.author), draft: typeof node.isDraft === "boolean" ? node.isDraft : null, head: str(node.headRefName),
    base: str(node.baseRefName), head_sha: str(node.headRefOid),
    review: "reviewDecision" in node ? (REVIEWS[String(node.reviewDecision)] ?? REVIEW.none) : null,
    reviewers: joinList(nodesOf(node.reviewRequests).map((r) => reviewer(r.requestedReviewer)).filter((x): x is string => x !== null)),
    checks: "statusCheckRollup" in node ? (ROLLUP[String(obj(node.statusCheckRollup)?.state)] ?? CHECKS.none) : null,
    assignees: joinList(nodesOf(node.assignees).map(login).filter((x): x is string => x !== null)),
    labels: joinList(nodesOf(node.labels).map((l) => str(l.name)).filter((x): x is string => x !== null)),
    labels_list: nodesOf(node.labels).map((l) => str(l.name)).filter((x): x is string => x !== null),
    milestone: str(milestone?.title), milestone_id: str(milestone?.id),
    closes: joinList(closing.map((i) => {
      const other = str(obj(i.repository)?.nameWithOwner);
      return `${other && other !== repo ? other : ""}#${i.number}`;
    })),
    closes_ids: joinList(closing.map((i) => str(i.id)).filter((x): x is string => x !== null)),
    additions: num(node.additions), deletions: num(node.deletions), changed_files: num(node.changedFiles), commits: total(node.commits),
    created: day(node.createdAt), updated: day(node.updatedAt), merged: day(node.mergedAt), closed: day(node.closedAt),
    merged_by: login(node.mergedBy),
    open_hours: state === "open" ? null : hours(node.createdAt, node.mergedAt ?? node.closedAt),
    url: str(node.url), database_id: str(node.fullDatabaseId), author_association: str(node.authorAssociation),
  };
  Object.assign(fields, itemKeyFields({ branch: fields.head, title: node.title, body: node.body, association: node.authorAssociation }, opts));
  return finish("PullRequest", String(node.id), display(repo, node.number, node.title), fields, str(node.updatedAt), now);
}

/** `item_keys`, `closes_keys` (keys), `item_rows`, `closes_rows` (row ids of item addresses), as ", "-joined text. The
 *  full body is read, not the cut one. A pull request of an author outside the repository names nothing (`authorNamesItems`):
 *  the four fields stay null. `association`: absent for a caller that knows no author (every key is read). */
export function itemKeyFields(source: { branch?: unknown; title?: unknown; body?: unknown; association?: unknown }, opts: NormalizeOpts): Record<string, string | null> {
  const prefixes = [...(opts.prefixes ?? [])], origins = [...(opts.origins ?? [])];
  const none = { item_keys: null, closes_keys: null, item_rows: null, closes_rows: null };
  if (!prefixes.length && !origins.length) return none;
  if ("association" in source && !authorNamesItems(source.association, opts)) return none;
  const scan = parseKeys({ branch: str(source.branch), title: str(source.title), body: str(source.body) }, { prefixes, origins });
  return {
    item_keys: joinList(scan.keys), closes_keys: joinList(scan.closes.filter((k) => scan.keys.includes(k))),
    item_rows: joinList(scan.rows), closes_rows: joinList(scan.closes.filter((k) => scan.rows.includes(k))),
  };
}

/** Open and closed counts, and the percent closed (rounded down, so 100 means all closed); null without any. */
function progress(open: number | null, closed: number | null): number | null {
  if (open === null || closed === null || open + closed === 0) return null;
  return Math.floor((closed * 100) / (open + closed));
}

export function milestoneFromNode(node: Node, opts: NormalizeOpts = {}): RecordData {
  const now = opts.now ?? new Date();
  const { repo, repo_id } = repoParts(node);
  const add = (a: number | null, b: number | null) => (a === null && b === null ? null : (a ?? 0) + (b ?? 0));
  const open = add(total(node.openIssues), total(node.openPullRequests));
  const closed = add(total(node.closedIssues), total(node.closedPullRequests));
  const fields: Record<string, any> = {
    repo, repo_id, title: str(node.title), description: str(node.description), due: day(node.dueOn), state: lower(node.milestoneState ?? node.state),
    number: num(node.number), open_issues: open, closed_issues: closed, progress: progress(open, closed), url: str(node.url),
  };
  return finish("Milestone", String(node.id), milestoneName(repo, node.title), fields, str(node.updatedAt), now);
}

const milestoneName = (repo: string | null, title: unknown) => [repo, str(title) ?? "Milestone"].filter(Boolean).join(": ");

export function repositoryFromNode(node: Node, opts: NormalizeOpts = {}): RecordData {
  const now = opts.now ?? new Date();
  const fields: Record<string, any> = {
    full_name: str(node.nameWithOwner), description: str(node.description), url: str(node.url),
    private: typeof node.isPrivate === "boolean" ? node.isPrivate : null, archived: typeof node.isArchived === "boolean" ? node.isArchived : null,
    default_branch: str(obj(node.defaultBranchRef)?.name), language: str(obj(node.primaryLanguage)?.name),
    topics: joinList(nodesOf(node.repositoryTopics).map((t) => str(obj(t.topic)?.name)).filter((x): x is string => x !== null)),
    open_issues: total(node.openIssues), open_pull_requests: total(node.openPullRequests), stars: num(node.stargazerCount),
    pushed: day(node.pushedAt), database_id: str(node.fullDatabaseId), owner: login(node.owner), name: str(node.repoName ?? node.name),
  };
  return finish("Repository", String(node.id), fields.full_name ?? "", fields, str(node.updatedAt), now);
}

/** The REST id of a run, from its address (`…/actions/runs/<id>`): GraphQL's `databaseId` is a 32-bit Int, too small. */
const runIdOf = (url: unknown) => /\/actions\/runs\/(\d+)/.exec(String(url ?? ""))?.[1] ?? null;

export function workflowRunFromNode(node: Node, opts: NormalizeOpts = {}): RecordData {
  const now = opts.now ?? new Date();
  const suite = obj(node.checkSuite) ?? {};
  const { repo, repo_id } = repoParts(suite);
  const status = lower(suite.status);
  const fields: Record<string, any> = {
    repo, repo_id, workflow: str(obj(node.workflow)?.name), title: str(node.displayTitle), number: num(node.runNumber),
    branch: str(obj(suite.branch)?.name), event: str(node.event), actor: login(suite.creator), commit: str(obj(suite.commit)?.oid),
    workflow_file: fileName(obj(node.file)?.path), run_status: status, conclusion: lower(suite.conclusion), started: day(node.createdAt),
    // GraphQL gives only the first attempt's start: after a re-run the time from it is not the run's time.
    minutes: status === "completed" && (num(node.runAttempt) ?? 1) <= 1 ? minutes(node.createdAt, node.updatedAt) : null,
    attempt: num(node.runAttempt), url: str(node.url),
    database_id: runIdOf(node.url),
  };
  return finish("WorkflowRun", String(node.id), runName(repo, fields.workflow, node.runNumber), fields, str(node.updatedAt), now);
}

/** The file name of a workflow (`ci.yml`) from its path (`.github/workflows/ci.yml`, maybe with `@ref` after it). */
export function fileName(path: unknown): string | null {
  const p = str(path);
  if (!p) return null;
  const name = p.split("@")[0].split("/").pop() ?? "";
  return name || null;
}

/** GitHub stops a workflow run after 35 days. A longer time is not a run time. */
export const MAX_RUN_MINUTES = 35 * 24 * 60;

/** The minutes a completed run took, to a tenth: from its start to its last change. Null when one time is missing, and
 *  null when the answer is not possible. GitHub gives no end time of a run. `updatedAt` is the end for a new run, but
 *  GitHub changes it again later (a re-run, a deleted log), so an old run can show months. No value is better than a
 *  wrong one. */
function minutes(from: unknown, to: unknown): number | null {
  const a = Date.parse(String(from ?? "")), b = Date.parse(String(to ?? ""));
  if (Number.isNaN(a) || Number.isNaN(b)) return null;
  const m = Math.max(0, b - a) / 60_000;
  return m > MAX_RUN_MINUTES ? null : tenths(m);
}

const runName = (repo: string | null, workflow: unknown, number: unknown) =>
  [repo, str(workflow) ?? "Workflow", num(number) !== null ? `#${number}` : null].filter(Boolean).join(" ");

export function releaseFromNode(node: Node, opts: NormalizeOpts = {}): RecordData {
  const now = opts.now ?? new Date();
  const { repo, repo_id } = repoParts(node);
  const fields: Record<string, any> = {
    repo, repo_id, name: str(node.name), tag: str(node.tagName), notes: cutBody(node.description),
    draft: typeof node.isDraft === "boolean" ? node.isDraft : null, prerelease: typeof node.isPrerelease === "boolean" ? node.isPrerelease : null,
    published: day(node.publishedAt), author: login(node.author), url: str(node.url),
  };
  return finish("Release", String(node.id), [repo, fields.name ?? fields.tag].filter(Boolean).join(" "), fields, str(node.updatedAt), now);
}

const FROM_NODE: Record<string, (node: Node, opts: NormalizeOpts) => RecordData> = {
  Repository: repositoryFromNode, Issue: issueFromNode, PullRequest: pullFromNode, Milestone: milestoneFromNode,
  WorkflowRun: workflowRunFromNode, Release: releaseFromNode,
};

/** One node of any kind → its entity and record; null for a null node, a node without an id, or an unknown kind. */
export function normalizeNode(node: unknown, opts: NormalizeOpts = {}): { entity: string; record: RecordData } | null {
  const n = obj(node);
  const entity = n ? TYPENAMES[String(n.__typename)] : undefined;
  if (!n || !entity || !str(n.id)) return null;
  return { entity, record: FROM_NODE[entity](n, opts) };
}

/** The answer of a `nodes` request for records of one kind, in the order of `ids`. A null node, or one of another
 *  kind, is a gone record under the id that was asked for. The id of a found record is the one GraphQL gives, which can
 *  differ from a legacy id that was asked for. */
export function recordsOfNodes(entity: string, ids: string[], nodes: unknown[], opts: NormalizeOpts = {}): RecordData[] {
  return ids.map((id, i) => {
    const found = normalizeNode(nodes[i], opts);
    return found && found.entity === entity ? found.record : recordData(id, "", { deleted: true });
  });
}

// ── REST ──

/** `owner/name` from a REST or web address of a repository's object. */
export function repoOfUrl(url: unknown): string | null {
  const m = /^https:\/\/(?:api\.github\.com\/repos|github\.com)\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)(?:\/|$)/.exec(String(url ?? ""));
  return m ? `${m[1]}/${m[2]}` : null;
}

/** The repository a REST object belongs to, when the caller knows it (REST lists hold only addresses). */
export interface RestRepo {
  full_name: string;
  node_id?: string | null;
}

const restLogins = (users: unknown) => joinList(((Array.isArray(users) ? users : []) as unknown[]).map(login).filter((x): x is string => x !== null));
const restLabelList = (labels: unknown) => ((Array.isArray(labels) ? labels : []) as unknown[])
  .map((l) => (typeof l === "string" ? l : str(obj(l)?.name))).filter((x): x is string => x !== null && x !== "");
const restLabels = (labels: unknown) => joinList(restLabelList(labels));

/** One item of `GET /repos/{owner}/{repo}/issues` (or a webhook's `issue`). The list holds pull requests too (the
 *  `pull_request` key): such an item gives a partial PullRequest record (no branch, review, checks or counts). An
 *  issue's `parent_id` is null here (REST gives only a REST address of the parent). `node`: the REST `node_id`, to read
 *  the record with `nodes(ids:)`. */
export function issueFromRest(raw: Node, opts: NormalizeOpts & { repo?: RestRepo } = {}): { entity: "Issue" | "PullRequest"; node: string; partial: boolean; updatedAt: string | null; record: RecordData } {
  const now = opts.now ?? new Date();
  const repo = opts.repo?.full_name ?? repoOfUrl(raw.repository_url) ?? repoOfUrl(raw.html_url);
  const pr = obj(raw.pull_request);
  const milestone = obj(raw.milestone), summary = obj(raw.sub_issues_summary);
  const fields: Record<string, any> = {
    repo, repo_id: opts.repo?.node_id ?? null, number: num(raw.number), title: str(raw.title), body: cutBody(raw.body),
    state: pr && pr.merged_at ? "merged" : lower(raw.state), author: login(raw.user), assignees: restLogins(raw.assignees),
    labels: restLabels(raw.labels), labels_list: restLabelList(raw.labels), milestone: str(milestone?.title), milestone_id: str(milestone?.node_id),
    created: day(raw.created_at), updated: day(raw.updated_at), closed: day(raw.closed_at), url: str(raw.html_url),
    database_id: raw.id !== undefined && raw.id !== null ? String(raw.id) : null,
  };
  const node = String(raw.node_id ?? "");
  let entity: "Issue" | "PullRequest" = "Issue";
  if (pr) {
    entity = "PullRequest";
    Object.assign(fields, { draft: typeof raw.draft === "boolean" ? raw.draft : null, merged: day(pr.merged_at) });
  } else {
    Object.assign(fields, { state_reason: lower(raw.state_reason), type: str(obj(raw.type)?.name), parent_id: null,
      sub_issues_done: num(summary?.completed), sub_issues_total: num(summary?.total), comments: num(raw.comments) });
  }
  const record = finish(entity, node, display(repo, raw.number, raw.title), fields, str(raw.updated_at), now);
  return { entity, node, partial: entity === "PullRequest", updatedAt: str(raw.updated_at), record };
}

/** A pull request from REST (`GET /repos/{o}/{r}/pulls/{n}`) or a webhook's `pull_request`. Partial: no review
 *  decision, checks or closing issues (GraphQL only); `reviewers` are the pending requests. */
export function pullFromRest(raw: Node, opts: NormalizeOpts & { repo?: RestRepo } = {}): RecordData {
  const now = opts.now ?? new Date();
  const base = obj(raw.base), head = obj(raw.head);
  const repo = opts.repo?.full_name ?? str(obj(base?.repo)?.full_name) ?? repoOfUrl(raw.html_url);
  const milestone = obj(raw.milestone);
  const state = raw.merged === true || raw.merged_at ? "merged" : lower(raw.state);
  const teams = ((Array.isArray(raw.requested_teams) ? raw.requested_teams : []) as unknown[]).map(obj)
    .map((t) => (t && str(t.slug) && repo ? `${repo.split("/")[0]}/${t.slug}` : null)).filter((x): x is string => x !== null);
  const fields: Record<string, any> = {
    repo, repo_id: opts.repo?.node_id ?? str(obj(base?.repo)?.node_id), number: num(raw.number), title: str(raw.title),
    body: cutBody(raw.body), state, author: login(raw.user), draft: typeof raw.draft === "boolean" ? raw.draft : null,
    head: str(head?.ref), base: str(base?.ref), head_sha: str(head?.sha),
    reviewers: joinList([...((restLogins(raw.requested_reviewers) ?? "").split(", ").filter(Boolean)), ...teams]),
    assignees: restLogins(raw.assignees), labels: restLabels(raw.labels), labels_list: restLabelList(raw.labels), milestone: str(milestone?.title), milestone_id: str(milestone?.node_id),
    additions: num(raw.additions), deletions: num(raw.deletions), changed_files: num(raw.changed_files), commits: num(raw.commits),
    created: day(raw.created_at), updated: day(raw.updated_at), merged: day(raw.merged_at), closed: day(raw.closed_at),
    merged_by: login(raw.merged_by), open_hours: state === "open" ? null : hours(raw.created_at, raw.merged_at ?? raw.closed_at),
    url: str(raw.html_url), database_id: raw.id !== undefined && raw.id !== null ? String(raw.id) : null,
    author_association: str(raw.author_association),
  };
  Object.assign(fields, itemKeyFields({ branch: fields.head, title: raw.title, body: raw.body, association: raw.author_association }, opts));
  return finish("PullRequest", String(raw.node_id ?? ""), display(repo, raw.number, raw.title), fields, str(raw.updated_at), now);
}

/** A milestone from REST (`GET /repos/{o}/{r}/milestones`) or a webhook. Its `open_issues` and `closed_issues` are taken
 *  as counts of issues and pull requests (see MILESTONE_FIELDS). */
export function milestoneFromRest(raw: Node, opts: NormalizeOpts & { repo?: RestRepo } = {}): RecordData {
  const now = opts.now ?? new Date();
  const repo = opts.repo?.full_name ?? repoOfUrl(raw.html_url) ?? repoOfUrl(raw.url);
  const open = num(raw.open_issues), closed = num(raw.closed_issues);
  const fields: Record<string, any> = {
    repo, repo_id: opts.repo?.node_id ?? null, title: str(raw.title), description: str(raw.description), due: day(raw.due_on),
    state: lower(raw.state), number: num(raw.number), open_issues: open, closed_issues: closed, progress: progress(open, closed),
    url: str(raw.html_url),
  };
  return finish("Milestone", String(raw.node_id ?? ""), milestoneName(repo, raw.title), fields, str(raw.updated_at), now);
}

/** A repository from REST (`GET /installation/repositories`). Partial: REST's `open_issues_count` holds pull requests
 *  too, so both counts stay null; read the record with `nodes(ids:)` for them. */
export function repositoryFromRest(raw: Node, opts: NormalizeOpts = {}): RecordData {
  const now = opts.now ?? new Date();
  const fields: Record<string, any> = {
    full_name: str(raw.full_name), description: str(raw.description), url: str(raw.html_url),
    private: typeof raw.private === "boolean" ? raw.private : null, archived: typeof raw.archived === "boolean" ? raw.archived : null,
    default_branch: str(raw.default_branch), language: str(raw.language),
    topics: joinList(((Array.isArray(raw.topics) ? raw.topics : []) as unknown[]).map(str).filter((x): x is string => x !== null)),
    open_issues: null, open_pull_requests: null, stars: num(raw.stargazers_count), pushed: day(raw.pushed_at),
    database_id: raw.id !== undefined && raw.id !== null ? String(raw.id) : null, owner: login(raw.owner), name: str(raw.name),
  };
  return finish("Repository", String(raw.node_id ?? ""), fields.full_name ?? "", fields, str(raw.updated_at), now);
}

/** A workflow run from REST (`GET /repos/{o}/{r}/actions/runs`) or a webhook's `workflow_run`. The start is
 *  `run_started_at` (it resets on a re-run; GraphQL gives the first attempt's `createdAt`). */
export function workflowRunFromRest(raw: Node, opts: NormalizeOpts & { repo?: RestRepo } = {}): RecordData {
  const now = opts.now ?? new Date();
  const repository = obj(raw.repository);
  const repo = opts.repo?.full_name ?? str(repository?.full_name) ?? repoOfUrl(raw.html_url);
  const status = lower(raw.status);
  const started = raw.run_started_at ?? raw.created_at;
  const fields: Record<string, any> = {
    repo, repo_id: opts.repo?.node_id ?? str(repository?.node_id), workflow: str(raw.name), title: str(raw.display_title),
    number: num(raw.run_number), branch: str(raw.head_branch), event: str(raw.event), actor: login(raw.triggering_actor) ?? login(raw.actor),
    workflow_file: fileName(raw.path),
    commit: str(raw.head_sha), run_status: status, conclusion: lower(raw.conclusion), started: day(started),
    minutes: status === "completed" ? minutes(started, raw.updated_at) : null, attempt: num(raw.run_attempt), url: str(raw.html_url),
    database_id: raw.id !== undefined && raw.id !== null ? String(raw.id) : null,
  };
  return finish("WorkflowRun", String(raw.node_id ?? ""), runName(repo, fields.workflow, raw.run_number), fields, str(raw.updated_at), now);
}

/** A release from REST (`GET /repos/{o}/{r}/releases`) or a webhook's `release`. */
export function releaseFromRest(raw: Node, opts: NormalizeOpts & { repo?: RestRepo } = {}): RecordData {
  const now = opts.now ?? new Date();
  const repo = opts.repo?.full_name ?? repoOfUrl(raw.html_url);
  const fields: Record<string, any> = {
    repo, repo_id: opts.repo?.node_id ?? null, name: str(raw.name), tag: str(raw.tag_name), notes: cutBody(raw.body),
    draft: typeof raw.draft === "boolean" ? raw.draft : null, prerelease: typeof raw.prerelease === "boolean" ? raw.prerelease : null,
    published: day(raw.published_at), author: login(raw.author), url: str(raw.html_url),
  };
  return finish("Release", String(raw.node_id ?? ""), [repo, fields.name ?? fields.tag].filter(Boolean).join(" "), fields, str(raw.updated_at), now);
}

/** The record a webhook body carries, where one is useful (a quick look before the GraphQL read). null for other
 *  events. A pull request from a webhook is partial (no review, checks or closing issues). */
export function webhookRecord(event: string, body: unknown, opts: NormalizeOpts = {}): { entity: string; record: RecordData; partial: boolean } | null {
  const b = obj(body);
  if (!b) return null;
  const r = obj(b.repository);
  const repo = r && str(r.full_name) ? { full_name: String(r.full_name), node_id: str(r.node_id) } : undefined;
  const o = { ...opts, repo };
  switch (event) {
    case "issues": {
      const issue = obj(b.issue);
      if (!issue) return null;
      const x = issueFromRest(issue, o);
      return { entity: x.entity, record: x.record, partial: x.partial };
    }
    case "pull_request": case "pull_request_review": {
      const pr = obj(b.pull_request);
      return pr ? { entity: "PullRequest", record: pullFromRest(pr, o), partial: true } : null;
    }
    case "milestone": {
      const m = obj(b.milestone);
      return m ? { entity: "Milestone", record: milestoneFromRest(m, o), partial: false } : null;
    }
    case "workflow_run": {
      const run = obj(b.workflow_run);
      return run ? { entity: "WorkflowRun", record: workflowRunFromRest(run, o), partial: false } : null;
    }
    case "release": {
      const rel = obj(b.release);
      return rel ? { entity: "Release", record: releaseFromRest(rel, o), partial: false } : null;
    }
    default:
      return null;
  }
}
