/** The app's copy of the GitHub webhook hint parser, for a self-hosted server: there the webhook reaches the app, not
 *  the platform. It must give the same results as platform/src/integrations/githubHints.ts: both pass the cases in
 *  shared-cases/github-webhooks.json (app/test/githubHints.test.ts runs them here).
 *
 *  The rules, per event:
 *  - `issues`: the issue, its milestone, the event's own `milestone` (milestoned, demilestoned), the repository.
 *    `deleted` and `transferred` also give the issue as a ref `owner/repo#number`: an old issue's node id can be a
 *    legacy id that the cache does not hold.
 *  - `pull_request`: the pull request, its milestone, the event's own `milestone`, the repository.
 *  - `pull_request_review`: the pull request (not the review), the repository.
 *  - `check_suite`: the repository (its `pull_requests` carry no node id). `refs`: the head commit (`owner/repo@sha`).
 *  - `status`: the repository. `refs`: the commit.
 *  - `workflow_run`: the run, the repository. `refs`: the head commit.
 *  - `milestone`, `release`: the record, the repository.
 *  - `sub_issues`: the sub-issue, the parent issue, the repository.
 *  - `installation_repositories`: the repositories added and removed.
 *  - `installation`, `github_app_authorization` and any other event: no node.
 *  Order: as listed, without repeats. At most MAX_NODES nodes and MAX_REFS refs. `refs` is absent when empty.
 *  A ref is `owner/repo@sha` (a commit) or `owner/repo#number` (an issue).
 *
 *  Also `verifySignature`: the check of `X-Hub-Signature-256`. */
import { hex, hmacSha256, sameText } from "../crypto";

export const MAX_NODES = 100;
export const MAX_REFS = 20;

/** What a webhook tells the sync (the platform's `SyncHints`). */
export interface GithubHints {
  nodes: string[];
  events: string[];
  refs?: string[];
}

type Obj = Record<string, unknown>;

const obj = (v: unknown): Obj | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : null);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** A GraphQL node id: `I_kwDO…` today, base64 in older objects. Anything else counts as absent. */
const NODE_ID = /^[A-Za-z0-9_+/=-]{1,200}$/;
const NAME = /^[a-z_]{1,60}$/;
const FULL_NAME = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

function nodeOf(v: unknown): string | null {
  const id = obj(v)?.node_id;
  return typeof id === "string" && NODE_ID.test(id) ? id : null;
}

/** The installation that a webhook body names, as text, or null (an app-level event such as `ping`). */
export function installationOf(body: unknown): string | null {
  const id = obj(obj(body)?.installation)?.id;
  if (typeof id === "number" && Number.isSafeInteger(id) && id > 0) return String(id);
  if (typeof id === "string" && /^[1-9][0-9]{0,19}$/.test(id)) return id;
  return null;
}

/** The hints of one webhook. `event` is the header `X-GitHub-Event`. */
export function hintsOf(event: string, body: unknown): GithubHints {
  const b = obj(body) ?? {};
  if (!NAME.test(event)) return { nodes: [], events: [] };
  const action = typeof b.action === "string" && NAME.test(b.action) ? b.action : null;
  const nodes: string[] = [];
  const refs: string[] = [];
  const node = (v: unknown) => {
    const id = nodeOf(v);
    if (id && !nodes.includes(id) && nodes.length < MAX_NODES) nodes.push(id);
  };
  const ref = (r: string) => {
    if (!refs.includes(r) && refs.length < MAX_REFS) refs.push(r);
  };
  const repo = obj(b.repository);
  const full = typeof repo?.full_name === "string" && FULL_NAME.test(repo.full_name) ? repo.full_name : null;
  const commit = (sha: unknown) => {
    if (full && typeof sha === "string" && SHA.test(sha)) ref(`${full}@${sha}`);
  };
  const numbered = (n: unknown) => {
    if (full && typeof n === "number" && Number.isSafeInteger(n) && n > 0) ref(`${full}#${n}`);
  };

  switch (event) {
    case "issues":
      node(b.issue);
      node(obj(b.issue)?.milestone);
      node(b.milestone);
      node(repo);
      // The node id of an old issue can be a legacy id that the cache does not hold: name it by its number too.
      if (action === "deleted" || action === "transferred") numbered(obj(b.issue)?.number);
      break;
    case "pull_request":
      node(b.pull_request);
      node(obj(b.pull_request)?.milestone);
      node(b.milestone);
      node(repo);
      break;
    case "pull_request_review":
      node(b.pull_request);
      node(repo);
      break;
    case "check_suite":
      node(repo);
      commit(obj(b.check_suite)?.head_sha);
      break;
    case "status":
      node(repo);
      commit(b.sha);
      break;
    case "milestone":
      node(b.milestone);
      node(repo);
      break;
    case "workflow_run":
      node(b.workflow_run);
      node(repo);
      commit(obj(b.workflow_run)?.head_sha);
      break;
    case "sub_issues":
      node(b.sub_issue);
      node(b.parent_issue);
      node(repo);
      break;
    case "release":
      node(b.release);
      node(repo);
      break;
    case "installation_repositories":
      for (const r of list(b.repositories_added)) node(r);
      for (const r of list(b.repositories_removed)) node(r);
      break;
    default:
      break;
  }
  const out: GithubHints = { nodes, events: [action ? `${event}.${action}` : event] };
  if (refs.length) out.refs = refs;
  return out;
}

/** `X-Hub-Signature-256: sha256=<hex>`: HMAC-SHA256 of the raw body with the webhook secret, compared in constant time.
 *  `headers`: lowercase names (as `Provider.verifyWebhook` gets them) or a `Headers` object. False without a secret. */
export async function verifySignature(secret: string | null | undefined, headers: Record<string, string> | Headers,
  rawBody: Uint8Array | string): Promise<boolean> {
  const header = (headers instanceof Headers ? headers.get("x-hub-signature-256") : headers["x-hub-signature-256"]) ?? "";
  const sig = header.trim().toLowerCase();
  if (!secret || !/^sha256=[0-9a-f]{64}$/.test(sig)) return false;
  const body = typeof rawBody === "string" ? new TextEncoder().encode(rawBody) : rawBody;
  return sameText(`sha256=${hex(await hmacSha256(secret, body))}`, sig);
}
