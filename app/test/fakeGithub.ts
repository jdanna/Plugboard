/** A fake GitHub for tests (and for the local end-to-end run): an in-memory model of installations, repositories,
 *  issues, pull requests, milestones and labels, that answers the REST and GraphQL requests of
 *  src/integrations/github as GitHub does. `handle(Request)` is the whole server: a test stubs `fetch` with it.
 *
 *  It checks what GitHub checks: the app JWT (RS256, with the app's public key), installation tokens and their
 *  permissions, user tokens from a sign-in code, and the request headers. GraphQL requests are told apart by their
 *  operation name; the answer holds every field the queries ask for. */

type Obj = Record<string, any>;

export interface FakeRepo {
  id: number;
  node_id: string;
  full_name: string;
  private: boolean;
  archived: boolean;
  description: string;
  labels: { name: string; description: string }[];
  issueTypes: string[];
  updated_at: string;
}

export interface FakeIssue {
  id: number;
  node_id: string;
  repo: string;
  number: number;
  pull: boolean;
  title: string;
  body: string;
  state: "open" | "closed";
  state_reason: string | null;
  merged: boolean;
  draft: boolean;
  labels: string[];
  assignees: string[];
  reviewers: string[];
  milestone: number | null;
  type: string | null;
  comments: { id: number; body: string; html_url: string }[];
  head: string;
  base: string;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
  author: string;
  /** GitHub's `authorAssociation` of the author (default MEMBER). A pull request of someone outside the repository has NONE or CONTRIBUTOR. */
  association?: string;
  /** Pull requests: the head commit (default forty "a"), the review decision (`APPROVED`…) and the checks' rollup state
   *  (`SUCCESS`, `FAILURE`…). */
  head_sha?: string;
  review?: string | null;
  checks?: string | null;
  /** An old issue's legacy node id (`MDU6…`): REST and webhooks give it, `nodes(ids:)` takes it and answers the issue
   *  with its new id (`node_id`), as GitHub does for objects made before the new id format. */
  legacy_node_id?: string;
}

export interface FakeMilestone {
  id: number;
  node_id: string;
  repo: string;
  number: number;
  title: string;
  description: string;
  state: "open" | "closed";
  due_on: string | null;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
}

export interface FakeInstallation {
  id: number;
  account: { id: number; login: string; type: "User" | "Organization" };
  permissions: Record<string, string>;
  repository_selection: "all" | "selected";
  repos: string[];
  suspended_at: string | null;
  deleted: boolean;
}

export interface FakeLog {
  method: string;
  path: string;
  auth: string;
  op?: string;
  status: number;
}

const enc = new TextEncoder();
const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const unb64url = (s: string) => Uint8Array.from(atob(s.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - (s.length % 4)) % 4)), (c) => c.charCodeAt(0));
const pem = (label: string, der: ArrayBuffer) => `-----BEGIN ${label}-----\n${b64(new Uint8Array(der)).replace(/(.{64})/g, "$1\n").trim()}\n-----END ${label}-----\n`;
const RS256 = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" } as const;

/** A new RSA key pair for an app: the private key as a PKCS#8 PEM (what an admin pastes), the public key for the fake. */
export async function appKeys(): Promise<{ privatePem: string; publicKey: CryptoKey }> {
  const pair = (await crypto.subtle.generateKey({ ...RS256, modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) }, true, ["sign", "verify"])) as CryptoKeyPair;
  const der = (await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer;
  return { privatePem: pem("PRIVATE KEY", der), publicKey: pair.publicKey };
}

export async function hubSignature(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(body)));
  return `sha256=${[...mac].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** The PKCS#1 RSAPrivateKey inside a PKCS#8 PrivateKeyInfo (the content of its OCTET STRING). */
function pkcs1Of(pkcs8: Uint8Array): Uint8Array {
  const element = (at: number) => {
    let len = pkcs8[at + 1], head = 2;
    if (len & 0x80) {
      const n = len & 0x7f;
      len = 0;
      for (let i = 0; i < n; i++) len = len * 256 + pkcs8[at + 2 + i];
      head = 2 + n;
    }
    return { head, len };
  };
  let at = element(0).head;
  for (let i = 0; i < 2; i++) {
    const e = element(at); // the version, then the algorithm
    at += e.head + e.len;
  }
  const oct = element(at);
  return pkcs8.slice(at + oct.head, at + oct.head + oct.len);
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

export class FakeGithub {
  apiBase: string;
  webBase: string;
  app = { id: 4242, slug: "plugboard-test", client_id: "Iv1.fakeclient", client_secret: "fake-secret" };
  publicKey: CryptoKey | null = null;
  /** The time GitHub's records get (`updated_at`): moves on at least one second at each change. */
  clock = Math.floor(Date.now() / 1000) * 1000;
  /** Moves GitHub's clock for tokens (a token older than an hour is refused). */
  shift = 0;
  repos = new Map<string, FakeRepo>();
  issues: FakeIssue[] = [];
  milestones: FakeMilestone[] = [];
  installations = new Map<number, FakeInstallation>();
  users = new Map<string, { id: number; login: string; orgs: { id: number; role: string; state: string }[] }>();
  codes = new Map<string, string>();
  /** PKCE: the code challenge (S256) that a code needs (`codeFor`). */
  challenges = new Map<string, string>();
  /** "Create the GitHub App for me": manifest codes → the manifest that GitHub got (`manifestCode`). */
  manifests = new Map<string, Obj>();
  userTokens = new Map<string, string>();
  tokens = new Map<string, { installation: number; permissions: Record<string, string>; expires: number }>();
  log: FakeLog[] = [];
  /** Answers to give instead, once each (a 5xx, a rate limit): `[path pattern, Response]`. */
  faults: [RegExp, () => Response][] = [];
  /** Largest `nodes(ids:)` batch it accepts (GitHub's limit of 100 is not documented). */
  maxNodes = 100;
  /** Answer NOT_FOUND (as for a gone node) for a node of a repository that the installation does not reach, the way
   *  GitHub can hide a private resource. Off: FORBIDDEN. */
  hideUnreachable = false;
  /** Each GraphQL document it got, with its variables (app/test/githubFakeChecks.test.ts checks them). */
  documents: { op: string; query: string; variables: Obj }[] = [];
  /** The writes it took (method, path, body), for checks of what was sent. */
  restWrites: { method: string; path: string; body: Obj }[] = [];
  private seq = 1000;
  private tokenSeq = 0;

  constructor(opts: { apiBase?: string; webBase?: string } = {}) {
    this.apiBase = (opts.apiBase ?? "https://api.github.com").replace(/\/+$/, "");
    this.webBase = (opts.webBase ?? "https://github.com").replace(/\/+$/, "");
  }

  private tick(): string {
    this.clock = Math.max(this.clock + 1000, Math.floor(Date.now() / 1000) * 1000);
    return new Date(this.clock).toISOString().replace(/\.\d{3}Z$/, "Z");
  }

  // ── building the world ──
  addUser(login: string, orgs: { id: number; role: string; state?: string }[] = []): { id: number; login: string } {
    const u = { id: ++this.seq, login, orgs: orgs.map((o) => ({ state: "active", ...o })) };
    this.users.set(login, u);
    return u;
  }

  /** A new installation token (what `POST /app/installations/{id}/access_tokens` answers; the hosted platform's too). */
  mint(installation: number, permissions: Record<string, string> | null = null): Obj {
    const inst = this.installations.get(installation)!;
    const token = `ghs_fake${++this.tokenSeq}x${"0".repeat(30)}`;
    const expires = Date.now() + this.shift + 3600_000;
    this.tokens.set(token, { installation, permissions: permissions ?? inst.permissions, expires });
    return { token, expires_at: new Date(expires).toISOString(), permissions: permissions ?? inst.permissions, repository_selection: inst.repository_selection };
  }

  /** A sign-in code for this person (what GitHub puts in the callback after an install). */
  codeFor(login: string, challenge?: string | null): string {
    const code = `code-${++this.seq}`;
    this.codes.set(code, login);
    if (challenge) this.challenges.set(code, challenge);
    return code;
  }

  /** The code GitHub puts in `redirect_url` after it created an app from this manifest. */
  manifestCode(manifest: Obj): string {
    const code = `mcode${++this.seq}`;
    this.manifests.set(code, manifest);
    return code;
  }

  /** A webhook of any event, signed with `secret`. */
  async hook(event: string, payload: Obj, secret: string): Promise<{ headers: Record<string, string>; body: string }> {
    const body = JSON.stringify(payload);
    return { headers: { "content-type": "application/json", "x-github-event": event, "x-github-delivery": `d-${++this.seq}`,
      "x-hub-signature-256": await hubSignature(secret, body) }, body };
  }

  /** `pull_request_review` (`submitted`) of a pull request. */
  reviewHook(pull: FakeIssue, installation: number, secret: string, state = "approved") {
    return this.hook("pull_request_review", { action: "submitted", review: { id: ++this.seq, state }, pull_request: this.restIssue(pull),
      repository: this.restRepo(this.repos.get(pull.repo.toLowerCase())!), installation: { id: installation }, sender: { login: "octocat" } }, secret);
  }

  /** `status` of a commit: only the repository and the sha name it. */
  statusHook(repo: string, sha: string, installation: number, secret: string, state = "failure") {
    return this.hook("status", { sha, state, context: "ci", repository: this.restRepo(this.repos.get(repo.toLowerCase())!), installation: { id: installation },
      sender: { login: "octocat" } }, secret);
  }

  /** `check_suite` (`completed`) of a commit. Its `pull_requests` are empty, as for a fork. */
  checkSuiteHook(repo: string, sha: string, installation: number, secret: string, conclusion = "success") {
    return this.hook("check_suite", { action: "completed", check_suite: { id: ++this.seq, head_sha: sha, status: "completed", conclusion, pull_requests: [] },
      repository: this.restRepo(this.repos.get(repo.toLowerCase())!), installation: { id: installation }, sender: { login: "octocat" } }, secret);
  }

  addRepo(fullName: string, labels: string[] = ["bug", "feature"]): FakeRepo {
    const r: FakeRepo = { id: ++this.seq, node_id: `R_${this.seq}`, full_name: fullName, private: true, archived: false, description: `${fullName} repo`,
      labels: labels.map((name) => ({ name, description: "" })), issueTypes: ["Bug", "Task"], updated_at: this.tick() };
    this.repos.set(fullName.toLowerCase(), r);
    return r;
  }

  addInstallation(account: { id: number; login: string; type: "User" | "Organization" }, repos: string[], opts: Partial<FakeInstallation> = {}): FakeInstallation {
    const inst: FakeInstallation = { id: ++this.seq, account, permissions: { issues: "write", pull_requests: "write", metadata: "read", checks: "read", statuses: "read" },
      repository_selection: "selected", repos, suspended_at: null, deleted: false, ...opts };
    this.installations.set(inst.id, inst);
    return inst;
  }

  addIssue(repo: string, values: Partial<FakeIssue> = {}): FakeIssue {
    const number = this.issues.filter((i) => i.repo === repo).length + 1;
    const at = this.tick();
    const i: FakeIssue = { id: ++this.seq, node_id: `${values.pull ? "PR" : "I"}_${this.seq}`, repo, number, pull: false, title: `Issue ${number}`, body: "",
      state: "open", state_reason: null, merged: false, draft: false, labels: [], assignees: [], reviewers: [], milestone: null, type: null, comments: [],
      head: `feature-${number}`, base: "main", created_at: at, updated_at: at, closed_at: null, author: "octocat", ...values };
    if (values.state === "closed" && !values.closed_at) i.closed_at = at;
    this.issues.push(i);
    return i;
  }

  addMilestone(repo: string, values: Partial<FakeMilestone> = {}): FakeMilestone {
    const number = this.milestones.filter((m) => m.repo === repo).length + 1;
    const at = this.tick();
    const m: FakeMilestone = { id: ++this.seq, node_id: `MI_${this.seq}`, repo, number, title: `v${number}.0`, description: "", state: "open", due_on: null,
      created_at: at, updated_at: at, closed_at: null, ...values };
    this.milestones.push(m);
    return m;
  }

  /** Change an issue as a person in GitHub would (its `updated_at` moves on). */
  edit(issue: FakeIssue, values: Partial<FakeIssue>): FakeIssue {
    Object.assign(issue, values, { updated_at: this.tick() });
    if (values.state === "closed") issue.closed_at = issue.updated_at;
    if (values.state === "open") issue.closed_at = null;
    return issue;
  }

  issue(nodeId: string): FakeIssue | undefined {
    return this.issues.find((i) => i.node_id === nodeId || (i.legacy_node_id !== undefined && i.legacy_node_id === nodeId));
  }

  /** Change many issues in one second (a bulk edit, a script): they all get the same `updated_at`. */
  bulkEdit(list: FakeIssue[], values: Partial<FakeIssue> = {}): string {
    const at = this.tick();
    for (const i of list) Object.assign(i, values, { updated_at: at });
    return at;
  }

  /** The next request to a path that matches gets GitHub's secondary rate limit: 403 with `retry-after` (seconds). */
  secondaryLimit(path: RegExp, retryAfter = 60): void {
    this.faults.push([path, () => json({ message: "You have exceeded a secondary rate limit. Please wait a few minutes before you try again." }, 403,
      { "retry-after": String(retryAfter), "x-ratelimit-remaining": "4000" })]);
  }

  /** The webhook GitHub would send for this issue: `issues` or `pull_request`, signed with `secret`. */
  async webhook(issue: FakeIssue, action: string, installation: number, secret: string): Promise<{ headers: Record<string, string>; body: string }> {
    const event = issue.pull ? "pull_request" : "issues";
    const raw = this.restIssue(issue);
    const payload: Obj = { action, [issue.pull ? "pull_request" : "issue"]: raw, repository: this.restRepo(this.repos.get(issue.repo.toLowerCase())!),
      installation: { id: installation, node_id: `MDIz_${installation}` }, sender: { login: "octocat" } };
    const body = JSON.stringify(payload);
    return { headers: { "content-type": "application/json", "x-github-event": event, "x-github-delivery": `d-${++this.seq}`,
      "x-hub-signature-256": await hubSignature(secret, body) }, body };
  }

  /** An `installation` webhook (deleted, suspend, …). */
  async installationHook(action: string, installation: number, secret: string): Promise<{ headers: Record<string, string>; body: string }> {
    const body = JSON.stringify({ action, installation: { id: installation }, sender: { login: "octocat" } });
    return { headers: { "content-type": "application/json", "x-github-event": "installation", "x-github-delivery": `d-${++this.seq}`,
      "x-hub-signature-256": await hubSignature(secret, body) }, body };
  }

  // ── the server ──
  /** A `fetch` for `vi.stubGlobal`. */
  fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => this.handle(new Request(input as RequestInfo, init));

  async handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const base = url.origin === new URL(this.apiBase).origin ? "api" : url.origin === new URL(this.webBase).origin ? "web" : null;
    const path = url.pathname.replace(new URL(base === "web" ? this.webBase : this.apiBase).pathname.replace(/\/+$/, ""), "") || "/";
    const entry: FakeLog = { method: req.method, path: path + url.search, auth: req.headers.get("authorization") ?? "", status: 0 };
    this.log.push(entry);
    const answer = await this.route(req, url, path, base, entry);
    entry.status = answer.status;
    return answer;
  }

  private async route(req: Request, url: URL, path: string, base: string | null, entry: FakeLog): Promise<Response> {
    if (!base) return json({ message: "Unknown host" }, 404);
    const fault = this.faults.findIndex(([p]) => p.test(path));
    if (fault >= 0) return this.faults.splice(fault, 1)[0][1]();
    if (base === "web") {
      if (req.method === "POST" && path === "/login/oauth/access_token") return this.exchange(req);
      return json({ message: "Not Found" }, 404);
    }
    if (!req.headers.get("user-agent")) return json({ message: "Request forbidden by administrative rules. Please make sure your request has a User-Agent header" }, 403);
    if (req.headers.get("x-github-api-version") !== "2026-03-10") return json({ message: "Unsupported API version" }, 400);
    let m: RegExpExecArray | null;
    // The manifest flow's conversion (no authentication): the new app becomes the fake's app.
    if ((m = /^\/app-manifests\/([^/]+)\/conversions$/.exec(path)) && req.method === "POST") return this.convert(m[1]);
    // The app (JWT).
    if ((m = /^\/app\/installations\/(\d+)(\/access_tokens)?$/.exec(path))) {
      if (!(await this.jwtOk(req))) return json({ message: "A JSON web token could not be decoded" }, 401);
      const inst = this.installations.get(Number(m[1]));
      if (!inst || inst.deleted) return json({ message: "Not Found" }, 404);
      if (!m[2] && req.method === "GET") return json(this.restInstallation(inst));
      if (m[2] && req.method === "POST") {
        if (inst.suspended_at) return json({ message: "This installation has been suspended" }, 403);
        const body = (await req.json().catch(() => ({}))) as Obj;
        const asked = (body.permissions ?? null) as Record<string, string> | null;
        if (asked) {
          for (const [k, v] of Object.entries(asked)) {
            const have = inst.permissions[k];
            if (!have || (v === "write" && have !== "write")) return json({ message: `The permissions requested are not granted to this installation.` }, 422);
          }
        }
        return json(this.mint(inst.id, asked), 201);
      }
    }
    if (req.method === "DELETE" && /^\/applications\/[^/]+\/token$/.test(path)) {
      const body = (await req.json().catch(() => ({}))) as Obj;
      this.userTokens.delete(String(body.access_token));
      return new Response(null, { status: 204 });
    }
    // A person (user token).
    if (path === "/user" || path === "/user/installations" || path === "/user/memberships/orgs") {
      const login = this.userTokens.get((req.headers.get("authorization") ?? "").replace(/^Bearer /, ""));
      const user = login ? this.users.get(login) : undefined;
      if (!user) return json({ message: "Bad credentials" }, 401);
      if (path === "/user") return json({ id: user.id, login: user.login });
      if (path === "/user/memberships/orgs") {
        const state = url.searchParams.get("state");
        return json(user.orgs.filter((o) => !state || o.state === state).map((o) => ({ state: o.state, role: o.role, organization: { id: o.id, login: `org-${o.id}` } })));
      }
      const mine = [...this.installations.values()].filter((i) => !i.deleted && (i.account.id === user.id || user.orgs.some((o) => o.id === i.account.id)));
      return json({ total_count: mine.length, installations: mine.map((i) => this.restInstallation(i)) });
    }
    // The installation (installation token).
    const token = this.tokens.get((req.headers.get("authorization") ?? "").replace(/^(Bearer|token) /, ""));
    if (!token || token.expires < Date.now() + this.shift) return json({ message: "Bad credentials" }, 401);
    const inst = this.installations.get(token.installation)!;
    if (inst.deleted) return json({ message: "Bad credentials" }, 401);
    if (inst.suspended_at) return json({ message: "This installation has been suspended" }, 403);
    const reach = (repo: string) => inst.repos.some((r) => r.toLowerCase() === repo.toLowerCase()) && this.repos.has(repo.toLowerCase());
    if ((m = /^\/user\/(\d+)$/.exec(path)) && req.method === "GET") {
      const u = [...this.users.values()].find((x) => x.id === Number(m![1]));
      return u ? json({ id: u.id, login: u.login, type: "User" }) : json({ message: "Not Found" }, 404);
    }
    if (path === "/graphql" && req.method === "POST") {
      const body = (await req.json()) as { query: string; variables?: Obj };
      entry.op = /^\s*(query|mutation)\s+(\w+)/.exec(body.query)?.[2];
      this.documents.push({ op: entry.op ?? "", query: body.query, variables: body.variables ?? {} });
      if (/^\s*mutation/.test(body.query)) return json({ errors: [{ message: "mutations are not in the fake" }] });
      return json(this.graphql(entry.op ?? "", body.query, body.variables ?? {}, reach));
    }
    if (path === "/installation/repositories" && req.method === "GET") {
      const list = inst.repos.map((r) => this.repos.get(r.toLowerCase())).filter((r): r is FakeRepo => !!r);
      const per = Number(url.searchParams.get("per_page") ?? 30), page = Number(url.searchParams.get("page") ?? 1);
      return json({ total_count: list.length, repository_selection: inst.repository_selection, repositories: list.slice((page - 1) * per, page * per).map((r) => this.restRepo(r)) });
    }
    if ((m = /^\/repos\/([^/]+\/[^/]+)(\/.*)?$/.exec(path))) {
      const repo = this.repos.get(m[1].toLowerCase());
      if (!repo || !reach(repo.full_name)) return json({ message: "Not Found" }, 404);
      const write = req.method !== "GET";
      const rest = m[2] ?? "";
      const area = /^\/(pulls|issues\/\d+\/requested_reviewers)/.test(rest) ? "pull_requests" : "issues";
      const perm = token.permissions[area];
      if (!perm || (write && perm !== "write")) return json({ message: "Resource not accessible by integration" }, 403);
      return this.repoRoute(req, url, repo, rest);
    }
    return json({ message: "Not Found" }, 404);
  }

  private async exchange(req: Request): Promise<Response> {
    const form = new URLSearchParams(await req.text());
    if (form.get("client_id") !== this.app.client_id || form.get("client_secret") !== this.app.client_secret) {
      return json({ error: "incorrect_client_credentials", error_description: "The client_id and/or client_secret passed are incorrect." });
    }
    const login = this.codes.get(form.get("code") ?? "");
    if (!login) return json({ error: "bad_verification_code", error_description: "The code passed is incorrect or expired." });
    const challenge = this.challenges.get(form.get("code")!);
    if (challenge) {
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(form.get("code_verifier") ?? "")));
      const got = b64(digest).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
      if (got !== challenge) return json({ error: "bad_verification_code", error_description: "The code_verifier does not match the challenge." });
    }
    this.codes.delete(form.get("code")!);
    this.challenges.delete(form.get("code")!);
    const token = `ghu_fake${++this.tokenSeq}`;
    this.userTokens.set(token, login);
    return json({ access_token: token, token_type: "bearer", scope: "" });
  }

  /** `POST /app-manifests/{code}/conversions`: the new app's keys, once. The private key is PKCS#1, as GitHub's. */
  private async convert(code: string): Promise<Response> {
    const manifest = this.manifests.get(code);
    if (!manifest) return json({ message: "Not Found" }, 404);
    this.manifests.delete(code);
    const pair = (await crypto.subtle.generateKey({ ...RS256, modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) }, true, ["sign", "verify"])) as CryptoKeyPair;
    const pkcs8 = new Uint8Array((await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer);
    const slug = String(manifest.name ?? "app").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    this.app = { id: ++this.seq, slug, client_id: `Iv23li${this.seq}`, client_secret: `secret-${this.seq}-${"s".repeat(20)}` };
    this.publicKey = pair.publicKey;
    const webhook_secret = `whsec-${this.seq}`;
    return json({ id: this.app.id, slug, node_id: `A_${this.app.id}`, name: manifest.name, owner: { login: "octocat" }, client_id: this.app.client_id,
      client_secret: this.app.client_secret, webhook_secret, pem: pem("RSA PRIVATE KEY", pkcs1Of(pkcs8).slice().buffer), permissions: manifest.default_permissions,
      events: manifest.default_events }, 201);
  }

  private async jwtOk(req: Request): Promise<boolean> {
    const jwt = (req.headers.get("authorization") ?? "").replace(/^Bearer /, "");
    const [h, p, s] = jwt.split(".");
    if (!h || !p || !s || !this.publicKey) return false;
    const ok = await crypto.subtle.verify(RS256, this.publicKey, unb64url(s), enc.encode(`${h}.${p}`));
    if (!ok) return false;
    const claims = JSON.parse(new TextDecoder().decode(unb64url(p))) as Obj;
    const now = Math.floor(Date.now() / 1000);
    return [this.app.client_id, String(this.app.id)].includes(String(claims.iss)) && claims.exp > now && claims.iat <= now && claims.exp - claims.iat <= 660;
  }

  private async repoRoute(req: Request, url: URL, repo: FakeRepo, rest: string): Promise<Response> {
    let m: RegExpExecArray | null;
    const body = req.method === "GET" || req.method === "HEAD" ? {} : ((await req.json().catch(() => ({}))) as Obj);
    const find = (n: string) => this.issues.find((i) => i.repo === repo.full_name && i.number === Number(n));
    if (rest === "/issues" && req.method === "GET") {
      const since = Date.parse(url.searchParams.get("since") ?? "1970-01-01T00:00:00Z");
      const state = url.searchParams.get("state") ?? "open";
      const per = Math.min(100, Number(url.searchParams.get("per_page") ?? 30)), pg = Number(url.searchParams.get("page") ?? 1);
      // `since` counts the same second (as GitHub: changes at the edge come again); ties keep one order (by id), so pages
      // of one second do not overlap.
      const dir = url.searchParams.get("direction") === "asc" ? 1 : -1;
      const list = this.issues.filter((i) => i.repo === repo.full_name && Date.parse(i.updated_at) >= since && (state === "all" || i.state === state))
        .sort((a, b) => dir * (Date.parse(a.updated_at) - Date.parse(b.updated_at)) || dir * (a.id - b.id)).slice((pg - 1) * per, pg * per);
      const out = list.map((i) => this.restIssue(i));
      const etag = `W/"${await this.hash(JSON.stringify(out) + url.search)}"`;
      if (req.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers: { etag } });
      return json(out, 200, { etag });
    }
    if (rest === "/issues" && req.method === "POST") {
      if (!body.title) return json({ message: "Validation Failed", errors: [{ field: "title", code: "missing_field" }] }, 422);
      const i = this.addIssue(repo.full_name, { title: String(body.title), body: String(body.body ?? ""), labels: body.labels ?? [], assignees: body.assignees ?? [],
        milestone: body.milestone ?? null, type: body.type ?? null });
      return json(this.restIssue(i), 201);
    }
    if ((m = /^\/issues\/(\d+)$/.exec(rest))) {
      const i = find(m[1]);
      if (!i) return json({ message: "Not Found" }, 404);
      if (req.method === "GET") return json(this.restIssue(i));
      if (req.method === "PATCH") {
        if (body.state_reason === "duplicate" && !body.duplicate_issue_id) return json({ message: "Validation Failed", errors: [{ field: "duplicate_issue_id", code: "missing" }] }, 422);
        // GitHub takes the other issue's REST id (a number), not its number or its node id.
        if (body.duplicate_issue_id !== undefined && (typeof body.duplicate_issue_id !== "number" || !this.issues.some((x) => x.id === body.duplicate_issue_id && !x.pull))) {
          return json({ message: "Validation Failed", errors: [{ field: "duplicate_issue_id", code: "invalid" }] }, 422);
        }
        // The milestone is its number (or null), never its title.
        if ("milestone" in body && body.milestone !== null && (typeof body.milestone !== "number"
          || !this.milestones.some((x) => x.repo === repo.full_name && x.number === body.milestone))) {
          return json({ message: "Validation Failed", errors: [{ resource: "Issue", field: "milestone", code: "invalid" }] }, 422);
        }
        this.restWrites.push({ method: "PATCH", path: `/repos/${repo.full_name}${rest}`, body });
        const change: Partial<FakeIssue> = {};
        for (const k of ["title", "body", "state", "state_reason", "assignees", "labels", "milestone", "type"] as const) if (k in body) (change as Obj)[k] = body[k];
        if (body.state === "open") change.state_reason = "reopened";
        this.edit(i, change);
        return json(this.restIssue(i));
      }
    }
    if (rest === "/pulls" && req.method === "GET") {
      const state = url.searchParams.get("state") ?? "open";
      const per = Math.min(100, Number(url.searchParams.get("per_page") ?? 30)), pg = Number(url.searchParams.get("page") ?? 1);
      const dir = url.searchParams.get("direction") === "asc" ? 1 : -1;
      const list = this.issues.filter((i) => i.repo === repo.full_name && i.pull && (state === "all" || i.state === state))
        .sort((a, b) => dir * (Date.parse(a.updated_at) - Date.parse(b.updated_at)) || dir * (a.id - b.id)).slice((pg - 1) * per, pg * per);
      return json(list.map((i) => ({ ...this.restIssue(i), pull_request: undefined, head: { ref: i.head, sha: i.head_sha ?? "a".repeat(40) }, base: { ref: i.base } })));
    }
    if ((m = /^\/pulls\/(\d+)$/.exec(rest)) && req.method === "PATCH") {
      const i = find(m[1]);
      if (!i?.pull) return json({ message: "Not Found" }, 404);
      const change: Partial<FakeIssue> = {};
      for (const k of ["title", "body", "state"] as const) if (k in body) (change as Obj)[k] = body[k];
      this.edit(i, change);
      return json(this.restIssue(i));
    }
    if ((m = /^\/issues\/(\d+)\/comments$/.exec(rest)) && req.method === "POST") {
      const i = find(m[1]);
      if (!i) return json({ message: "Not Found" }, 404);
      const c = { id: ++this.seq, body: String(body.body ?? ""), html_url: `${this.webBase}/${repo.full_name}/issues/${i.number}#issuecomment-${this.seq}` };
      i.comments.push(c);
      i.updated_at = this.tick();
      return json(c, 201);
    }
    if ((m = /^\/issues\/(\d+)\/labels(?:\/(.+))?$/.exec(rest))) {
      const i = find(m[1]);
      if (!i) return json({ message: "Not Found" }, 404);
      if (req.method === "POST") this.edit(i, { labels: [...new Set([...i.labels, ...(body.labels ?? [])])] });
      else if (req.method === "DELETE") {
        const name = decodeURIComponent(m[2] ?? "");
        if (!i.labels.includes(name)) return json({ message: "Label does not exist" }, 404);
        this.edit(i, { labels: i.labels.filter((l) => l !== name) });
      }
      return json(i.labels.map((name) => ({ name })));
    }
    if ((m = /^\/issues\/(\d+)\/assignees$/.exec(rest))) {
      const i = find(m[1]);
      if (!i) return json({ message: "Not Found" }, 404);
      const people = (body.assignees ?? []) as string[];
      this.edit(i, { assignees: req.method === "DELETE" ? i.assignees.filter((a) => !people.includes(a)) : [...new Set([...i.assignees, ...people])] });
      return json(this.restIssue(i), 201);
    }
    if ((m = /^\/pulls\/(\d+)\/requested_reviewers$/.exec(rest)) && req.method === "POST") {
      const i = find(m[1]);
      if (!i?.pull) return json({ message: "Not Found" }, 404);
      this.edit(i, { reviewers: [...new Set([...i.reviewers, ...(body.reviewers ?? [])])] });
      return json(this.restIssue(i), 201);
    }
    if (rest === "/milestones" && req.method === "GET") {
      // GitHub sorts by due date (none last) and pages (30 by default, 100 at most).
      const per = Math.min(100, Number(url.searchParams.get("per_page") ?? 30)), pg = Number(url.searchParams.get("page") ?? 1);
      const state = url.searchParams.get("state") ?? "open";
      const due = (x: FakeMilestone) => (x.due_on ? Date.parse(x.due_on) : Number.MAX_SAFE_INTEGER);
      const out = this.milestones.filter((x) => x.repo === repo.full_name && (state === "all" || x.state === state)).sort((a, b) => due(a) - due(b) || a.number - b.number)
        .slice((pg - 1) * per, pg * per).map((x) => this.restMilestone(x));
      const etag = `W/"${await this.hash(JSON.stringify(out))}"`;
      if (req.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers: { etag } });
      return json(out, 200, { etag });
    }
    if (rest === "/milestones" && req.method === "POST") {
      const x = this.addMilestone(repo.full_name, { title: body.title, description: body.description ?? "", due_on: body.due_on ?? null, state: body.state ?? "open" });
      return json(this.restMilestone(x), 201);
    }
    if ((m = /^\/milestones\/(\d+)$/.exec(rest)) && req.method === "PATCH") {
      const x = this.milestones.find((y) => y.repo === repo.full_name && y.number === Number(m![1]));
      if (!x) return json({ message: "Not Found" }, 404);
      Object.assign(x, Object.fromEntries(Object.entries(body).filter(([k]) => ["title", "description", "due_on", "state"].includes(k))), { updated_at: this.tick() });
      return json(this.restMilestone(x));
    }
    return json({ message: "Not Found" }, 404);
  }

  private async hash(text: string): Promise<string> {
    const d = new Uint8Array(await crypto.subtle.digest("SHA-1", enc.encode(text)));
    return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
  }

  // ── REST shapes ──
  restInstallation(i: FakeInstallation): Obj {
    return { id: i.id, app_id: this.app.id, app_slug: this.app.slug, client_id: this.app.client_id, account: { ...i.account, node_id: `U_${i.account.id}` },
      permissions: i.permissions, repository_selection: i.repository_selection, suspended_at: i.suspended_at,
      html_url: `${this.webBase}/${i.account.type === "Organization" ? `organizations/${i.account.login}/` : ""}settings/installations/${i.id}` };
  }

  restRepo(r: FakeRepo): Obj {
    return { id: r.id, node_id: r.node_id, full_name: r.full_name, name: r.full_name.split("/")[1], private: r.private, archived: r.archived,
      html_url: `${this.webBase}/${r.full_name}`, description: r.description, updated_at: r.updated_at };
  }

  restMilestone(m: FakeMilestone): Obj {
    return { id: m.id, node_id: m.node_id, number: m.number, title: m.title, description: m.description, state: m.state, due_on: m.due_on,
      created_at: m.created_at, updated_at: m.updated_at, closed_at: m.closed_at, html_url: `${this.webBase}/${m.repo}/milestone/${m.number}` };
  }

  restIssue(i: FakeIssue): Obj {
    const ms = i.milestone ? this.milestones.find((m) => m.repo === i.repo && m.number === i.milestone) : undefined;
    return {
      id: i.id, node_id: i.legacy_node_id ?? i.node_id, number: i.number, title: i.title, body: i.body, state: i.state, state_reason: i.state_reason,
      labels: i.labels.map((name) => ({ name })), assignees: i.assignees.map((login) => ({ login })), user: { login: i.author },
      author_association: i.association ?? "MEMBER", milestone: ms ? this.restMilestone(ms) : null, comments: i.comments.length, created_at: i.created_at, updated_at: i.updated_at, closed_at: i.closed_at,
      html_url: `${this.webBase}/${i.repo}/${i.pull ? "pull" : "issues"}/${i.number}`, repository_url: `${this.apiBase}/repos/${i.repo}`,
      ...(i.pull ? { pull_request: { url: `${this.apiBase}/repos/${i.repo}/pulls/${i.number}`, merged_at: i.merged ? i.closed_at : null }, draft: i.draft } : {}),
    };
  }

  // ── GraphQL ──
  private graphql(op: string, query: string, v: Obj, reach: (repo: string) => boolean): Obj {
    const repoOf = () => {
      const r = this.repos.get(`${v.owner}/${v.name}`.toLowerCase());
      return r && reach(r.full_name) ? r : null;
    };
    const page = <T>(list: T[], map: (x: T) => Obj) => {
      const start = v.after ? Number(v.after) : 0;
      const first = Number(v.first ?? 100);
      const slice = list.slice(start, start + first);
      return { totalCount: list.length, pageInfo: { hasNextPage: start + first < list.length, endCursor: String(start + first) }, nodes: slice.map(map) };
    };
    const byUpdate = <T extends { updated_at: string }>(xs: T[]) => [...xs].sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at));
    switch (op) {
      case "Nodes": {
        const ids = (v.ids ?? []) as string[];
        if (ids.length > this.maxNodes) return { errors: [{ message: `nodes: at most ${this.maxNodes} ids` }] };
        const errors: Obj[] = [];
        const nodes = ids.map((id, n) => {
          const node = this.node(id, query, reach);
          // A record of a repository that the installation does not reach (taken out of its selection) is refused, not gone.
          if (!node && this.exists(id) && !this.hideUnreachable) errors.push({ type: "FORBIDDEN", path: ["nodes", n], message: "Resource not accessible by integration" });
          else if (!node) errors.push({ type: "NOT_FOUND", path: ["nodes", n], message: `Could not resolve to a node with the global id of '${id}'` });
          return node;
        });
        return errors.length ? { data: { nodes }, errors } : { data: { nodes } };
      }
      case "SearchLight": {
        // Only what the light document asks for: a test sees a field that the picker's search must not read.
        const found = this.search(String(v.q ?? ""), reach).slice(0, Number(v.first ?? 100));
        const light = (i: FakeIssue): Obj => {
          const n = this.gqlIssue(i, query);
          const keep = i.pull ? ["__typename", "id", "number", "title", "url", "pullState", "isDraft", "repository"] : ["__typename", "id", "number", "title", "url", "issueState", "stateReason", "repository"];
          return Object.fromEntries(keep.map((k) => [k, n[k]]));
        };
        return { data: { search: { nodes: found.map(light) } } };
      }
      case "Search":
      case "Count": {
        const found = this.search(String(v.q ?? ""), reach);
        if (op === "Count") return { data: { search: { issueCount: found.length } } };
        return { data: { search: { issueCount: found.length, ...page(found, (i) => this.gqlIssue(i, query)) } } };
      }
      case "RepoIssues": {
        const r = repoOf();
        if (!r) return { data: { repository: null }, errors: [{ type: "NOT_FOUND", message: "Could not resolve to a Repository" }] };
        const states = v.states as string[] | null, labels = v.labels as string[] | null;
        const since = v.since ? Date.parse(v.since) : 0;
        const list = byUpdate(this.issues.filter((i) => i.repo === r.full_name && !i.pull && (!states || states.includes(i.state.toUpperCase()))
          && (!labels || labels.some((l) => i.labels.includes(l))) && Date.parse(i.updated_at) >= since));
        return { data: { repository: { issues: page(list, (i) => this.gqlIssue(i, query)) } } };
      }
      case "RepoPulls": {
        const r = repoOf();
        if (!r) return { data: { repository: null } };
        const states = v.states as string[] | null, labels = v.labels as string[] | null;
        const list = byUpdate(this.issues.filter((i) => i.repo === r.full_name && i.pull && (!states || states.includes(this.pullState(i)))
          && (!labels || labels.some((l) => i.labels.includes(l)))));
        return { data: { repository: { pullRequests: page(list, (i) => this.gqlIssue(i, query)) } } };
      }
      case "RepoMilestones": {
        const r = repoOf();
        if (!r) return { data: { repository: null } };
        const states = v.states as string[] | null;
        const list = this.milestones.filter((m) => m.repo === r.full_name && (!states || states.includes(m.state.toUpperCase()))
          && (!v.query || m.title.toLowerCase().includes(String(v.query).toLowerCase())));
        return { data: { repository: { milestones: page(list, (m) => this.gqlMilestone(m)) } } };
      }
      case "MilestonesByUpdate": {
        const r = repoOf();
        if (!r) return { data: { repository: null } };
        const list = this.milestones.filter((m) => m.repo === r.full_name).sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at) || b.id - a.id);
        return { data: { repository: { milestones: page(list, (m) => ({ id: m.node_id, updatedAt: m.updated_at })) } } };
      }
      case "MilestoneIssues": {
        const m = this.milestones.find((x) => x.node_id === v.id);
        if (!m || !reach(m.repo)) return { data: { node: null } };
        const list = byUpdate(this.issues.filter((i) => i.repo === m.repo && !i.pull && i.milestone === m.number));
        return { data: { node: { issues: page(list, (i) => this.gqlIssue(i, query)) } } };
      }
      case "Labels": {
        const r = repoOf();
        return { data: { repository: r ? { labels: page(r.labels, (l) => ({ name: l.name, color: "ededed", description: l.description })) } : null } };
      }
      case "PullHeads": {
        const r = repoOf();
        if (!r) return { data: { repository: null } };
        const list = byUpdate(this.issues.filter((i) => i.repo === r.full_name && i.pull && i.state === "open"));
        return { data: { repository: { pullRequests: { nodes: list.slice(0, 100).map((i) => ({ id: i.node_id, headRefOid: i.head_sha ?? "a".repeat(40) })) } } } };
      }
      case "AccountIds": {
        const out: Obj = {};
        for (const [k, login] of Object.entries(v)) {
          const u = this.users.get(String(login));
          out[`u${k.slice(1)}`] = u ? { databaseId: u.id, login: u.login } : null;
        }
        return { data: out };
      }
      case "IssueTypes": {
        const r = repoOf();
        return { data: { repository: r ? { issueTypes: { nodes: r.issueTypes.map((name) => ({ id: `IT_${name}`, name, description: "", isEnabled: true })) } } : null } };
      }
      default:
        return { errors: [{ message: `The fake does not know the operation '${op}'` }] };
    }
  }

  private search(q: string, reach: (repo: string) => boolean): FakeIssue[] {
    const repos = [...q.matchAll(/repo:(\S+)/g)].map((m) => m[1].toLowerCase());
    const label = /label:(\S+)/.exec(q)?.[1]?.split(",").map((l) => l.replace(/"/g, ""));
    const updated = /updated:>=(\S+)/.exec(q)?.[1];
    const words = q.replace(/(\w+:("[^"]*"|\S+))/g, "").trim().toLowerCase().split(/\s+/).filter(Boolean);
    return this.issues.filter((i) => reach(i.repo) && (!repos.length || repos.includes(i.repo.toLowerCase()))
      && (q.includes("is:pr") ? i.pull : q.includes("is:issue") ? !i.pull : true)
      && (!q.includes("is:open") || i.state === "open") && (!q.includes("is:closed") || i.state === "closed")
      && (!q.includes("is:merged") || i.merged) && (!q.includes("is:unmerged") || !i.merged)
      && (!q.includes("reason:completed") || i.state_reason === "completed")
      && (!label || label.some((l) => i.labels.includes(l))) && (!updated || i.updated_at.slice(0, 10) >= updated)
      && words.every((w) => `${i.title} ${i.body}`.toLowerCase().includes(w)))
      .sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at));
  }

  private node(id: string, query: string, reach: (repo: string) => boolean): Obj | null {
    const i = this.issue(id);
    if (i) return reach(i.repo) ? this.gqlIssue(i, query) : null;
    const m = this.milestones.find((x) => x.node_id === id);
    if (m) return reach(m.repo) ? this.gqlMilestone(m) : null;
    const r = [...this.repos.values()].find((x) => x.node_id === id);
    if (r) return reach(r.full_name) ? this.gqlRepo(r) : null;
    return null;
  }

  /** Whether an object of this id exists, whatever the installation reaches. */
  private exists(id: string): boolean {
    return Boolean(this.issue(id) || this.milestones.some((x) => x.node_id === id) || [...this.repos.values()].some((x) => x.node_id === id));
  }

  private pullState(i: FakeIssue): string {
    return i.merged ? "MERGED" : i.state.toUpperCase();
  }

  private gqlRepoRef(full: string): Obj {
    const r = this.repos.get(full.toLowerCase())!;
    return { id: r.node_id, nameWithOwner: r.full_name };
  }

  gqlIssue(i: FakeIssue, query = ""): Obj {
    const ms = i.milestone ? this.milestones.find((m) => m.repo === i.repo && m.number === i.milestone) : undefined;
    const common = {
      id: i.node_id, fullDatabaseId: String(i.id), number: i.number, title: i.title, body: i.body, url: `${this.webBase}/${i.repo}/${i.pull ? "pull" : "issues"}/${i.number}`,
      createdAt: i.created_at, updatedAt: i.updated_at, closedAt: i.closed_at, author: { login: i.author },
      assignees: { nodes: i.assignees.map((login) => ({ login })) }, labels: { nodes: i.labels.map((name) => ({ name })) },
      milestone: ms ? { id: ms.node_id, number: ms.number, title: ms.title } : null, repository: this.gqlRepoRef(i.repo),
    };
    if (!i.pull) {
      return { __typename: "Issue", ...common, issueState: i.state.toUpperCase(), stateReason: i.state_reason?.toUpperCase() ?? null,
        issueType: i.type ? { name: i.type } : null, parent: null, subIssuesSummary: { completed: 0, total: 0 }, comments: { totalCount: i.comments.length } };
    }
    return { __typename: "PullRequest", ...common, authorAssociation: i.association ?? "MEMBER", pullState: this.pullState(i), isDraft: i.draft, merged: i.merged, mergedAt: i.merged ? i.closed_at : null,
      mergedBy: i.merged ? { login: "octocat" } : null, headRefName: i.head, baseRefName: i.base, headRefOid: i.head_sha ?? "a".repeat(40), additions: 1, deletions: 0,
      changedFiles: 1, commits: { totalCount: 1 }, reviewDecision: i.review ?? null,
      reviewRequests: { nodes: i.reviewers.map((login) => ({ requestedReviewer: { __typename: "User", login } })) },
      ...(query.includes("statusCheckRollup") ? { statusCheckRollup: i.checks ? { state: i.checks } : null } : {}), closingIssuesReferences: { nodes: [] } };
  }

  gqlMilestone(m: FakeMilestone): Obj {
    const of = this.issues.filter((i) => i.repo === m.repo && i.milestone === m.number);
    const count = (pull: boolean, open: boolean) => ({ totalCount: of.filter((i) => i.pull === pull && (i.state === "open") === open).length });
    return { __typename: "Milestone", id: m.node_id, number: m.number, title: m.title, description: m.description, url: `${this.webBase}/${m.repo}/milestone/${m.number}`,
      milestoneState: m.state.toUpperCase(), dueOn: m.due_on, closedAt: m.closed_at, createdAt: m.created_at, updatedAt: m.updated_at,
      openIssues: count(false, true), closedIssues: count(false, false), openPullRequests: count(true, true), closedPullRequests: count(true, false),
      repository: this.gqlRepoRef(m.repo) };
  }

  gqlRepo(r: FakeRepo): Obj {
    const [owner, name] = r.full_name.split("/");
    return { __typename: "Repository", id: r.node_id, fullDatabaseId: String(r.id), nameWithOwner: r.full_name, repoName: name, owner: { login: owner },
      description: r.description, url: `${this.webBase}/${r.full_name}`, isPrivate: r.private, isArchived: r.archived, defaultBranchRef: { name: "main" },
      primaryLanguage: { name: "TypeScript" }, repositoryTopics: { nodes: [] },
      openIssues: { totalCount: this.issues.filter((i) => i.repo === r.full_name && !i.pull && i.state === "open").length },
      openPullRequests: { totalCount: this.issues.filter((i) => i.repo === r.full_name && i.pull && i.state === "open").length },
      stargazerCount: 3, pushedAt: r.updated_at, updatedAt: r.updated_at };
  }
}
