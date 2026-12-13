/** Which webhook hints concern a GitHub connection (`Provider.hintsWanted`; review finding B5). A hint that is dropped
 *  here queues no sync: no alarm, no read of GitHub, no row write. On an "All repositories" installation most webhooks
 *  are about repositories that no board watches, so this is the cost rule of plan 4.7 for webhooks.
 *
 *  A webhook is wanted when:
 *  - it is about the installation (`installation.*`, `installation_repositories.*`), or its event is not one of the
 *    record events below (to be safe);
 *  - a record it names (a node other than a repository) is in the cache: a row links it, a picker or a step read it, or
 *    it is a milestone whose counts change;
 *  - a commit it names (`owner/repo@sha`: `status`, `check_suite`) is the head of a cached pull request, or an issue it
 *    names by number (`owner/repo#number`: deleted, transferred) is cached;
 *  - an "add new" automation adds items for records of its kind in its repository (or in every repository);
 *  - it is about a pull request and a "names the item" automation uses the connection (a pull request of any repository
 *    can name an item);
 *  - its repository is not one the connection knows yet (the list of repositories can be a day old).
 *  Workflow runs and releases have their own rule (stage3.ts `stage3HintsWanted`). Synchronous, database reads only. */
import type { Ctx } from "../../ctx";
import { type Db, ids } from "../../db/sql";
import type { IntegrationConnection } from "../../models";
import type { SyncHints } from "../base";
import { ANY_KIND_SQL } from "./entities";
import { namesItems, splitRef } from "./namedItems";
import { RepoIndex } from "./repos";
import { creatorRepos } from "./stage3";

/** The kind of record of a webhook event, or "refs" (a commit's checks), or null (not a record event). */
function kindOf(event: string): "Issue" | "PullRequest" | "Milestone" | "refs" | null {
  const name = event.split(".")[0];
  switch (name) {
    case "issues":
    case "sub_issues":
      return "Issue";
    case "pull_request":
    case "pull_request_review":
      return "PullRequest";
    case "milestone":
      return "Milestone";
    case "status":
    case "check_suite":
      return "refs";
    default:
      return null;
  }
}

/** What the refs of webhooks are compared with, for each connection, kept in memory while the database has no new write
 *  (`Db.writes`): the head commits of the cached pull requests, and the cached issue and pull request numbers
 *  (`<repo id>#<n>` and `<lower repo name>#<n>`). One scan builds each set; a burst of `status` and `check_suite` webhooks
 *  that no board wants then reads nothing. */
interface Known {
  writes: number;
  heads?: Set<string>;
  numbers?: Set<string>;
}
const KNOWN = new WeakMap<Db, Map<string, Known>>();

function known(ctx: Ctx, connId: string): Known {
  let byConn = KNOWN.get(ctx.db);
  if (!byConn) KNOWN.set(ctx.db, (byConn = new Map()));
  let k = byConn.get(connId);
  if (!k || k.writes !== ctx.db.writes) {
    if (k) byConn.clear(); // every entry is older than the write
    byConn.set(connId, (k = { writes: ctx.db.writes }));
  }
  return k;
}

function cachedHeads(ctx: Ctx, connId: string): Set<string> {
  const k = known(ctx, connId);
  k.heads ??= new Set(ctx.db.raw<{ v: unknown }>(`SELECT json_extract(fields, '$.head_sha') AS v FROM external_record
      WHERE connection_id = ? AND entity = 'PullRequest' AND deleted = 0`, connId).filter((r) => typeof r.v === "string" && r.v).map((r) => String(r.v)));
  return k.heads;
}

function cachedNumbers(ctx: Ctx, connId: string): Set<string> {
  const k = known(ctx, connId);
  if (!k.numbers) {
    k.numbers = new Set();
    for (const r of ctx.db.raw<{ n: unknown; id: unknown; repo: unknown }>(`SELECT json_extract(fields, '$.number') AS n,
        json_extract(fields, '$.repo_id') AS id, json_extract(fields, '$.repo') AS repo FROM external_record
        WHERE connection_id = ? AND entity IN ('Issue', 'PullRequest') AND deleted = 0`, connId)) {
      if (r.n === null || r.n === undefined) continue;
      const n = Number(r.n);
      if (typeof r.id === "string" && r.id) k.numbers.add(`${r.id}#${n}`);
      if (typeof r.repo === "string" && r.repo) k.numbers.add(`${r.repo.toLowerCase()}#${n}`);
    }
  }
  return k.numbers;
}

export function coreHintsWanted(ctx: Ctx, conn: IntegrationConnection, hints: SyncHints, provider = "github"): boolean {
  const events = hints.events ?? [];
  if (!events.length) return true;
  const kinds = new Set<string>();
  for (const e of events) {
    const k = kindOf(e);
    if (!k) return true; // the installation, or an event that this filter does not know
    kinds.add(k);
  }
  const index = new RepoIndex(conn.settings);
  const nodes = hints.nodes ?? [];
  const repoNode = nodes.find((n) => index.isRepoNode(n));
  const records = nodes.filter((n) => !index.isRepoNode(n));
  // A record the cache holds.
  if (records.length && ctx.db.value(`SELECT 1 FROM external_record WHERE connection_id = ? AND ${ANY_KIND_SQL} AND deleted = 0
      AND external_id IN (SELECT value FROM json_each(?)) LIMIT 1`, conn.id, ids(records)) !== undefined) return true;
  for (const ref of hints.refs ?? []) {
    const commit = splitRef(ref);
    if (commit && cachedHeads(ctx, conn.id).has(commit.sha)) return true;
    const issue = /^([^#@\s]+\/[^#@\s]+)#(\d+)$/.exec(ref);
    if (issue) {
      const repo = index.resolve(issue[1]);
      const numbers = cachedNumbers(ctx, conn.id);
      const n = Number(issue[2]);
      if ((repo?.node_id && numbers.has(`${repo.node_id}#${n}`)) || numbers.has(`${(repo?.name ?? issue[1]).toLowerCase()}#${n}`)) return true;
    }
  }
  // Without a known repository (a repository new to the installation) a record kind that anything watches is read.
  const repo = repoNode ? index.resolve(repoNode) : null;
  for (const kind of kinds) {
    if (kind === "refs") continue; // a commit matters only through a cached pull request (above)
    if (kind === "PullRequest" && namesItems(ctx, conn.id)) return true;
    const creators = creatorRepos(ctx, conn.id, kind, provider);
    if (creators === "all") return true;
    if (!creators.length) continue;
    if (!repo) return true;
    if (creators.some((name) => index.resolve(name)?.node_id === repo.node_id)) return true;
  }
  return false;
}
