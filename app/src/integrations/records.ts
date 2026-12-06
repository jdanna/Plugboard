/** The record cache (`external_record`; integrations/records.py): what record columns and their lookups read, so rendering
 *  a board never calls a provider. Pickers and automation steps store what they fetch or write; the sync stores what
 *  changed. Synchronous: a TenantDO is its database's only writer, so the original's row locks have no counterpart. */
import type { Ctx } from "../ctx";
import { ids, nowIso } from "../db/sql";
import type { ExternalRecord } from "../models";
import { likePattern } from "../services/validation";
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

/** Insert or update these records; returns [the snapshot before, the stored row] for each, in order. */
export function store(ctx: Ctx, connectionId: string, entity: string, items: RecordData[]): [Required<Snapshot> | null, ExternalRecord][] {
  if (!items.length) return [];
  const byId = new Map(items.map((i) => [i.id, i])); // the last one of an id wins
  const before = new Map([...getMany(ctx, connectionId, entity, byId.keys())].map(([k, r]) => [k, snapshot(r)]));
  const now = nowIso();
  for (const i of byId.values()) {
    ctx.db.run(
      `INSERT INTO external_record (connection_id, entity, external_id, display, status, fields, version, deleted, fetched_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(connection_id, entity, external_id) DO UPDATE SET display = excluded.display, status = excluded.status,
         fields = excluded.fields, version = excluded.version, deleted = excluded.deleted, fetched_at = excluded.fetched_at`,
      connectionId, entity, i.id, (i.display || "").slice(0, 1000), i.status ?? null, JSON.stringify(i.fields ?? {}),
      i.version === null || i.version === undefined ? null : String(i.version), i.deleted ? 1 : 0, now);
  }
  const stored = getMany(ctx, connectionId, entity, byId.keys());
  const out: [Required<Snapshot> | null, ExternalRecord][] = [];
  for (const k of byId.keys()) {
    const rec = stored.get(k);
    if (rec) out.push([before.get(k) ?? null, rec]);
  }
  return out;
}

/** The picker's fallback when the provider can't be asked: cached records whose name contains `q`. */
export function searchCached(ctx: Ctx, connectionId: string, entity: string, q: string, limit: number): ExternalRecord[] {
  const text = q.trim();
  return ctx.db.all<ExternalRecord>("external_record",
    `SELECT * FROM external_record WHERE connection_id = ? AND entity = ? AND deleted = 0
       ${text ? "AND display LIKE ? ESCAPE '\\'" : ""} ORDER BY display LIMIT ?`,
    ...(text ? [connectionId, entity, likePattern(text), limit] : [connectionId, entity, limit]));
}
