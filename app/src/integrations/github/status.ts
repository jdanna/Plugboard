/** Statuses and events of GitHub records (github-integration-plan.md section 4.6, with the corrections of the fact
 *  check: an issue closed as duplicate has its own status; a null review decision or check rollup is "None").
 *
 *  `githubStatus` reads the normalized fields (graphql.ts), never GitHub's answer. `githubTransitions` replaces
 *  `Provider.transitions`: it includes the base rule (an event whose label is the new status) and adds the events that
 *  are not a status change. */
import type { Snapshot } from "../base";
import { CHECKS, ENTITIES, ISSUE_STATUS, MILESTONE_STATUS, PR_STATUS, RELEASE_STATUS, REVIEW, RUN_STATUS } from "./entities";

/** ", "-joined text → its values (trimmed, no empties). */
export function splitList(v: unknown): string[] {
  if (Array.isArray(v)) return v.map((x) => String(x ?? "").trim()).filter(Boolean);
  return String(v ?? "").split(",").map((s) => s.trim()).filter(Boolean);
}

/** Values → ", "-joined text, or null when there is none. */
export function joinList(values: Iterable<string>): string | null {
  const out = [...values].filter(Boolean);
  return out.length ? out.join(", ") : null;
}

const lower = (v: unknown) => String(v ?? "").toLowerCase();

/** A record's list field as its exact values: `<key>_list` (a JSON array, kept beside the ", "-joined text because a
 *  label name can hold a comma), else the text split at commas (a record cached before the list existed). */
export function listField(fields: Record<string, any> | null | undefined, key: string): string[] {
  const list = fields?.[`${key}_list`];
  if (Array.isArray(list)) return list.map((x) => String(x ?? "").trim()).filter(Boolean);
  return splitList(fields?.[key]);
}

/** Issue: Open; closed as completed (or with no reason) Done; not planned; duplicate. */
function issueStatus(fields: Record<string, any>): string | null {
  const state = lower(fields.state);
  if (state === "open") return ISSUE_STATUS.open;
  if (state !== "closed") return null;
  const reason = lower(fields.state_reason);
  if (reason === "not_planned") return ISSUE_STATUS.notPlanned;
  if (reason === "duplicate") return ISSUE_STATUS.duplicate;
  return ISSUE_STATUS.done;
}

/** Pull request, first match wins: Merged, Closed, Draft, Changes requested, Approved, Open. */
function pullStatus(fields: Record<string, any>): string | null {
  const state = lower(fields.state);
  if (state === "merged") return PR_STATUS.merged;
  if (state === "closed") return PR_STATUS.closed;
  if (state !== "open") return null;
  if (fields.draft === true) return PR_STATUS.draft;
  if (fields.review === REVIEW.changes) return PR_STATUS.changes;
  if (fields.review === REVIEW.approved) return PR_STATUS.approved;
  return PR_STATUS.open;
}

/** Milestone: Closed; Overdue when open with a due day before today; else Open. */
function milestoneStatus(fields: Record<string, any>, today: string): string | null {
  const state = lower(fields.state);
  if (state === "closed") return MILESTONE_STATUS.closed;
  if (state !== "open") return null;
  const due = String(fields.due ?? "");
  return due && due < today ? MILESTONE_STATUS.overdue : MILESTONE_STATUS.open;
}

/** Workflow run, from GitHub's `status` and `conclusion` (lowercase, REST and GraphQL alike). `action_required` counts
 *  as Failed: the run did not run, and a person must act. */
function runStatus(fields: Record<string, any>): string | null {
  const status = lower(fields.run_status);
  if (!status) return null;
  if (status === "in_progress") return RUN_STATUS.running;
  if (status !== "completed") return RUN_STATUS.queued; // queued, requested, waiting, pending
  switch (lower(fields.conclusion)) {
    case "success": return RUN_STATUS.succeeded;
    case "cancelled": return RUN_STATUS.cancelled;
    case "skipped": case "neutral": case "stale": return RUN_STATUS.skipped;
    default: return RUN_STATUS.failed; // failure, timed_out, startup_failure, action_required
  }
}

function releaseStatus(fields: Record<string, any>): string | null {
  if (fields.draft === true) return RELEASE_STATUS.draft;
  if (fields.prerelease === true) return RELEASE_STATUS.prerelease;
  return fields.draft === false ? RELEASE_STATUS.published : null;
}

/** The status label of a record (one of its spec's `statuses`), or null. `today`: an ISO day (Milestone's Overdue). */
export function githubStatus(entity: string, fields: Record<string, any>, today: string): string | null {
  switch (entity) {
    case "Issue": return issueStatus(fields);
    case "PullRequest": return pullStatus(fields);
    case "Milestone": return milestoneStatus(fields, today);
    case "WorkflowRun": return runStatus(fields);
    case "Release": return releaseStatus(fields);
    default: return null;
  }
}

const sameSet = (a: unknown, b: unknown) => {
  const x = new Set(splitList(a).map((s) => s.toLowerCase())), y = new Set(splitList(b).map((s) => s.toLowerCase()));
  return x.size === y.size && [...x].every((v) => y.has(v));
};
const sameLabels = (before: Record<string, any>, after: Record<string, any>) => sameSet(listField(before, "labels"), listField(after, "labels"));
const gained = (before: unknown, after: unknown) => {
  const old = new Set(splitList(before).map((s) => s.toLowerCase()));
  return splitList(after).some((v) => !old.has(v.toLowerCase()));
};

/** Named events between two snapshots (old is null for a new record). The base rule: each event whose label is the new
 *  status, when the status changed. The rest only between two known snapshots:
 *  - Issue and pull request: `reopened` (closed → open), `assigned` (the assignees changed), `labeled` (the labels
 *    changed), `milestoned` (the milestone changed, a removal too).
 *  - Pull request: `ready` (a draft no longer, still open), `review_requested` (a new name among the reviewers asked),
 *    `checks_failed` (checks became Failing), `checks_passed` (checks became Passing). Unknown checks (null: not read)
 *    give no event. */
export function githubTransitions(entity: string, old: Snapshot | null, nw: Snapshot): string[] {
  const spec = ENTITIES[entity];
  if (!spec) return [];
  const out: string[] = [];
  const after = nw.status;
  if (after && old?.status !== after) out.push(...Object.entries(spec.events).filter(([, label]) => label === after).map(([k]) => k));
  if (old === null) return out;
  const before = old.fields ?? {}, now = nw.fields ?? {};
  const add = (e: string) => {
    if (!out.includes(e)) out.push(e);
  };
  if (entity === "Issue" || entity === "PullRequest") {
    if (lower(before.state) === "closed" && lower(now.state) === "open") add("reopened");
    if (!sameSet(before.assignees, now.assignees)) add("assigned");
    if (!sameLabels(before, now)) add("labeled");
    if ((before.milestone_id ?? null) !== (now.milestone_id ?? null)) add("milestoned");
  }
  if (entity === "PullRequest") {
    if (before.draft === true && now.draft === false && lower(now.state) === "open") add("ready");
    if (gained(before.reviewers, now.reviewers)) add("review_requested");
    const was = before.checks ?? null, is = now.checks ?? null;
    if (was !== null && is !== was && is === CHECKS.failing) add("checks_failed");
    if (was !== null && is !== was && is === CHECKS.passing) add("checks_passed");
  }
  return out;
}
