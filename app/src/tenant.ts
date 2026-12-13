/** TenantDO: one customer's whole installation (the original's Postgres database, auth service, API, worker and live
 *  feed). Requests arrive from the app Worker (src/worker.ts) with the tenant's identity in headers.
 *
 *  This is the shared object, which a self-hosted server runs as it is (src/selfhost.ts). The hosted service runs a
 *  subclass (src/saas/tenant.ts) with the platform's RPC methods, the Tuesday import and channel moves; it overrides the
 *  protected hooks below (`schemaCap`, `holdsJobs`, `nextAt`, `specialWork`, `gate`). */
import { forgetKept } from "./kept";
import { DurableObject } from "cloudflare:workers";
import { createUser, makeAuth, type Auth } from "./auth/auth";
import { Ctx } from "./ctx";
import { Db } from "./db/sql";
import { TENANT_HEADERS, type Env, type TenantInfo } from "./env";
import type { Workspace } from "./models";
import { handle } from "./api/app";
import { hasDueJob, nextWake, runDue } from "./jobs";
import { Hub } from "./realtime";
import { bindEnv } from "./services/mail";
import { settle } from "./services/computed";
import { LargeBodyGate } from "./services/files";
// Modules that register job handlers and periodic passes (src/jobs.ts), loaded for that.
import "./automations";
import "./integrations/index";
import "./services/notifications";
import "./services/retention";
import "./boardCache/index";
import "./services/dbSize";
import "./starter";
import "./services/workspaceImport/importer";
import { lifecycleStatus } from "./services/entitlements";
import { logError } from "./errorLog";

/** The original dev stack's accounts and password (its dev/seed.py), for TenantDO.devSeed. */
const DEV_PASSWORD = "plugboard-dev";
const DEV_PEOPLE = [
  { email: "dev@plugboard.local", name: "Dev User" },
  { email: "alex@plugboard.local", name: "Alex Kim" },
  { email: "sam@plugboard.local", name: "Sam Rivera" },
  { email: "priya@plugboard.local", name: "Priya Shah" },
];

export class TenantDO extends DurableObject<Env> {
  readonly db: Db;
  protected authInstance?: Auth;
  private authOrigin?: string;
  /** The live feed's sockets (src/realtime.ts). */
  readonly hub: Hub;
  /** When the alarm is set to ring (ms); null: not set; undefined: not known since this object woke. */
  protected alarmAt: number | null | undefined;
  /** An alarm is running jobs; it sets the next alarm itself when it ends. */
  protected working = false;
  /** The lifecycle status the alarm was last set under (a change moves the alarm: paused jobs wait or resume). */
  private scheduledUnder?: string;

  constructor(state: DurableObjectState, env: Env) {
    super(state, env);
    this.db = new Db(state.storage.sql, state.storage);
    bindEnv(env);
    this.hub = new Hub(state, () => this.requestCtx());
  }

  protected schemaMigrated = false;
  /** Set by deleteAllData: late socket or alarm events in this instance must not create the schema again. */
  protected wiped = false;
  /** Requests that the API handles now, and background work that has not ended (`background`). */
  private inFlight = 0;
  /** Lets one request with a large body in at a time (services/files.ts): the API reads an upload into memory. */
  /** One large body in memory at a time (api/deps.ts `largeBodyTurn`). */
  readonly largeBodies = new LargeBodyGate();

  /** Work is in flight that can still write (a row, a file in the bucket): an alarm that runs jobs, a request between
   *  awaits, or background work. deleteAllData waits for it to end. */
  protected busy(): boolean {
    return this.working || this.inFlight > 0;
  }

  /** Create or update the schema on first use (not in the constructor: after deleteAllData the object must stay empty). */
  ensureSchema(): void {
    if (this.wiped) throw new Error("This workspace's data was deleted");
    if (this.schemaMigrated) return;
    this.db.migrate(0);
    const cap = this.schemaCap();
    if (cap !== null) {
      this.db.migrate(cap);
      return;
    }
    this.db.migrate();
    this.schemaMigrated = true;
  }

  // ── Hooks for the hosted service (src/saas/tenant.ts) ──

  /** A schema version to stop at (a move loads rows written under that version); null: migrate fully. */
  protected schemaCap(): number | null {
    return null;
  }

  /** Something other than the job runner holds the alarm (a move); it then sets the alarm itself and true is returned. */
  protected async holdsJobs(): Promise<boolean> {
    return false;
  }

  /** When the alarm should ring next (ms), or null for never. */
  protected nextAt(ctx: Ctx): number | null {
    return nextWake(ctx);
  }

  /** Work that runs at the alarm instead of the jobs (a move, an import). True when it ran. */
  protected async specialWork(_ctx: Ctx): Promise<boolean> {
    return false;
  }

  /** An answer that stops a request before the API sees it (a 503 during a move), else null. */
  protected gate(_request: Request): Response | null {
    return null;
  }

  /** The tenant as stored at init, completed by what the router says about this request. */
  info(request?: Request): TenantInfo {
    const stored = this.db.meta<TenantInfo>("tenant");
    const h = request?.headers;
    const id = stored?.id ?? h?.get(TENANT_HEADERS.id) ?? "dev";
    const slug = stored?.slug ?? h?.get(TENANT_HEADERS.slug) ?? "dev";
    const origin = h?.get(TENANT_HEADERS.origin) ?? stored?.origin ?? `https://${slug}.${this.env.APP_DOMAIN}`;
    const status = h?.get(TENANT_HEADERS.status) ?? stored?.status ?? "active";
    // Only a request's headers may name the tenant (development: production stores it at `init`). Work without a request
    // (an alarm, a platform call on an object that holds nothing yet) must not make up a record.
    if (!stored && request) this.db.setMeta("tenant", { id, slug, origin, status });
    return { id, slug, origin, status };
  }

  /** This customer's own secret (Better Auth's, and the key integration credentials are sealed with). */
  secret(): string {
    let s = this.db.meta<string>("secret");
    if (!s) {
      s = [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join("");
      this.db.setMeta("secret", s);
    }
    return s;
  }

  /** After the stored secret changed (a whole-server restore): build Better Auth again, so it signs with the secret
   *  that the API checks cookies against. */
  resetAuth(): void {
    this.authInstance = undefined;
  }

  auth(origin: string): Auth {
    if (!this.authInstance || this.authOrigin !== origin) {
      this.authInstance = makeAuth({
        db: this.db,
        env: this.env,
        origin,
        secret: this.secret(),
      });
      this.authOrigin = origin;
    }
    return this.authInstance;
  }

  /** The bindings (public: services read them through Ctx). */
  get bindings(): Env {
    return this.env;
  }

  requestCtx(request?: Request): Ctx {
    return new Ctx(this.db, this.env, this.info(request), this);
  }

  /** After a successful request: broadcast `ctx.live` to the live feed's sockets, and set the job alarm again when the
   *  request queued a job or wrote anything (a new schedule, a connection to sync: src/jobs.ts `Pass.due`). Setting it
   *  costs a write only when the time changes. */
  afterRequest(ctx: Ctx): void {
    this.emit(ctx.live.splice(0));
    settle(ctx); // kept row values (services/computed.ts): the rows this request's writes touched, and what shows them
    const wrote = ctx.db.writes !== ctx.writesAtStart;
    if (ctx.jobsQueued || wrote || this.alarmAt === undefined || this.scheduledUnder !== lifecycleStatus(ctx)) {
      ctx.jobsQueued = false;
      this.background(this.schedule().catch((e) => console.error("setting the job alarm failed:", e)));
    }
  }

  /** After a request that threw: a transaction that committed before the error can have queued a job. Set the alarm for
   *  it; nothing is broadcast. */
  afterFailedRequest(ctx: Ctx): void {
    if (this.wiped || !(ctx.jobsQueued || hasDueJob(ctx))) return;
    ctx.jobsQueued = false;
    this.background(this.schedule().catch((e) => console.error("setting the job alarm failed:", e)));
  }

  /** Set the alarm to the earliest job that may run or periodic pass that is due (src/jobs.ts `nextWake`). */
  async schedule(): Promise<void> {
    // After deleteAllData there is no table to look for work in, and the alarm must stay deleted.
    if (this.working || this.wiped) return;
    if (await this.holdsJobs()) return;
    const ctx = this.requestCtx();
    this.scheduledUnder = lifecycleStatus(ctx);
    const at = this.nextAt(ctx);
    if (at === null) {
      if (this.alarmAt !== null) await this.ctx.storage.deleteAlarm();
      this.alarmAt = null;
      return;
    }
    const when = Math.max(at, Date.now());
    if (this.alarmAt === when) return;
    this.alarmAt = when;
    await this.ctx.storage.setAlarm(when);
  }

  /** The worker (the original's worker.py main loop, one turn): due jobs, then due passes, then the next alarm. A failed
   *  job or pass doesn't make it throw (each job has its own retries). It throws only when it couldn't set the next alarm:
   *  the runtime then runs the alarm again, rather than leave due work waiting for a visitor. */
  async alarm(): Promise<void> {
    if (this.working || this.wiped) return;
    this.working = true;
    try {
      this.ensureSchema();
      // The data has a newer schema than this code: jobs write, so they wait. The next request after the newer code
      // is live sets the alarm again (`alarmAt` is unknown then).
      if (this.db.schemaAhead !== null) {
        this.working = false;
        this.alarmAt = undefined;
        return;
      }
      const ctx = this.requestCtx();
      if (!(await this.specialWork(ctx))) {
        this.hub.warm();
        await runDue({ ctx: () => this.requestCtx(), after: (ctx) => {
          settle(ctx);
          this.emit(ctx.live.splice(0));
        } });
      }
    } catch (e) {
      let tenant: string | null = null;
      try {
        tenant = this.db.meta<TenantInfo>("tenant")?.id ?? null;
      } catch {
        tenant = null;
      }
      logError("jobs", { tenant }, e);
    } finally {
      this.working = false;
      this.alarmAt = undefined;
    }
    try {
      await this.schedule();
    } catch (e) {
      console.error("setting the job alarm failed; the runtime runs the alarm again:", e);
      throw e;
    }
  }

  // ── Live feed (hibernating WebSockets) ──

  /** Send the live messages of a finished request or job to this object's sockets. */
  protected emit(messages: Record<string, unknown>[]): void {
    this.hub.broadcast(messages);
  }

  /** Open the live feed for a request whose origin was checked: 101 with the client's socket, or 403 (what the original's
   *  close-before-accept gives a browser) when its cookies hold no valid session. */
  acceptLive(ctx: Ctx, cookies: Record<string, string>): Response {
    const auth = Hub.authorize(ctx, cookies);
    if (!auth) return new Response(null, { status: 403 });
    if (this.hub.full(auth.userId)) {
      return Response.json({ detail: "Too many live connections. Close some tabs and try again." },
        { status: 429, headers: { "Retry-After": "60", "Cache-Control": "no-store" } });
    }
    return new Response(null, { status: 101, webSocket: this.hub.accept(auth) });
  }

  webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void {
    if (this.wiped) return;
    this.ensureSchema();
    this.hub.message(ws, message);
  }

  webSocketClose(ws: WebSocket, _code: number, _reason: string, _wasClean: boolean): void {
    if (this.wiped) return;
    this.ensureSchema();
    this.hub.remove(ws);
    try {
      ws.close();
    } catch {
      // the runtime completed the handshake already
    }
  }

  webSocketError(ws: WebSocket, _error: unknown): void {
    if (this.wiped) return;
    this.ensureSchema();
    this.hub.remove(ws);
  }

  /** Counts up at each `stopReads`: a background read that began at another count stops. */
  private readEpoch = 0;

  /** Background work that only reads the database and writes only to memory (the search text of a public page,
   *  `api/routes/publicLinks.ts`). It keeps the object alive, but it is not in `busy()`: it writes nothing, so a delete,
   *  a promote or a move need not wait for it. It must call `stopped()` before each slice and end when it is true:
   *  after `stopReads` (each of those calls it first) or when the data was deleted. */
  readInBackground(run: (stopped: () => boolean) => Promise<unknown>): void {
    const epoch = this.readEpoch;
    this.ctx.waitUntil(run(() => this.wiped || this.readEpoch !== epoch).catch((e) => console.error("a background read failed:", e)));
  }

  /** End every background read (`readInBackground`) at its next slice, and forget the answers kept in memory for this
   *  database (`kept.ts`). */
  protected stopReads(): void {
    this.readEpoch++;
    // What a read kept of the data before (a public page's version and search text) must not answer after it.
    forgetKept(this.db);
  }

  background(p: Promise<unknown>): void {
    this.inFlight++;
    const done = () => {
      this.inFlight--;
    };
    p.then(done, done);
    this.ctx.waitUntil(p);
  }

  async fetch(request: Request): Promise<Response> {
    const gone = () => Response.json({ detail: "This workspace's data was deleted" }, { status: 410, headers: { "Cache-Control": "no-store" } });
    if (this.wiped) return gone();
    // One large upload in memory at a time: the route that reads one waits for its turn after it checked who asks
    // (api/deps.ts `largeBodyTurn`), with the body still at the client. Other requests do not wait.
    const stop = this.gate(request);
    if (stop) return stop;
    this.ensureSchema();
    // The data has a newer schema than this code (a rollback): reads go on, writes wait for the newer code.
    if (this.db.schemaAhead !== null && !["GET", "HEAD", "OPTIONS"].includes(request.method)) {
      return Response.json({ detail: "This workspace was updated by a newer version. Try again in a moment." },
        { status: 503, headers: { "Retry-After": "30", "Cache-Control": "no-store" } });
    }
    // Before anything is written: what each live-feed client can see now (src/realtime.ts).
    this.hub.warm();
    this.inFlight++;
    try {
      return await handle(request, this);
    } finally {
      this.inFlight--;
    }
  }

  // ── Setup ──

  /** Set up a new customer (the platform's RPC; self-hosted: `/__setup/owner`): the owner's account (superadmin of this installation) and, from the caller, the rest of the
   *  first-run work. Idempotent: a second call with the same owner returns the same user. */
  async init(opts: { id: string; slug: string; origin: string; status: string; company?: string | null;
    owner: { email: string; name: string; password?: string | null } }) {
    this.ensureSchema();
    this.db.setMeta("tenant", { id: opts.id, slug: opts.slug, origin: opts.origin, status: opts.status });
    const email = opts.owner.email.trim().toLowerCase();
    const auth = this.auth(opts.origin);
    let user = this.db.one<{ id: string; email: string; name: string }>("user", 'SELECT id, email, name FROM "user" WHERE email = ?', email);
    if (!user) user = await createUser(auth, email, opts.owner.name || email.split("@")[0], opts.owner.password ?? null);
    const { setupOwner } = await import("./services/onboarding");
    setupOwner(this.requestCtx(), user.id, opts.company ?? undefined);
    // The starter workspace's jobs and the first passes run now, not when someone first visits.
    this.alarmAt = undefined;
    await this.schedule();
    return { userId: user.id };
  }

  /** The number of accounts (self-hosted: `/__setup/owner` makes the first one only). */
  async userCount(): Promise<number> {
    this.ensureSchema();
    return Number(this.db.value('SELECT count(*) FROM "user"') ?? 0);
  }

  /** Development (MODE=dev, and the self-hosted dev stack with DEV_SEED: src/worker.ts): give the default dev tenant the original dev stack's accounts (the
   *  original's dev/seed.py). Creates the accounts that are missing; the first one is the owner when the tenant has no
   *  users. The others join the default workspace. Leaves accounts that exist as they are. */
  async devSeed(opts: { id: string; slug: string; origin: string }): Promise<void> {
    this.ensureSchema();
    const [owner, ...others] = DEV_PEOPLE;
    if (!Number(this.db.value('SELECT count(*) FROM "user"')))
      await this.init({ ...opts, status: "active", owner: { ...owner, password: DEV_PASSWORD } });
    const auth = this.auth(opts.origin);
    const { ensureMembership } = await import("./services/workspaces");
    const { addMembership } = await import("./services/memberships");
    for (const p of [owner, ...others]) {
      if (this.db.value('SELECT 1 FROM "user" WHERE email = ?', p.email)) continue;
      const user = await createUser(auth, p.email, p.name, DEV_PASSWORD);
      const ctx = this.requestCtx();
      ctx.db.tx(() => {
        ensureMembership(ctx, user);
        // A later account joins no workspace by itself (an administrator adds people): the dev accounts join the first one.
        const ws = ctx.db.one<Workspace>("workspace", "SELECT * FROM workspace ORDER BY created_at LIMIT 1");
        if (ws && !ctx.db.value("SELECT 1 FROM workspace_member WHERE user_id = ?", user.id)) addMembership(ctx, ws, user.id, "member");
      });
    }
  }
}
