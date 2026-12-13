/** The record cache (`external_record`; integrations/records.py): what record columns and their lookups read, so rendering
 *  a board never calls a provider. Pickers and automation steps store what they fetch or write; the sync stores what
 *  changed. Synchronous: a TenantDO is its database's only writer, so the original's row locks have no counterpart. */
import type { Ctx } from "../ctx";
import { ids, nowIso } from "../db/sql";
import type { ExternalRecord } from "../models";
import { containsSql } from "../services/validation";
import type { RecordData, Snapshot } from "./base";

/** What a change compares: `Provider.transitions` gets two of these. */
export function snapshot(rec: ExternalRecord | null | undefined): Required<Snapshot> | null {
  if (!rec) return null;
  return { display: rec.display, status: rec.status, fields: { ...(rec.fields ?? {}) }, deleted: Boolean(rec.deleted) };
}

export function asValue(rec: RecordData): Record<string, unknown> {
  return { display: rec.display, status: rec.status, fields: rec.fields, deleted: rec.deleted };
}

/** An ExternalRecord as a RecordData. */
export function asData(rec: ExternalRecord): RecordData {
  return { id: rec.external_id, display: rec.display, fields: { ...(rec.fields ?? {}) }, status: rec.status, version: rec.version, deleted: Boolean(rec.deleted) };
}

export function getMany(ctx: Ctx, connectionId: string, entity: string, externalIds: Iterable<string>): Map<string, ExternalRecord> {
  const list = [...new Set(externalIds)];
  if (!list.length) return new Map();
  return new Map(ctx.db.all<ExternalRecord>("external_record",
    "SELECT * FROM external_record WHERE connection_id = ? AND entity = ? AND external_id IN (SELECT value FROM json_each(?))",
    connectionId, entity, ids(list)).map((r) => [r.external_id, r]));
}

/** `external_record.pending`: what the sync still owes a cached record. The cache gets records outside the change feed
 *  too (a picker's search, a step that wrote one, an upload, a related record read to link it). Such a copy must not
 *  make the feed's later report of the record look like no news. */
/** The feed has not reported the record yet: a feed that cannot tell new from changed ("seen") reports it as new. */
export const NEW_TO_FEED = 1;
/** Its name changed outside the feed: the next sync reads again the cached records that carry the name (`naming`). */
export const RENAMED = 2;
/** New, but an automation that adds an item for each new record refused it by its conditions (a draft order, when it
 *  asks for paid ones): each later change of the record asks those automations again, until none refuses. */
export const HELD = 4;

/** A cached record that equals what `store` gets is written again only when its `fetched_at` is older than this. */
const SAME_RECORD_MS = 86_400_000;

/** Whether the cached row holds what `store` would write (with the marks `pending`). */
function same(old: ExternalRecord, i: RecordData, pending: number): boolean {
  const version = i.version === null || i.version === undefined ? null : String(i.version);
  return old.display === (i.display || "").slice(0, 1000) && (old.status ?? null) === (i.status ?? null) && (old.version ?? null) === version
    && Boolean(old.deleted) === Boolean(i.deleted) && old.pending === pending && JSON.stringify(old.fields ?? {}) === JSON.stringify(i.fields ?? {});
}

/** Insert or update these records; returns [the snapshot before, the stored row, whether the feed had not reported it
 *  before] for each, in order. `fed`: the change feed gave them (or an import, which makes their items itself), so they
 *  are no longer new to the feed. Without it, a record that the cache lacked is marked `NEW_TO_FEED`. */
export function store(ctx: Ctx, connectionId: string, entity: string, items: RecordData[], opts: { fed?: boolean } = {}): [Required<Snapshot> | null, ExternalRecord, boolean][] {
  if (!items.length) return [];
  const byId = new Map(items.map((i) => [i.id, i])); // the last one of an id wins
  const before = getMany(ctx, connectionId, entity, byId.keys());
  const now = nowIso();
  // A copy from outside the feed keeps the marks. The feed clears `NEW_TO_FEED`; the sync clears `RENAMED` itself.
  const mark = opts.fed ? `external_record.pending & ${RENAMED | HELD}` : "external_record.pending";
  // A record the cache holds as it is, read in the past day, is not written again (each write costs billed row writes).
  const recent = new Date(Date.now() - SAME_RECORD_MS).toISOString();
  const written = new Set<string>();
  for (const i of byId.values()) {
    const old = before.get(i.id);
    if (old && same(old, i, opts.fed ? old.pending & (RENAMED | HELD) : old.pending) && old.fetched_at > recent) continue;
    written.add(i.id);
    ctx.db.run(
      `INSERT INTO external_record (connection_id, entity, external_id, display, status, fields, version, deleted, fetched_at, pending)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(connection_id, entity, external_id) DO UPDATE SET display = excluded.display, status = excluded.status,
         fields = excluded.fields, version = excluded.version, deleted = excluded.deleted, fetched_at = excluded.fetched_at, pending = ${mark}`,
      connectionId, entity, i.id, (i.display || "").slice(0, 1000), i.status ?? null, JSON.stringify(i.fields ?? {}),
      i.version === null || i.version === undefined ? null : String(i.version), i.deleted ? 1 : 0, now, opts.fed ? 0 : NEW_TO_FEED);
  }
  const stored = getMany(ctx, connectionId, entity, written);
  const out: [Required<Snapshot> | null, ExternalRecord, boolean][] = [];
  for (const k of byId.keys()) {
    const rec = written.has(k) ? stored.get(k) : before.get(k);
    const old = before.get(k);
    if (rec) out.push([snapshot(old), rec, Boolean(old && old.pending & NEW_TO_FEED)]);
  }
  return out;
}

/** Set or clear `HELD` on one record. */
export function setHeld(ctx: Ctx, rec: ExternalRecord, held: boolean): void {
  if (Boolean(rec.pending & HELD) === held) return;
  rec.pending = held ? rec.pending | HELD : rec.pending & ~HELD;
  ctx.db.run("UPDATE external_record SET pending = ? WHERE id = ?", rec.pending, rec.id);
}

/** Mark records whose name changed outside the feed. */
export function markRenamed(ctx: Ctx, connectionId: string, entity: string, externalIds: string[]): void {
  if (!externalIds.length) return;
  ctx.db.run(`UPDATE external_record SET pending = pending | ${RENAMED} WHERE connection_id = ? AND entity = ? AND external_id IN (SELECT value FROM json_each(?))`,
    connectionId, entity, ids(externalIds));
}

/** The records marked `RENAMED`, per kind. */
export function renamed(ctx: Ctx, connectionId: string): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const r of ctx.db.raw<{ entity: string; external_id: string }>(
    `SELECT entity, external_id FROM external_record WHERE connection_id = ? AND pending & ${RENAMED} != 0 LIMIT 1000`, connectionId)) {
    if (!out.has(r.entity)) out.set(r.entity, new Set());
    out.get(r.entity)!.add(r.external_id);
  }
  return out;
}

/** The sync read again what carries these names: take the mark off. */
export function clearRenamed(ctx: Ctx, connectionId: string, marked: Map<string, Set<string>>): void {
  for (const [entity, set] of marked) {
    ctx.db.run(`UPDATE external_record SET pending = pending & ~${RENAMED} WHERE connection_id = ? AND entity = ? AND external_id IN (SELECT value FROM json_each(?))`,
      connectionId, entity, ids(set));
  }
}

/** The picker's fallback when the provider can't be asked: cached records whose name contains `q`. */
export function searchCached(ctx: Ctx, connectionId: string, entity: string, q: string, limit: number): ExternalRecord[] {
  const text = q.trim();
  const [holds, param] = containsSql("display", text);
  return ctx.db.all<ExternalRecord>("external_record",
    `SELECT * FROM external_record WHERE connection_id = ? AND entity = ? AND deleted = 0
       ${text ? `AND ${holds}` : ""} ORDER BY display LIMIT ?`,
    ...(text ? [connectionId, entity, param, limit] : [connectionId, entity, limit]));
}
