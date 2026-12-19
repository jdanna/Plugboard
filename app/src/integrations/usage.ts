/** What each connection does, per UTC day (`integration_usage`): requests to the service, answers that said the service
 *  limits the requests, syncs, failed syncs and webhooks. Workspace admins read it in the connection's settings
 *  (`summary`), to choose the poll interval.
 *
 *  Requests are counted in memory and written by `flush`: a write during a sync's awaits would make the sync read the
 *  linked ids again (sync.ts `quiet`). Each sync, webhook and column refresh flushes. The counts of an object that leaves
 *  memory before a flush are lost, so the numbers are a floor. Rows older than `KEEP_DAYS` are deleted. */
import type { Ctx } from "../ctx";
import type { IntegrationUsage } from "../models";

export const KEEP_DAYS = 30;
/** The days that the settings show together. */
export const SUMMARY_DAYS = 7;

export type UsageKey = "requests" | "limited" | "syncs" | "failed" | "hooks";
const KEYS: UsageKey[] = ["requests", "limited", "syncs", "failed", "hooks"];
export type UsageCounts = Record<UsageKey, number>;

/** Counts not written yet, per database: connection id and day → counts. */
const pending = new WeakMap<object, Map<string, Partial<UsageCounts>>>();

const day = (at = Date.now()) => new Date(at).toISOString().slice(0, 10);

export function note(ctx: Pick<Ctx, "db">, connectionId: string, key: UsageKey, n = 1): void {
  let map = pending.get(ctx.db);
  if (!map) pending.set(ctx.db, (map = new Map()));
  const k = `${connectionId}|${day()}`;
  const c = map.get(k) ?? {};
  c[key] = (c[key] ?? 0) + n;
  map.set(k, c);
}

/** Write the counts held in memory, and delete the rows past `KEEP_DAYS`. A connection deleted meanwhile gets no row. */
export function flush(ctx: Pick<Ctx, "db">): void {
  const map = pending.get(ctx.db);
  if (!map?.size) return;
  pending.delete(ctx.db);
  ctx.db.tx(() => {
    for (const [k, c] of map) {
      const [id, d] = k.split("|");
      const v = KEYS.map((key) => c[key] ?? 0);
      ctx.db.run(`INSERT INTO integration_usage (connection_id, day, ${KEYS.join(", ")})
          SELECT ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM integration_connection WHERE id = ?)
        ON CONFLICT (connection_id, day) DO UPDATE SET ${KEYS.map((key) => `${key} = ${key} + excluded.${key}`).join(", ")}`,
        id, d, ...v, id);
    }
    ctx.db.run("DELETE FROM integration_usage WHERE day < ?", day(Date.now() - KEEP_DAYS * 86_400_000));
  });
}

const zero = (): UsageCounts => ({ requests: 0, limited: 0, syncs: 0, failed: 0, hooks: 0 });

export interface UsageSummary {
  /** Today (UTC) so far. */
  today: UsageCounts;
  /** The last `SUMMARY_DAYS` days, today included. */
  week: UsageCounts;
  /** Each of those days with something counted, newest first. */
  days: (UsageCounts & { day: string })[];
}

/** The connection's counts of the last `SUMMARY_DAYS` days, with what memory still holds. */
export function summary(ctx: Pick<Ctx, "db">, connectionId: string, now = Date.now()): UsageSummary {
  const from = day(now - (SUMMARY_DAYS - 1) * 86_400_000);
  const byDay = new Map<string, UsageCounts>();
  for (const r of ctx.db.all<IntegrationUsage>("integration_usage", "SELECT * FROM integration_usage WHERE connection_id = ? AND day >= ?", connectionId, from)) {
    byDay.set(r.day, Object.fromEntries(KEYS.map((k) => [k, Number(r[k]) || 0])) as UsageCounts);
  }
  for (const [k, c] of pending.get(ctx.db) ?? []) {
    const [id, d] = k.split("|");
    if (id !== connectionId || d < from) continue;
    const row = byDay.get(d) ?? zero();
    for (const key of KEYS) row[key] += c[key] ?? 0;
    byDay.set(d, row);
  }
  const week = zero();
  for (const c of byDay.values()) for (const key of KEYS) week[key] += c[key];
  const days = [...byDay].sort(([a], [b]) => (a < b ? 1 : -1)).map(([d, c]) => ({ day: d, ...c }));
  return { today: byDay.get(day(now)) ?? zero(), week, days };
}
