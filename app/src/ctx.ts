/** The request context every service takes first (the original's SQLAlchemy `session`): the tenant's database, its
 *  bindings, who the tenant is, and per-request state (caches, live events to send once the writes are done). */
import type { Db } from "./db/sql";
import type { Env, TenantInfo } from "./env";
import type { TenantDO } from "./tenant";

export interface LiveEvent {
  /** The message as clients get it: {t, w, b, r, u, …}. */
  msg: Record<string, unknown>;
}

export class Ctx {
  /** Per-request memo (the original's `session.info`). */
  readonly info = new Map<string, unknown>();
  /** Live-feed messages published during this request, sent after it (pg_notify sends after COMMIT). */
  readonly live: Record<string, unknown>[] = [];
  /** Set when jobs were queued, so the alarm is moved up. */
  jobsQueued = false;
  /** `db.writes` when this context was made: a request that wrote may have changed when a periodic pass is due. */
  readonly writesAtStart: number;

  constructor(
    readonly db: Db,
    readonly env: Env,
    readonly tenant: TenantInfo,
    readonly owner: TenantDO,
  ) {
    this.writesAtStart = db.writes;
  }

  /** Keep the Durable Object alive for background work started by this request. */
  waitUntil(p: Promise<unknown>): void {
    this.owner.background(p);
  }

  memo<T>(key: string, make: () => T): T {
    if (this.info.has(key)) return this.info.get(key) as T;
    const v = make();
    this.info.set(key, v);
    return v;
  }
}
