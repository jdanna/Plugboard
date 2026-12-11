/** The repositories of a GitHub connection, by any name they had (github-integration-plan.md; review finding B9).
 *
 *  A rename or a transfer keeps a repository's ids (`id`, `node_id`) and changes its `owner/name`. Filters (the import's
 *  repositories, the "Only in this repository" setting of a step) keep the name that a person chose. So every compare
 *  goes through the ids:
 *  - `settings.repos` holds each repository with its ids and its current name (`GET /installation/repositories`).
 *  - `settings.former_names` maps an earlier name (lowercase) to the repository's node id. `renamedRepos` adds an entry
 *    when a new list of repositories, or a record, shows a known repository under a new name.
 *  - `resolveRepo` finds a repository by its current name, an earlier name, or its node id.
 *  Records carry `repo_id` (the repository's node id): a record matches a filter when its `repo_id` is the id of a
 *  repository that the filter names. */
import { repoVars } from "./graphql";

type Obj = Record<string, any>;
const obj = (v: unknown): Obj | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : null);
const text = (v: unknown) => (v === null || v === undefined ? "" : String(v).trim());

/** The most earlier names a connection keeps. */
export const MAX_FORMER_NAMES = 200;

/** One repository the installation reaches, as the connection keeps it. */
export interface Repo {
  id: number;
  node_id: string;
  name: string;
}

/** The repositories of a connection's settings (`settings.repos`). */
export function listRepos(settings: Obj | null | undefined): Repo[] {
  const list = Array.isArray(settings?.repos) ? (settings!.repos as unknown[]) : [];
  return list.map(obj).filter((r): r is Obj => r !== null && typeof r.name === "string" && Boolean(repoVars(r.name)))
    .map((r) => ({ id: Number(r.id) || 0, node_id: String(r.node_id ?? ""), name: String(r.name) }));
}

/** The repositories of a connection, by current name, by earlier name and by node id. */
export class RepoIndex {
  readonly list: Repo[];
  private readonly byName = new Map<string, Repo>();
  private readonly byNode = new Map<string, Repo>();
  private readonly former = new Map<string, string>();

  constructor(settings: Obj | null | undefined) {
    this.list = listRepos(settings);
    for (const r of this.list) {
      this.byName.set(r.name.toLowerCase(), r);
      if (r.node_id) this.byNode.set(r.node_id, r);
    }
    for (const [name, node] of Object.entries(obj(settings?.former_names) ?? {})) {
      if (typeof node === "string" && node) this.former.set(name.toLowerCase(), node);
    }
  }

  /** The repository of a name (current or earlier, any case) or a node id; null when the connection does not reach it. */
  resolve(value: unknown): Repo | null {
    const v = text(value);
    if (!v) return null;
    const lower = v.toLowerCase();
    return this.byName.get(lower) ?? this.byNode.get(v) ?? this.byNode.get(this.former.get(lower) ?? "") ?? null;
  }

  /** The repository of a record: by its `repo_id`, else by its `repo` (or `full_name`) name. */
  ofRecord(fields: Obj | null | undefined): Repo | null {
    return this.resolve(fields?.repo_id) ?? this.resolve(fields?.repo ?? fields?.full_name);
  }

  /** The node ids of the repositories that these names name. A name that the connection does not reach is left out. */
  nodes(names: unknown[]): Set<string> {
    const out = new Set<string>();
    for (const n of names) {
      const r = this.resolve(n);
      if (r?.node_id) out.add(r.node_id);
    }
    return out;
  }

  /** Whether the node id is one of the connection's repositories. */
  isRepoNode(node: string): boolean {
    return this.byNode.has(node);
  }
}

/** The earlier names after a change of `settings.repos` from `before` to `after` (same id, other name), or null when no
 *  name changed. Keeps at most MAX_FORMER_NAMES, the newest last. A name that is a current name again is dropped. */
export function renamedRepos(before: Repo[], after: Repo[], former: Obj | null | undefined): Obj | null {
  const next: Obj = { ...(obj(former) ?? {}) };
  let changed = false;
  const now = new Map(after.map((r) => [r.node_id || `#${r.id}`, r]));
  for (const old of before) {
    const nw = now.get(old.node_id || `#${old.id}`);
    if (!nw || !nw.node_id || nw.name.toLowerCase() === old.name.toLowerCase()) continue;
    delete next[old.name.toLowerCase()];
    next[old.name.toLowerCase()] = nw.node_id;
    changed = true;
  }
  for (const r of after) {
    if (r.name.toLowerCase() in next) {
      delete next[r.name.toLowerCase()];
      changed = true;
    }
  }
  if (!changed) return null;
  const keys = Object.keys(next);
  for (const k of keys.slice(0, Math.max(0, keys.length - MAX_FORMER_NAMES))) delete next[k];
  return next;
}
