/** "Refresh from the service" of a record column: read every record that the column's cells link again, and store what
 *  changed. A person starts it from the column's menu. The sync cannot do this for old records: a change feed reports
 *  only new changes.
 *
 *  The job `record_refresh` reads `REFRESH_BATCH` records, then queues the next slice `Provider.refreshGap` seconds later (90 by default), so a
 *  big board stays under the service's request limit. A changed record is told like a change that the sync found: the
 *  rows that link it hear `record.changed`. One refresh runs for a column at a time (`_meta` `record_refresh:<field>`). */
import type { Ctx } from "../ctx";
import { nowIso } from "../db/sql";
import type { Field } from "../models";
import { IntegrationError } from "./base";
import { WaitLater } from "./http";
import * as connections from "./connections";
import { getProvider } from "./registry";
import * as sync from "./sync";
import * as usage from "./usage";

export const REFRESH_BATCH = 100;
/** The default gap. A provider names its own (`Provider.refreshGap`). */
export const REFRESH_GAP = 90;
/** A refresh that did not finish in this time counts as lost: a new one may start. */
const STALE_MS = 6 * 3600_000;

export interface RefreshState {
  started_at: string;
  total: number;
  done: number;
  changed: number;
  finished_at?: string;
  error?: string;
}

/** What a cached record holds, as one text to compare. */
const stamp = (ctx: Ctx, connId: string, entity: string, id: string) => ctx.db.value<string>(
  "SELECT coalesce(version, '') || '|' || coalesce(status, '') || '|' || display || '|' || fields FROM external_record WHERE connection_id = ? AND entity = ? AND external_id = ?",
  connId, entity, id) ?? null;

const key = (fieldId: string) => `record_refresh:${fieldId}`;
const path = (fieldId: string) => `$."${fieldId}"`;

export function state(ctx: Ctx, fieldId: string): RefreshState | null {
  return ctx.db.meta<RefreshState>(key(fieldId)) ?? null;
}

const running = (s: RefreshState | null) => Boolean(s && !s.finished_at && Date.now() - Date.parse(s.started_at) < STALE_MS);

/** The next ids that the column's cells of live items link, after `after`, in the order of the ids. */
export function linkedPage(ctx: Ctx, f: Field, after: string, limit: number): string[] {
  return ctx.db.raw<{ v: unknown }>(
    `SELECT DISTINCT CAST(json_extract(data, ?) AS TEXT) AS v FROM "row"
      WHERE board_id = ? AND deleted_at IS NULL AND json_type(data, ?) IN ('text', 'integer', 'real')
        AND CAST(json_extract(data, ?) AS TEXT) > ? ORDER BY v LIMIT ?`,
    path(f.id), f.board_id, path(f.id), path(f.id), after, limit).map((r) => String(r.v ?? "")).filter(Boolean);
}

function countLinked(ctx: Ctx, f: Field): number {
  return Number(ctx.db.value(
    `SELECT count(DISTINCT CAST(json_extract(data, ?) AS TEXT)) FROM "row"
      WHERE board_id = ? AND deleted_at IS NULL AND json_type(data, ?) IN ('text', 'integer', 'real')`, path(f.id), f.board_id, path(f.id)) ?? 0);
}

/** Start a refresh of the column, unless one runs. Call it in a transaction. */
export function start(ctx: Ctx, f: Field, enqueue: (payload: Record<string, unknown>, delay: number) => void): RefreshState & { started: boolean } {
  const now = state(ctx, f.id);
  if (running(now)) return { ...now!, started: false };
  const fresh: RefreshState = { started_at: nowIso(), total: countLinked(ctx, f), done: 0, changed: 0 };
  if (!fresh.total) fresh.finished_at = fresh.started_at;
  ctx.db.setMeta(key(f.id), fresh);
  if (fresh.total) enqueue({ field_id: f.id, after: "", run: fresh.started_at }, 0);
  return { ...fresh, started: true };
}

/** One slice of the job. A column, a connection or a refresh that is gone ends the work without an error. */
/** `opts.wait`: a `WaitLater` is thrown again, for the job to defer; else it ends the refresh with its message. */
export async function slice(ctx: Ctx, payload: Record<string, unknown>, enqueue: (payload: Record<string, unknown>, delay: number) => void,
  opts: { wait?: boolean } = {}): Promise<void> {
  const fieldId = String(payload.field_id);
  const st = state(ctx, fieldId);
  if (!st || st.finished_at || st.started_at !== payload.run) return;
  const end = (more: Partial<RefreshState>) => ctx.db.tx(() => {
    const cur = state(ctx, fieldId);
    if (cur && cur.started_at === st.started_at) ctx.db.setMeta(key(fieldId), { ...cur, ...more, finished_at: nowIso() });
  });
  const f = ctx.db.get<Field>("field", fieldId);
  const cfg = f?.config ?? {};
  const conn = f && cfg.connection_id ? connections.getConnection(ctx, String(cfg.connection_id)) : null;
  if (!f || !conn) return end({ error: "The column or its connection was removed" });
  const entity = String(cfg.entity);
  const list = linkedPage(ctx, f, String(payload.after ?? ""), REFRESH_BATCH);
  if (!list.length) return end({});
  let recs;
  try {
    connections.requirePlan(ctx, conn.provider);
    recs = await getProvider(conn.provider).fetch(sync.jobLimits(await connections.api(ctx, conn)), entity, list);
  } catch (e) {
    if (opts.wait && e instanceof WaitLater) throw e;
    if (!(e instanceof IntegrationError) && !(e as { status?: number })?.status) throw e;
    return end({ error: e instanceof Error ? e.message.slice(0, 300) : "The service refused the request" });
  } finally {
    usage.flush(ctx); // the slice's requests (integrations/usage.ts)
  }
  ctx.db.tx(() => {
    const cur = state(ctx, fieldId);
    if (!cur || cur.started_at !== st.started_at) return;
    const live = connections.getConnection(ctx, conn.id);
    let changed = 0;
    if (live) {
      const before = new Map(recs.map((r) => [r.id, stamp(ctx, live.id, entity, r.id)]));
      sync.observed(ctx, live, entity, recs.filter((r) => !r.deleted));
      for (const r of recs) {
        if (r.deleted) continue;
        const after = stamp(ctx, live.id, entity, r.id);
        if (after !== before.get(r.id)) changed++;
      }
    }
    const done = cur.done + list.length;
    const last = list.length < REFRESH_BATCH;
    ctx.db.setMeta(key(fieldId), { ...cur, done, changed: cur.changed + changed, ...(last ? { finished_at: nowIso() } : {}) });
    if (!last) enqueue({ field_id: fieldId, after: list[list.length - 1], run: st.started_at }, getProvider(conn.provider).refreshGap);
  });
}
