/** Integration columns (fields/integration.py): a record of a connected service per item (`record`), and fields of that
 *  record (`record_field`). Cells read the record cache (`external_record`, loaded into the DataGraph), never the service;
 *  the sync keeps it current and tells the boards showing what changed (integrations/sync.ts). */
import * as connections from "../integrations/connections";
import type { EntitySpec, Provider } from "../integrations/base";
import { PROVIDERS } from "../integrations/registry";
import { formatNumber, formatNumeric, isBlank, numericSortKey, toDate, toText } from "../formula/values";
import type { Field, IntegrationConnection, Row } from "../models";
import { ServiceError } from "../services/errors";
import type { DataGraph } from "../services/graph";
import { type Change, type ConfigContext, FieldConfigError, FieldType, type FieldTypeClass, FieldValueError, type Prefetch, SUMMARY_NUMERIC,
  type WriteContext, change, fieldType, register, setData } from "./base";

/** Remote field kinds (`integrations/base` FIELD_TYPES) counted as numbers. */
export const NUMERIC_KINDS = ["number", "money", "bytes"];

function specOf(cfg: Record<string, any> | null | undefined): [Provider | null, EntitySpec | null] {
  const provider = PROVIDERS.get(String((cfg ?? {}).provider ?? "")) ?? null;
  return [provider, provider ? provider.entities[String((cfg ?? {}).entity ?? "")] ?? null : null];
}

/** A record column whose records are files a service keeps (Dropbox, Google Drive: `EntitySpec.files`). */
export function holdsRemoteFiles(ftype: FieldTypeClass, config: Record<string, any> | null | undefined): boolean {
  if (!ftype.linksRecords) return false;
  const spec = specOf(config)[1];
  return Boolean(spec && spec.files);
}

const LINKS = ["connection_id", "provider", "entity", "account_id"] as const;

export class RecordField extends FieldType {
  static override key = "record";

  /** Values come from the integration's records, which syncs change without a row write. */
  override volatile(): boolean {
    return true;
  }

  static override label = "Integration record";
  static override category = "integrations";
  static override description = "Link each item to a record in a connected service (a QuickBooks customer, invoice…)";
  static override typeLocked = true;
  static override importable = false;
  static override linksRecords = true;
  static override operators = ["contains", "not_contains", "eq", "neq", "empty", "not_empty"];
  /** `account_id`: the account the connection signed in to, so a new connection to it can take the column over
   *  (integrations/connections.ts `adopt`). */
  static override defaultConfig: Record<string, unknown> = { connection_id: null, provider: null, entity: null, account_id: null };

  static override prepareConfig(config: Record<string, unknown> | null | undefined, c: ConfigContext) {
    const cfg: Record<string, any> = { ...this.defaultConfig, ...(config ?? {}) };
    if (c.existing && c.existing.type === this.key) { // what it links to never changes
      const old: Record<string, any> = { ...this.defaultConfig, ...(c.existing.config ?? {}) };
      if (old.account_id === null && old.connection_id) {
        const conn = connections.getConnection(c.ctx, old.connection_id);
        if (conn) old.account_id = conn.account_id;
      }
      return { ...cfg, ...Object.fromEntries(LINKS.map((k) => [k, old[k] ?? null])) };
    }
    let conn: IntegrationConnection;
    try {
      conn = connections.forWorkspace(c.ctx, c.board.workspace_id, cfg.connection_id);
      if (c.actor) connections.checkUsable(c.ctx, conn, c.actor);
    } catch (e) {
      if (!(e instanceof ServiceError)) throw e;
      throw new FieldConfigError(e.status !== 404 ? e.message : "Choose a connected service");
    }
    cfg.provider = conn.provider;
    const [provider, spec] = specOf(cfg);
    if (!spec) throw new FieldConfigError(`Choose what kind of ${provider ? provider.label + " " : ""}record the column links`);
    return { connection_id: conn.id, provider: conn.provider, entity: spec.key, account_id: conn.account_id };
  }

  get connId(): string | null {
    return this.config.connection_id ? String(this.config.connection_id) : null;
  }

  /** A connection that nothing used syncs once a day only: a new column or a changed one brings the next sync of its
   *  connection to now. A copied board wakes its connections itself (`wakeBoards`). */
  override onCreated(c: ConfigContext): void {
    if (this.connId) connections.wakeNamed(c.ctx, c.board.workspace_id, this.connId);
  }

  override onUpdated(_old: Record<string, unknown>, c: ConfigContext): void {
    this.onCreated(c);
  }

  get entity(): string {
    return String(this.config.entity ?? "");
  }

  override prefetch(graph: DataGraph, rowIds: Set<string>): Prefetch {
    const list: unknown[] = [];
    for (const r of rowIds) {
      const v = (graph.rows.get(r)?.data ?? {})[this.fid];
      if (v) list.push(v);
    }
    graph.loadRecords(this.connId, this.entity, list);
    return new Map();
  }

  private valueOf(externalId: unknown, graph: DataGraph): Record<string, unknown> | null {
    if (isBlank(externalId)) return null;
    const rec = graph.record(this.connId, this.entity, externalId);
    const conn = this.connId ? graph.connections.get(this.connId) ?? null : null;
    const [provider] = specOf(this.config);
    const url = provider && conn ? provider.webUrl(conn, this.entity, String(externalId), rec ? rec.fields : null) : null;
    const missing = !rec || Boolean(rec.deleted) || !conn;
    const out: Record<string, unknown> = { id: String(externalId), name: rec ? rec.display : `#${externalId}`, status: rec ? rec.status : null, url, missing };
    const spec = provider ? provider.entities[this.entity] : null;
    if (provider && spec && spec.files && !missing && rec) {
      // What Files views show of it, read from the cache like the rest: a board never asks the service.
      out.file = { id: String(externalId), ...provider.fileRef(this.entity, rec.fields ?? {}, rec.version) };
    }
    return out;
  }

  override compute(row: Row, graph: DataGraph): unknown {
    return this.valueOf((row.data ?? {})[this.fid], graph);
  }

  /** An id (or `{id}`) of a record the cache holds (pickers and automation steps store what they show or write), or its
   *  exact name. */
  override coerce(raw: unknown, w: WriteContext): unknown {
    if (raw && typeof raw === "object" && !Array.isArray(raw)) raw = (raw as Record<string, unknown>).id;
    if (Array.isArray(raw)) raw = raw.length ? raw[0] : null;
    const text = toText(raw).trim();
    if (!text) return null;
    if (!this.connId) throw new FieldValueError("This column's connection was removed");
    const base = "SELECT external_id FROM external_record WHERE connection_id = ? AND entity = ? AND deleted = 0";
    let found = w.ctx.db.value<string>(`${base} AND external_id = ?`, this.connId, this.entity, text) ?? null;
    const spec = specOf(this.config)[1];
    const what = (spec ? spec.label : "record").toLowerCase();
    if (found === null) {
      const named = w.ctx.db.raw<{ external_id: string }>(`${base} AND lower(display) = ? LIMIT 2`, this.connId, this.entity, text.toLowerCase());
      if (named.length > 1) throw new FieldValueError(`More than one ${what} is named “${text.slice(0, 80)}”: pick one from the list (or give its id)`);
      found = named.length ? named[0].external_id : null;
    }
    if (found === null) throw new FieldValueError(`No ${what} “${text.slice(0, 80)}” is known: pick one from the list`);
    return found;
  }

  override write(row: Row, raw: unknown, w: WriteContext): Change | null {
    const old = (row.data ?? {})[this.fid] ?? null;
    const nw = isBlank(raw) ? null : this.coerce(raw, w);
    if (nw === old) return null;
    setData(row, this.fid, nw);
    w.graph.loadRecords(this.connId, this.entity, [old, nw].filter(Boolean));
    w.graph.invalidate();
    return change(this.field, old, nw, this.text(this.valueOf(old, w.graph), w.graph), this.text(this.valueOf(nw, w.graph), w.graph));
  }

  override formulaValue(value: unknown, _graph: DataGraph): unknown {
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>).name ?? null : value;
  }

  /** A field of the linked records (by key or label), or their `name`, `id` or `url`. */
  override subItems(graph: DataGraph, items: unknown[], name: string): [unknown, string][] | null {
    const [provider, spec] = specOf(this.config);
    if (!spec) return null;
    const want = name.trim().toLowerCase();
    const remote = spec.fields.find((f) => f.readable && (want === f.key.toLowerCase() || want === f.label.toLowerCase())) ?? null;
    if (!remote && !["name", "id", "url"].includes(want)) return null;
    const list = items.filter(Boolean).map((x) => String(x && typeof x === "object" ? (x as Record<string, unknown>).id : x));
    graph.loadRecords(this.connId, this.entity, list);
    const conn = this.connId ? graph.connections.get(this.connId) ?? null : null;
    const out: [unknown, string][] = [];
    for (const i of list) {
      const rec = graph.record(this.connId, this.entity, i);
      if (want === "id") out.push([i, i]);
      else if (want === "url") {
        const url = provider && conn ? provider.webUrl(conn, this.entity, i, rec ? rec.fields : null) : null;
        out.push([url, url ?? ""]);
      } else if (!remote) {
        const n = rec ? rec.display : "";
        out.push([n, n]);
      } else {
        const v = !rec ? null : remote.key === "status" ? rec.status : (rec.fields ?? {})[remote.key] ?? null;
        out.push([remoteFormula(v, remote.kind), remoteText(v, remote.kind)]);
      }
    }
    return out;
  }

  override isEmpty(value: unknown): boolean {
    return !value;
  }

  override copyInput(value: unknown): unknown {
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>).id : value;
  }

  override carryTo(other: FieldType): "copy" | "convert" | null {
    return other.key === this.key && String(other.config.connection_id) === String(this.connId) && other.config.entity === this.entity ? "copy" : null;
  }

  override matchKeys(raw: unknown): [string[], boolean] {
    return [[String(raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>).id : raw)], false];
  }
}
register(RecordField);

export class RecordLookupField extends FieldType {
  static override key = "record_field";

  /** Values come from the integration's records, which syncs change without a row write. */
  override volatile(): boolean {
    return true;
  }

  static override label = "Integration field";
  static override category = "integrations";
  static override description = "Show a field of the linked record: an invoice's balance, a customer's email…";
  static override computed = true;
  static override looksUpRecords = true;
  static override numericSummaryOps = SUMMARY_NUMERIC;
  static override operators = ["contains", "not_contains", "eq", "neq", "gt", "gte", "lt", "lte", "empty", "not_empty"];
  static override defaultConfig: Record<string, unknown> = { record_field_id: null, field: null, value_type: "text" };

  static override prepareConfig(config: Record<string, unknown> | null | undefined, c: ConfigContext) {
    const cfg: Record<string, any> = { ...this.defaultConfig, ...(config ?? {}) };
    const source = c.boardFields.find((f) => f.id === String(cfg.record_field_id));
    if (!source || !fieldType(source).cls.linksRecords) throw new FieldConfigError("Choose an integration record column on this board");
    const spec = specOf(source.config)[1];
    const remote = spec ? spec.readField(cfg.field) : null;
    if (!remote) throw new FieldConfigError("Choose a field of the linked record");
    return { record_field_id: source.id, field: remote.key, value_type: remote.kind };
  }

  override dependencies(): Set<string> {
    return new Set([String(this.config.record_field_id)]);
  }

  /** A status lookup carries the statuses (in the service's order, with their colors), for cells and charts. */
  override presentConfig(boardFields: Field[]): Record<string, unknown> {
    if (this.valueType !== "status") return this.config;
    const source = boardFields.find((f) => f.id === String(this.config.record_field_id));
    const spec = source ? specOf(source.config)[1] : null;
    if (!spec) return this.config;
    return { ...this.config, statuses: Object.entries(spec.statuses).map(([label, color]) => ({ label, color })) };
  }

  static override dated(config: Record<string, any>): boolean {
    return config.value_type === "date";
  }

  static override canGroup(config: Record<string, any>): boolean {
    return config.value_type === "status";
  }

  get valueType(): string {
    return String(this.config.value_type || "text");
  }

  override compute(row: Row, graph: DataGraph): unknown {
    const source = graph.field(String(this.config.record_field_id ?? ""));
    if (!source) return null;
    const sid = (row.data ?? {})[source.id];
    const rec = sid ? graph.record((source.config ?? {}).connection_id, String((source.config ?? {}).entity), sid) : null;
    if (!rec) return null;
    const key = String(this.config.field);
    const value = key === "status" ? rec.status : (rec.fields ?? {})[key];
    return isBlank(value) ? null : value;
  }

  override formulaValue(value: unknown, _graph: DataGraph): unknown {
    return remoteFormula(value, this.valueType);
  }

  override text(value: unknown, _graph: DataGraph): string {
    return remoteText(value, this.valueType);
  }

  override sortKey(value: unknown, graph: DataGraph): unknown {
    if (NUMERIC_KINDS.includes(this.valueType)) return numericSortKey(this.formulaValue(value, graph), () => "");
    return this.text(value, graph).toLowerCase();
  }

  /** Its kind says whether values are numbers: text and date lookups offer no sums (nor do charts measure them). */
  override summary(): Record<string, unknown> {
    const out = super.summary();
    return NUMERIC_KINDS.includes(this.valueType) ? out : { ...out, numeric: null };
  }

  override summaryDefault(numeric: boolean): string {
    return numeric && this.valueType === "money" ? "sum" : "none";
  }
}
register(RecordLookupField);

/** A remote field's value as formulas see it, by its kind (`RemoteField.kind`). */
export function remoteFormula(value: unknown, kind: string): unknown {
  if (value === null || value === undefined) return null;
  if (NUMERIC_KINDS.includes(kind)) return typeof value === "number" ? value : null;
  if (kind === "date") {
    try {
      return toDate(value);
    } catch {
      return null;
    }
  }
  if (kind === "bool") return Boolean(value);
  return toText(value);
}

export function remoteText(value: unknown, kind: string): string {
  const v = remoteFormula(value, kind);
  if (v === null || v === undefined) return "";
  if (kind === "money") return formatNumeric(v, 2);
  if (kind === "bytes") return formatBytes(v as number);
  if (kind === "number") return formatNumber(v as number);
  if (kind === "bool") return v ? "Yes" : "No";
  return toText(v);
}

/** A size as people read it (the frontend's `formatBytes`): 512 B, 2.4 KB, 3.1 MB, 1.2 GB. */
export function formatBytes(n: number): string {
  for (const [unit, scale] of [["GB", 1024 ** 3], ["MB", 1024 ** 2], ["KB", 1024]] as [string, number][]) {
    if (Math.abs(n) >= scale) return `${(n / scale).toFixed(1)} ${unit}`;
  }
  return `${Math.trunc(n)} B`;
}
