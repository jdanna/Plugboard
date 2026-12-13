/** GitHub stage 3 (github-integration-plan.md): workflow runs and releases as records, the poll of their repositories,
 *  their imports, the sub-issues of an issue import, and what the installation's permissions allow.
 *
 *  Rules:
 *  - A workflow run needs the Actions permission (read); a release needs Contents (read). The installation's
 *    permissions (`settings.permissions`) decide. Without one, its kind is not read and not polled, and the sync shows no
 *    error. The connection page asks an owner to approve the new permissions in GitHub (`stage3Notice`).
 *  - The cost rule (plan 4.7): a repository that nobody watches costs nothing. The poll and the webhook hints of runs
 *    and releases reach only repositories where a board links records of the kind, or where an "add new" automation
 *    asks for them (`watchedKind`, `stage3HintsWanted`).
 *  - Plugboard never publishes a release and never asks for the "Workflows" permission (`createDraftRelease`).
 *
 *  `index.ts` calls these functions from small hooks. They reach the provider's own parts through `Stage3Host`. */
import type { Ctx } from "../../ctx";
import { ids } from "../../db/sql";
import { typesWith } from "../../fields/base";
import type { IntegrationConnection } from "../../models";
import { type Choice, type ConnectionDetails, IntegrationError, type LightHit, type RecordData, type RemoteChange, type SyncHints, sinceAt } from "../base";
import type { Api, ApiResponse } from "../http";
import { ANY_KIND_SQL, RUN_STATUS } from "./entities";
import { MAX_RUN_MINUTES, REPO_RELEASES_QUERY, SUB_ISSUES_QUERY, fileName, normalizeNode, releaseFromRest, repoVars, workflowRunFromRest } from "./graphql";
import { normalizeOpts } from "./namedItems";
import { RepoIndex } from "./repos";
import { splitList } from "./status";

type Obj = Record<string, any>;
const obj = (v: unknown): Obj | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : null);
const text = (v: unknown) => (v === null || v === undefined ? "" : String(v).trim());
const lower = (v: unknown) => text(v).toLowerCase();
const time = (v: unknown) => {
  const t = Date.parse(String(v ?? ""));
  return Number.isNaN(t) ? null : t;
};
const PAGE = 100;
/** Pages of runs one import reads from one repository (GitHub's run lists give at most 1,000 results). */
const RUN_PAGES = 10;
/** Repositories of one kind that one sync polls; the next sync goes on with the rest. */
export const POLL_REPOS_STAGE3 = 20;

/** One repository the installation reaches (`settings.repos`). */
interface Repo {
  id: number;
  node_id: string;
  name: string;
}

/** The parts of the provider that stage 3 uses. */
export interface Stage3Host {
  call(api: Api, method: string, path: string, opts?: { params?: Obj | null; json?: unknown; headers?: Record<string, string>; ok?: number[] }): Promise<ApiResponse>;
  gql(api: Api, query: string, variables: Obj): Promise<{ data: Obj | null; errors: Obj[] }>;
  /** A query that reads issues, without `issueType` when the connection may not read it. */
  gqlIssues(api: Api, query: string, variables: Obj): Promise<{ data: Obj | null; errors: Obj[] }>;
  fetch(api: Api, entity: string, list: string[]): Promise<RecordData[]>;
  readChanges(api: Api, list: string[], entities: Set<string>, start: string): Promise<RemoteChange[]>;
  installation(api: Api, installationId: string): Promise<Obj>;
  repos(settings: Obj | null | undefined): Repo[];
  repo(api: Api, name: unknown): Repo;
  /** An issue of a number: its REST id, its node id and its repository. null: no such issue. */
  issueByRef(api: Api, value: string, repo: string): Promise<{ repo: string; number: number; id: number; node: string } | null>;
  /** The minutes between polls (30 at least while webhooks bring the changes): the core poll's rule. */
  pollDue(api: Api, cursor: Obj, now: Date): boolean;
}

// ── Permissions ──

/** The permission each stage 3 kind needs to be read. */
export const STAGE3_PERMISSION: Record<string, "actions" | "contents"> = { WorkflowRun: "actions", Release: "contents" };
/** What stage 3 asks for: Actions and Contents, read and write. Never "Workflows" (`workflows`). */
const WANTED: { key: "actions" | "contents"; label: string; kinds: string }[] = [
  { key: "actions", label: "Actions", kinds: "Workflow runs, and the step that starts a workflow" },
  { key: "contents", label: "Contents", kinds: "Releases" },
];
const LEVEL: Record<string, number> = { read: 1, write: 2 };

/** The installation's level of a permission: 0 none, 1 read, 2 write. */
export function permissionLevel(settings: Obj | null | undefined, key: string): number {
  return LEVEL[text(obj(settings?.permissions)?.[key])] ?? 0;
}

/** Whether the connection may read records of `entity`. True for every kind outside stage 3. */
export function kindReadable(settings: Obj | null | undefined, entity: string): boolean {
  const key = STAGE3_PERMISSION[entity];
  return !key || permissionLevel(settings, key) >= 1;
}

/** Whether the `nodes` query asks for workflow runs and releases. */
export function readsStage3(settings: Obj | null | undefined): boolean {
  return Object.keys(STAGE3_PERMISSION).some((e) => kindReadable(settings, e));
}

/** Stage 3 write access from the installation's permissions: Actions write starts workflows (the write target
 *  `workflows`, and the runs it links); Contents write creates draft releases. Issues write also adds sub-issues. */
export function stage3Access(perms: Obj | null | undefined, out: Set<string>): Set<string> {
  const p = obj(perms) ?? {};
  if (p.actions === "write") out.add("workflows").add("WorkflowRun");
  if (p.contents === "write") out.add("Release");
  return out;
}

/** The stage 3 permissions that the installation lacks, for people. */
export function missingPermissions(settings: Obj | null | undefined): { label: string; kinds: string }[] {
  return WANTED.filter((w) => permissionLevel(settings, w.key) < 2).map((w) => ({ label: w.label, kinds: w.kinds }));
}

/** The connection page while a stage 3 permission is missing: a fact that names what waits, and the link to the
 *  installation's page in GitHub, where an owner approves the new permissions. */
export function stage3Notice(details: ConnectionDetails, settings: Obj | null | undefined, installationUrl: string | null): ConnectionDetails {
  const missing = missingPermissions(settings);
  if (!missing.length) return details;
  details.facts.push({ label: "Not available until approved", value: `${missing.map((m) => `${m.kinds} (${m.label}: read and write)`).join("; ")}. ` +
    "An owner of the GitHub account must approve the new permissions in GitHub." });
  if (installationUrl) details.link = { label: "Approve the new permissions in GitHub", url: installationUrl };
  return details;
}

/** The message of a step that needs a permission the installation lacks. */
export function permissionRefusal(what: string, permission: string): IntegrationError {
  return new IntegrationError(`GitHub: the installation may not ${what}. An owner of the GitHub account must approve the new permissions ` +
    `(${permission}: read and write) in GitHub: open the connection in Settings → Integrations and choose “Approve the new permissions in GitHub”.`);
}

/** Read the installation again (an owner approved new permissions): keep its permissions and what they let the
 *  connection change. */
export async function refreshInstallation(host: Stage3Host, api: Api, writeAccess: (perms: Obj) => Set<string>, entities: Obj, targets: Obj): Promise<void> {
  const id = text(api.settings.installation_id);
  if (!id) return;
  const inst = await host.installation(api, id);
  api.scratch.set("github_installation", inst);
  const perms = obj(inst.permissions) ?? {};
  api.settings.permissions = perms;
  const writable = [...writeAccess(perms)].filter((k) => k in entities || k in targets).sort();
  api.settings.writable = writable;
  api.ctx.db.run(`UPDATE integration_connection SET settings = json_set(COALESCE(NULLIF(settings, ''), '{}'), '$.permissions', json(?), '$.writable', json(?))
    WHERE id = ?`, JSON.stringify(perms), JSON.stringify(writable), api.connId);
}

// ── Who watches what (the cost rule) ──

/** The repository filter of a record-created trigger, wherever the automation keeps it. Empty: all. */
function triggerRepos(trigger: Obj): string[] {
  for (const holder of [trigger, obj(trigger.where), obj(trigger.filters), obj(trigger.extra)]) {
    const v = holder?.repositories;
    if (Array.isArray(v) && v.length) return v.map(text).filter(Boolean);
  }
  return [];
}

function parse(v: unknown): Obj {
  try {
    return obj(typeof v === "string" ? JSON.parse(v) : v) ?? {};
  } catch {
    return {};
  }
}

/** The record columns of the connection that link records of `entity`: their ids and boards. */
function kindColumns(ctx: Ctx, connId: string, entity: string): { id: string; board_id: string }[] {
  return ctx.db.raw<{ id: string; board_id: string }>(
    `SELECT f.id, f.board_id FROM field f JOIN board b ON b.id = f.board_id WHERE b.deleted_at IS NULL
       AND f.type IN (SELECT value FROM json_each(?)) AND json_extract(f.config, '$.connection_id') = ? AND json_extract(f.config, '$.entity') = ?`,
    ids(typesWith("linksRecords")), connId, entity);
}

/** The repositories that the "add new" automations of `entity` ask for: names (any case), or "all". */
export function creatorRepos(ctx: Ctx, connId: string, entity: string, provider: string): string[] | "all" {
  const out = new Set<string>();
  for (const row of ctx.db.raw<{ t: string }>(
    `SELECT a.trigger AS t FROM automation a JOIN field f ON f.id = json_extract(a.trigger, '$.field_id') JOIN board b ON b.id = a.board_id
      WHERE a.enabled = 1 AND b.deleted_at IS NULL AND f.board_id = a.board_id AND json_extract(a.trigger, '$.type') = ?
        AND json_extract(f.config, '$.connection_id') = ? AND json_extract(f.config, '$.entity') = ?`, `${provider}.record_created`, connId, entity)) {
    const only = triggerRepos(parse(row.t));
    if (!only.length) return "all";
    for (const r of only) out.add(r.toLowerCase());
  }
  return [...out];
}

/** The repositories whose records of `entity` the sync must poll: those of records that rows link, and those where an
 *  automation adds an item for each new record. Others cost nothing. */
export function watchedKind(api: Api, host: Stage3Host, entity: string, linked: Map<string, Set<string>>, provider = "github"): string[] {
  // Names resolve through the repositories' ids (repos.ts): a renamed repository stays watched.
  const index = new RepoIndex(api.settings);
  const out = new Set<string>();
  const add = (...values: unknown[]) => {
    for (const v of values) {
      const r = index.resolve(v);
      if (r) {
        out.add(r.name);
        return;
      }
    }
  };
  const linkedIds = [...(linked.get(entity) ?? [])];
  if (linkedIds.length) {
    for (const r of api.ctx.db.raw<{ repo: string | null; repo_id: string | null }>(
      `SELECT DISTINCT json_extract(fields, '$.repo') AS repo, json_extract(fields, '$.repo_id') AS repo_id FROM external_record
        WHERE connection_id = ? AND entity = ? AND external_id IN (SELECT value FROM json_each(?))`, api.connId, entity, ids(linkedIds))) add(r.repo_id, r.repo);
  }
  const creators = creatorRepos(api.ctx, api.connId, entity, provider);
  if (creators === "all") for (const r of host.repos(api.settings)) out.add(r.name);
  else creators.forEach((n) => add(n));
  return [...out].sort();
}

/** Whether webhook hints concern the connection (`Provider.hintsWanted`). Hints of workflow runs and releases only:
 *  wanted when the repository is watched for that kind (`watchedKind`'s rule), or when a hinted record is cached
 *  already. Every other event is wanted. */
export function stage3HintsWanted(ctx: Ctx, conn: IntegrationConnection, hints: SyncHints, repos: Repo[], provider = "github"): boolean {
  const events = hints.events ?? [];
  if (!events.length) return true;
  const kinds = new Set<string>();
  for (const e of events) {
    if (e.startsWith("workflow_run.") || e === "workflow_run") kinds.add("WorkflowRun");
    else if (e.startsWith("release.") || e === "release") kinds.add("Release");
    else return true;
  }
  // A commit's checks (`refs`) matter to linked pull requests.
  if (hints.refs?.length && kindColumns(ctx, conn.id, "PullRequest").length) return true;
  const nodes = hints.nodes ?? [];
  const repo = repos.find((r) => r.node_id && nodes.includes(r.node_id));
  for (const kind of kinds) {
    if (!kindReadable(conn.settings, kind)) continue;
    const cols = kindColumns(ctx, conn.id, kind);
    if (!cols.length) continue;
    if (!repo) return true; // a repository the connection does not know yet: read it, to be safe
    if (ctx.db.value(`SELECT 1 FROM external_record WHERE connection_id = ? AND entity = ? AND external_id IN (SELECT value FROM json_each(?)) LIMIT 1`,
      conn.id, kind, ids(nodes)) !== undefined) return true;
    const creators = creatorRepos(ctx, conn.id, kind, provider);
    if (creators === "all" || creators.includes(repo.name.toLowerCase())) return true;
    for (const col of cols) {
      const path = `$."${col.id}"`;
      if (ctx.db.value(`SELECT 1 FROM "row" r JOIN external_record e ON e.connection_id = ? AND e.entity = ? AND e.external_id = json_extract(r.data, ?)
          WHERE r.board_id = ? AND r.deleted_at IS NULL AND lower(json_extract(e.fields, '$.repo')) = ? LIMIT 1`,
        conn.id, kind, path, col.board_id, repo.name.toLowerCase()) !== undefined) return true;
    }
  }
  return false;
}

// ── The poll of runs and releases ──

/** Where the stage 3 poll of one repository stands (`cursor.s3.runs[<owner/name>]`): the day from which runs can still
 *  change (the oldest run not done, else the newest run's day), and the ETag of that exact address. */
interface RunCursor {
  day: string;
  etag?: string;
  etag_day?: string;
  /** The last poll read `POLL_RUN_PAGES` full pages: older runs of the window were not in them (GAPE-15). */
  more?: boolean;
}

/** Pages of runs one poll of a repository reads at most (100 each, newest first). */
export const POLL_RUN_PAGES = 5;
/** Open cached runs that one poll of a repository reads by id at most, when its pages did not reach them. */
export const OPEN_RUNS = 100;

/** The stage 3 poll: the watched repositories' recent runs (`GET /repos/{o}/{r}/actions/runs?created=>=<day>`) and
 *  releases (`GET /repos/{o}/{r}/releases`), each with an ETag (a 304 costs no record read). Changed records are read
 *  through GraphQL. It runs only when one of its kinds is wanted, readable and watched somewhere, so it is due on its own
 *  clock (`cursor.s3.polled_at`). */
export async function pollStage3(host: Stage3Host, api: Api, entities: Set<string>, next: Obj, linked: Map<string, Set<string>>, start: string,
  now: Date, force: boolean): Promise<{ changes: RemoteChange[]; more: boolean }> {
  const kinds = ["WorkflowRun", "Release"].filter((k) => entities.has(k) && kindReadable(api.settings, k));
  if (!kinds.length) return { changes: [], more: false };
  const watched = new Map(kinds.map((k) => [k, watchedKind(api, host, k, linked)] as const));
  if (![...watched.values()].some((list) => list.length)) return { changes: [], more: false };
  const s3: Obj = { ...(obj(next.s3) ?? {}) };
  if (!force && !host.pollDue(api, s3, now)) return { changes: [], more: false };
  const changes: RemoteChange[] = [];
  let more = false;
  const offsets: Obj = { ...(obj(s3.next) ?? {}) };
  const firstDay = new Date(time(s3.polled_at) ?? time(start) ?? now.getTime()).toISOString().slice(0, 10);
  for (const kind of kinds) {
    const list = watched.get(kind)!;
    const offset = Math.min(Math.max(0, Math.trunc(Number(offsets[kind])) || 0), list.length);
    const batch = list.slice(offset, offset + POLL_REPOS_STAGE3);
    const key = kind === "WorkflowRun" ? "runs" : "releases";
    const kept = (obj(s3[key]) ?? {}) as Obj;
    const state: Obj = {};
    for (const name of list) if (kept[name]) state[name] = kept[name];
    for (const name of batch) {
      try {
        if (kind === "WorkflowRun") {
          const rc: RunCursor = { ...(obj(state[name]) as RunCursor | null ?? { day: firstDay }) };
          changes.push(...(await pollRuns(host, api, name, rc, entities, start)));
          state[name] = rc;
        } else {
          const rc: Obj = { ...(obj(state[name]) ?? {}) };
          changes.push(...(await pollReleases(host, api, name, rc, entities, start)));
          state[name] = rc;
        }
      } catch (e) {
        if (!(e instanceof IntegrationError) || ![403, 404].includes(e.remoteStatus ?? 0)) throw e;
        // The repository left the installation, or GitHub refused the kind there (Actions turned off): skip it.
      }
    }
    s3[key] = state;
    if (offset + POLL_REPOS_STAGE3 < list.length) {
      offsets[kind] = offset + POLL_REPOS_STAGE3;
      more = true;
    } else delete offsets[kind];
  }
  if (Object.keys(offsets).length) s3.next = offsets;
  else delete s3.next;
  if (!more) s3.polled_at = now.toISOString();
  next.s3 = s3;
  return { changes, more };
}

/** Versions (GitHub's `updatedAt`) and fields the cache holds for these ids. */
function cachedOf(api: Api, list: string[]): Map<string, { version: string | null; fields: Obj }> {
  if (!list.length) return new Map();
  return new Map(api.ctx.db.raw<{ external_id: string; version: string | null; fields: unknown }>(
    `SELECT external_id, version, fields FROM external_record WHERE connection_id = ? AND ${ANY_KIND_SQL} AND external_id IN (SELECT value FROM json_each(?))`,
    api.connId, ids(list)).map((r) => [r.external_id, { version: r.version, fields: parse(r.fields) }]));
}

const listOf = (r: ApiResponse, key?: string): Obj[] => {
  const body = r.jsonOr(key ? {} : []);
  const list = key ? obj(body)?.[key] : body;
  return (Array.isArray(list) ? list : []).map(obj).filter((x): x is Obj => x !== null);
};

/** The ids of the cached runs of a repository that are not done (queued or in progress), except `seen`. */
function openRuns(host: Stage3Host, api: Api, name: string, seen: Set<string>): string[] {
  const repo = host.repos(api.settings).find((r) => r.name.toLowerCase() === name.toLowerCase());
  return api.ctx.db.raw<{ external_id: string }>(
    `SELECT external_id FROM external_record WHERE connection_id = ? AND entity = 'WorkflowRun' AND deleted = 0 AND status IN (?, ?)
       AND (json_extract(fields, '$.repo_id') = ? OR lower(json_extract(fields, '$.repo')) = ?) ORDER BY id LIMIT ?`,
    api.connId, RUN_STATUS.queued, RUN_STATUS.running, repo?.node_id ?? "", name.toLowerCase(), OPEN_RUNS + seen.size)
    .map((r) => r.external_id).filter((id) => !seen.has(id)).slice(0, OPEN_RUNS);
}

/** The runs of a repository created since `rc.day`, newest first: up to `POLL_RUN_PAGES` pages while each page is full. A
 *  run that is still open but older than the pages read is read by id when the cache holds it (GAPE-15): a busy
 *  repository can start more runs during a long run than one page holds. */
async function pollRuns(host: Stage3Host, api: Api, name: string, rc: RunCursor, entities: Set<string>, start: string): Promise<RemoteChange[]> {
  const sameAddress = Boolean(rc.etag) && rc.etag_day === rc.day;
  const runs: Obj[] = [];
  let etag: string | null = null;
  let full = false;
  for (let page = 1; page <= POLL_RUN_PAGES; page++) {
    const r = await host.call(api, "GET", `/repos/${name}/actions/runs`, {
      params: { created: `>=${rc.day}`, per_page: PAGE, exclude_pull_requests: true, ...(page > 1 ? { page } : {}) },
      headers: page === 1 && sameAddress ? { "If-None-Match": rc.etag! } : {}, ok: [304] });
    if (r.status === 304) {
      // The first page did not change. Open runs past the pages can still have changed: read them by id.
      const open = rc.more ? openRuns(host, api, name, new Set()) : [];
      return open.length ? host.readChanges(api, open, entities, start) : [];
    }
    const list = listOf(r, "workflow_runs");
    if (page === 1) etag = r.headers.get("etag");
    runs.push(...list);
    full = list.length >= PAGE;
    if (!full) break;
  }
  const cached = cachedOf(api, runs.map((x) => text(x.node_id)).filter(Boolean));
  const read = runs.filter((x) => text(x.node_id) && cached.get(text(x.node_id))?.version !== text(x.updated_at)).map((x) => text(x.node_id));
  if (full) {
    rc.more = true;
    read.push(...openRuns(host, api, name, new Set(runs.map((x) => text(x.node_id)))));
  } else delete rc.more;
  // The next window: from the oldest run that is not done (it can still change), else from the newest run's day.
  const open = runs.filter((x) => lower(x.status) !== "completed").map((x) => text(x.created_at).slice(0, 10)).filter(Boolean).sort();
  const days = runs.map((x) => text(x.created_at).slice(0, 10)).filter(Boolean).sort();
  const day = open[0] ?? days[days.length - 1] ?? rc.day;
  if (etag && day === rc.day) {
    rc.etag = etag;
    rc.etag_day = rc.day;
  } else delete rc.etag;
  if (day > rc.day) {
    rc.day = day;
    delete rc.etag;
    delete rc.etag_day;
  }
  return read.length ? host.readChanges(api, read, entities, start) : [];
}

async function pollReleases(host: Stage3Host, api: Api, name: string, rc: Obj, entities: Set<string>, start: string): Promise<RemoteChange[]> {
  const r = await host.call(api, "GET", `/repos/${name}/releases`, { params: { per_page: PAGE }, headers: rc.etag ? { "If-None-Match": String(rc.etag) } : {}, ok: [304] });
  if (r.status === 304) return [];
  const etag = r.headers.get("etag");
  if (etag) rc.etag = etag;
  else delete rc.etag;
  const list = listOf(r);
  // REST gives no `updated_at` of a release: compare what it gives with the cache.
  const cached = cachedOf(api, list.map((x) => text(x.node_id)).filter(Boolean));
  const read = list.filter((x) => {
    const id = text(x.node_id);
    if (!id) return false;
    const have = cached.get(id);
    if (!have) return true;
    const now = releaseFromRest(x, { repo: { full_name: name } }).fields;
    return ["name", "tag", "draft", "prerelease", "published"].some((k) => (have.fields[k] ?? null) !== (now[k] ?? null));
  }).map((x) => text(x.node_id));
  return read.length ? host.readChanges(api, read, entities, start) : [];
}

// ── Imports ──

/** REST `status` of a run list for one status label; null: filter after the read. */
const REST_STATUS: Record<string, string> = { [RUN_STATUS.succeeded]: "success", [RUN_STATUS.failed]: "completed", [RUN_STATUS.cancelled]: "cancelled",
  [RUN_STATUS.skipped]: "completed", [RUN_STATUS.running]: "in_progress", [RUN_STATUS.queued]: "queued" };

const dayOf = (v: unknown) => (/^\d{4}-\d{2}-\d{2}/.test(text(v)) ? text(v).slice(0, 10) : null);

/** The repositories an import reads: its `repositories` filter (those the connection reaches), else all. */
function importRepos(host: Stage3Host, api: Api, where: Obj): Repo[] {
  const all = host.repos(api.settings);
  const chosen = splitList(where.repositories).map((r) => r.toLowerCase());
  return chosen.length ? all.filter((r) => chosen.includes(r.name.toLowerCase())) : all;
}

/** Records of a stage 3 import: workflow runs (REST lists, then GraphQL for the records) or releases (GraphQL, newest
 *  first). `where`: `repositories`, `workflow` (a file name), `branch`, `statuses`, `since`. */
export async function listStage3(host: Stage3Host, api: Api, entity: string, where: Obj, after: any): Promise<[RecordData[], any]> {
  if (!kindReadable(api.settings, entity)) return [[], null];
  const repos = importRepos(host, api, where);
  const i = Math.max(0, Math.trunc(Number(after?.i)) || 0);
  if (i >= repos.length) return [[], null];
  const repo = repos[i];
  const since = dayOf(where.since);
  // The reader's local midnight of `since` when the web app sent it (`since_at`); else days compare in UTC as before.
  const from = since ? sinceAt({ since, since_at: where.since_at }) : null;
  const statuses: string[] = Array.isArray(where.statuses) ? where.statuses.map(String) : [];
  if (entity === "Release") {
    const { data } = await host.gql(api, REPO_RELEASES_QUERY, { ...repoVars(repo.name)!, first: PAGE, after: after?.after ?? null });
    const page = obj(data?.repository?.releases);
    let stop = false;
    const recs: RecordData[] = [];
    for (const n of (page?.nodes ?? []) as unknown[]) {
      const found = normalizeNode(n, normalizeOpts(api));
      if (!found || found.entity !== "Release") continue;
      if (since && (from ? !(Date.parse(text(obj(n)?.createdAt)) >= Date.parse(from)) : text(obj(n)?.createdAt).slice(0, 10) < since)) {
        stop = true; // newest first: the first older one ends the list
        break;
      }
      if (!statuses.length || statuses.includes(String(found.record.status))) recs.push(found.record);
    }
    const info = obj(page?.pageInfo);
    return [recs, !stop && info?.hasNextPage && info.endCursor ? { i, after: info.endCursor } : i + 1 < repos.length ? { i: i + 1 } : null];
  }
  if (entity !== "WorkflowRun") return [[], null];
  const page = Math.max(1, Math.trunc(Number(after?.page)) || 1);
  const workflow = text(where.workflow);
  const params: Obj = { per_page: PAGE, page, exclude_pull_requests: true };
  if (text(where.branch)) params.branch = text(where.branch);
  if (since) params.created = `>=${from ?? since}`;
  if (statuses.length === 1 && REST_STATUS[statuses[0]]) params.status = REST_STATUS[statuses[0]];
  const path = workflow ? `/repos/${repo.name}/actions/workflows/${encodeURIComponent(workflow)}/runs` : `/repos/${repo.name}/actions/runs`;
  const r = await host.call(api, "GET", path, { params, ok: [404] });
  // A workflow that this repository does not have: nothing here.
  const runs = r.status === 404 ? [] : listOf(r, "workflow_runs");
  const nodes = runs.map((x) => text(x.node_id)).filter(Boolean);
  let recs = nodes.length ? (await host.fetch(api, "WorkflowRun", nodes)).filter((x) => !x.deleted) : [];
  if (statuses.length) recs = recs.filter((x) => statuses.includes(String(x.status)));
  const next = runs.length >= PAGE && page < RUN_PAGES ? { i, page: page + 1 } : i + 1 < repos.length ? { i: i + 1 } : null;
  return [recs, next];
}

/** Repositories that one search of runs or releases reads, and the newest records it reads of each. */
const SEARCH_REPOS_STAGE3 = 5;
const SEARCH_NEWEST = 50;

/** The picker's search of workflow runs and releases (`Provider.searchLight`). GitHub has no search of them: the
 *  newest SEARCH_NEWEST of each repository are read (runs: one REST list; releases: one GraphQL page), the repositories
 *  together, and the words are matched here against the name, the title, the branch, the tag and the status. The
 *  repositories: the one that the text starts with (`owner/repo deploy`), else those whose name holds a word, then
 *  the first ones, SEARCH_REPOS_STAGE3 in all. Newest first. Nothing is stored: the pick reads the record. Without the
 *  permission, an error that says what to do (an empty list would look like "no runs"). */
export async function searchStage3(host: Stage3Host, api: Api, entity: string, q: string, limit: number): Promise<LightHit[]> {
  if (!kindReadable(api.settings, entity)) {
    throw permissionRefusal(entity === "WorkflowRun" ? "read workflow runs" : "read releases", entity === "WorkflowRun" ? "Actions" : "Contents");
  }
  const all = host.repos(api.settings);
  const named = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+):?\s*(.*)$/.exec(q.trim());
  const one = named ? all.find((r) => r.name.toLowerCase() === named[1].toLowerCase()) : undefined;
  const words = (one ? named![2] : q).toLowerCase().split(/\s+/).filter(Boolean);
  const holds = (r: Repo) => words.some((w) => r.name.toLowerCase().includes(w));
  const repos = one ? [one] : [...all.filter(holds), ...all.filter((r) => !holds(r))].slice(0, SEARCH_REPOS_STAGE3);
  const read = async (repo: Repo): Promise<RecordData[]> => {
    try {
      if (entity === "WorkflowRun") {
        const r = await host.call(api, "GET", `/repos/${repo.name}/actions/runs`, { params: { per_page: SEARCH_NEWEST, exclude_pull_requests: true }, ok: [403, 404] });
        return r.status >= 400 ? [] : listOf(r, "workflow_runs").map((x) => workflowRunFromRest(x, { repo: { full_name: repo.name, node_id: repo.node_id } }));
      }
      const { data } = await host.gql(api, REPO_RELEASES_QUERY, { ...repoVars(repo.name)!, first: SEARCH_NEWEST, after: null });
      return ((obj(data?.repository?.releases)?.nodes ?? []) as unknown[]).map((n) => normalizeNode(n)).filter((x) => x?.entity === "Release").map((x) => x!.record);
    } catch (e) {
      // The repository left the installation, or GitHub refused the kind there: the other repositories still answer.
      if (e instanceof IntegrationError && [403, 404].includes(e.remoteStatus ?? 0)) return [];
      throw e;
    }
  };
  const found = (await Promise.all(repos.map(read))).flat().filter((r) => r.id);
  const hay = (r: RecordData) => [r.display, r.fields.title, r.fields.branch, r.fields.event, r.fields.workflow_file, r.fields.tag, r.fields.name, r.status]
    .map((v) => text(v).toLowerCase()).join(" ");
  // A word that only chose the repositories matches through the name in `display`.
  const hits = found.filter((r) => words.every((w) => hay(r).includes(w)));
  hits.sort((a, b) => (time(b.version) ?? 0) - (time(a.version) ?? 0));
  return hits.slice(0, Math.max(1, limit)).map((r) => ({ id: r.id, name: r.display, status: r.status, url: text(r.fields.url) || null }));
}

/** Subitems of an issue import: the sub-issues of each issue (one level; `ImportChild.sameKind`). */
export async function subIssues(host: Stage3Host, api: Api, parents: string[], after: any): Promise<[RecordData[], any]> {
  const n = Math.max(0, Math.trunc(Number(after?.n)) || 0);
  if (n >= parents.length) return [[], null];
  const { data } = await host.gqlIssues(api, SUB_ISSUES_QUERY, { id: parents[n], first: PAGE, after: after?.after ?? null });
  const page = obj(obj(data?.node)?.subIssues);
  const recs = ((page?.nodes ?? []) as unknown[]).map((x) => normalizeNode(x, normalizeOpts(api))).filter((x) => x?.entity === "Issue").map((x) => x!.record);
  // GitHub's sub-issue names its parent; a copy that does not (an older answer) gets it here.
  for (const r of recs) if (!r.fields.parent_id) r.fields.parent_id = parents[n];
  const info = obj(page?.pageInfo);
  return [recs, info?.hasNextPage && info.endCursor ? { n, after: info.endCursor } : n + 1 < parents.length ? { n: n + 1 } : null];
}

/** The import's stage 3 filters on a new record: the workflow (its file name or its name) and the branch. */
export function matchesStage3(record: RecordData, where: Obj): boolean {
  const workflow = lower(where.workflow);
  if (workflow && lower(record.fields.workflow_file) !== workflow && lower(record.fields.workflow) !== workflow) return false;
  const branch = text(where.branch);
  if (branch && text(record.fields.branch) !== branch) return false;
  return true;
}

// ── Choices ──

/** `workflows` (value: the file name, as the dispatch takes it) and `branches` of the chosen repository (or the first
 *  ones). null: not a stage 3 list. */
export async function stage3Choices(host: Stage3Host, api: Api, kind: string, repos: string[]): Promise<Choice[] | null> {
  if (kind === "workflows") {
    if (permissionLevel(api.settings, "actions") < 1) return [];
    const out = new Map<string, Choice>();
    const listed = repos.slice(0, 10);
    const answers = await Promise.all(listed.map((repo) => host.call(api, "GET", `/repos/${repo}/actions/workflows`, { params: { per_page: PAGE }, ok: [403, 404] })));
    for (const [n, r] of answers.entries()) {
      const repo = listed[n];
      if (r.status >= 400) continue;
      for (const w of listOf(r, "workflows")) {
        const file = fileName(w.path);
        if (!file || out.has(file.toLowerCase()) || lower(w.state).startsWith("disabled")) continue;
        out.set(file.toLowerCase(), { value: file, label: text(w.name) || file, hint: repos.length > 1 ? repo : file });
      }
    }
    return [...out.values()].sort((a, b) => a.label.localeCompare(b.label));
  }
  if (kind === "branches") {
    // The import's filter names no repository: the branches of the first 10, each name once.
    const out = new Map<string, Choice>();
    const listed = repos.slice(0, 10);
    const answers = await Promise.all(listed.map((repo) => host.call(api, "GET", `/repos/${repo}/branches`, { params: { per_page: PAGE }, ok: [403, 404] })));
    for (const [n, r] of answers.entries()) {
      const repo = listed[n];
      if (r.status >= 400) continue;
      for (const b of listOf(r)) if (text(b.name) && !out.has(text(b.name))) out.set(text(b.name), { value: text(b.name), label: text(b.name), hint: repos.length > 1 ? repo : "" });
    }
    return [...out.values()];
  }
  return null;
}

// ── Writes ──

/** GitHub's answer to a release whose target changes workflow files, without the "Workflows" permission. */
const WORKFLOWS_REFUSAL = "GitHub refused the draft release. GitHub asks for the “Workflows” permission when the target commit changes " +
  "files in .github/workflows. Plugboard does not ask for that permission. Choose a target without workflow changes, or create this release in GitHub.";

/** A draft release (never published: `draft` is always true). Contents write. The record as GraphQL gives it, else as
 *  REST gave it (a draft can be out of reach of `nodes` for a moment). */
export async function createDraftRelease(host: Stage3Host, api: Api, values: Obj): Promise<RecordData & { partial?: boolean }> {
  if (permissionLevel(api.settings, "contents") < 2) throw permissionRefusal("create releases", "Contents");
  const repo = host.repo(api, values.repo);
  const tag = text(values.tag);
  if (!tag) throw new IntegrationError("A GitHub release needs a tag");
  if (tag.length > 255 || /[\s~^:?*[\\]|\.\.|^[-/.]|[/.]$|@\{/.test(tag)) throw new IntegrationError(`GitHub: '${tag}' is not a valid tag name`);
  const body: Obj = { tag_name: tag, draft: true };
  if (text(values.target)) body.target_commitish = text(values.target);
  if (text(values.name)) body.name = text(values.name).slice(0, 255);
  if (text(values.notes)) body.body = String(values.notes).slice(0, 125_000);
  let r: ApiResponse;
  try {
    r = await host.call(api, "POST", `/repos/${repo.name}/releases`, { json: body });
  } catch (e) {
    const status = e instanceof IntegrationError ? e.remoteStatus ?? 0 : 0;
    if (status === 403 || status === 404) throw new IntegrationError(WORKFLOWS_REFUSAL);
    throw e;
  }
  const made = (obj(r.jsonOr({})) ?? {}) as Obj;
  if (made.draft === false) console.warn(`[github] a release of ${repo.name} came back published; Plugboard asked for a draft`);
  const node = text(made.node_id);
  // GraphQL can lag a write by a moment: read again after a short wait. The record must be the GraphQL one, else the
  // sync's next read differs from it and tells a change that the step made (review finding B14).
  for (const wait of node ? RELEASE_READ_WAITS : []) {
    if (wait) await new Promise((done) => setTimeout(done, wait));
    const [rec] = await host.fetch(api, "Release", [node]);
    if (rec && !rec.deleted) return rec;
  }
  return { ...releaseFromRest(made, { repo: { full_name: repo.name, node_id: repo.node_id } }), partial: true };
}

/** Waits (ms) before each GraphQL read of a new release. Tests set them to 0. */
export const RELEASE_READ_WAITS = [0, 300, 1000];

/** The most inputs a workflow dispatch takes (GitHub's limit). */
export const MAX_INPUTS = 25;

/** `key = value` lines → inputs. Empty lines and lines that start with `#` are left out. */
export function parseInputs(textValue: string): Obj {
  const out: Obj = {};
  for (const raw of textValue.replaceAll("\r\n", "\n").split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const at = line.indexOf("=");
    if (at <= 0) throw new IntegrationError(`Inputs: '${line.slice(0, 60)}' is not 'key = value'`);
    const key = line.slice(0, at).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_-]{0,99}$/.test(key)) throw new IntegrationError(`Inputs: '${key.slice(0, 60)}' is not a valid input name`);
    out[key] = line.slice(at + 1).trim();
  }
  if (Object.keys(out).length > MAX_INPUTS) throw new IntegrationError(`Inputs: GitHub takes at most ${MAX_INPUTS} inputs`);
  return out;
}

/** Start a workflow (`POST /repos/{o}/{r}/actions/workflows/{file}/dispatches`, Actions write). With API version
 *  2026-03-10 GitHub answers the run's id and addresses. The request is never sent twice after a failure other than
 *  a 429 (http.ts), so a lost answer cannot start the workflow twice. */
export async function dispatchWorkflow(host: Stage3Host, api: Api, repoName: string, workflow: string, ref: string, inputs: Obj):
  Promise<{ repo: string; workflow_run_id: number | null; run_url: string | null; html_url: string | null; ref: string; record: RecordData | null }> {
  if (permissionLevel(api.settings, "actions") < 2) throw permissionRefusal("start workflows", "Actions");
  const repo = host.repo(api, repoName);
  const file = workflow.trim();
  if (!file) throw new IntegrationError("Workflow: empty for this item");
  if (/\.github\/|\.\./.test(file)) throw new IntegrationError("Workflow: give the file name (ci.yml) or the workflow's id");
  let branch = ref.trim();
  if (!branch) {
    const info = (obj((await host.call(api, "GET", `/repos/${repo.name}`)).jsonOr({})) ?? {}) as Obj;
    branch = text(info.default_branch);
    if (!branch) throw new IntegrationError(`GitHub: ${repo.name} has no default branch`);
  }
  const r = await host.call(api, "POST", `/repos/${repo.name}/actions/workflows/${encodeURIComponent(file)}/dispatches`,
    { json: { ref: branch, inputs }, ok: [204] });
  const body = (obj(r.jsonOr({})) ?? {}) as Obj;
  const id = Number(body.workflow_run_id) || null;
  const out = { repo: repo.name, workflow_run_id: id, run_url: text(body.run_url) || null, html_url: text(body.html_url) || null, ref: branch, record: null as RecordData | null };
  if (id && permissionLevel(api.settings, "actions") >= 1) {
    // The run as a record (for a column of runs): REST gives its node id, GraphQL the record.
    try {
      const run = (obj((await host.call(api, "GET", `/repos/${repo.name}/actions/runs/${id}`)).jsonOr({})) ?? {}) as Obj;
      const node = text(run.node_id);
      const [rec] = node ? await host.fetch(api, "WorkflowRun", [node]) : [];
      if (rec && !rec.deleted) out.record = rec;
    } catch (e) {
      if (!(e instanceof IntegrationError)) throw e; // the run started: a failed read of it is no reason to fail the step
    }
  }
  return out;
}

/** Make one issue a sub-issue of another (`POST /repos/{o}/{r}/issues/{n}/sub_issues`, Issues write). GitHub takes the
 *  sub-issue's REST id (its database id), not its number. */
export async function addSubIssue(host: Stage3Host, api: Api, parent: { repo: string; number: number }, child: { id: number }, replace: boolean): Promise<void> {
  if (permissionLevel(api.settings, "issues") < 2) throw permissionRefusal("change issues", "Issues");
  await host.call(api, "POST", `/repos/${parent.repo}/issues/${parent.number}/sub_issues`,
    { json: { sub_issue_id: child.id, ...(replace ? { replace_parent: true } : {}) } });
}

// ── the time a run took ──

/** Runs whose jobs are read at the same time, and the pages of 100 jobs read for one run. */
const RUN_TIME_PARALLEL = 6;
const RUN_JOB_PAGES = 5;

/** The minutes of a completed run from its jobs: from the first job's creation to the last job's end, of the run's
 *  latest attempt. This is the time that GitHub shows. A run has no end time of its own, and its `updatedAt` changes
 *  again later, so the time to `updatedAt` is wrong for an old run. `filter=latest` also gives jobs of an earlier
 *  attempt that the re-run did not repeat: they do not count. null: no job of the attempt has both times. */
export function jobMinutes(jobs: Obj[], attempt: number | null): number | null {
  let start = Infinity;
  let end = -Infinity;
  for (const j of jobs) {
    if (attempt !== null && Number(j.run_attempt ?? attempt) !== attempt) continue;
    const a = Date.parse(text(j.created_at) || text(j.started_at));
    const b = Date.parse(text(j.completed_at));
    if (Number.isNaN(a) || Number.isNaN(b)) continue;
    start = Math.min(start, a);
    end = Math.max(end, b);
  }
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  const m = Math.max(0, end - start) / 60_000;
  return m > MAX_RUN_MINUTES ? null : Math.round(m * 10) / 10;
}

/** Set `minutes` of each completed run among these records from the run's jobs (one request for a run, `Actions`
 *  read). A run whose jobs cannot be read keeps the value it has. The poll reads a run only when it changed, so a
 *  completed run costs this request once. */
export async function runTimes(host: Stage3Host, api: Api, recs: RecordData[]): Promise<void> {
  if (permissionLevel(api.settings, "actions") < 1) return;
  const todo = recs.filter((r) => !r.deleted && r.fields?.run_status === "completed" && text(r.fields.repo) && text(r.fields.database_id));
  for (let i = 0; i < todo.length; i += RUN_TIME_PARALLEL) {
    await Promise.all(todo.slice(i, i + RUN_TIME_PARALLEL).map(async (rec) => {
      try {
        const jobs: Obj[] = [];
        for (let page = 1; page <= RUN_JOB_PAGES; page++) {
          const r = await host.call(api, "GET", `/repos/${text(rec.fields.repo)}/actions/runs/${text(rec.fields.database_id)}/jobs`,
            { params: { filter: "latest", per_page: PAGE, page } });
          const list = listOf(r, "jobs");
          jobs.push(...list);
          if (list.length < PAGE) break;
        }
        const attempt = Number(rec.fields.attempt);
        const m = jobMinutes(jobs, Number.isFinite(attempt) && attempt > 0 ? attempt : null);
        if (m !== null) rec.fields.minutes = m;
      } catch (e) {
        if (!(e instanceof IntegrationError)) throw e; // the run is read: its time stays as it is
      }
    }));
  }
}
