/** Links from code to items (github-integration-plan.md, section 4.11, stage 2): the parts of the GitHub provider that
 *  know item keys.
 *
 *  - Each GitHub connection has a key prefix (`settings.item_prefix`, 2 to 10 capital letters, unique among the
 *    workspace's GitHub connections). A new connection gets one from the workspace's name (keys.ts `defaultPrefix`).
 *  - The key of an item is `<prefix>-<row number>` (`WEB-120`). It names only an item on a board of the connection's
 *    workspace. Row numbers are unique in one object, and a workspace lives in one object, so they cannot collide.
 *  - Pull request records keep `item_keys`, `closes_keys`, `item_rows` and `closes_rows` (graphql.ts `itemKeyFields`),
 *    read with the connection's prefix and the organization's address (`normalizeOpts`). After a change of the prefix,
 *    the next read of a pull request finds only the keys with the new prefix: older keys in it name nothing.
 *  - `status`, `check_suite` and `workflow_run` hints name only commits (`owner/repo@sha`): `pullsOfRefs` finds the
 *    pull requests of each commit in the cache (`head_sha`), else with one GraphQL query of the repository's open pull
 *    requests. */
import type { Ctx } from "../../ctx";
import { ids } from "../../db/sql";
import type { IntegrationConnection } from "../../models";
import { Conflict, Invalid } from "../../services/errors";
import type { Api } from "../http";
import type { NormalizeOpts } from "./graphql";
import { cleanPrefix, defaultPrefix, reservedPrefix, splitKey } from "./keys";
import { splitList } from "./status";

/** The prefix of a connection's settings, or null. */
export function prefixOf(settings: Record<string, any> | null | undefined): string | null {
  return cleanPrefix(settings?.item_prefix);
}

/** What the normalizers need to find item keys in a pull request of this connection. */
export function normalizeOpts(api: Pick<Api, "settings" | "ctx">): NormalizeOpts {
  const prefix = prefixOf(api.settings);
  const origin = String(api.ctx.tenant?.origin ?? "").replace(/\/+$/, "");
  return { ...(prefix ? { prefixes: [prefix] } : {}), ...(/^https?:\/\//.test(origin) ? { origins: [origin] } : {}),
    ...(api.settings?.[OUTSIDE_PULLS] === "yes" ? { outsiders: true } : {}) };
}

/** The connection's setting "Pull requests that name items" (`settings.outside_pulls`): "no" (the default) counts only
 *  pull requests of the repository's owner, the organization's members and the repository's collaborators
 *  (graphql.ts `NAMING_ASSOCIATIONS`); "yes" also counts people outside the repository. */
export const OUTSIDE_PULLS = "outside_pulls";
export const OUTSIDE_PULLS_FIELD = {
  key: OUTSIDE_PULLS, type: "select", label: "Pull requests that name items", options: ["no", "yes"],
  labels: { no: "Only from people of the repository", yes: "Also from people outside the repository" },
  help: "People of the repository are its owner, the organization's members and its collaborators. Anyone can open a pull request " +
    "in a public repository: with \"Also from people outside the repository\", their pull requests can start the item automations",
};

/** The value of `outside_pulls` in a save: "yes" or "no". */
function outsidePullsSetting(values: Record<string, any>, out: Record<string, any>, creating: boolean): void {
  if (OUTSIDE_PULLS in values) {
    const v = values[OUTSIDE_PULLS];
    if (v === true || v === "yes") out[OUTSIDE_PULLS] = "yes";
    else if (v === false || v === null || v === "" || v === "no") out[OUTSIDE_PULLS] = "no";
    else throw new Invalid("Pull requests that name items: choose one of its choices");
  } else if (creating || !(OUTSIDE_PULLS in out)) out[OUTSIDE_PULLS] = "no";
}

/** The prefixes of the workspace's other GitHub connections. */
function takenPrefixes(ctx: Ctx, conn: Pick<IntegrationConnection, "id" | "workspace_id">): string[] {
  return ctx.db.raw<{ p: string | null }>(
    `SELECT json_extract(settings, '$.item_prefix') AS p FROM integration_connection WHERE workspace_id = ? AND provider = 'github' AND id != ?`,
    conn.workspace_id, conn.id).map((r) => cleanPrefix(r.p)).filter((p): p is string => p !== null);
}

/** `Provider.connectionSettings` for GitHub: the item key prefix. */
export function prefixSettings(ctx: Ctx, conn: Pick<IntegrationConnection, "id" | "workspace_id">, values: Record<string, any>,
  current: Record<string, any>, creating: boolean): Record<string, any> {
  const out = { ...current };
  const taken = takenPrefixes(ctx, conn);
  const given = values.item_prefix;
  if (given !== undefined && given !== null && String(given).trim() !== "") {
    const p = cleanPrefix(given);
    if (!p) throw new Invalid("Item key prefix: use 2 to 10 letters A to Z");
    // A connection that has one from before keeps it.
    if (reservedPrefix(p) && p !== prefixOf(current)) throw new Invalid(`Item key prefix: ${p} is reserved: text such as ${p}-256 or ${p}-1 would name an item. Use other letters`);
    if (taken.includes(p)) throw new Conflict(`Item key prefix: another GitHub connection of this workspace uses ${p}`);
    out.item_prefix = p;
  } else if (creating || !prefixOf(out)) {
    const ws = ctx.db.value<string>("SELECT name FROM workspace WHERE id = ?", conn.workspace_id) ?? "";
    out.item_prefix = defaultPrefix(ws, taken);
  }
  outsidePullsSetting(values, out, creating);
  return out;
}

/** `Provider.mentions`: a pull request names items by key and by address; other kinds name none. */
export function pullMentions(entity: string, fields: Record<string, any>): { rows: string[]; keys: string[]; closes: string[] } | null {
  if (entity !== "PullRequest") return null;
  return {
    rows: splitList(fields.item_rows).map((r) => r.toLowerCase()),
    keys: splitList(fields.item_keys),
    closes: [...splitList(fields.closes_keys), ...splitList(fields.closes_rows).map((r) => r.toLowerCase())],
  };
}

/** `Provider.resolveKey`: `<prefix>-<number>` with the connection's prefix → the live row of that number on a board of
 *  the connection's workspace. The sync then keeps only live top-level items. */
export function resolveItemKey(ctx: Ctx, conn: IntegrationConnection, key: string): string | null {
  const k = splitKey(key);
  const prefix = prefixOf(conn.settings);
  if (!k || !prefix || k.prefix !== prefix) return null;
  return ctx.db.value<string>(`SELECT r.id FROM "row" r JOIN board b ON b.id = r.board_id
    WHERE r.number = ? AND b.workspace_id = ? AND r.deleted_at IS NULL LIMIT 1`, k.number, conn.workspace_id) ?? null;
}

/** The prefixes of the workspace's GitHub connections that are connected, oldest first (the item view's keys). */
export function workspacePrefixes(ctx: Ctx, workspaceId: string): string[] {
  const out: string[] = [];
  for (const r of ctx.db.raw<{ p: string | null }>(`SELECT json_extract(settings, '$.item_prefix') AS p FROM integration_connection
      WHERE workspace_id = ? AND provider = 'github' AND status = 'connected' ORDER BY created_at, id`, workspaceId)) {
    const p = cleanPrefix(r.p);
    if (p && !out.includes(p)) out.push(p);
  }
  return out;
}

/** Whether an enabled "a pull request names the item" automation uses the connection: its pull requests then matter
 *  to the sync also when no column links pull requests. */
export function namesItems(ctx: Ctx, connId: string): boolean {
  return Boolean(ctx.db.value<number>(`SELECT 1 FROM automation WHERE enabled = 1 AND json_extract("trigger", '$.type') = 'github.record_named'
    AND json_extract("trigger", '$.connection_id') = ? LIMIT 1`, connId));
}

/** `owner/repo@sha` → its parts; null for anything else. */
export function splitRef(ref: string): { repo: string; sha: string } | null {
  const m = /^([A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100})@([0-9a-f]{40}|[0-9a-f]{64})$/.exec(String(ref ?? ""));
  return m ? { repo: m[1], sha: m[2] } : null;
}

/** The open pull requests of a repository with their head commits. Variables: `owner`, `name`. */
export const PULL_HEADS_QUERY = `query PullHeads($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: [OPEN], first: 100, orderBy: { field: UPDATED_AT, direction: DESC }) { nodes { id headRefOid } }
  }
}`;

/** The pull requests (node ids) whose head is one of these commits: the cached ones first; for a commit that no cached
 *  pull request has, the open pull requests of its repository (one query per repository). `repos`: the repositories
 *  that the connection reaches (others are left out). */
export async function pullsOfRefs(api: Api, refs: string[], repos: string[],
  ask: (query: string, variables: Record<string, any>) => Promise<{ data: Record<string, any> | null }>): Promise<string[]> {
  const known = new Map(repos.map((r) => [r.toLowerCase(), r]));
  const wanted = refs.map(splitRef).filter((r): r is { repo: string; sha: string } => r !== null && known.has(r.repo.toLowerCase()));
  if (!wanted.length) return [];
  const out = new Set<string>();
  const cached = api.ctx.db.raw<{ external_id: string; sha: string; repo: string }>(
    `SELECT external_id, json_extract(fields, '$.head_sha') AS sha, lower(json_extract(fields, '$.repo')) AS repo FROM external_record
      WHERE connection_id = ? AND entity = 'PullRequest' AND deleted = 0 AND json_extract(fields, '$.head_sha') IN (SELECT value FROM json_each(?))`,
    api.connId, ids(wanted.map((w) => w.sha)));
  const lacking = new Map<string, Set<string>>();
  for (const w of wanted) {
    const hits = cached.filter((c) => c.sha === w.sha && c.repo === w.repo.toLowerCase());
    for (const h of hits) out.add(h.external_id);
    if (!hits.length) {
      const name = known.get(w.repo.toLowerCase())!;
      if (!lacking.has(name)) lacking.set(name, new Set());
      lacking.get(name)!.add(w.sha);
    }
  }
  for (const [repo, shas] of lacking) {
    const [owner, name] = repo.split("/");
    const { data } = await ask(PULL_HEADS_QUERY, { owner, name });
    for (const n of (data?.repository?.pullRequests?.nodes ?? []) as Record<string, any>[]) {
      if (n && typeof n.id === "string" && shas.has(String(n.headRefOid ?? ""))) out.add(n.id);
    }
  }
  return [...out];
}
