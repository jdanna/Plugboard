/** GitHub through a GitHub App (github-integration-plan.md, stage 1): issues, pull requests, milestones and repositories
 *  as records; imports of each; the record steps; webhook hints and a poll that repairs what webhooks miss.
 *
 *  Two ways to connect:
 *  - The server's app (hosted: `settings.app = "platform"`). The install page comes from `Entitlements.apps.github`
 *    (`PublicApp.app_slug`). The server checks the person's claim on the installation before the callback, and makes
 *    every installation token (`edition.oauthApps.appToken`). Its webhooks reach the server, which passes hints on.
 *  - Own app keys (a self-hosted server, or an admin's own app): `app_id`, `app_slug`, `client_id`, `client_secret`,
 *    `private_key` and `webhook_secret`. The provider signs the app JWT itself (`jwt.ts`), and checks the person's claim
 *    as the server does: the install's sign-in code gives a user token, the installation must be in that person's
 *    `GET /user/installations`, and the person must be the account itself or an admin of the organization. GitHub calls
 *    the connection's own webhook address, checked with the webhook secret.
 *
 *  Records are keyed by their GraphQL id (opaque) and read through `nodes(ids:)`, 100 at a time. REST answers and
 *  webhook hints only say what changed. Every request sends the User-Agent, Accept and API version headers.
 *
 *  Development only: with `MODE=dev`, the Worker variables `GITHUB_API_BASE` and `GITHUB_WEB_BASE` replace
 *  `https://api.github.com` and `https://github.com` (a fake GitHub for local tests). A customer cannot set them, and
 *  every other mode ignores them. */
import type { Ctx } from "../../ctx";
import { ids } from "../../db/sql";
import { type AppTokenRequest, edition } from "../../edition";
import type { IntegrationConnection } from "../../models";
import {
  HOOKED_POLL_MINUTES, type HookFacts, pollMinutes,
  type ChangeSet, type Choice, type ConnectionDetails, type CursorHints, IntegrationError, type LightHit, OAuthError, Provider, type RecordData, type RemoteChange,
  type Snapshot, sinceAt, type SyncHints, usesPlatformApp,
} from "../base";
import type { ActionContext } from "../../automations/actions";
import type { Api, ApiResponse } from "../http";
import { loginsOf } from "./logins";
import { register } from "../registry";
import { ANY_KIND_SQL, ENTITIES, IMPORTS, IMPORT_PROVIDER_FILTERS, STAGE3_IMPORTS } from "./entities";
import {
  COUNT_QUERY, GRAPHQL_HEADERS, ISSUE_TYPES_QUERY, LABELS_QUERY, MILESTONE_ISSUES_QUERY, NODES_BATCH, REPO_ISSUES_QUERY, REPO_MILESTONES_QUERY,
  SEARCH_LIGHT_QUERY, SEARCH_QUERY, issueFromRest, issueStates, milestoneStates, nodesQuery, normalizeNode, pullStates, recordsOfNodes, repoPullsQuery, repoVars,
  searchQueries, withoutIssueType,
} from "./graphql";
import { hintsOf, installationOf, verifySignature } from "./hints";
import { isGraphqlRead } from "./isWrite";
import { OUTSIDE_PULLS_FIELD, namesItems, normalizeOpts, prefixOf, prefixSettings, pullMentions, pullsOfRefs, resolveItemKey } from "./namedItems";
import { notApplied } from "./applied";
import { escapeValue } from "./markdown";
import { coreHintsWanted } from "./hintFilter";
import { appJwt } from "./jwt";
import { RepoIndex, listRepos, renamedRepos } from "./repos";
import {
  type Stage3Host, STAGE3_PERMISSION, createDraftRelease, kindReadable, listStage3, matchesStage3, pollStage3, readsStage3, refreshInstallation,
  runTimes, searchStage3, stage3Access, stage3Choices, stage3HintsWanted, stage3Notice, subIssues,
} from "./stage3";
import { githubStatus, githubTransitions, listField, splitList } from "./status";

export const API_VERSION = "2026-03-10";
const API_BASE = "https://api.github.com";
const WEB_BASE = "https://github.com";
/** Every request carries these: GitHub refuses a request without a User-Agent, and a Worker's `fetch` sends none. */
export const GITHUB_HEADERS: Record<string, string> = { "User-Agent": "Plugboard", Accept: "application/vnd.github+json", "X-GitHub-Api-Version": API_VERSION };
/** Repositories one sync polls; the next sync goes on with the rest (`more`). It keeps one sync short (CPU time, the six
 *  connections in flight, GitHub's secondary limits). */
export const POLL_REPOS = 20;
/** Repositories a connection keeps in `settings.repos`. */
export const MAX_REPOS = 1000;
/** Minutes between polls when webhooks bring the changes (the server's app, or own keys with a webhook secret). */
export { HOOKED_POLL_MINUTES };
/** Linked repositories are read again at most this often (they have no webhook for a push). */
const REPOSITORY_READ_MS = 3_600_000;
/** The installation's list of repositories is read again at most this often without a webhook that says it changed. */
const REPOS_REFRESH_MS = 86_400_000;
const PAGE = 100;
/** The most repositories where `#123` is looked up. */
const REF_REPOS = 10;
/** Search requests one count of an import sends at most. */
export const COUNT_QUERIES = 10;

/** The `Api` objects (one for each sync or step) whose connection read the installation's repositories in their life. */
const FRESH_REPOS = new WeakSet<Api>();

/** The writable fields whose board values pass `escapeValue` in the generic steps (`valueEscape`): an issue's title,
 *  the Markdown of a description, and a release's notes. A release's name is plain text and is not in the list. */
const MARKDOWN_FIELDS = new Set(["title", "body", "description", "notes"]);
/** Fields of that list that GitHub shows as plain text: a zero-width space there would change the name (`valueEscape`). */
const PLAIN_FIELDS = new Set(["Milestone.title"]);

/** The installation's permissions that a read-only connection keeps, as read permissions. */
const READ_PERMISSIONS = ["metadata", "issues", "pull_requests", "checks", "statuses", "contents", "actions"];

/** The base addresses: GitHub's, or in development only (`MODE=dev`) the Worker's `GITHUB_API_BASE` and `GITHUB_WEB_BASE`. */
export function githubBases(env: unknown): { api: string; web: string } {
  const vars = (env ?? {}) as Record<string, unknown>;
  const dev = vars.MODE === "dev";
  const pick = (v: unknown, d: string) => (dev && typeof v === "string" && /^https?:\/\/[^\s/]+(\/[^\s]*)?$/.test(v) ? v.replace(/\/+$/, "") : d);
  return { api: pick(vars.GITHUB_API_BASE, API_BASE), web: pick(vars.GITHUB_WEB_BASE, WEB_BASE) };
}

/** GitHub refused or failed; `code` names the kind (`rate_limited`, `not_found`…). */
export class GithubError extends IntegrationError {
  constructor(message: string, status = 0, readonly code = "") {
    super(message);
    this.remoteStatus = status;
    this.summary = code;
  }
}

/** One repository the installation reaches, as the connection keeps it. */
export interface RepoRef {
  id: number;
  node_id: string;
  name: string;
}

/** Where the poll of one repository stands (`cursor.repos[<owner/name>]`). The ETag fits one exact address, so it is
 *  kept with the `since` it was made for. */
interface RepoCursor {
  since: string;
  etag?: string;
  etag_since?: string;
  /** The next page of the same `since` (a bulk change of one second). */
  page?: number;
  m_etag?: string;
  /** More than 100 milestones: read through GraphQL, changed since `m_since`. */
  m_many?: boolean;
  m_since?: string;
}

/** Pages of milestones (100 each) one poll of a repository reads at most. */
const MILESTONE_PAGES = 5;
/** The milestones of a repository, newest change first. Variables: `owner`, `name`, `first`, `after`. */
export const MILESTONES_BY_UPDATE_QUERY = `query MilestonesByUpdate($owner: String!, $name: String!, $first: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    milestones(first: $first, after: $after, orderBy: { field: UPDATED_AT, direction: DESC }) {
      pageInfo { hasNextPage endCursor }
      nodes { id updatedAt }
    }
  }
}`;

type Obj = Record<string, any>;
/** The key of `matches`'s `where` that holds the node ids of the filter's repositories (`matchesFor`). */
const REPO_NODES = "__repo_nodes";
/** A filter's values: a list as it is (a value may hold a comma), a text split at commas. */
const filterValues = (v: unknown): string[] => (Array.isArray(v) ? v.map((x) => text(x)).filter(Boolean) : splitList(v));
const obj = (v: unknown): Obj | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : null);
const text = (v: unknown) => (v === null || v === undefined ? "" : String(v).trim());
const lower = (v: unknown) => text(v).toLowerCase();
const time = (v: unknown) => {
  const t = Date.parse(String(v ?? ""));
  return Number.isNaN(t) ? null : t;
};

/** At most this many repositories wait as new to the connection (`settings.repos_added`). */
const MAX_ADDED_REPOS = 200;

/** The node ids of repositories that joined the connection's list and that no sync gave to the boards yet. */
const addedRepos = (settings: Obj | null | undefined): string[] =>
  (Array.isArray(settings?.repos_added) ? settings!.repos_added as unknown[] : []).map(text).filter(Boolean);

/** The repositories a connection keeps (`settings.repos`). */
export function reposOf(settings: Obj | null | undefined): RepoRef[] {
  return listRepos(settings);
}

/** The repository filter of a record-created trigger, wherever the automation keeps it (the import's choice). Empty: all. */
function triggerRepos(trigger: Obj): string[] {
  for (const holder of [trigger, obj(trigger.where), obj(trigger.filters), obj(trigger.extra)]) {
    const v = holder?.repositories;
    if (Array.isArray(v) && v.length) return v.map(text).filter(Boolean);
  }
  return [];
}

const SETUP = `1. In GitHub, open **Settings → Developer settings → GitHub Apps** (your own, or your organization's) and choose **New GitHub App**.
2. Set the **Callback URL** to \`{redirect_uri}\` and tick **Request user authorization (OAuth) during installation**.
3. Under **Webhook**, enter a secret. After you connect, this connection's Settings show the webhook URL to enter there. Without a webhook, Plugboard checks GitHub every few minutes.
4. Permissions: **Issues**, **Pull requests**, **Actions** and **Contents** read and write, **Metadata** read, **Checks** and **Commit statuses** read. Do not give **Workflows**. Events: Issues, Pull request, Pull request review, Milestone, Check suite, Status, Workflow run, Release and Sub issues.
5. Create the app and choose **Generate a private key**. Enter here the app ID, the app's name from its address (\`github.com/apps/<name>\`), the client ID, a client secret, the private key (the whole .pem file) and the webhook secret.
6. Continue: GitHub asks where to install the app and which repositories it reaches. An owner of the organization must do this.`;

export class GitHub extends Provider {
  key = "github";
  label = "GitHub";
  description = "Link items to issues, pull requests and milestones; act when an issue closes or a pull request merges; create issues and comment from automations.";
  icon = "github";
  logo = "github.svg";
  docsUrl = "https://docs.github.com/en/apps/creating-github-apps";
  setupHelp = SETUP;
  credentialFields = [
    { key: "app_id", type: "text", label: "App ID", required: true, help: "On the app's General page in GitHub" },
    { key: "app_slug", type: "text", label: "App name in its address", required: true, placeholder: "my-plugboard",
      help: "The last part of the app's address: github.com/apps/<name>" },
    { key: "client_id", type: "text", label: "Client ID", required: true },
    { key: "client_secret", type: "password", label: "Client secret", required: true, secret: true },
    { key: "private_key", type: "textarea", label: "Private key", required: true, secret: true, max_length: 10_000,
      placeholder: "-----BEGIN RSA PRIVATE KEY-----", help: "The whole .pem file that GitHub gave" },
    { key: "webhook_secret", type: "password", label: "Webhook secret", secret: true,
      help: "The secret of the app's webhook. Without it, Plugboard checks GitHub every few minutes" },
  ];
  platformFields = ["app_id", "app_slug", "client_id", "client_secret", "private_key", "webhook_secret"];
  oauth = { authorizeUrl: `${WEB_BASE}/login/oauth/authorize`, tokenUrl: `${WEB_BASE}/login/oauth/access_token`, scopes: [], accountParam: "installation_id" };
  appTokens = true;
  readsHints = true;
  webhooks = true;
  multipleConnections = true;
  maxConcurrency = 4;
  limitNote = "GitHub allows an installation 5,000 requests an hour (more for big organizations), shared by every connection to it, and limits bursts. Webhooks bring changes within seconds, so the poll is only a safety net.";
  /** A slice of a refresh is one GraphQL `nodes(ids:)` request (and the jobs of its completed runs). */
  refreshGap = 15;
  entities = { ...ENTITIES };
  imports = [...IMPORTS, ...STAGE3_IMPORTS].map((spec) => ({ ...spec, extraFilters: (IMPORT_PROVIDER_FILTERS[spec.key] ?? []).map((f) => ({ ...f })) }));
  choices = { repositories: "Repositories", labels: "Labels", milestones: "Milestones", issue_types: "Issue types", workflows: "Workflows", branches: "Branches" };
  /** Stage 3: starting a workflow (Actions write). */
  writeTargets = { workflows: "Workflows" };
  mentionLabel = "pull request";
  usableByHelp = "Everyone who can use the connection can start any workflow with a workflow_dispatch trigger in the installation's " +
    "repositories, with values from the board as its inputs (the step \"GitHub: start a workflow\").";
  mentionNote = "Only pull requests of the repository's owner, the organization's members and the repository's collaborators name items, " +
    "unless the connection's setting \"Pull requests that name items\" also counts people outside the repository.";
  createsApp = true;
  connectionFields = [{ key: "item_prefix", type: "text", label: "Item key prefix", placeholder: "WEB", max_length: 10,
    help: "2 to 10 letters A to Z. A pull request names an item by its key, such as WEB-120, in its branch, title or description. " +
      "After a change, keys with the old prefix in open pull requests name nothing" }, { ...OUTSIDE_PULLS_FIELD }];

  // ── item keys (namedItems.ts) ──
  connectionSettings(ctx: Ctx, conn: Pick<IntegrationConnection, "id" | "workspace_id">, values: Record<string, any>, current: Record<string, any>,
    creating: boolean): Record<string, any> {
    return prefixSettings(ctx, conn, values, current, creating);
  }

  mentions(entity: string, fields: Record<string, any>): { rows: string[]; keys: string[]; closes: string[] } | null {
    return pullMentions(entity, fields);
  }

  resolveKey(ctx: Ctx, conn: IntegrationConnection, key: string): string | null {
    return resolveItemKey(ctx, conn, key);
  }

  itemKeyPrefix(conn: Pick<IntegrationConnection, "settings">): string | null {
    return prefixOf(conn.settings);
  }

  /** The sign-in OAuth app (`GITHUB_CLIENT_ID`, src/auth/auth.ts) is not this app. */
  envCredentials(): Record<string, string> {
    return {};
  }

  private bases(api: Api): { api: string; web: string } {
    return githubBases(api.ctx.env);
  }

  // ── requests ──
  isWrite(method: string, url: string, body?: unknown): boolean {
    const m = method.toUpperCase();
    if (["GET", "HEAD", "OPTIONS"].includes(m)) return false;
    // A GraphQL query is a read sent as a POST; a mutation is a write.
    if (m === "POST" && /\/graphql$/.test(url.split("?")[0])) return !isGraphqlRead(body);
    return true;
  }

  /** GitHub's limits answer 403 or 429: with `retry-after` (a secondary limit), or with no requests left until
   *  `x-ratelimit-reset`. A secondary limit without a time asks for a minute at least. */
  rateLimitWait(r: ApiResponse, _attempt: number): number | null {
    if (r.status !== 403 && r.status !== 429) return null;
    const retry = Number(r.headers.get("retry-after"));
    if (Number.isFinite(retry) && retry > 0) return retry;
    if (r.headers.get("x-ratelimit-remaining") !== "0") return r.status === 429 || /secondary rate limit/i.test(r.text) ? 60 : null;
    const reset = Number(r.headers.get("x-ratelimit-reset"));
    return Number.isFinite(reset) && reset > 0 ? Math.max(1, Math.ceil(reset - Date.now() / 1000)) : 60;
  }

  /** What GitHub's refusal says, as an error for people. Over a rate limit (403 or 429 with `retry-after`, or no
   *  requests left) it says when Plugboard tries again. */
  failure(r: ApiResponse): GithubError {
    const body = (r.jsonOr({}) ?? {}) as Obj;
    const message = typeof body.message === "string" ? body.message.slice(0, 300) : "";
    const remaining = r.headers.get("x-ratelimit-remaining");
    const retry = r.headers.get("retry-after");
    if ((r.status === 403 || r.status === 429) && (remaining === "0" || retry)) {
      const reset = Number(r.headers.get("x-ratelimit-reset"));
      const at = retry && Number(retry) > 0 ? new Date(Date.now() + Number(retry) * 1000) : Number.isFinite(reset) && reset > 0 ? new Date(reset * 1000) : null;
      const e = new GithubError(`GitHub's rate limit for this installation is reached${at ? ` until ${at.toISOString().slice(11, 16)} UTC` : ""}: Plugboard tries again later`,
        r.status, "rate_limited");
      e.retryAt = at ? at.getTime() : null;
      return e;
    }
    const errors = (Array.isArray(body.errors) ? body.errors : []).map(obj).filter((e): e is Obj => e !== null)
      .map((e) => text(e.message) || [e.field, e.code].filter(Boolean).join(" ")).filter(Boolean).join("; ").slice(0, 300);
    const why = [message, errors].filter(Boolean).join(": ") || `HTTP ${r.status}`;
    if (r.status === 401) return new GithubError(`GitHub refused the installation's token: ${why}`, 401, "unauthorized");
    if (r.status === 404) return new GithubError(`GitHub: not found (${why})`, 404, "not_found");
    return new GithubError(`GitHub: ${why}`, r.status, r.status === 422 ? "invalid" : "");
  }

  /** A REST request with the connection's installation token. GithubError for a status of 400 or more (except `ok`). */
  async call(api: Api, method: string, path: string, opts: { params?: Obj | null; json?: unknown; headers?: Record<string, string>; ok?: number[] } = {}): Promise<ApiResponse> {
    const url = path.startsWith("http") ? path : `${this.bases(api).api}${path}`;
    const r = await api.request(method, url, { params: opts.params ?? null, ...(opts.json !== undefined ? { json: opts.json } : {}),
      headers: { ...GITHUB_HEADERS, ...(opts.headers ?? {}) } });
    if (r.status >= 400 && !(opts.ok ?? []).includes(r.status)) throw this.failure(r);
    return r;
  }

  /** A GraphQL request: its `data` and `errors`. Over the rate limit GitHub still answers 200: the headers and the
   *  errors tell. */
  async gql(api: Api, query: string, variables: Obj): Promise<{ data: Obj | null; errors: Obj[] }> {
    const r = await api.request("POST", `${this.bases(api).api}/graphql`, { json: { query, variables }, headers: { ...GITHUB_HEADERS, ...GRAPHQL_HEADERS } });
    if (r.status >= 400) throw this.failure(r);
    const body = obj(r.jsonOr(null));
    if (!body) throw new GithubError("GitHub sent an unreadable answer", r.status);
    const errors = (Array.isArray(body.errors) ? body.errors : []).map(obj).filter((e): e is Obj => e !== null);
    const data = obj(body.data);
    if (errors.some((e) => e.type === "RATE_LIMITED") || (!data && r.headers.get("x-ratelimit-remaining") === "0")) {
      const reset = Number(r.headers.get("x-ratelimit-reset"));
      const at = Number.isFinite(reset) && reset > 0 ? ` until ${new Date(reset * 1000).toISOString().slice(11, 16)} UTC` : "";
      const e = new GithubError(`GitHub's rate limit for this installation is reached${at}: Plugboard tries again later`, 200, "rate_limited");
      e.retryAt = at ? reset * 1000 : null;
      throw e;
    }
    return { data, errors };
  }

  /** `gql` with a query that may ask for the checks of pull requests. Without the Checks permission GitHub refuses that
   *  field: the connection then reads without it (until the Worker restarts). */
  private async gqlChecked(api: Api, build: (checks: boolean) => string, variables: Obj): Promise<{ data: Obj | null; errors: Obj[] }> {
    // An installation whose permissions say that it reads no checks is not asked for them (no refused first request
    // after each restart). Unknown permissions: asked.
    if (!NO_CHECKS.has(api.connId) && checksRefused(api.settings.permissions)) NO_CHECKS.add(api.connId);
    const checks = !NO_CHECKS.has(api.connId);
    // Issue types (stage 3): GitHub does not document the permission of `issueType`. A refusal reads without it.
    const query = (c: boolean) => (NO_TYPES.has(api.connId) ? withoutIssueType(build(c)) : build(c));
    const r = await this.gql(api, query(checks), variables);
    if (checks && r.errors.some((e) => /statusCheckRollup/.test(JSON.stringify(e.path ?? "")) || /statusCheckRollup|Checks/.test(text(e.message)))) {
      NO_CHECKS.add(api.connId);
      return this.gqlChecked(api, build, variables);
    }
    if (!NO_TYPES.has(api.connId) && r.errors.some((e) => /issueType/.test(JSON.stringify(e.path ?? "")) || /issueType/.test(text(e.message)))) {
      NO_TYPES.add(api.connId);
      return this.gqlChecked(api, build, variables);
    }
    return r;
  }

  /** The nodes of these ids, in order (null: gone or out of reach). One request per 100; a batch GitHub refuses is
   *  halved. */
  async readNodes(api: Api, list: string[]): Promise<unknown[]> {
    const out: unknown[] = [];
    for (let i = 0; i < list.length; i += NODES_BATCH) out.push(...(await this.nodeBatch(api, list.slice(i, i + NODES_BATCH))));
    return out;
  }

  private async nodeBatch(api: Api, batch: string[]): Promise<unknown[]> {
    const { data, errors } = await this.gqlChecked(api, (checks) => nodesQuery({ checks, stage3: readsStage3(api.settings) }), { ids: batch });
    const nodes = data?.nodes;
    // Errors about single nodes (an id that is gone: NOT_FOUND) leave those nodes null.
    const general = errors.filter((e) => e.type !== "NOT_FOUND" && !(Array.isArray(e.path) && e.path[0] === "nodes"));
    if (Array.isArray(nodes) && nodes.length === batch.length && !general.length) return markUnreachable(nodes, errors);
    if (batch.length > 1) {
      const half = Math.ceil(batch.length / 2);
      return [...(await this.nodeBatch(api, batch.slice(0, half))), ...(await this.nodeBatch(api, batch.slice(half)))];
    }
    if (errors.length && errors.every((e) => e.type === "NOT_FOUND")) return [null];
    throw new GithubError(`GitHub: ${text(general[0]?.message ?? errors[0]?.message) || "the records could not be read"}`);
  }

  // ── connecting ──
  signInUrl(api: Api, redirectUri: string, state: string): string {
    const slug = text(api.platform ? api.app?.app_slug : api.creds.app_slug);
    if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,99}$/.test(slug)) throw new IntegrationError("GitHub: enter the app's name from its address (github.com/apps/<name>)");
    // The server's app: GitHub's sign-in first. It always returns to the server, also when the app is installed
    // already (the install page of an installed app is its settings page, which returns nowhere). The server sends a
    // person without an installation on to the install page.
    const clientId = text(api.app?.client_id);
    if (api.platform && clientId) {
      const uri = text(api.app?.redirect_uri) || redirectUri;
      return `${this.bases(api).web}/login/oauth/authorize?${new URLSearchParams({ client_id: clientId, redirect_uri: uri, state })}`;
    }
    return `${this.bases(api).web}/apps/${slug}/installations/new?${new URLSearchParams({ state })}`;
  }

  /** The tokens are app tokens: nothing to revoke (each expires within an hour). */
  async revoke(): Promise<void> {}

  appTokenRequest(api: Api): AppTokenRequest {
    const request: AppTokenRequest = { installation_id: text(api.settings.installation_id) };
    // A read-only connection asks for a token that can only read.
    if (api.readOnly) request.permissions = readOnlyPermissions(api.settings.permissions);
    return request;
  }

  /** A suspended installation needs an owner, then a new sign-in. */
  appTokenRefused(status: number, body: Obj): IntegrationError {
    if (status === 403 && /suspended/i.test(text(body.message))) {
      return new OAuthError("The GitHub installation is suspended: an owner can turn it on again in GitHub", "invalid_grant");
    }
    return super.appTokenRefused(status, body);
  }

  /** The app JWT of the connection's own keys. */
  private async jwt(api: Api): Promise<string> {
    const key = text(api.creds.private_key);
    if (!key) throw new IntegrationError("GitHub: this connection has no private key of its app");
    return appJwt({ privateKey: key, issuer: text(api.creds.client_id) || text(api.creds.app_id) });
  }

  private async asApp(api: Api, method: string, path: string, json?: unknown): Promise<{ status: number; body: Obj }> {
    const r = await api.request(method, `${this.bases(api).api}${path}`, { auth: false, ...(json !== undefined ? { json } : {}),
      headers: { ...GITHUB_HEADERS, Authorization: `Bearer ${await this.jwt(api)}` } });
    return { status: r.status, body: (obj(r.jsonOr({})) ?? {}) as Obj };
  }

  async appToken(api: Api, request: AppTokenRequest): Promise<Record<string, any>> {
    const body: Obj = {};
    if (request.repository_ids?.length) body.repository_ids = request.repository_ids;
    if (request.permissions && Object.keys(request.permissions).length) body.permissions = request.permissions;
    const r = await this.asApp(api, "POST", `/app/installations/${encodeURIComponent(request.installation_id)}/access_tokens`, body);
    if (r.status >= 400) throw this.appTokenRefused(r.status, r.body);
    return this.appTokenFrom(r.body);
  }

  /** The installation (`GET /app/installations/{id}`): through the server's app, or with the connection's own keys. */
  async installation(api: Api, installationId: string): Promise<Obj> {
    if (api.platform) return this.appInstallation(api, installationId);
    const r = await this.asApp(api, "GET", `/app/installations/${encodeURIComponent(installationId)}`);
    if (r.status >= 400) throw this.appTokenRefused(r.status, r.body);
    return r.body;
  }

  /** The browser came back from the installation. The server's app checked the claim already; with own keys the
   *  provider checks it here (`claimOwn`). Keeps the installation, its account, its permissions and its repositories. */
  async finishInstall(api: Api, code: string, params: Record<string, string>, redirectUri: string): Promise<void> {
    const wanted = text(params.installation_id);
    let inst: Obj;
    if (api.platform) {
      if (!/^\d{1,20}$/.test(wanted)) throw new IntegrationError("GitHub did not name the installation: connect again");
      inst = await this.installation(api, wanted);
    } else {
      inst = await this.claimOwn(api, code, wanted, redirectUri);
    }
    if (inst.suspended_at) throw new IntegrationError("The GitHub installation is suspended: an owner can turn it on again in GitHub");
    const id = text(inst.id);
    if (!/^\d{1,20}$/.test(id)) throw new IntegrationError("GitHub did not name the installation: connect again");
    api.settings.installation_id = id;
    this.keepInstallation(api, inst);
    const { repos, selection } = await this.installationRepos(api);
    api.settings.repos = repos;
    api.settings.repository_selection = selection ?? inst.repository_selection ?? null;
  }

  /** What the connection keeps of the installation, and the installation for `accountInfo` and `writeAccess`. */
  private keepInstallation(api: Api, inst: Obj): void {
    const account = obj(inst.account) ?? {};
    api.scratch.set("github_installation", inst);
    api.settings.account_login = text(account.login) || null;
    api.settings.account_type = text(account.type) || null;
    api.settings.permissions = obj(inst.permissions) ?? {};
    const url = text(inst.html_url);
    api.settings.installation_url = url.startsWith(`${this.bases(api).web}/`) ? url : null;
    if (!api.settings.repository_selection && inst.repository_selection) api.settings.repository_selection = inst.repository_selection;
  }

  /** With own app keys: the person's claim on the installation, checked as the server checks it. The install's code
   *  gives a user token; the installation must be one of this app's in the person's `GET /user/installations`; the
   *  person must be the account itself, or an active admin of the organization; the user token is revoked after. */
  private async claimOwn(api: Api, code: string, wanted: string, redirectUri: string): Promise<Obj> {
    const { api: base, web } = this.bases(api);
    const clientId = text(api.creds.client_id), secret = text(api.creds.client_secret);
    if (!clientId || !secret) throw new IntegrationError("GitHub: enter the app's client ID and client secret");
    if (!code) throw new IntegrationError("GitHub sent no sign-in code. Tick “Request user authorization (OAuth) during installation” in the app's settings, then connect again");
    const r = await api.request("POST", `${web}/login/oauth/access_token`, { auth: false, data: { client_id: clientId, client_secret: secret, code, redirect_uri: redirectUri },
      headers: { "User-Agent": GITHUB_HEADERS["User-Agent"], Accept: "application/json" } });
    const answer = (obj(r.jsonOr({})) ?? {}) as Obj;
    if (r.status >= 400 || !answer.access_token) {
      throw new OAuthError(`GitHub refused the sign-in: ${text(answer.error_description) || text(answer.error) || `HTTP ${r.status}`}`, text(answer.error));
    }
    const user = String(answer.access_token);
    const asUser = async (path: string, params: Obj = {}): Promise<Obj | Obj[]> => {
      const res = await api.request("GET", `${base}${path}`, { auth: false, params, headers: { ...GITHUB_HEADERS, Authorization: `Bearer ${user}` } });
      if (res.status >= 400) throw this.failure(res);
      return res.jsonOr({}) as Obj;
    };
    try {
      const me = obj(await asUser("/user")) ?? {};
      const mine: Obj[] = [];
      for (let page = 1; page <= 10; page++) {
        const list = ((obj(await asUser("/user/installations", { per_page: PAGE, page }))?.installations ?? []) as unknown[]).map(obj).filter((x): x is Obj => x !== null);
        mine.push(...list.filter((i) => (api.creds.app_id && text(i.app_id) === text(api.creds.app_id)) || (text(i.client_id) && text(i.client_id) === clientId)
          || (text(i.app_slug) && lower(i.app_slug) === lower(api.creds.app_slug))));
        if (list.length < PAGE) break;
      }
      const inst = wanted ? mine.find((i) => text(i.id) === wanted) : mine.length === 1 ? mine[0] : undefined;
      if (!inst) {
        if (!wanted && mine.length > 1) throw new IntegrationError("You reach several installations of this GitHub App: open the one to connect in GitHub (Configure), then connect again from there");
        throw new IntegrationError("GitHub shows no installation of this app that you can reach: install it, then connect again");
      }
      const account = obj(inst.account) ?? {};
      if (lower(account.type) === "organization") {
        let admin = false;
        for (let page = 1; page <= 10 && !admin; page++) {
          const list = ((await asUser("/user/memberships/orgs", { state: "active", per_page: PAGE, page })) as unknown[]);
          const rows = (Array.isArray(list) ? list : []).map(obj).filter((x): x is Obj => x !== null);
          admin = rows.some((m) => text(obj(m.organization)?.id) === text(account.id) && m.role === "admin" && (m.state ?? "active") === "active");
          if (rows.length < PAGE) break;
        }
        if (!admin) throw new IntegrationError(`Ask an owner of the GitHub organization ${text(account.login)} to connect it`);
      } else if (text(account.id) !== text(me.id)) {
        throw new IntegrationError(`Only ${text(account.login) || "the account's owner"} can connect this GitHub installation`);
      }
      return inst;
    } finally {
      // The user token served only this check.
      try {
        await api.request("DELETE", `${base}/applications/${encodeURIComponent(clientId)}/token`, { auth: false, json: { access_token: user },
          headers: { ...GITHUB_HEADERS, Authorization: `Basic ${btoa(`${clientId}:${secret}`)}` } });
      } catch (e) {
        if (!(e instanceof IntegrationError)) throw e;
      }
    }
  }

  /** The repositories the installation reaches (`GET /installation/repositories`, at most MAX_REPOS). */
  async installationRepos(api: Api): Promise<{ repos: RepoRef[]; selection: string | null }> {
    const repos: RepoRef[] = [];
    let selection: string | null = null;
    for (let page = 1; repos.length < MAX_REPOS; page++) {
      const body = (obj((await this.call(api, "GET", "/installation/repositories", { params: { per_page: PAGE, page } })).jsonOr({})) ?? {}) as Obj;
      if (typeof body.repository_selection === "string") selection = body.repository_selection;
      const list = (Array.isArray(body.repositories) ? body.repositories : []).map(obj).filter((x: Obj | null): x is Obj => x !== null);
      for (const x of list) if (repoVars(text(x.full_name))) repos.push({ id: Number(x.id) || 0, node_id: text(x.node_id), name: text(x.full_name) });
      if (list.length < PAGE) break;
    }
    return { repos: repos.slice(0, MAX_REPOS), selection };
  }

  /** The repositories again, kept on the connection at once (an `installation_repositories` webhook, or once a day). */
  async refreshRepos(api: Api): Promise<void> {
    const { repos, selection } = await this.installationRepos(api);
    FRESH_REPOS.add(api);
    const before = reposOf(api.settings);
    this.keepRenames(api, before, repos);
    // A repository that the list did not hold is new to the connection, whatever its age: the next `changes` gives it
    // to the boards as a new record. An empty list before says nothing (the first read).
    const known = new Set(before.map((r) => r.node_id));
    const added = before.length ? repos.map((r) => r.node_id).filter((id) => id && !known.has(id)) : [];
    const waiting = [...new Set([...addedRepos(api.settings), ...added])].slice(-MAX_ADDED_REPOS);
    api.settings.repos = repos;
    api.settings.repos_added = waiting;
    if (selection) api.settings.repository_selection = selection;
    api.ctx.db.run(`UPDATE integration_connection SET settings = json_set(COALESCE(NULLIF(settings, ''), '{}'), '$.repos', json(?), '$.repository_selection', ?,
      '$.repos_added', json(?)) WHERE id = ?`, JSON.stringify(repos), api.settings.repository_selection ?? null, JSON.stringify(waiting), api.connId);
  }

  /** Forget the new repositories that the last good sync gave to the boards (`cursor.repos_done`). */
  private dropAddedRepos(api: Api, done: string[]): void {
    const waiting = addedRepos(api.settings).filter((id) => !done.includes(id));
    api.settings.repos_added = waiting;
    api.ctx.db.run(`UPDATE integration_connection SET settings = json_set(COALESCE(NULLIF(settings, ''), '{}'), '$.repos_added', json(?)) WHERE id = ?`,
      JSON.stringify(waiting), api.connId);
  }

  /** Keep the earlier names of repositories that `after` shows under a new name (`settings.former_names`): filters that
   *  name a repository keep working after a rename or a transfer. */
  private keepRenames(api: Api, before: RepoRef[], after: RepoRef[]): void {
    const former = renamedRepos(before, after, api.settings.former_names);
    if (!former) return;
    api.settings.former_names = former;
    api.ctx.db.run(`UPDATE integration_connection SET settings = json_set(COALESCE(NULLIF(settings, ''), '{}'), '$.former_names', json(?)) WHERE id = ?`,
      JSON.stringify(former), api.connId);
  }

  /** A record that names a known repository (`repo_id`) under a new name: the repository was renamed or moved. Its
   *  name changes in `settings.repos` now, without a webhook of the rename. */
  private noteRepoNames(api: Api, recs: RecordData[]): void {
    const before = reposOf(api.settings);
    const byNode = new Map(before.filter((r) => r.node_id).map((r) => [r.node_id, r]));
    let after: RepoRef[] | null = null;
    for (const rec of recs) {
      const node = text(rec.fields.repo_id), name = text(rec.fields.repo);
      const known = byNode.get(node);
      if (!known || !name || !repoVars(name) || known.name === name) continue;
      after = (after ?? before).map((r) => (r.node_id === node ? { ...r, name } : r));
      byNode.set(node, { ...known, name });
    }
    if (!after) return;
    this.keepRenames(api, before, after);
    api.settings.repos = after;
    api.ctx.db.run(`UPDATE integration_connection SET settings = json_set(COALESCE(NULLIF(settings, ''), '{}'), '$.repos', json(?)) WHERE id = ?`,
      JSON.stringify(after), api.connId);
  }

  private async installationOfApi(api: Api): Promise<Obj> {
    const kept = api.scratch.get("github_installation") as Obj | undefined;
    if (kept) return kept;
    const inst = await this.installation(api, text(api.settings.installation_id));
    api.scratch.set("github_installation", inst);
    return inst;
  }

  async accountInfo(api: Api): Promise<[string | null, string]> {
    const account = obj((await this.installationOfApi(api)).account) ?? {};
    const id = text(account.id);
    if (!id) throw new IntegrationError("GitHub did not name the installation's account");
    return [id, text(account.login) || id];
  }

  /** What the installation may change: Issues write → issues and milestones; Pull requests write → pull requests. */
  async writeAccess(api: Api): Promise<Set<string> | null> {
    return this.accessOf(obj((await this.installationOfApi(api)).permissions) ?? {});
  }

  /** `writeAccess` from the installation's permissions. Stage 3: Actions write → workflows; Contents write → releases. */
  accessOf(perms: Obj): Set<string> {
    const out = new Set<string>();
    if (perms.issues === "write") out.add("Issue").add("Milestone");
    if (perms.pull_requests === "write") out.add("PullRequest");
    return stage3Access(perms, out);
  }

  /** What stage 3 (stage3.ts) reaches of this provider. */
  get stage3(): Stage3Host {
    return {
      call: (api, method, path, opts) => this.call(api, method, path, opts),
      gql: (api, query, vars) => this.gql(api, query, vars),
      gqlIssues: (api, query, vars) => this.gqlChecked(api, () => query, vars),
      fetch: (api, entity, list) => this.fetch(api, entity, list),
      readChanges: (api, list, entities, start) => this.readChanges(api, list, entities, start),
      installation: (api, id) => this.installation(api, id),
      repos: (settings) => reposOf(settings),
      repo: (api, name) => this.repo(api, name),
      issueByRef: async (api, value, repo) => {
        const v = value.trim();
        const ref = this.parseRef(api, /^#\d+$/.test(v) ? `${repo}${v}` : v);
        const name = ref?.repos[0];
        if (!ref || !name || !reposOf(api.settings).some((r) => r.name.toLowerCase() === name.toLowerCase())) return null;
        const hit = await this.byNumber(api, this.repo(api, name).name, ref.number);
        if (!hit || hit.entity !== "Issue" || !Number(hit.raw.id)) return null;
        return { repo: this.repo(api, name).name, number: ref.number, id: Number(hit.raw.id), node: hit.node };
      },
      pollDue: (api, cursor, now) => this.pollDue(api, cursor, now),
    };
  }

  routingAccount(conn: Pick<IntegrationConnection, "account_id" | "settings">): string | null {
    return text((conn.settings ?? {}).installation_id) || null;
  }

  connectionDetails(ctx: Ctx, conn: IntegrationConnection): ConnectionDetails | null {
    const s = conn.settings ?? {};
    if (!s.installation_id) return null;
    const names = reposOf(s).map((r) => r.name);
    const facts: ConnectionDetails["facts"] = [];
    if (s.account_login) facts.push({ label: "Account", value: `${s.account_login}${s.account_type === "Organization" ? " (organization)" : ""}` });
    facts.push({ label: "Repositories", value: s.repository_selection === "all" ? "All repositories" : s.repository_selection === "selected" ? "Only select repositories"
      : `${names.length}` });
    const { web } = githubBases(ctx.env);
    const slug = text(usesPlatformApp(conn) ? edition.oauthApps?.app(ctx, this.key)?.app_slug : s.app_slug);
    const url = typeof s.installation_url === "string" && s.installation_url.startsWith(`${web}/`) ? s.installation_url
      : /^[A-Za-z0-9-]+$/.test(slug) ? `${web}/apps/${slug}/installations/new` : null;
    return stage3Notice({ facts, list: { label: "Repositories it reaches", items: names.slice(0, 50), more: Math.max(0, names.length - 50) },
      link: url ? { label: "Change repositories in GitHub", url } : null }, s, url);
  }

  // ── statuses ──
  status(entity: string, fields: Record<string, any>, today: string): string | null {
    return githubStatus(entity, fields, today);
  }

  transitions(entity: string, old: Snapshot | null, nw: Snapshot): string[] {
    return githubTransitions(entity, old, nw);
  }

  /** The import's filters (statuses, and the provider's repositories and labels) on a new record. A repository matches
   *  by its name, or by its id (`where[REPO_NODES]`, from `matchesFor`: a renamed repository). A label matches by its
   *  exact name (any case): a filter value is one label, also one that holds a comma. */
  matches(entity: string, record: RecordData, where: Record<string, any>): boolean {
    if (!super.matches(entity, record, where)) return false;
    const repos = filterValues(where.repositories).map((r) => r.toLowerCase());
    if (repos.length) {
      const nodes = Array.isArray(where[REPO_NODES]) ? (where[REPO_NODES] as string[]) : [];
      const node = text(record.fields.repo_id ?? (entity === "Repository" ? record.id : ""));
      if (!repos.includes(lower(record.fields.repo ?? record.fields.full_name)) && !(node && nodes.includes(node))) return false;
    }
    const labels = filterValues(where.labels).map((l) => l.toLowerCase());
    if (labels.length) {
      const have = new Set(listField(record.fields, "labels").map((l) => l.toLowerCase()));
      if (!labels.some((l) => have.has(l))) return false;
    }
    return matchesStage3(record, where);
  }

  /** `matches` with the filter's repositories also by id, through the connection's names (current and earlier). */
  matchesFor(conn: IntegrationConnection, entity: string, record: RecordData, where: Record<string, any>): boolean {
    const repos = filterValues(where.repositories);
    if (!repos.length) return this.matches(entity, record, where);
    return this.matches(entity, record, { ...where, [REPO_NODES]: [...new RepoIndex(conn.settings).nodes(repos)] });
  }

  /** A refused record is asked again at its next change while only its status or its labels refuse it: both can change
   *  (a label added later). Its repository, workflow and branch do not change. */
  waitWhere(where: Record<string, any>): Record<string, any> | null {
    const statuses = Array.isArray(where.statuses) && where.statuses.length > 0;
    const labels = filterValues(where.labels).length > 0;
    if (!statuses && !labels) return null;
    const { statuses: _s, labels: _l, ...rest } = where;
    return rest;
  }

  /** Hints of records that nobody watches cost nothing: workflow runs and releases (stage3.ts), the rest
   *  (hintFilter.ts). */
  hintsWanted(ctx: Ctx, conn: IntegrationConnection, hints: SyncHints): boolean {
    const events = hints.events ?? [];
    if (events.length && events.every((e) => /^(workflow_run|release)(\.|$)/.test(e))) return stage3HintsWanted(ctx, conn, hints, reposOf(conn.settings), this.key);
    return coreHintsWanted(ctx, conn, hints, this.key);
  }

  webUrl(_conn: IntegrationConnection, _entity: string, _externalId: string, fields: Record<string, any> | null = null): string | null {
    const url = text(fields?.url);
    return /^https?:\/\//.test(url) ? url : null;
  }

  // ── webhooks (own keys: the connection's address) ──
  async verifyWebhook(creds: Record<string, any>, headers: Record<string, string>, body: Uint8Array): Promise<boolean> {
    if (!(await verifySignature(text(creds.webhook_secret), headers, body))) return false;
    // A webhook of another installation of the same app is not this connection's.
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(new TextDecoder().decode(body));
    } catch {
      return false;
    }
    const inst = installationOf(parsed);
    return inst === null || inst === text(creds.installation_id);
  }

  webhookHints(headers: Record<string, string>, body: Uint8Array): SyncHints | null {
    const event = text(headers["x-github-event"]);
    if (!event) return null;
    const h = hintsOf(event, JSON.parse(new TextDecoder().decode(body)));
    return { nodes: h.nodes, events: h.events, ...(h.refs ? { refs: h.refs } : {}) };
  }

  // ── reading ──
  async fetch(api: Api, entity: string, list: string[]): Promise<RecordData[]> {
    const clean = [...new Set(list.map(String).filter(Boolean))];
    // Workflow runs and releases need a permission the installation may lack (stage3.ts): then nothing is read.
    if (!clean.length || !kindReadable(api.settings, entity)) return [];
    const nodes = await this.readNodes(api, clean);
    // A record out of reach (a repository taken out of the installation's selection) is not gone: no record for it.
    let reach = clean.map((id, i) => [id, nodes[i]] as const).filter(([, n]) => n !== UNREACHABLE);
    // A NOT_FOUND node of a cached record whose repository left the installation is out of reach too (INTG-2).
    const gone = reach.filter(([, n]) => n === null || n === undefined).map(([id]) => id);
    if (gone.length) {
      const away = await this.outOfReach(api, this.cachedOf(api, gone));
      if (away.size) reach = reach.filter(([id]) => !away.has(id));
    }
    const recs = recordsOfNodes(entity, reach.map(([id]) => id), reach.map(([, n]) => n), normalizeOpts(api));
    if (entity === "WorkflowRun") await runTimes(this.stage3, api, recs);
    return recs;
  }

  /** The connection's repository of this name (any case; an earlier name or its node id too), or an error. */
  repo(api: Api, name: unknown): RepoRef {
    const found = new RepoIndex(api.settings).resolve(name);
    if (!found) throw new IntegrationError(`GitHub: the connection does not reach the repository '${text(name)}'`);
    return found;
  }

  /** `#123`, `owner/repo#123` or an issue's or pull request's address → the repository and the number. */
  private parseRef(api: Api, value: string): { repos: string[]; number: number } | null {
    const v = value.trim();
    const all = reposOf(api.settings).map((r) => r.name);
    let m = /^#(\d{1,9})$/.exec(v);
    if (m) {
      // `#123` is looked up in each repository, up to REF_REPOS of them. With more, a part would be left out without a
      // word: the person types owner/repo#123.
      if (all.length > REF_REPOS) throw new IntegrationError("GitHub: this connection reaches many repositories: type owner/repo#123");
      return { repos: all, number: Number(m[1]) };
    }
    m = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d{1,9})$/.exec(v);
    if (m) return { repos: [m[1]], number: Number(m[2]) };
    const web = this.bases(api).web.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    m = new RegExp(`^${web}/([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)/(?:issues|pull)/(\\d{1,9})(?:[/?#].*)?$`).exec(v);
    if (m) return { repos: [m[1]], number: Number(m[2]) };
    return null;
  }

  /** The issue or pull request of a number (REST gives its node id; the record comes from GraphQL). */
  private async byNumber(api: Api, repo: string, number: number): Promise<{ entity: string; node: string; raw: Obj } | null> {
    const r = await this.call(api, "GET", `/repos/${repo}/issues/${number}`, { ok: [404, 410] });
    if (r.status >= 400) return null;
    const raw = (obj(r.jsonOr({})) ?? {}) as Obj;
    if (!raw.node_id) return null;
    return { entity: raw.pull_request ? "PullRequest" : "Issue", node: String(raw.node_id), raw };
  }

  async search(api: Api, entity: string, q: string, limit: number): Promise<RecordData[]> {
    const t = q.trim();
    limit = Math.max(1, Math.min(limit, PAGE));
    if (entity === "Repository") {
      const hits = reposOf(api.settings).filter((r) => r.name.toLowerCase().includes(t.toLowerCase())).slice(0, limit);
      return (await this.fetch(api, entity, hits.map((r) => r.node_id).filter(Boolean))).filter((r) => !r.deleted);
    }
    if (entity === "Milestone") return this.searchMilestones(api, t, limit);
    if (entity !== "Issue" && entity !== "PullRequest") return [];
    // A number or an address names the record: no search request.
    const ref = this.parseRef(api, t);
    if (ref) {
      // The repositories are asked together (at most REF_REPOS; `maxConcurrency` limits the requests in flight), then
      // the records are read in one request.
      const known = ref.repos.filter((repo) => reposOf(api.settings).some((r) => r.name.toLowerCase() === repo.toLowerCase()));
      const hits = await Promise.all(known.map((repo) => this.byNumber(api, repo, ref.number)));
      const nodes = hits.filter((h) => h !== null && h.entity === entity).map((h) => h!.node).slice(0, limit);
      return (await this.fetch(api, entity, nodes)).filter((r) => !r.deleted);
    }
    const queries = searchQueries(entity, {}, reposOf(api.settings).map((r) => r.name)).slice(0, 3);
    const words = t.replace(/[^\p{L}\p{N}\s_.@/-]/gu, " ").trim();
    const out: RecordData[] = [];
    for (const query of queries) {
      const { data } = await this.gqlChecked(api, () => SEARCH_QUERY, { q: `${words} ${query}${words ? "" : " sort:updated-desc"}`.trim(), first: limit - out.length, after: null });
      for (const n of (data?.search?.nodes ?? []) as unknown[]) {
        const found = normalizeNode(n, normalizeOpts(api));
        if (found && found.entity === entity) out.push(found.record);
      }
      if (out.length >= limit) break;
    }
    return out.slice(0, limit);
  }

  /** The picker's search. Repositories: the connection's own list, without a request. Workflow runs and releases:
   *  `searchStage3`. Issues and pull requests: only names and states (`SEARCH_LIGHT_QUERY`), and the groups of
   *  repositories asked together. A pull request's status is without its review here (Draft, Open, Merged, Closed):
   *  the route shows a cached record's own status. A number or an address names one record, and milestones cost
   *  little: `search` reads those (null). */
  async searchLight(api: Api, entity: string, q: string, limit: number): Promise<LightHit[] | null> {
    const t = q.trim();
    limit = Math.max(1, Math.min(limit, PAGE));
    if (entity === "Repository") {
      // The connection keeps its repositories: no request. The pick reads the one that is linked.
      const web = this.bases(api).web;
      return reposOf(api.settings).filter((r) => r.node_id && r.name.toLowerCase().includes(t.toLowerCase())).slice(0, limit)
        .map((r) => ({ id: String(r.node_id), name: r.name, status: null, url: `${web}/${r.name}` }));
    }
    if (entity in STAGE3_PERMISSION) {
      api.attempts = 1; // a person waits
      return searchStage3(this.stage3, api, entity, t, limit);
    }
    if ((entity !== "Issue" && entity !== "PullRequest") || this.parseRef(api, t)) return null;
    api.attempts = 1; // a person waits
    const queries = searchQueries(entity, {}, reposOf(api.settings).map((r) => r.name)).slice(0, 3);
    const words = t.replace(/[^\p{L}\p{N}\s_.@/-]/gu, " ").trim();
    const pages = await Promise.all(queries.map((query) =>
      this.gql(api, SEARCH_LIGHT_QUERY, { q: `${words} ${query}${words ? "" : " sort:updated-desc"}`.trim(), first: limit })));
    const out: LightHit[] = [];
    for (const { data } of pages) {
      for (const n of (data?.search?.nodes ?? []) as unknown[]) {
        const found = normalizeNode(n);
        if (found && found.entity === entity) out.push({ id: found.record.id, name: found.record.display, status: found.record.status, url: text(found.record.fields.url) || null });
      }
    }
    return out.slice(0, limit);
  }

  private async searchMilestones(api: Api, t: string, limit: number): Promise<RecordData[]> {
    const named = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+):?\s*(.*)$/.exec(t);
    const all = reposOf(api.settings).map((r) => r.name);
    const repos = named && all.some((r) => r.toLowerCase() === named[1].toLowerCase()) ? [this.repo(api, named[1]).name] : all.slice(0, 5);
    const words = named && repos.length === 1 && repos[0].toLowerCase() === named[1].toLowerCase() ? named[2] : t;
    const out: RecordData[] = [];
    // The repositories are asked together and read in their order.
    const pages = await Promise.all(repos.map((repo) =>
      this.gql(api, REPO_MILESTONES_QUERY, { ...repoVars(repo)!, first: limit, after: null, states: null, query: words || null })));
    for (const { data } of pages) {
      for (const n of (data?.repository?.milestones?.nodes ?? []) as unknown[]) {
        const found = normalizeNode(n);
        if (found?.entity === "Milestone") out.push(found.record);
      }
      if (out.length >= limit) break;
    }
    return out.slice(0, limit);
  }

  /** The sign-in read the repositories just now (`finishInstall`): the first sync does not read them again. */
  async startCursor(): Promise<Record<string, any>> {
    const now = new Date().toISOString();
    return { start: now, repos_at: now };
  }

  /** What changed: the webhook hints first (their nodes, read through GraphQL), then, when it is due, the poll of the
   *  watched repositories (`poll`). An `installation` hint that the installation was deleted or suspended marks the
   *  connection as needing reconnecting; `installation_repositories` reads the repositories again. */
  async changes(api: Api, entities: Set<string>, cursor: Record<string, any>, linked: Map<string, Set<string>>): Promise<ChangeSet> {
    const now = new Date();
    // Pull requests that name items matter without a column that links them.
    if (!entities.has("PullRequest") && namesItems(api.ctx, api.connId)) entities = new Set([...entities, "PullRequest"]);
    const hints = cursor.hints as CursorHints | undefined;
    const next: Obj = { ...cursor };
    delete next.hints;
    if (!next.start) next.start = now.toISOString();
    const start = String(next.start);
    // The last sync was good (its cursor is here): the new repositories it gave to the boards wait no more.
    const done = (Array.isArray(next.repos_done) ? next.repos_done as unknown[] : []).map(text);
    delete next.repos_done;
    if (done.length) this.dropAddedRepos(api, done);
    const events = hints?.events ?? [];
    if (events.includes("installation.deleted") || events.includes("installation.suspend")) {
      await api.refused(events.includes("installation.deleted")
        ? "The GitHub App was uninstalled from this account: install it again, then reconnect"
        : "The GitHub installation is suspended: an owner can turn it on again in GitHub, then reconnect");
      return { changes: [], cursor: next, more: false };
    }
    let refreshed = false;
    // An owner approved new permissions (stage 3): read what the installation may do now.
    if (events.includes("installation.new_permissions_accepted")) await refreshInstallation(this.stage3, api, (p) => this.accessOf(p), this.entities, this.writeTargets);
    // A repository renamed or moved (`repository.renamed`, `.transferred`): its new name (repos.ts keeps the old one).
    if (events.some((e) => e.startsWith("installation_repositories.") || e === "installation.unsuspend" || e === "installation.new_permissions_accepted"
      || e === "repository.renamed" || e === "repository.transferred")) {
      await this.refreshRepos(api);
      next.repos_at = now.toISOString();
      refreshed = true;
    }
    const out = new Map<string, RemoteChange>();
    const nodes = [...(hints?.nodes ?? [])];
    // A commit's status or checks (`refs`): its pull requests, read again (namedItems.ts `pullsOfRefs`).
    if (hints?.refs?.length && entities.has("PullRequest")) {
      for (const id of await pullsOfRefs(api, hints.refs, reposOf(api.settings).map((r) => r.name), (q, v) => this.gql(api, q, v))) if (!nodes.includes(id)) nodes.push(id);
    }
    // An issue named by its number (`owner/repo#number`: deleted or transferred): the cache's id, whatever id the webhook had.
    for (const id of this.cachedByNumber(api, hints?.refs ?? [])) if (!nodes.includes(id)) nodes.push(id);
    if (nodes.length) for (const c of await this.readChanges(api, nodes, entities, start)) out.set(`${c.entity}|${c.record.id}`, c);
    let more = false;
    if (hints?.overflow || this.pollDue(api, next, now)) {
      if (!refreshed && (time(next.repos_at) ?? 0) < now.getTime() - REPOS_REFRESH_MS) {
        await this.refreshRepos(api);
        next.repos_at = now.toISOString();
      }
      const polled = await this.poll(api, entities, next, linked, start, now);
      for (const c of polled.changes) if (!out.has(`${c.entity}|${c.record.id}`)) out.set(`${c.entity}|${c.record.id}`, c);
      more = polled.more;
    }
    // Workflow runs and releases: their own poll and clock, only where someone watches them (stage3.ts).
    const s3 = await pollStage3(this.stage3, api, entities, next, linked, start, now, Boolean(hints?.overflow));
    for (const c of s3.changes) if (!out.has(`${c.entity}|${c.record.id}`)) out.set(`${c.entity}|${c.record.id}`, c);
    more ||= s3.more;
    // A repository that joined the installation (a webhook or the daily read found it): a new record, also when the
    // repository itself is old. An "add new" automation of repositories then adds its item. The ids leave
    // `settings.repos_added` only after this sync is good (`repos_done`), so a failed sync does not lose them.
    const added = addedRepos(api.settings);
    if (added.length) {
      if (entities.has("Repository")) {
        for (const rec of await this.fetch(api, "Repository", added)) if (!rec.deleted) out.set(`Repository|${rec.id}`, { entity: "Repository", record: rec, op: "seen" });
      }
      next.repos_done = added;
    }
    // A record that shows a known repository under a new name: the repository was renamed (repos.ts).
    this.noteRepoNames(api, [...out.values()].filter((c) => !c.record.deleted).map((c) => c.record));
    return { changes: [...out.values()], cursor: next, more };
  }

  /** The cached issues and pull requests that refs `owner/repo#number` name (by the repository's id, or its name). */
  private cachedByNumber(api: Api, refs: string[]): string[] {
    const index = new RepoIndex(api.settings);
    const out: string[] = [];
    for (const ref of refs) {
      const m = /^([A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100})#([1-9][0-9]{0,9})$/.exec(ref);
      if (!m) continue;
      const repo = index.resolve(m[1]);
      for (const r of api.ctx.db.raw<{ external_id: string }>(
        `SELECT external_id FROM external_record WHERE connection_id = ? AND entity IN ('Issue', 'PullRequest') AND deleted = 0
           AND json_extract(fields, '$.number') = ? AND (json_extract(fields, '$.repo_id') = ? OR lower(json_extract(fields, '$.repo')) = ?) LIMIT 2`,
        api.connId, Number(m[2]), repo?.node_id ?? "", (repo?.name ?? m[1]).toLowerCase())) if (!out.includes(r.external_id)) out.push(r.external_id);
    }
    return out;
  }

  /** A poll is due after the poll interval (30 minutes at least while webhooks bring the changes), or while one round of
   *  the watched repositories is not done. */
  private pollDue(api: Api, cursor: Obj, now: Date): boolean {
    if (cursor.poll_next !== undefined && cursor.poll_next !== null) return true;
    const last = time(cursor.polled_at);
    if (last === null) return true;
    return now.getTime() - last >= this.pollEvery(api) * 60_000 - 30_000;
  }

  /** Whether webhooks bring the changes: the server's app, or own keys with a webhook secret. Both are set up with the
   *  app (its manifest names the webhook), so they need no webhook seen first. */
  webhooksLive(api: HookFacts, _now?: Date): boolean {
    return api.platform || Boolean(text(api.creds.webhook_secret));
  }

  private hooked(api: Api): boolean {
    return this.webhooksLive(api);
  }

  /** The minutes between polls: the admin's or the provider's interval, 30 at least while webhooks bring the changes. */
  private pollEvery(api: Api): number {
    return Math.max(pollMinutes({ settings: api.settings }, this), this.hooked(api) ? HOOKED_POLL_MINUTES : 0);
  }

  /** The next sync of a connection with webhooks: when its poll is due (at most `HOOKED_POLL_MINUTES` from now). A
   *  webhook queues a sync of its own, so an idle connection wakes its object only for the poll. Without webhooks: the
   *  poll interval, as for every provider. */
  syncMinutes(api: Api, cursor: Record<string, any>, poll: number, now: Date): number {
    if (!this.hooked(api) || (cursor.poll_next !== undefined && cursor.poll_next !== null)) return poll;
    // The poll of workflow runs and releases (stage3.ts, `cursor.s3`) has its own time: the sooner of the two.
    const s3 = obj(cursor.s3) ?? {};
    if (Object.values(obj(s3.next) ?? {}).some((v) => Number(v) > 0)) return poll;
    const every = this.pollEvery(api);
    const last = time(cursor.polled_at);
    if (last === null) return poll;
    const lasts = [last, ...(s3.polled_at !== undefined ? [time(s3.polled_at) ?? 0] : [])];
    const wait = Math.ceil((Math.min(...lasts) + every * 60_000 - now.getTime()) / 60_000);
    return Math.max(poll, Math.min(every, wait));
  }

  /** Records of these node ids as changes. A record made since the connection began is `seen` (new to the feed, so an
   *  automation adds its item), an older one `updated`. A null node is a deletion only when the cache holds the id. */
  private async readChanges(api: Api, list: string[], entities: Set<string>, start: string): Promise<RemoteChange[]> {
    const clean = [...new Set(list.filter(Boolean))];
    const nodes = await this.readNodes(api, clean);
    const out: RemoteChange[] = [];
    const missing: string[] = [];
    const begin = time(start) ?? 0;
    nodes.forEach((n, i) => {
      if (n === UNREACHABLE) return; // out of reach, not gone: no change
      const found = normalizeNode(n, normalizeOpts(api));
      if (!found) {
        if (n === null || n === undefined) missing.push(clean[i]);
        return;
      }
      if (!entities.has(found.entity) || !kindReadable(api.settings, found.entity)) return;
      const made = time(obj(n)?.createdAt);
      out.push({ entity: found.entity, record: found.record, op: made !== null && made >= begin ? "seen" : "updated" });
    });
    await runTimes(this.stage3, api, out.filter((c) => c.entity === "WorkflowRun").map((c) => c.record));
    if (missing.length) {
      const cached = this.cachedOf(api, missing);
      const away = await this.outOfReach(api, cached);
      for (const r of cached) {
        if (away.has(r.external_id)) continue; // its repository left the installation: out of reach, not gone
        // A workflow run or a release out of reach for want of a permission is not gone.
        if (entities.has(r.entity) && kindReadable(api.settings, r.entity)) out.push({ entity: r.entity, record: { id: r.external_id, display: r.display, fields: {}, status: null, version: null, deleted: true }, op: "deleted" });
      }
    }
    return out;
  }

  /** The live cached records of these ids, with their fields (for their repository). */
  private cachedOf(api: Api, list: string[]): { entity: string; external_id: string; display: string; fields: Obj }[] {
    if (!list.length) return [];
    return api.ctx.db.raw<{ entity: string; external_id: string; display: string; repo_id: string | null; repo: string | null; full_name: string | null }>(
      `SELECT entity, external_id, display, json_extract(fields, '$.repo_id') AS repo_id, json_extract(fields, '$.repo') AS repo,
         json_extract(fields, '$.full_name') AS full_name FROM external_record WHERE connection_id = ? AND ${ANY_KIND_SQL} AND deleted = 0
         AND external_id IN (SELECT value FROM json_each(?))`, api.connId, ids(list))
      .map(({ repo_id, repo, full_name, ...r }) => ({ ...r, fields: { repo_id, repo, full_name } }));
  }

  /** The ids of cached records that GitHub gave no node for (NOT_FOUND), whose repository the installation no longer
   *  reaches. GitHub can answer NOT_FOUND, not FORBIDDEN, for a node of a repository that left the installation's
   *  selection: such a record is out of reach, not deleted (INTG-2). The installation's list of repositories is read
   *  again first, once in a sync. When that read fails, every record counts as out of reach: the next sync asks again. */
  private async outOfReach(api: Api, cached: { entity: string; external_id: string; fields: Obj }[]): Promise<Set<string>> {
    if (!cached.length) return new Set();
    if (!FRESH_REPOS.has(api)) {
      try {
        await this.refreshRepos(api);
      } catch {
        return new Set(cached.map((r) => r.external_id));
      }
    }
    const index = new RepoIndex(api.settings);
    const out = new Set<string>();
    for (const r of cached) {
      const repo = r.entity === "Repository" ? index.resolve(r.external_id) : index.ofRecord(r.fields);
      if (!repo) out.add(r.external_id);
    }
    return out;
  }

  /** The repositories the sync must poll: those of records that rows link, and those where an automation adds an item
   *  for each new record (all, or the repositories of its import's filter). A "names the item" automation adds only the
   *  repositories of cached pull requests: webhooks bring the pull requests of other repositories, and a connection
   *  without webhooks reads them in turns (`pollNamed`). Others cost nothing. Names resolve through the repositories'
   *  ids (repos.ts), so a renamed repository stays watched. */
  watched(api: Api, linked: Map<string, Set<string>>): string[] {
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
    const linkedIds = [...linked.values()].flatMap((s) => [...s]);
    if (linkedIds.length) {
      for (const r of api.ctx.db.raw<{ entity: string; external_id: string; repo_id: string | null; repo: string | null }>(
        `SELECT DISTINCT entity, external_id, json_extract(fields, '$.repo_id') AS repo_id, COALESCE(json_extract(fields, '$.repo'), json_extract(fields, '$.full_name')) AS repo
          FROM external_record WHERE connection_id = ? AND ${ANY_KIND_SQL} AND external_id IN (SELECT value FROM json_each(?))`, api.connId, ids(linkedIds))) {
        add(r.repo_id, r.entity === "Repository" ? r.external_id : null, r.repo);
      }
    }
    const triggers = api.ctx.db.raw<{ t: string }>(
      `SELECT a.trigger AS t FROM automation a JOIN field f ON f.id = json_extract(a.trigger, '$.field_id')
        WHERE a.enabled = 1 AND json_extract(a.trigger, '$.type') = ? AND json_extract(f.config, '$.connection_id') = ?
          AND json_extract(f.config, '$.entity') IN ('Issue', 'PullRequest', 'Milestone')`, `${this.key}.record_created`, api.connId);
    for (const row of triggers) {
      let trigger: Obj = {};
      try {
        trigger = obj(typeof row.t === "string" ? JSON.parse(row.t) : row.t) ?? {};
      } catch {
        trigger = {};
      }
      const only = triggerRepos(trigger);
      if (only.length) only.forEach((n) => add(n));
      else for (const r of index.list) out.add(r.name);
    }
    // A pull request can name an item: the repositories of the pull requests that the cache holds.
    if (namesItems(api.ctx, api.connId)) {
      for (const r of api.ctx.db.raw<{ repo_id: string | null; repo: string | null }>(
        `SELECT DISTINCT json_extract(fields, '$.repo_id') AS repo_id, json_extract(fields, '$.repo') AS repo FROM external_record
          WHERE connection_id = ? AND entity = 'PullRequest' AND deleted = 0`, api.connId)) add(r.repo_id, r.repo);
    }
    return [...out].sort();
  }

  /** One part of the poll: at most POLL_REPOS watched repositories, each with
   *  `GET /repos/{o}/{r}/issues?state=all&sort=updated&direction=asc&since=…` (an `If-None-Match` while the address is the
   *  same: a 304 costs no record read), and its milestones when milestones matter. Changed records are read through
   *  GraphQL. The round moves on at each part (`poll_next`). A repository that sent a full page has more to read: it
   *  comes first in the next part (`poll_again`), with at most half of the part while other repositories wait. The
   *  round is done when every repository is read to its end. */
  private async poll(api: Api, entities: Set<string>, next: Obj, linked: Map<string, Set<string>>, start: string, now: Date): Promise<{ changes: RemoteChange[]; more: boolean }> {
    const watched = this.watched(api, linked);
    const offset = Math.min(Math.max(0, Math.trunc(Number(next.poll_next)) || 0), watched.length);
    const again = (Array.isArray(next.poll_again) ? next.poll_again : []).map(String).filter((n: string) => watched.includes(n));
    const takeAgain = again.slice(0, offset < watched.length ? Math.ceil(POLL_REPOS / 2) : POLL_REPOS);
    const fresh = watched.slice(offset, offset + POLL_REPOS - takeAgain.length);
    const batch = [...new Set([...takeAgain, ...fresh])];
    const kept = (obj(next.repos) ?? {}) as Record<string, RepoCursor>;
    const repos: Record<string, RepoCursor> = {};
    for (const name of watched) if (kept[name]) repos[name] = kept[name];
    const changes: RemoteChange[] = [];
    const full = new Set<string>();
    const issues = entities.has("Issue") || entities.has("PullRequest");
    // The repositories are asked together (each has its own cursor; the connection's slots limit the requests in
    // flight), and their changes are merged in the repositories' order.
    const polled = await Promise.all(batch.map(async (name) => {
      // A repository watched for the first time: changes from the last round on.
      const rc: RepoCursor = { ...(repos[name] ?? { since: String(next.polled_at ?? start) }) };
      const found: RemoteChange[] = [];
      let isFull = false, gone = false;
      try {
        if (issues) {
          const r = await this.pollIssues(api, name, rc, entities, start);
          found.push(...r.changes);
          isFull = r.full;
        }
        // Milestones once a round: not again for a repository that comes back for more issues.
        if (entities.has("Milestone") && !takeAgain.includes(name)) found.push(...(await this.pollMilestones(api, name, rc, entities, start)));
      } catch (e) {
        if (!(e instanceof GithubError) || e.remoteStatus !== 404) throw e;
        gone = true;
        delete rc.page;
      }
      return { name, rc, found, isFull, gone };
    }));
    for (const r of polled) {
      changes.push(...r.found);
      if (r.isFull) full.add(r.name);
      if (r.gone) next.repos_at = null; // the repository left the installation: read the list again at the next poll
      repos[r.name] = r.rc;
    }
    next.repos = repos;
    const left = [...new Set([...again.filter((n: string) => !takeAgain.includes(n)), ...batch.filter((n) => full.has(n))])];
    const moved = offset + fresh.length;
    if (moved < watched.length || left.length) {
      next.poll_next = moved;
      if (left.length) next.poll_again = left;
      else delete next.poll_again;
      return { changes, more: true };
    }
    delete next.poll_next;
    delete next.poll_again;
    next.polled_at = now.toISOString();
    // Without webhooks, a pull request of a repository that nobody watches can name an item: read those in turns.
    if (!this.hooked(api) && entities.has("PullRequest") && namesItems(api.ctx, api.connId)) {
      changes.push(...(await this.pollNamed(api, entities, next, watched, start, now)));
    } else delete next.rot;
    // Linked repositories have no webhook for a push: read them again at most once an hour.
    const repoIds = [...(linked.get("Repository") ?? [])];
    if (entities.has("Repository") && repoIds.length && (time(next.repositories_at) ?? 0) < now.getTime() - REPOSITORY_READ_MS) {
      for (const rec of await this.fetch(api, "Repository", repoIds.sort())) changes.push({ entity: "Repository", record: rec, op: rec.deleted ? "deleted" : "updated" });
      next.repositories_at = now.toISOString();
    }
    return { changes, more: false };
  }

  /** A connection without webhooks whose pull requests name items: at each round, POLL_REPOS of the repositories that
   *  `watched` leaves out, in turns (`cursor.rot`: `i` the next one, `since` the start of the turn before, `at` the start
   *  of this turn). Each gives its newest pull requests (`GET /repos/{o}/{r}/pulls?sort=updated&direction=desc`, one
   *  page); those changed since `since` and not cached in this version are read. A repository with more than 100 pull
   *  requests changed in one turn gives only its newest 100. */
  private async pollNamed(api: Api, entities: Set<string>, next: Obj, watched: string[], start: string, now: Date): Promise<RemoteChange[]> {
    const others = reposOf(api.settings).map((r) => r.name).filter((n) => !watched.includes(n)).sort();
    if (!others.length) {
      delete next.rot;
      return [];
    }
    const rot: Obj = { i: 0, since: String(next.rot?.since ?? start), at: now.toISOString(), ...(obj(next.rot) ?? {}) };
    let i = Math.min(Math.max(0, Math.trunc(Number(rot.i)) || 0), others.length);
    if (i >= others.length) {
      // A new turn: from the start of the last one, so that nothing between two visits is missed.
      rot.since = rot.at;
      rot.at = now.toISOString();
      i = 0;
    }
    const since = time(rot.since) ?? time(start) ?? now.getTime();
    const read: string[] = [];
    // The repositories are asked together (the connection's `maxConcurrency` limits the requests in flight); the
    // answers are merged in the repositories' order (PERF2-9).
    const pages = await Promise.all(others.slice(i, i + POLL_REPOS).map((name) =>
      this.call(api, "GET", `/repos/${name}/pulls`, { params: { state: "all", sort: "updated", direction: "desc", per_page: PAGE }, ok: [404] })));
    for (const r of pages) {
      if (r.status === 404) continue;
      const list = ((Array.isArray(r.jsonOr([])) ? r.jsonOr([]) : []) as unknown[]).map(obj).filter((x): x is Obj => x !== null)
        .filter((x) => (time(x.updated_at) ?? 0) >= since && text(x.node_id));
      const cached = this.versions(api, list.map((x) => text(x.node_id)));
      for (const x of list) if (cached.get(text(x.node_id)) !== text(x.updated_at)) read.push(text(x.node_id));
    }
    rot.i = i + POLL_REPOS;
    next.rot = rot;
    return read.length ? this.readChanges(api, read, entities, start) : [];
  }

  /** Versions (GitHub's `updatedAt`) the cache holds for these ids. */
  private versions(api: Api, list: string[]): Map<string, string | null> {
    if (!list.length) return new Map();
    return new Map(api.ctx.db.raw<{ external_id: string; version: string | null }>(
      `SELECT external_id, version FROM external_record WHERE connection_id = ? AND ${ANY_KIND_SQL} AND external_id IN (SELECT value FROM json_each(?))`,
      api.connId, ids(list)).map((r) => [r.external_id, r.version]));
  }

  /** The issues of one repository changed since `rc.since`, oldest change first, one page. A full page whose changes all
   *  have the `since` time (a bulk change of 100 or more issues in one second) cannot move `since` on: the next read
   *  takes the next page of the same address (`rc.page`). The ETag fits the first page only. */
  private async pollIssues(api: Api, name: string, rc: RepoCursor, entities: Set<string>, start: string): Promise<{ changes: RemoteChange[]; full: boolean }> {
    const page = Math.max(1, Math.trunc(Number(rc.page)) || 1);
    const sameAddress = page === 1 && Boolean(rc.etag) && rc.etag_since === rc.since;
    const since = new Date(time(rc.since) ?? Date.now()).toISOString().replace(/\.\d{3}Z$/, "Z");
    const r = await this.call(api, "GET", `/repos/${name}/issues`, { params: { state: "all", sort: "updated", direction: "asc", since, per_page: PAGE, ...(page > 1 ? { page } : {}) },
      headers: sameAddress ? { "If-None-Match": rc.etag! } : {}, ok: [304] });
    if (r.status === 304) return { changes: [], full: false };
    const items = ((Array.isArray(r.jsonOr([])) ? r.jsonOr([]) : []) as unknown[]).map(obj).filter((x): x is Obj => x !== null);
    const etag = r.headers.get("etag");
    if (page === 1 && etag) {
      rc.etag = etag;
      rc.etag_since = rc.since;
    } else {
      delete rc.etag;
      delete rc.etag_since;
    }
    const before = time(rc.since) ?? 0;
    let newest = before;
    const read: string[] = [];
    const rest = items.map((raw) => issueFromRest(raw, { repo: { full_name: name } }));
    const cached = this.versions(api, rest.map((x) => x.node).filter(Boolean));
    for (const x of rest) {
      const t = time(x.updatedAt);
      if (t !== null && t > newest) newest = t;
      if (!x.node || !entities.has(x.entity)) continue;
      if (x.updatedAt && cached.get(x.node) === x.updatedAt) continue; // the cache has this version: no record read
      read.push(x.node);
    }
    const full = items.length >= PAGE;
    if (full && newest <= before) {
      rc.page = page + 1; // a whole page of one second: the next page, same `since`
    } else {
      // Past a run of pages of one second, `since` moves one second on: those changes are read. A second that may still
      // get changes (the last minute) stays.
      const past = page > 1 && newest <= before && before < Date.now() - 60_000 ? before + 1000 : newest;
      if (past > before) rc.since = new Date(past).toISOString();
      delete rc.page;
    }
    return { changes: read.length ? await this.readChanges(api, read, entities, start) : [], full };
  }

  /** The milestones of one repository that changed. Up to 100 milestones: the REST list (an ETag: a 304 costs no
   *  record read). A repository with more (`rc.m_many`): GraphQL, newest change first, until a milestone older than the
   *  last poll (`rc.m_since`). */
  private async pollMilestones(api: Api, name: string, rc: RepoCursor, entities: Set<string>, start: string): Promise<RemoteChange[]> {
    if (rc.m_many) return this.pollManyMilestones(api, name, rc, entities, start);
    const r = await this.call(api, "GET", `/repos/${name}/milestones`, { params: { state: "all", per_page: PAGE },
      headers: rc.m_etag ? { "If-None-Match": rc.m_etag } : {}, ok: [304] });
    if (r.status === 304) return [];
    const etag = r.headers.get("etag");
    if (etag) rc.m_etag = etag;
    const items = ((Array.isArray(r.jsonOr([])) ? r.jsonOr([]) : []) as unknown[]).map(obj).filter((x): x is Obj => x !== null);
    if (items.length >= PAGE) {
      // More than one page: the REST list is sorted by due date, so a change on a later page would not show.
      rc.m_many = true;
      delete rc.m_etag;
      rc.m_since = rc.since;
      return this.pollManyMilestones(api, name, rc, entities, start);
    }
    const cached = this.versions(api, items.map((m) => text(m.node_id)).filter(Boolean));
    const read = items.filter((m) => text(m.node_id) && cached.get(text(m.node_id)) !== text(m.updated_at)
      && (time(m.updated_at) ?? 0) >= (time(start) ?? 0)).map((m) => text(m.node_id));
    return read.length ? this.readChanges(api, read, entities, start) : [];
  }

  private async pollManyMilestones(api: Api, name: string, rc: RepoCursor, entities: Set<string>, start: string): Promise<RemoteChange[]> {
    const vars = repoVars(name);
    if (!vars) return [];
    const since = Math.max(time(rc.m_since) ?? 0, time(start) ?? 0);
    const read: string[] = [];
    let newest = since;
    let after: string | null = null;
    for (let page = 0; page < MILESTONE_PAGES; page++) {
      const { data } = await this.gql(api, MILESTONES_BY_UPDATE_QUERY, { ...vars, first: PAGE, after });
      const conn = obj(data?.repository?.milestones);
      let older = false;
      const nodes = ((conn?.nodes ?? []) as unknown[]).map(obj).filter((x): x is Obj => x !== null);
      const cached = this.versions(api, nodes.map((m) => text(m.id)).filter(Boolean));
      for (const m of nodes) {
        const t = time(m.updatedAt) ?? 0;
        if (t < since) {
          older = true;
          break;
        }
        if (t > newest) newest = t;
        if (text(m.id) && cached.get(text(m.id)) !== text(m.updatedAt)) read.push(text(m.id));
      }
      const info = obj(conn?.pageInfo);
      if (older || !info?.hasNextPage || !info.endCursor) break;
      after = String(info.endCursor);
    }
    if (newest > since) rc.m_since = new Date(newest).toISOString();
    return read.length ? this.readChanges(api, read, entities, start) : [];
  }

  // ── imports ──
  /** The repositories an import reads: its `repositories` filter (those the connection reaches), else all. */
  private importRepos(api: Api, where: Obj): string[] {
    const index = new RepoIndex(api.settings);
    const chosen = filterValues(where.repositories);
    if (!chosen.length) return index.list.map((r) => r.name);
    const nodes = index.nodes(chosen);
    return index.list.filter((r) => nodes.has(r.node_id)).map((r) => r.name);
  }

  async listRecords(api: Api, entity: string, where: Record<string, any>, after: any = null): Promise<[RecordData[], any]> {
    if (where.parents?.length) return this.children(api, entity, where, after);
    if (entity in STAGE3_PERMISSION) return listStage3(this.stage3, api, entity, where, after);
    if (entity === "Repository") {
      const all = reposOf(api.settings);
      const offset = Math.max(0, Math.trunc(Number(after?.i)) || 0);
      const slice = all.slice(offset, offset + PAGE).map((r) => r.node_id).filter(Boolean);
      const recs = (await this.fetch(api, entity, slice)).filter((r) => !r.deleted && !(where.active && r.fields.archived));
      return [recs, offset + PAGE < all.length ? { i: offset + PAGE } : null];
    }
    const repos = this.importRepos(api, where);
    const i = Math.max(0, Math.trunc(Number(after?.i)) || 0);
    if (i >= repos.length) return [[], null];
    const vars = { ...repoVars(repos[i])!, first: PAGE, after: after?.after ?? null };
    const labels = splitList(where.labels);
    const since = /^\d{4}-\d{2}-\d{2}/.test(text(where.since)) ? text(where.since).slice(0, 10) : null;
    // The day starts at the reader's local midnight when the web app sent it (`since_at`), else at UTC midnight.
    const from = since ? sinceAt({ since, since_at: where.since_at }) ?? `${since}T00:00:00Z` : null;
    let page: Obj | null = null;
    let stop = false;
    if (entity === "Issue") {
      const { data } = await this.gqlChecked(api, () => REPO_ISSUES_QUERY, { ...vars, states: issueStates(where.statuses), labels: labels.length ? labels : null,
        since: from });
      page = obj(data?.repository?.issues);
    } else if (entity === "PullRequest") {
      const { data } = await this.gqlChecked(api, (checks) => repoPullsQuery({ checks }), { ...vars, states: pullStates(where.statuses), labels: labels.length ? labels : null });
      page = obj(data?.repository?.pullRequests);
    } else if (entity === "Milestone") {
      const { data } = await this.gql(api, REPO_MILESTONES_QUERY, { ...vars, states: milestoneStates(where.statuses), query: null });
      page = obj(data?.repository?.milestones);
    } else return [[], null];
    let recs: RecordData[] = [];
    for (const n of (page?.nodes ?? []) as unknown[]) {
      const found = normalizeNode(n, normalizeOpts(api));
      if (!found || found.entity !== entity) continue;
      // Pull requests have no `since` in GraphQL: they come newest change first, so the first older one ends the list.
      if (entity === "PullRequest" && from && !(Date.parse(text(obj(n)?.updatedAt)) >= Date.parse(from))) {
        stop = true;
        break;
      }
      recs.push(found.record);
    }
    if (where.statuses?.length) recs = recs.filter((r) => where.statuses.includes(r.status));
    const info = obj(page?.pageInfo);
    const more = !stop && info?.hasNextPage && info.endCursor ? { i, after: info.endCursor } : i + 1 < repos.length ? { i: i + 1 } : null;
    return [recs, more];
  }

  /** Subitems of an import: the issues of each milestone, or the milestones of each repository. */
  private async children(api: Api, entity: string, where: Obj, after: any): Promise<[RecordData[], any]> {
    const parents = (where.parents as unknown[]).map(String);
    const field = text(where.parent_field);
    const n = Math.max(0, Math.trunc(Number(after?.n)) || 0);
    if (n >= parents.length) return [[], null];
    let page: Obj | null = null;
    if (entity === "Issue" && field === "parent_id") return subIssues(this.stage3, api, parents, after);
    if (entity === "Issue" && field === "milestone_id") {
      const { data } = await this.gqlChecked(api, () => MILESTONE_ISSUES_QUERY, { id: parents[n], first: PAGE, after: after?.after ?? null });
      page = obj(data?.node?.issues);
    } else if (entity === "Milestone" && field === "repo_id") {
      const repo = reposOf(api.settings).find((r) => r.node_id === parents[n]);
      if (repo) {
        const { data } = await this.gql(api, REPO_MILESTONES_QUERY, { ...repoVars(repo.name)!, first: PAGE, after: after?.after ?? null, states: null, query: null });
        page = obj(data?.repository?.milestones);
      }
    } else return [[], null];
    const recs = ((page?.nodes ?? []) as unknown[]).map((x) => normalizeNode(x, normalizeOpts(api))).filter((x) => x?.entity === entity).map((x) => x!.record);
    const info = obj(page?.pageInfo);
    return [recs, info?.hasNextPage && info.endCursor ? { n, after: info.endCursor } : n + 1 < parents.length ? { n: n + 1 } : null];
  }

  /** Issues and pull requests: the sum of GitHub's search counts (about: search cannot tell every status apart).
   *  Repositories: the connection's. Milestones: null. */
  async countRecords(api: Api, entity: string, where: Record<string, any>): Promise<number | null> {
    if (where.parents?.length) return null;
    if (entity === "Repository") return where.active ? null : reposOf(api.settings).length;
    if (entity !== "Issue" && entity !== "PullRequest") return null;
    const queries = searchQueries(entity, { statuses: where.statuses, since: where.since, sinceAt: sinceAt(where), labels: entity === "Issue" ? filterValues(where.labels) : null },
      this.importRepos(api, where));
    // GitHub's search takes 30 requests a minute: past COUNT_QUERIES the count is unknown (the preview asks to choose
    // repositories).
    if (queries.length > COUNT_QUERIES) return null;
    const counts = await Promise.all(queries.map((q) => this.gql(api, COUNT_QUERY, { q })));
    return counts.reduce((n, r) => n + (Number(r.data?.search?.issueCount ?? 0) || 0), 0);
  }

  // ── choices ──
  async listChoices(api: Api, kind: string, context: Record<string, string> = {}): Promise<Choice[]> {
    const all = reposOf(api.settings).map((r) => r.name);
    // A step's repository (`repo`), or the repositories chosen in an import's filter (`repositories`).
    const index = new RepoIndex(api.settings);
    const asked = [...new Set(splitList(context.repo ?? context.repos ?? context.repositories).map((r) => index.resolve(r)?.name).filter((r): r is string => Boolean(r)))];
    const repos = asked.length ? asked : all;
    if (kind === "repositories") return all.map((name) => ({ value: name, label: name, hint: "" }));
    api.attempts = 1; // a person waits
    // The lists of several repositories are asked together and merged in the repositories' order.
    const stage3 = await stage3Choices(this.stage3, api, kind, repos);
    if (stage3) return stage3;
    if (kind === "labels") {
      const out = new Map<string, Choice>();
      const pages = await Promise.all(repos.slice(0, 10).map((repo) => this.gql(api, LABELS_QUERY, { ...repoVars(repo)!, first: PAGE, after: null, query: null })));
      for (const { data } of pages) {
        for (const l of (data?.repository?.labels?.nodes ?? []) as Obj[]) {
          const name = text(l?.name);
          if (name && !out.has(name.toLowerCase())) out.set(name.toLowerCase(), { value: name, label: name, hint: text(l.description).slice(0, 100) });
        }
      }
      return [...out.values()].sort((a, b) => a.label.localeCompare(b.label));
    }
    if (kind === "milestones") {
      const out: Choice[] = [];
      const listed = repos.slice(0, 10);
      const pages = await Promise.all(listed.map((repo) => this.gql(api, REPO_MILESTONES_QUERY, { ...repoVars(repo)!, first: PAGE, after: null, states: ["OPEN"], query: null })));
      for (const [n, { data }] of pages.entries()) {
        const repo = listed[n];
        for (const m of (data?.repository?.milestones?.nodes ?? []) as Obj[]) {
          if (text(m?.title)) out.push({ value: text(m.title), label: text(m.title), hint: repos.length > 1 ? repo : text(m.dueOn).slice(0, 10) });
        }
      }
      return out;
    }
    if (kind === "issue_types") {
      if (!repos.length) return [];
      const { data } = await this.gql(api, ISSUE_TYPES_QUERY, repoVars(repos[0])!);
      return ((data?.repository?.issueTypes?.nodes ?? []) as Obj[]).filter((t) => t && t.isEnabled !== false && text(t.name))
        .map((t) => ({ value: text(t.name), label: text(t.name), hint: text(t.description).slice(0, 100) }));
    }
    return super.listChoices(api, kind, context);
  }

  /** Assignees and an issue type that GitHub dropped without an error (applied.ts). */
  notApplied(_entity: string, values: Record<string, unknown>, after: RecordData): Record<string, unknown> {
    return notApplied(values, after);
  }

  /** Whether the repository has a label of exactly this name (any case). One request; a name without a comma needs none
   *  of the callers. */
  async hasLabel(api: Api, repo: string, name: string): Promise<boolean> {
    const vars = repoVars(this.repo(api, repo).name);
    if (!vars || !name.trim()) return false;
    const { data } = await this.gql(api, LABELS_QUERY, { ...vars, first: PAGE, after: null, query: name.trim() });
    return ((data?.repository?.labels?.nodes ?? []) as Obj[]).some((l) => lower(l?.name) === name.trim().toLowerCase());
  }

  // ── writing ──
  /** The record as it is now, after a write: read through GraphQL, so its id and fields match the sync's. */
  private async reread(api: Api, entity: string, nodeId: string): Promise<RecordData> {
    const [rec] = await this.fetch(api, entity, [nodeId]);
    if (!rec || rec.deleted) throw new IntegrationError(`GitHub: the ${this.entity(entity).label.toLowerCase()} is gone`);
    return rec;
  }

  /** The repository and the number of a record (the cache, else GitHub). */
  async locate(api: Api, entity: string, id: string): Promise<{ repo: string; number: number }> {
    const cached = api.ctx.db.one<{ fields: unknown }>("external_record",
      "SELECT fields FROM external_record WHERE connection_id = ? AND entity = ? AND external_id = ? AND deleted = 0", api.connId, entity, id);
    let fields = obj(typeof cached?.fields === "string" ? JSON.parse(cached.fields) : cached?.fields);
    if (!fields?.repo || typeof fields.number !== "number") fields = (await this.reread(api, entity, id)).fields;
    if (!fields?.repo || typeof fields.number !== "number") throw new IntegrationError("GitHub: the record names no repository");
    // By the repository's id first: the record may carry a name that the repository had before a rename.
    return { repo: (new RepoIndex(api.settings).ofRecord(fields) ?? this.repo(api, fields.repo)).name, number: fields.number };
  }

  /** A milestone's number from its title (or its number). "none" (any case) removes it: null. */
  private async milestoneNumber(api: Api, repo: string, value: unknown): Promise<number | null> {
    const v = text(value);
    if (v.toLowerCase() === "none") return null;
    // Every page (a repository can have more than 100 milestones), at most MILESTONE_PAGES * 2.
    for (let page = 1; page <= MILESTONE_PAGES * 2; page++) {
      const r = await this.call(api, "GET", `/repos/${repo}/milestones`, { params: { state: "all", per_page: PAGE, page } });
      const list = ((r.jsonOr([]) ?? []) as unknown[]).map(obj).filter((x): x is Obj => x !== null);
      const byTitle = list.find((m) => lower(m.title) === v.toLowerCase());
      if (byTitle) return Number(byTitle.number);
      if (/^\d+$/.test(v) && list.some((m) => Number(m.number) === Number(v))) return Number(v);
      if (list.length < PAGE) break;
    }
    throw new IntegrationError(`GitHub: ${repo} has no milestone '${v}'`);
  }

  /** An issue's REST id from `#123`, `owner/repo#123` or its address (`duplicate_issue_id`). */
  private async issueId(api: Api, repo: string, value: unknown): Promise<number> {
    const v = text(value);
    const ref = this.parseRef(api, /^#\d+$/.test(v) ? `${repo}${v}` : v);
    const hit = ref ? await this.byNumber(api, ref.repos[0], ref.number) : null;
    if (!hit || hit.entity !== "Issue" || !Number(hit.raw.id)) throw new IntegrationError(`GitHub: no issue '${v}' (Duplicate of)`);
    return Number(hit.raw.id);
  }

  private async dueOn(value: unknown): Promise<string | null> {
    const v = text(value);
    if (!v || v.toLowerCase() === "none") return null;
    if (!/^\d{4}-\d{2}-\d{2}/.test(v)) throw new IntegrationError(`GitHub: '${v}' is not a date (Due date)`);
    return `${v.slice(0, 10)}T00:00:00Z`;
  }

  async create(api: Api, entity: string, values: Record<string, any>, lines: Record<string, any>[], options: Record<string, any> | null = null): Promise<RecordData> {
    // A release is always a draft: Plugboard never publishes one (stage3.ts).
    if (entity === "Release") return createDraftRelease(this.stage3, api, values);
    if (entity !== "Issue" && entity !== "Milestone") return super.create(api, entity, values, lines, options);
    const repo = this.repo(api, values.repo).name;
    const title = text(values.title);
    if (!title) throw new IntegrationError(`A GitHub ${entity === "Issue" ? "issue" : "milestone"} needs a title`);
    if (entity === "Milestone") {
      const body: Obj = { title: title.slice(0, 255) };
      if (text(values.description)) body.description = text(values.description);
      if (text(values.due)) body.due_on = await this.dueOn(values.due);
      if (["open", "closed"].includes(lower(values.state))) body.state = lower(values.state);
      const made = (obj((await this.call(api, "POST", `/repos/${repo}/milestones`, { json: body })).jsonOr({})) ?? {}) as Obj;
      return this.reread(api, entity, text(made.node_id));
    }
    const body: Obj = { title: title.slice(0, 256) };
    if (text(values.body)) body.body = String(values.body);
    if (splitList(values.assignees).length) body.assignees = splitList(values.assignees);
    const labels = [...splitList(values.labels), ...splitList(values.labels_add)];
    if (labels.length) body.labels = [...new Set(labels)];
    if (text(values.milestone)) body.milestone = await this.milestoneNumber(api, repo, values.milestone);
    if (text(values.type)) body.type = text(values.type);
    const made = (obj((await this.call(api, "POST", `/repos/${repo}/issues`, { json: body })).jsonOr({})) ?? {}) as Obj;
    return this.reread(api, entity, text(made.node_id));
  }

  /** Board values in a title, a description or release notes pass `escapeValue` (CLAUDE.md, "Safety rules"): a value
   *  that a person typed in a cell then mentions nobody and links or closes no issue. Lists and people stay as they are.
   *  GitHub shows a milestone's title and a release's name as plain text, and a step finds a milestone by its title:
   *  these stay as they are. */
  override valueEscape(entity: string, key: string): ((text: string) => string) | null {
    return MARKDOWN_FIELDS.has(key) && !PLAIN_FIELDS.has(`${entity}.${key}`) ? escapeValue : null;
  }

  /** Assignees and asked reviewers name GitHub accounts: a People column's token gives the linked accounts of its
   *  people. */
  override peopleFields(entity: string): string[] {
    const assignees = ["assignees", "assignees_add", "assignees_remove"];
    return entity === "PullRequest" ? [...assignees, "reviewers_add"] : entity === "Issue" ? assignees : [];
  }

  override async peopleAccounts(a: ActionContext, api: Api, userIds: string[]): Promise<{ accounts: string[]; missing: string[]; reason: string }> {
    const { logins, missing } = await loginsOf(a, api, this, userIds);
    return { accounts: logins, missing, reason: "No linked GitHub account (Settings → My account → Link GitHub)" };
  }

  /** Changes a record. Empty values are left alone. Lists: `labels` and `assignees` replace all; `_add` and `_remove`
   *  change some. A close reason closes the issue. Nothing merges, pushes or deletes. */
  async update(api: Api, entity: string, externalId: string, values: Record<string, any>): Promise<RecordData> {
    if (!["Issue", "PullRequest", "Milestone"].includes(entity)) return super.update(api, entity, externalId, values);
    const given = Object.fromEntries(Object.entries(values).filter(([, v]) => text(v) !== ""));
    if (!Object.keys(given).length) throw new IntegrationError("Nothing to change: every value was empty");
    const { repo, number } = await this.locate(api, entity, externalId);
    if (entity === "Milestone") {
      const body: Obj = {};
      if ("title" in given) body.title = text(given.title).slice(0, 255);
      if ("description" in given) body.description = String(given.description);
      if ("due" in given) body.due_on = await this.dueOn(given.due);
      if ("state" in given) body.state = this.state(given.state);
      if (Object.keys(body).length) await this.call(api, "PATCH", `/repos/${repo}/milestones/${number}`, { json: body });
      return this.reread(api, entity, externalId);
    }
    const issue: Obj = {};
    const pull: Obj = {};
    const main = entity === "Issue" ? issue : pull;
    if ("title" in given) main.title = text(given.title).slice(0, 256);
    if ("body" in given) main.body = String(given.body);
    if ("state" in given) main.state = this.state(given.state);
    if (entity === "Issue" && "state_reason" in given) {
      const reason = lower(given.state_reason).replace(/\s+/g, "_");
      if (!["completed", "not_planned", "duplicate"].includes(reason)) throw new IntegrationError(`GitHub: '${text(given.state_reason)}' is not a close reason (completed, not_planned or duplicate)`);
      issue.state_reason = reason;
      if (!issue.state) issue.state = "closed";
      if (reason === "duplicate") {
        if (!("duplicate_of" in given)) throw new IntegrationError("GitHub: a duplicate needs the other issue (Duplicate of)");
        issue.duplicate_issue_id = await this.issueId(api, repo, given.duplicate_of);
      }
    }
    if ("assignees" in given) issue.assignees = splitList(given.assignees);
    if ("labels" in given) issue.labels = splitList(given.labels);
    if ("milestone" in given) issue.milestone = await this.milestoneNumber(api, repo, given.milestone);
    if (entity === "Issue" && "type" in given) issue.type = text(given.type);
    if (Object.keys(pull).length) await this.call(api, "PATCH", `/repos/${repo}/pulls/${number}`, { json: pull });
    if (Object.keys(issue).length) await this.call(api, "PATCH", `/repos/${repo}/issues/${number}`, { json: issue });
    const add = splitList(given.labels_add), remove = splitList(given.labels_remove);
    if (add.length) await this.call(api, "POST", `/repos/${repo}/issues/${number}/labels`, { json: { labels: add } });
    for (const label of remove) await this.call(api, "DELETE", `/repos/${repo}/issues/${number}/labels/${encodeURIComponent(label)}`, { ok: [404] });
    const addPeople = splitList(given.assignees_add), removePeople = splitList(given.assignees_remove);
    if (addPeople.length) await this.call(api, "POST", `/repos/${repo}/issues/${number}/assignees`, { json: { assignees: addPeople } });
    if (removePeople.length) await this.call(api, "DELETE", `/repos/${repo}/issues/${number}/assignees`, { json: { assignees: removePeople } });
    if (entity === "PullRequest" && "reviewers_add" in given) {
      const names = splitList(given.reviewers_add);
      const teams = names.filter((n) => n.includes("/")).map((n) => n.split("/").pop()!);
      const people = names.filter((n) => !n.includes("/"));
      await this.call(api, "POST", `/repos/${repo}/pulls/${number}/requested_reviewers`, { json: { reviewers: people, team_reviewers: teams } });
    }
    return this.reread(api, entity, externalId);
  }

  private state(value: unknown): string {
    const s = lower(value);
    if (s !== "open" && s !== "closed") throw new IntegrationError(`GitHub: the state is open or closed, not '${text(value)}'`);
    return s;
  }

  /** A comment on an issue or a pull request; the record read again after it (its comment count changed). */
  async comment(api: Api, entity: string, externalId: string, body: string): Promise<{ record: RecordData; url: string | null }> {
    const { repo, number } = await this.locate(api, entity, externalId);
    const made = (obj((await this.call(api, "POST", `/repos/${repo}/issues/${number}/comments`, { json: { body } })).jsonOr({})) ?? {}) as Obj;
    return { record: await this.reread(api, entity, externalId), url: text(made.html_url) || null };
  }
}

/** A node that GitHub refused with an error other than NOT_FOUND (FORBIDDEN: its repository left the installation's
 *  selection). It is out of reach, not deleted: the sync changes nothing about it. */
export const UNREACHABLE = Object.freeze({ unreachable: true });

/** `nodes` with each null that an error of its own (`path: ["nodes", i]`) other than NOT_FOUND explains as UNREACHABLE.
 *  Only NOT_FOUND (with the id in the cache: `readChanges`) is a deletion. */
export function markUnreachable(nodes: unknown[], errors: Obj[]): unknown[] {
  const out = [...nodes];
  for (const e of errors) {
    const at = Array.isArray(e.path) && e.path[0] === "nodes" ? Number(e.path[1]) : NaN;
    if (Number.isInteger(at) && at >= 0 && at < out.length && (out[at] === null || out[at] === undefined) && text(e.type) !== "NOT_FOUND") out[at] = UNREACHABLE;
  }
  return out;
}

/** Connections whose installation refused the checks of pull requests (no Checks permission): they read without them. */
const NO_CHECKS = new Set<string>();
/** Connections that GitHub refused the issue's type (`issueType`): they read without it. */
const NO_TYPES = new Set<string>();

/** The read permissions of a read-only connection's tokens: each of the installation's permissions that matters, as
 *  read. Unknown permissions: the stage 1 set. */
export function readOnlyPermissions(perms: unknown): Record<string, string> {
  const have = obj(perms);
  const keys = have ? READ_PERMISSIONS.filter((k) => have[k] === "read" || have[k] === "write") : ["metadata", "issues", "pull_requests"];
  return Object.fromEntries(keys.map((k) => [k, "read"]));
}

/** Whether the installation's permissions say that it reads no checks of a pull request: known permissions (not empty)
 *  that name neither Checks nor Commit statuses. Unknown permissions, or one of the two: GitHub's answer decides
 *  (`gqlChecked`). */
export function checksRefused(perms: unknown): boolean {
  const have = obj(perms);
  return Boolean(have) && Object.keys(have!).length > 0 && !have!.checks && !have!.statuses;
}

register(new GitHub());
