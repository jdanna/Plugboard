/** The fake GitHub of fakeGithub.ts with stage 3 (github-integration-plan.md): workflows and their runs, the dispatch
 *  endpoint (API version 2026-03-10: it answers the run's id and addresses), releases, sub-issues, and the permissions
 *  of each installation (Actions, Contents, Workflows). It extends `FakeGithub.handle`: requests it does not know go to
 *  the base fake unchanged. GraphQL answers of the base fake get each issue's `parent` and `subIssuesSummary`.
 *
 *  It checks what GitHub checks: the token's permission of the area (Actions for runs and workflows, Contents for
 *  releases and branches, Issues for sub-issues), at most 25 dispatch inputs, a dispatch only for a workflow with a
 *  `workflow_dispatch` trigger and a branch that exists, and the "Workflows" permission for a release whose target
 *  changes workflow files. */
import { FakeGithub, type FakeIssue, hubSignature } from "./fakeGithub";

type Obj = Record<string, any>;

export interface FakeWorkflow {
  id: number;
  node_id: string;
  repo: string;
  file: string;
  name: string;
  dispatch: boolean;
  state: "active" | "disabled_manually";
}

export interface FakeRun {
  id: number;
  node_id: string;
  repo: string;
  file: string;
  name: string;
  run_number: number;
  run_attempt: number;
  event: string;
  branch: string;
  head_sha: string;
  title: string;
  status: "queued" | "in_progress" | "completed";
  conclusion: string | null;
  actor: string;
  created_at: string;
  updated_at: string;
}

export interface FakeRelease {
  id: number;
  node_id: string;
  repo: string;
  tag: string;
  target: string;
  name: string;
  body: string;
  draft: boolean;
  prerelease: boolean;
  author: string;
  created_at: string;
  updated_at: string;
  published_at: string | null;
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

const LEVEL: Record<string, number> = { read: 1, write: 2 };

export class FakeGithubStage3 extends FakeGithub {
  workflows: FakeWorkflow[] = [];
  runs: FakeRun[] = [];
  /** The jobs of a run, by the run's id (`GET …/actions/runs/<id>/jobs`). A run without an entry has no jobs. */
  jobs = new Map<number, Obj[]>();
  releases: FakeRelease[] = [];
  /** Sub-issue node id → parent node id. */
  parents = new Map<string, string>();
  /** Branches of each repository (lowercase name → branches). Default: main. */
  branches = new Map<string, string[]>();
  /** Targets (branch or sha) whose commits change files in .github/workflows. */
  workflowTargets = new Set<string>();
  /** The bodies of the writes it took: dispatches, releases, sub-issues. */
  writes: { method: string; path: string; body: Obj }[] = [];
  private seq3 = 50_000;

  /** The time of a change: at least one second after the last one (the base fake's clock). */
  private now(): string {
    this.clock = Math.max(this.clock + 1000, Math.floor(Date.now() / 1000) * 1000);
    return new Date(this.clock).toISOString().replace(/\.\d{3}Z$/, "Z");
  }

  // ── building the world ──
  addWorkflow(repo: string, file: string, name = file.replace(/\.ya?ml$/, "").toUpperCase(), dispatch = true): FakeWorkflow {
    const w: FakeWorkflow = { id: ++this.seq3, node_id: `W_${this.seq3}`, repo, file, name, dispatch, state: "active" };
    this.workflows.push(w);
    return w;
  }

  addRun(repo: string, values: Partial<FakeRun> = {}): FakeRun {
    const w = this.workflows.find((x) => x.repo === repo && x.file === (values.file ?? "ci.yml")) ?? this.addWorkflow(repo, values.file ?? "ci.yml");
    const at = this.now();
    const number = this.runs.filter((r) => r.repo === repo && r.file === w.file).length + 1;
    const r: FakeRun = { id: ++this.seq3, node_id: `WFR_${this.seq3}`, repo, file: w.file, name: w.name, run_number: number, run_attempt: 1, event: "push",
      branch: "main", head_sha: "b".repeat(40), title: `Run ${number}`, status: "completed", conclusion: "success", actor: "octocat", created_at: at, updated_at: at, ...values };
    this.runs.push(r);
    return r;
  }

  /** Change a run as GitHub would (its `updated_at` moves on). */
  editRun(run: FakeRun, values: Partial<FakeRun>): FakeRun {
    return Object.assign(run, values, { updated_at: this.now() });
  }

  addRelease(repo: string, values: Partial<FakeRelease> = {}): FakeRelease {
    const at = this.now();
    const n = this.releases.filter((r) => r.repo === repo).length + 1;
    const r: FakeRelease = { id: ++this.seq3, node_id: `RE_${this.seq3}`, repo, tag: `v${n}.0.0`, target: "main", name: `Release ${n}`, body: "", draft: false,
      prerelease: false, author: "octocat", created_at: at, updated_at: at, published_at: at, ...values };
    if (r.draft) r.published_at = null;
    this.releases.push(r);
    return r;
  }

  editRelease(rel: FakeRelease, values: Partial<FakeRelease>): FakeRelease {
    return Object.assign(rel, values, { updated_at: this.now() });
  }

  /** Make `child` a sub-issue of `parent` (both move on). */
  setParent(child: FakeIssue, parent: FakeIssue): void {
    this.parents.set(child.node_id, parent.node_id);
    child.updated_at = this.now();
    parent.updated_at = this.now();
  }

  /** Give the installation stage 3 permissions (an owner approved them). */
  grant(installation: number, perms: Record<string, string> = { actions: "write", contents: "write" }): void {
    Object.assign(this.installations.get(installation)!.permissions, perms);
  }

  // ── webhooks ──
  private async signed(event: string, payload: Obj, secret: string) {
    const body = JSON.stringify(payload);
    return { headers: { "content-type": "application/json", "x-github-event": event, "x-github-delivery": `d3-${++this.seq3}`,
      "x-hub-signature-256": await hubSignature(secret, body) }, body };
  }

  runHook(run: FakeRun, action: string, installation: number, secret: string) {
    return this.signed("workflow_run", { action, workflow_run: this.restRun(run), workflow: { id: 1, name: run.name, path: `.github/workflows/${run.file}` },
      repository: this.restRepo(this.repos.get(run.repo.toLowerCase())!), installation: { id: installation }, sender: { login: run.actor } }, secret);
  }

  releaseHook(rel: FakeRelease, action: string, installation: number, secret: string) {
    return this.signed("release", { action, release: this.restRelease(rel), repository: this.restRepo(this.repos.get(rel.repo.toLowerCase())!),
      installation: { id: installation }, sender: { login: rel.author } }, secret);
  }

  subIssueHook(parent: FakeIssue, child: FakeIssue, action: string, installation: number, secret: string) {
    return this.signed("sub_issues", { action, sub_issue_id: child.id, sub_issue: this.restIssue(child), parent_issue_id: parent.id,
      parent_issue: this.restIssue(parent), repository: this.restRepo(this.repos.get(parent.repo.toLowerCase())!), installation: { id: installation } }, secret);
  }

  // ── REST shapes ──
  restRun(r: FakeRun): Obj {
    return { id: r.id, node_id: r.node_id, name: r.name, path: `.github/workflows/${r.file}@refs/heads/${r.branch}`, display_title: r.title,
      run_number: r.run_number, run_attempt: r.run_attempt, event: r.event, status: r.status, conclusion: r.conclusion, head_branch: r.branch,
      head_sha: r.head_sha, created_at: r.created_at, updated_at: r.updated_at, run_started_at: r.created_at,
      html_url: `${this.webBase}/${r.repo}/actions/runs/${r.id}`, url: `${this.apiBase}/repos/${r.repo}/actions/runs/${r.id}`,
      actor: { login: r.actor }, triggering_actor: { login: r.actor }, repository: this.restRepo(this.repos.get(r.repo.toLowerCase())!) };
  }

  restRelease(r: FakeRelease): Obj {
    return { id: r.id, node_id: r.node_id, tag_name: r.tag, target_commitish: r.target, name: r.name, body: r.body, draft: r.draft, prerelease: r.prerelease,
      created_at: r.created_at, published_at: r.published_at, author: { login: r.author }, html_url: `${this.webBase}/${r.repo}/releases/tag/${r.tag}` };
  }

  // ── GraphQL shapes ──
  gqlRun(r: FakeRun): Obj {
    const repo = this.repos.get(r.repo.toLowerCase())!;
    return { __typename: "WorkflowRun", id: r.node_id, runNumber: r.run_number, runAttempt: r.run_attempt, event: r.event, displayTitle: r.title,
      url: `${this.webBase}/${r.repo}/actions/runs/${r.id}`, createdAt: r.created_at, updatedAt: r.updated_at, workflow: { name: r.name },
      file: { path: `.github/workflows/${r.file}` },
      checkSuite: { status: r.status.toUpperCase(), conclusion: r.conclusion ? r.conclusion.toUpperCase() : null, branch: { name: r.branch },
        commit: { oid: r.head_sha }, creator: { login: r.actor }, repository: { id: repo.node_id, nameWithOwner: repo.full_name } } };
  }

  gqlRelease(r: FakeRelease): Obj {
    const repo = this.repos.get(r.repo.toLowerCase())!;
    return { __typename: "Release", id: r.node_id, name: r.name, tagName: r.tag, description: r.body, url: `${this.webBase}/${r.repo}/releases/tag/${r.tag}`,
      isDraft: r.draft, isPrerelease: r.prerelease, publishedAt: r.published_at, createdAt: r.created_at, updatedAt: r.updated_at,
      author: { login: r.author }, repository: { id: repo.node_id, nameWithOwner: repo.full_name } };
  }

  /** An issue node with its parent and its sub-issues' counts. */
  private patchIssues(v: unknown): void {
    if (Array.isArray(v)) {
      for (const x of v) this.patchIssues(x);
      return;
    }
    if (!v || typeof v !== "object") return;
    const o = v as Obj;
    if (o.__typename === "Issue" && typeof o.id === "string") {
      const parent = this.parents.get(o.id);
      o.parent = parent ? { id: parent } : null;
      const kids = [...this.parents].filter(([, p]) => p === o.id).map(([k]) => this.issue(k)).filter((x): x is FakeIssue => Boolean(x));
      o.subIssuesSummary = { completed: kids.filter((k) => k.state === "closed").length, total: kids.length };
    }
    for (const x of Object.values(o)) this.patchIssues(x);
  }

  // ── the server ──
  /** The token of a request and what it may do: the level of each permission (0, 1 read, 2 write). null: none. */
  private grantOf(req: Request): { level: (area: string) => number; reach: (repo: string) => boolean } | null {
    const token = this.tokens.get((req.headers.get("authorization") ?? "").replace(/^(Bearer|token) /, ""));
    if (!token || token.expires < Date.now() + this.shift) return null;
    const inst = this.installations.get(token.installation);
    if (!inst || inst.deleted || inst.suspended_at) return null;
    // A token keeps the permissions it was made with; an installation that lost one loses it for old tokens too.
    const level = (area: string) => Math.min(LEVEL[token.permissions[area]] ?? 0, LEVEL[inst.permissions[area]] ?? 0);
    const reach = (repo: string) => inst.repos.some((r) => r.toLowerCase() === repo.toLowerCase()) && this.repos.has(repo.toLowerCase());
    return { level, reach };
  }

  async handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const apiRoot = new URL(this.apiBase);
    if (url.origin !== apiRoot.origin) return super.handle(req);
    const path = url.pathname.replace(apiRoot.pathname.replace(/\/+$/, ""), "") || "/";
    if (path === "/graphql" && req.method === "POST") return this.graphql3(req, url, path);
    const m = /^\/repos\/([^/]+\/[^/]+)(\/actions\/.*|\/releases(?:\/.*)?|\/branches|\/issues\/\d+\/sub_issues|)$/.exec(path);
    if (!m) return super.handle(req);
    const entry = { method: req.method, path: path + url.search, auth: req.headers.get("authorization") ?? "", status: 0 };
    this.log.push(entry);
    const fault = this.faults.findIndex(([p]) => p.test(path));
    const answer = fault >= 0 ? this.faults.splice(fault, 1)[0][1]() : await this.route3(req, url, m[1], m[2]);
    entry.status = answer.status;
    return answer;
  }

  private etagged(req: Request, body: unknown): Response {
    let h = 0;
    const s = JSON.stringify(body);
    for (let i = 0; i < s.length; i++) h = (Math.imul(h, 31) + s.charCodeAt(i)) | 0;
    const etag = `W/"${(h >>> 0).toString(16)}"`;
    if (req.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers: { etag } });
    return json(body, 200, { etag });
  }

  private async route3(req: Request, url: URL, name: string, rest: string): Promise<Response> {
    if (!req.headers.get("user-agent")) return json({ message: "Request forbidden by administrative rules" }, 403);
    if (req.headers.get("x-github-api-version") !== "2026-03-10") return json({ message: "Unsupported API version" }, 400);
    const g = this.grantOf(req);
    if (!g) return json({ message: "Bad credentials" }, 401);
    const repo = this.repos.get(name.toLowerCase());
    if (!repo || !g.reach(repo.full_name)) return json({ message: "Not Found" }, 404);
    const write = req.method !== "GET";
    const area = rest.startsWith("/actions") ? "actions" : rest.startsWith("/releases") || rest === "/branches" ? "contents" : rest === "" ? "metadata" : "issues";
    if (rest === "") return json({ ...this.restRepo(repo), default_branch: "main" });
    if (g.level(area) < (write ? 2 : 1)) return json({ message: "Resource not accessible by integration" }, 403);
    const body = write ? ((await req.json().catch(() => ({}))) as Obj) : {};
    if (write) this.writes.push({ method: req.method, path: url.pathname + url.search, body });
    const q = url.searchParams;
    const per = Number(q.get("per_page") ?? 30), page = Number(q.get("page") ?? 1);
    const paged = <T>(list: T[]) => list.slice((page - 1) * per, page * per);
    let m: RegExpExecArray | null;
    if (rest === "/branches") return json((this.branches.get(repo.full_name.toLowerCase()) ?? ["main"]).map((b) => ({ name: b, protected: false })));
    if (rest === "/actions/workflows" && !write) {
      const list = this.workflows.filter((w) => w.repo === repo.full_name);
      return json({ total_count: list.length, workflows: list.map((w) => ({ id: w.id, node_id: w.node_id, name: w.name, path: `.github/workflows/${w.file}`, state: w.state })) });
    }
    if ((m = /^\/actions\/runs\/(\d+)$/.exec(rest)) && !write) {
      const r = this.runs.find((x) => x.repo === repo.full_name && x.id === Number(m![1]));
      return r ? json(this.restRun(r)) : json({ message: "Not Found" }, 404);
    }
    const workflowOf = (key: string) => this.workflows.find((w) => w.repo === repo.full_name && (w.file === decodeURIComponent(key) || String(w.id) === key));
    if ((m = /^\/actions\/runs\/(\d+)\/jobs$/.exec(rest)) && !write) {
      const list = this.jobs.get(Number(m[1])) ?? [];
      return json({ total_count: list.length, jobs: list });
    }
    if ((rest === "/actions/runs" || (m = /^\/actions\/workflows\/([^/]+)\/runs$/.exec(rest))) && !write) {
      let w: FakeWorkflow | undefined;
      if (rest !== "/actions/runs") {
        w = workflowOf(m![1]);
        if (!w) return json({ message: "Not Found" }, 404);
      }
      const created = /^>=(\d{4}-\d{2}-\d{2})/.exec(q.get("created") ?? "")?.[1];
      const status = q.get("status"), branch = q.get("branch");
      const statusOk = (r: FakeRun) => !status || r.status === status || r.conclusion === status;
      const list = this.runs.filter((r) => r.repo === repo.full_name && (!w || r.file === w.file) && (!created || r.created_at.slice(0, 10) >= created)
        && statusOk(r) && (!branch || r.branch === branch)).sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || b.id - a.id);
      return this.etagged(req, { total_count: list.length, workflow_runs: paged(list).map((r) => this.restRun(r)) });
    }
    if ((m = /^\/actions\/workflows\/([^/]+)\/dispatches$/.exec(rest)) && req.method === "POST") {
      const w = workflowOf(m[1]);
      if (!w) return json({ message: "Not Found" }, 404);
      if (!w.dispatch) return json({ message: "Workflow does not have 'workflow_dispatch' trigger" }, 422);
      const branches = this.branches.get(repo.full_name.toLowerCase()) ?? ["main"];
      if (!branches.includes(String(body.ref ?? ""))) return json({ message: `No ref found for: ${body.ref}` }, 422);
      if (Object.keys(body.inputs ?? {}).length > 25) return json({ message: "inputs: too many (at most 25)" }, 422);
      const run = this.addRun(repo.full_name, { file: w.file, event: "workflow_dispatch", branch: String(body.ref), status: "queued", conclusion: null });
      return json({ workflow_run_id: run.id, run_url: `${this.apiBase}/repos/${repo.full_name}/actions/runs/${run.id}`, html_url: `${this.webBase}/${repo.full_name}/actions/runs/${run.id}` });
    }
    if (rest === "/releases" && !write) {
      const list = this.releases.filter((r) => r.repo === repo.full_name).sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || b.id - a.id);
      return this.etagged(req, paged(list).map((r) => this.restRelease(r)));
    }
    if (rest === "/releases" && req.method === "POST") {
      const tag = String(body.tag_name ?? "");
      if (!tag) return json({ message: "Validation Failed", errors: [{ field: "tag_name", code: "missing_field" }] }, 422);
      if (this.releases.some((r) => r.repo === repo.full_name && r.tag === tag)) {
        return json({ message: "Validation Failed", errors: [{ resource: "Release", code: "already_exists", field: "tag_name" }] }, 422);
      }
      const target = String(body.target_commitish ?? "main");
      if (this.workflowTargets.has(target) && g.level("workflows") < 2) return json({ message: "Resource not accessible by integration" }, 403);
      const rel = this.addRelease(repo.full_name, { tag, target, name: String(body.name ?? tag), body: String(body.body ?? ""), draft: body.draft === true,
        prerelease: body.prerelease === true });
      return json(this.restRelease(rel), 201);
    }
    if ((m = /^\/issues\/(\d+)\/sub_issues$/.exec(rest)) && req.method === "POST") {
      const parent = this.issues.find((i) => i.repo === repo.full_name && i.number === Number(m![1]) && !i.pull);
      if (!parent) return json({ message: "Not Found" }, 404);
      const child = this.issues.find((i) => i.id === Number(body.sub_issue_id) && !i.pull);
      if (!child) return json({ message: "Validation Failed", errors: [{ field: "sub_issue_id", code: "invalid" }] }, 422);
      if (child.repo.split("/")[0].toLowerCase() !== parent.repo.split("/")[0].toLowerCase()) return json({ message: "Validation Failed: the sub-issue must have the same owner" }, 422);
      if (this.parents.has(child.node_id) && !body.replace_parent) return json({ message: "Validation Failed: the issue has a parent already" }, 422);
      this.setParent(child, parent);
      return json(this.restIssue(parent), 201);
    }
    return json({ message: "Not Found" }, 404);
  }

  /** GraphQL: stage 3 operations here; the rest by the base fake, its issues patched with their parents. */
  private async graphql3(req: Request, url: URL, path: string): Promise<Response> {
    const text = await req.text();
    const body = JSON.parse(text) as { query: string; variables?: Obj };
    const op = /^\s*(query|mutation)\s+(\w+)/.exec(body.query)?.[2] ?? "";
    const again = () => new Request(req.url, { method: "POST", headers: req.headers, body: text });
    if (op === "SubIssues" || op === "RepoReleases") {
      const entry = { method: "POST", path: path + url.search, auth: req.headers.get("authorization") ?? "", op, status: 200 };
      this.log.push(entry);
      const g = this.grantOf(req);
      if (!g) {
        entry.status = 401;
        return json({ message: "Bad credentials" }, 401);
      }
      const v = body.variables ?? {};
      const page = <T>(list: T[], map: (x: T) => Obj) => {
        const start = v.after ? Number(v.after) : 0;
        const first = Number(v.first ?? 100);
        return { totalCount: list.length, pageInfo: { hasNextPage: start + first < list.length, endCursor: String(start + first) }, nodes: list.slice(start, start + first).map(map) };
      };
      if (op === "SubIssues") {
        const parent = this.issue(String(v.id));
        if (!parent || !g.reach(parent.repo) || g.level("issues") < 1) return json({ data: { node: null } });
        const kids = [...this.parents].filter(([, p]) => p === parent.node_id).map(([k]) => this.issue(k)).filter((x): x is FakeIssue => Boolean(x) && g.reach(x!.repo));
        const out = { data: { node: { subIssues: page(kids, (i) => this.gqlIssue(i, body.query)) } } };
        this.patchIssues(out);
        return json(out);
      }
      const repo = this.repos.get(`${v.owner}/${v.name}`.toLowerCase());
      if (!repo || !g.reach(repo.full_name)) return json({ data: { repository: null } });
      if (g.level("contents") < 1) return json({ data: { repository: { releases: null } }, errors: [{ type: "FORBIDDEN", path: ["repository", "releases"], message: "Resource not accessible by integration" }] });
      const list = this.releases.filter((r) => r.repo === repo.full_name).sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || b.id - a.id);
      return json({ data: { repository: { releases: page(list, (r) => this.gqlRelease(r)) } } });
    }
    const answer = await super.handle(again());
    const out = (await answer.json()) as Obj;
    if (op === "Nodes" && Array.isArray(out.data?.nodes)) {
      const g = this.grantOf(req);
      const ids = (body.variables?.ids ?? []) as string[];
      const errors: Obj[] = Array.isArray(out.errors) ? out.errors : [];
      ids.forEach((id, n) => {
        const run = this.runs.find((r) => r.node_id === id);
        const rel = run ? undefined : this.releases.find((r) => r.node_id === id);
        if ((!run && !rel) || !g) return;
        const repo = (run ?? rel)!.repo;
        const area = run ? "actions" : "contents";
        const fragment = run ? "WorkflowRunFields" : "ReleaseFields";
        const drop = () => {
          const at = errors.findIndex((e) => Array.isArray(e.path) && e.path[1] === n);
          if (at >= 0) errors.splice(at, 1);
        };
        if (!g.reach(repo)) return;
        if (g.level(area) < 1) {
          const e = errors.find((x) => Array.isArray(x.path) && x.path[1] === n);
          if (e) Object.assign(e, { type: "FORBIDDEN", message: "Resource not accessible by integration" });
          return;
        }
        drop();
        out.data.nodes[n] = body.query.includes(fragment) ? (run ? this.gqlRun(run) : this.gqlRelease(rel!)) : { __typename: run ? "WorkflowRun" : "Release" };
      });
      if (errors.length) out.errors = errors;
      else delete out.errors;
    }
    this.patchIssues(out);
    return json(out, answer.status);
  }
}
