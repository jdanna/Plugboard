/** Requests to a provider as one connection (integrations/http.py). The bearer token is refreshed before it expires, or
 *  once after a 401; refresh tokens rotate, so refreshes of one connection take turns (an in-memory queue: a TenantDO is
 *  the only writer of its database) and a refreshed token is stored at once, whatever the caller does next. 429s and 5xx
 *  are retried with backoff, except that a write (`Provider.isWrite`) is sent again only when it can't have been applied
 *  (a 429): after a 5xx or a failed fetch the service may have made the change, and sending it again could make it twice
 *  (two invoices). A read-only connection (`settings.read_only`) refuses every request that could change the service
 *  before it's sent; signing in and refreshing tokens (`auth: false`) aren't the service's data and go through.
 *
 *  Port notes: `fetch` replaces httpx. Redirects aren't followed. A Worker's `fetch` can't reach private networks, which
 *  the original's guarded transport refused. A failed `fetch` doesn't say whether the request left, so a failed write is
 *  never sent again. */
import type { Ctx } from "../ctx";
import { nowIso } from "../db/sql";
import { edition } from "../edition";
import type { IntegrationConnection } from "../models";
import type { PublicApp } from "../services/entitlements";
import { IntegrationError, OAuthError, type Provider, usesPlatformApp } from "./base";
import * as crypto from "./crypto";
import * as usage from "./usage";

export const TIMEOUT = 30_000;
export const RETRIES = 4;
/** The longest wait between two attempts without a job's limits (`Api.maxWait` null: a step, a picker). A rate limit
 *  that asks for more ends the request with the service's answer. */
export const MAX_RETRY_WAIT = 60;

/** A write refused because the connection is read-only. */
export class ReadOnlyError extends IntegrationError {}

/** A wait that the caller does not allow (`Api.maxWait`, `Api.deadline`). A job turns it into a `Defer`, so the other
 *  jobs of the object run meanwhile. `seconds`: the wait before the next try. `outOfTime`: the network time of the job
 *  (`Api.deadline`) is used up, so the message does not say that the service asked for the wait. */
export class WaitLater extends IntegrationError {
  constructor(label: string, readonly seconds: number, readonly outOfTime = false) {
    super(outOfTime ? `The sync with ${label} ran out of time; it tries again later`
      : `${label} asked Plugboard to wait ${Math.ceil(seconds)} seconds; it tries again later`);
    this.retryAt = Date.now() + seconds * 1000;
  }
}

/** A response read whole: its status, headers and body (the provider reads its errors). */
export class ApiResponse {
  constructor(readonly status: number, readonly headers: Headers, readonly content: Uint8Array) {}

  get text(): string {
    return new TextDecoder().decode(this.content);
  }

  /** The parsed body; throws SyntaxError when it isn't JSON. */
  json(): any {
    return JSON.parse(this.text);
  }

  jsonOr<T>(fallback: T): any | T {
    try {
      return JSON.parse(this.text);
    } catch {
      return fallback;
    }
  }
}

export interface RequestOpts {
  params?: Record<string, unknown> | null;
  json?: unknown;
  /** A form (`application/x-www-form-urlencoded`). */
  data?: Record<string, unknown> | null;
  content?: Uint8Array | string | null;
  headers?: Record<string, string> | null;
  auth?: boolean;
  /** Attempts in all (default `RETRIES`). 1 for a read that a person waits for: an error now is better than one after
   *  the waits of four attempts. A 401 still asks once more with a new token. */
  attempts?: number;
}

/** Requests in flight per connection (`Provider.maxConcurrency`). */
class Slots {
  private waiting: (() => void)[] = [];
  private free: number;
  constructor(n: number) {
    this.free = Math.max(1, n);
  }
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.free > 0) this.free--;
    else await new Promise<void>((ok) => this.waiting.push(ok));
    try {
      return await fn();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.free++;
    }
  }
}

const slots = new Map<string, Slots>();
/** Token refreshes per connection take turns. */
const refreshing = new Map<string, Promise<unknown>>();

export function withParams(url: string, params?: Record<string, unknown> | null): string {
  if (!params) return url;
  const u = new URL(url);
  for (const [k, v] of Object.entries(params)) if (v !== null && v !== undefined) u.searchParams.set(k, String(v));
  return u.toString();
}

function retryAfter(r: ApiResponse, attempt: number): number {
  const n = Number(r.headers.get("retry-after") ?? 0);
  return (Number.isFinite(n) ? Math.min(60, n) : 0) || 2 ** attempt;
}

/** What a connection signs requests and checks webhooks with: its settings and its sealed secrets (`sealed`, opened).
 *  The Worker's own OAuth app (`Provider.envCredentials`) fills what the connection does not name. A connection on the
 *  server's app (`usesPlatformApp`) gets that app's public values and no client secret: `app` is null when the server
 *  gives this customer no app now. */
export function credsOf(ctx: Ctx, conn: Pick<IntegrationConnection, "settings">, provider: Provider, sealed: Record<string, any>): { creds: Record<string, any>;
  platform: boolean; app: PublicApp | null } {
  const creds: Record<string, any> = { ...(conn.settings ?? {}), ...sealed };
  if (usesPlatformApp(conn)) {
    const app = edition.oauthApps?.app(ctx, provider.key) ?? null;
    delete creds.client_secret;
    creds.client_id = app?.client_id ?? "";
    if (app?.environment) creds.environment = app.environment;
    return { creds, platform: true, app };
  }
  for (const [k, v] of Object.entries(provider.envCredentials(ctx.env))) if (!creds[k]) creds[k] = v;
  return { creds, platform: false, app: null };
}

/** Whether a 401 asks for a new token once: an OAuth provider, or one whose tokens come from its app. */
function refreshable(provider: Provider): boolean {
  return Boolean(provider.oauth) || provider.appTokens;
}

/** `await Api.open(ctx, conn, provider)`: `api.creds` (the connection's settings plus its sealed secrets), `api.tokens`,
 *  `api.accountId`, and `request()`. `detached`: the tokens aren't stored yet (signing in), so a refresh stays in memory
 *  and a refusal isn't written to the connection. */
export class Api {
  readonly connId: string;
  readonly connName: string;
  /** The connection's last verified webhook (`Provider.webhooksLive`). */
  readonly lastHookAt: string | null;
  accountId: string | null;
  settings: Record<string, any>;
  readonly readOnly: boolean;
  creds: Record<string, any>;
  /** The connection uses the server's OAuth app (`usesPlatformApp`): `creds` hold no client secret, and the server
   *  makes the token calls (`Provider.tokenRequest`). */
  readonly platform: boolean;
  /** That app, for a connection that uses it. Null when the server gives this customer none now. */
  readonly app: PublicApp | null;
  tokens: Record<string, any>;
  detached = false;
  /** Set by a sync before it asks for changes: the kinds of record whose records no row links still matter to it. null:
   *  unknown, so all do. A file service skips the rest early. */
  unlinkedWanted: Set<string> | null = null;
  /** What a provider keeps while one Api lives (Drive's folder names, Scope's account). */
  readonly scratch = new Map<string, unknown>();
  /** Attempts of each request of this Api (`RequestOpts.attempts`), when the request names none. A provider sets 1
   *  for a read that a person waits for (a picker, a list of a step). */
  attempts: number | null = null;
  /** The time (ms since the epoch) after which this Api waits no more: a request then gets only the time that is left,
   *  and a wait that ends later throws `WaitLater`. null: no limit. A job sets it, so that one slow service does not
   *  hold the object's job loop for minutes. */
  deadline: number | null = null;
  /** The longest wait (seconds) between two attempts; a longer `Retry-After` throws `WaitLater`. null: no limit. */
  maxWait: number | null = null;
  sleeper: (seconds: number) => Promise<unknown> = (s) => new Promise((ok) => setTimeout(ok, s * 1000));

  private constructor(readonly ctx: Ctx, conn: IntegrationConnection, readonly provider: Provider, sealed: Record<string, any>, tokens: Record<string, any>) {
    this.connId = conn.id;
    this.connName = conn.name;
    this.lastHookAt = conn.last_hook_at ?? null;
    this.accountId = conn.account_id;
    this.settings = { ...(conn.settings ?? {}) };
    this.readOnly = Boolean(this.settings.read_only);
    const own = credsOf(ctx, conn, provider, sealed);
    this.creds = own.creds;
    this.platform = own.platform;
    this.app = own.app;
    this.tokens = tokens;
  }

  static async open(ctx: Ctx, conn: IntegrationConnection, provider: Provider, opts: { detached?: boolean } = {}): Promise<Api> {
    const api = new Api(ctx, conn, provider, await crypto.unseal(ctx, conn.credentials), await crypto.unseal(ctx, conn.tokens));
    api.detached = opts.detached ?? false;
    return api;
  }

  private readOnlyError(): ReadOnlyError {
    return new ReadOnlyError(`“${this.connName}” is read-only: Plugboard doesn't change anything in ${this.provider.label} through it ` +
      "(a workspace admin can change that in Settings → Integrations)");
  }

  /** A response whose body is read as it comes (`response.body`), for files: nothing holds a whole download in memory.
   *  `body`: a file sent as the request's body. A 401 refreshes the token and asks once more; nothing else is retried,
   *  since a file part-sent or part-read can't be resumed here. The caller must read or cancel the body. */
  async stream(method: string, url: string, opts: { params?: Record<string, unknown> | null; headers?: Record<string, string> | null;
    body?: Blob | null } = {}): Promise<Response> {
    const write = this.provider.isWrite(method, url, opts.body ?? undefined);
    if (this.readOnly && write) throw this.readOnlyError();
    const label = this.provider.label;
    for (let attempt = 0; ; attempt++) {
      const headers = { ...(opts.headers ?? {}), ...(await this.provider.authHeaders(this)) };
      let r: Response;
      usage.note(this.ctx, this.connId, "requests");
      try {
        r = await fetch(withParams(url, opts.params), { method, headers, body: opts.body ?? undefined, redirect: "manual" });
      } catch (e) {
        const kind = e instanceof Error ? e.name : "Error";
        if (write) {
          throw new IntegrationError(`${label} didn't answer (${kind}), so the file may or may not have been saved: check ${label} before sending it again`);
        }
        throw new IntegrationError(`Couldn't reach ${label}: ${kind}`);
      }
      if (r.status === 401 && attempt === 0 && refreshable(this.provider)) {
        await r.body?.cancel();
        await this.refresh({ force: true });
        continue;
      }
      return r;
    }
  }

  /** The response, whatever its status (the provider reads its errors); IntegrationError when it can't be had. */
  async request(method: string, url: string, opts: RequestOpts = {}): Promise<ApiResponse> {
    const auth = opts.auth ?? true;
    // Signing in (auth: false) is retried like a read. The body lets a provider tell a read sent as a POST (a GraphQL query).
    const write = auth && this.provider.isWrite(method, url, opts.json !== undefined ? opts.json : opts.data ?? opts.content ?? undefined);
    if (this.readOnly && write) throw this.readOnlyError();
    let slot = slots.get(this.connId);
    if (!slot) slots.set(this.connId, (slot = new Slots(this.provider.maxConcurrency)));
    const label = this.provider.label;
    const target = withParams(url, opts.params);
    let refreshed = false;
    // With fewer attempts than RETRIES, the one repeat after a 401 comes on top.
    let attempts = Math.max(1, Math.min(opts.attempts ?? this.attempts ?? RETRIES, RETRIES));
    for (let attempt = 0; attempt < attempts; attempt++) {
      const headers: Record<string, string> = { ...(opts.headers ?? {}) };
      if (auth) Object.assign(headers, await this.provider.authHeaders(this));
      let body: BodyInit | undefined;
      const has = (name: string) => Object.keys(headers).some((k) => k.toLowerCase() === name);
      if (opts.json !== undefined) {
        body = JSON.stringify(opts.json);
        if (!has("content-type")) headers["Content-Type"] = "application/json";
      } else if (opts.data) {
        body = new URLSearchParams(Object.entries(opts.data).map(([k, v]) => [k, String(v)])).toString();
        if (!has("content-type")) headers["Content-Type"] = "application/x-www-form-urlencoded";
      } else if (opts.content !== null && opts.content !== undefined) body = opts.content;
      let r: ApiResponse;
      try {
        r = await slot.run(async () => {
          const left = this.deadline === null ? TIMEOUT : this.deadline - Date.now();
          if (left < 1000) throw new WaitLater(label, 30, true);
          usage.note(this.ctx, this.connId, "requests");
          const res = await fetch(target, { method, headers, body, redirect: "manual", signal: AbortSignal.timeout(Math.min(TIMEOUT, left)) });
          return new ApiResponse(res.status, res.headers, new Uint8Array(await res.arrayBuffer()));
        });
      } catch (e) {
        if (e instanceof WaitLater) throw e; // nothing was sent
        const kind = e instanceof Error ? e.name : "Error";
        if (write) {
          throw new IntegrationError(`${label} didn't answer (${kind}), so the change may or may not have been made: check ${label} before running it again`);
        }
        if (attempt === attempts - 1) throw new IntegrationError(`Couldn't reach ${label}: ${kind}`);
        await this.pause(2 ** attempt);
        continue;
      }
      if (r.status === 401 && auth && !refreshed && refreshable(this.provider)) {
        refreshed = true;
        if (attempts < RETRIES) attempts++;
        await this.refresh({ force: true });
        continue;
      }
      // A rate limit: the provider's reading of its answer, else a 429's `Retry-After`. A write is sent again only then,
      // because the service refused it before it did anything.
      const limited = this.provider.rateLimitWait(r, attempt) ?? (r.status === 429 ? retryAfter(r, attempt) : null);
      if (limited !== null) usage.note(this.ctx, this.connId, "limited");
      if (limited !== null || (r.status >= 500 && !write)) {
        if (attempt === attempts - 1) return r;
        const wait = limited ?? retryAfter(r, attempt);
        // Too long to wait here: a job defers (`pause` throws `WaitLater`); a person's request gets the answer now.
        if (wait > MAX_RETRY_WAIT && this.maxWait === null) return r;
        await this.pause(wait);
        continue;
      }
      return r;
    }
    throw new IntegrationError(`${label} didn't answer`);
  }

  /** The service refused the connection's credentials outside a sign-in (revoked, its app removed): it needs
   *  reconnecting, which stops its steps being offered. Written at once, so a failing step keeps it. */
  async refused(message: string): Promise<void> {
    if (this.detached) return;
    this.ctx.db.run("UPDATE integration_connection SET status = 'needs_reauth', last_error = ?, updated_at = ? WHERE id = ? AND status = 'connected'",
      message, nowIso(), this.connId);
  }

  /** The wait between two attempts, within `maxWait` and `deadline`; else `WaitLater`. */
  private async pause(seconds: number): Promise<void> {
    if (this.maxWait !== null && seconds > this.maxWait) throw new WaitLater(this.provider.label, seconds);
    if (this.deadline !== null && Date.now() + seconds * 1000 > this.deadline) throw new WaitLater(this.provider.label, seconds, true);
    await this.sleep(seconds);
  }

  /** Waiting between attempts (tests replace `sleeper`, so they don't wait). */
  async sleep(seconds: number): Promise<void> {
    await this.sleeper(seconds);
  }

  async accessToken(): Promise<string> {
    // An app token (`Provider.appTokens`) is made when the first request needs one.
    if (!this.tokens.access_token && !this.provider.appTokens) throw new IntegrationError(`${this.provider.label} isn't connected yet`);
    if (Number(this.tokens.expires_at ?? 0) < Date.now() / 1000 + 60) await this.refresh();
    return this.tokens.access_token;
  }

  async refresh(opts: { force?: boolean } = {}): Promise<void> {
    if (this.detached) {
      this.tokens = await this.provider.refreshTokens(this);
      return;
    }
    const before = refreshing.get(this.connId) ?? Promise.resolve();
    const mine = before.catch(() => undefined).then(() => this.refreshStored(opts.force ?? false));
    refreshing.set(this.connId, mine);
    try {
      await mine;
    } finally {
      if (refreshing.get(this.connId) === mine) refreshing.delete(this.connId);
    }
  }

  private async refreshStored(force: boolean): Promise<void> {
    const db = this.ctx.db;
    const conn = db.get<IntegrationConnection>("integration_connection", this.connId);
    if (!conn) throw new IntegrationError("This connection was removed");
    const stored = await crypto.unseal(this.ctx, conn.tokens);
    // Another request may have refreshed while this one waited its turn (forced: the token it was refused with).
    const fresh = Boolean(stored.access_token) && Number(stored.expires_at ?? 0) > Date.now() / 1000 + 60;
    if (fresh && (!force || stored.access_token !== this.tokens.access_token)) {
      this.tokens = stored;
      return;
    }
    this.tokens = stored;
    let next: Record<string, any>;
    try {
      next = await this.provider.refreshTokens(this);
    } catch (e) {
      if (e instanceof OAuthError && ["invalid_grant", "invalid_client", "unauthorized_client"].includes(e.code)) {
        db.run("UPDATE integration_connection SET status = 'needs_reauth', last_error = ?, updated_at = ? WHERE id = ?", e.message, nowIso(), this.connId);
        throw new IntegrationError(`${this.provider.label} needs reconnecting (Settings → Integrations): ${e.message}`);
      }
      throw e;
    }
    const sealed = await crypto.seal(this.ctx, next);
    db.run("UPDATE integration_connection SET tokens = ?, updated_at = ? WHERE id = ?", sealed, nowIso(), this.connId);
    this.tokens = next;
  }
}
