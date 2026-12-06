/** Every table of an installation as rows, and back: what a channel move (src/saas/move/) carries between two objects,
 *  and what a self-hosted server's snapshot holds for a restore of the whole server (`db/` in the archive).
 *
 *  `dumpTables` and `loadTables` are synchronous. A load replaces everything in one transaction: it commits whole, or the
 *  database stays as it was. Both hold all rows in memory, which fits a self-hosted server's database. */
import type { Db, SqlValue } from "../db/sql";
import { KEPT_QUIET } from "../services/computed";

/** Tables that are not this app's: SQLite's own and the runtime's (`_cf_…` in production, `__miniflare_…` under
 *  `wrangler dev`). They stay with their object: never dumped, loaded or dropped. */
export function runtimeTable(name: string): boolean {
  return name.startsWith("sqlite_") || name.startsWith("_cf_") || name.startsWith("__");
}

/** Every table that holds the customer's data, in the order created (parents first). */
export function dataTables(db: Db): string[] {
  return db.raw<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY rowid")
    .map((r) => r.name).filter((t) => t !== "_meta" && t !== "_schema" && !runtimeTable(t));
}

export interface Column { name: string; notnull: number; pk: number; type: string }

export function tableColumns(db: Db, table: string): Column[] {
  return db.raw<Column & Record<string, SqlValue>>(`PRAGMA table_info("${table}")`) as unknown as Column[];
}

/** Foreign key columns of `table` that point at itself or at a table loaded after it. */
export function deferredColumns(db: Db, table: string, order: string[]): string[] {
  const at = order.indexOf(table);
  const cols = new Map(tableColumns(db, table).map((c) => [c.name, c]));
  const out: string[] = [];
  for (const fk of db.raw<{ table: string; from: string }>(`PRAGMA foreign_key_list("${table}")`)) {
    const target = order.indexOf(fk.table);
    if (target >= 0 && target < at) continue;
    if (cols.get(fk.from)?.notnull) throw new Error(`${table}.${fk.from} refers to ${fk.table}, which loads later, and can't be empty meanwhile`);
    if (!out.includes(fk.from)) out.push(fk.from);
  }
  return out;
}

/** The rowid is the table's own INTEGER PRIMARY KEY column: an insert names that column, never `rowid` as well. */
export function rowidAlias(cols: Column[]): boolean {
  const pk = cols.filter((c) => c.pk);
  return pk.length === 1 && pk[0].type.toUpperCase() === "INTEGER";
}

export function encode(v: SqlValue): unknown {
  if (v instanceof ArrayBuffer) return { $blob: btoa(String.fromCharCode(...new Uint8Array(v))) };
  return v;
}

export function decode(v: unknown): SqlValue {
  if (v && typeof v === "object" && typeof (v as { $blob?: unknown }).$blob === "string") {
    return Uint8Array.from(atob((v as { $blob: string }).$blob), (c) => c.charCodeAt(0)).buffer as ArrayBuffer;
  }
  return (v ?? null) as SqlValue;
}

export const ROWID = "__rowid";
const CHUNK_ROWS = 2000;
const CHUNK_BYTES = 4 * 2 ** 20;

export interface TableDump {
  schema_version: number;
  /** In the order created (parents first). `chunks`: how many `db/<name>/<n>.ndjson` entries hold its rows. */
  tables: { name: string; rows: number; chunks: number }[];
  sequences: { name: string; seq: number }[];
  /** `_meta` as stored (JSON text by key). */
  meta: Record<string, string | null>;
}

export const DUMP_INFO = "db/dump.json";
export const chunkPath = (table: string, n: number) => `db/${table}/${n}.ndjson`;

/** Every data table as lines of JSON, a chunk at a time, and the list of them. */
export function dumpTables(db: Db): { info: TableDump; chunks: [string, Uint8Array][] } {
  const utf8 = new TextEncoder();
  const chunks: [string, Uint8Array][] = [];
  const tables: TableDump["tables"] = [];
  for (const name of dataTables(db)) {
    const alias = rowidAlias(tableColumns(db, name));
    let lines: string[] = [];
    let size = 0;
    let rows = 0;
    let n = 0;
    const flush = () => {
      if (!lines.length) return;
      chunks.push([chunkPath(name, n++), utf8.encode(lines.join("\n"))]);
      lines = [];
      size = 0;
    };
    for (const r of db.raw<Record<string, SqlValue>>(`SELECT ${alias ? "" : `rowid AS ${ROWID}, `}* FROM "${name}" ORDER BY rowid`)) {
      const line = JSON.stringify(Object.fromEntries(Object.entries(r).map(([k, v]) => [k, encode(v)])));
      lines.push(line);
      size += line.length;
      rows++;
      if (lines.length >= CHUNK_ROWS || size >= CHUNK_BYTES) flush();
    }
    flush();
    tables.push({ name, rows, chunks: n });
  }
  const meta: Record<string, string | null> = {};
  for (const r of db.raw<{ key: string; value: string | null }>("SELECT key, value FROM _meta")) meta[r.key] = r.value;
  const sequences = db.value("SELECT 1 FROM sqlite_master WHERE name = 'sqlite_sequence'") ? db.raw<{ name: string; seq: number }>("SELECT name, seq FROM sqlite_sequence") : [];
  return { info: { schema_version: Number(db.value("SELECT COALESCE(MAX(version), 0) FROM _schema") ?? 0), tables, sequences, meta }, chunks };
}

/** Replace everything the database holds with a dump, in one transaction, then apply the migrations the dump predates.
 *  `rows`: the parsed lines of each table, by name. `keepMeta`: the `_meta` keys that stay as they are here (this
 *  server's own: its backup destinations); every other key comes from the dump. Returns how many rows were loaded. */
export function loadTables(db: Db, info: TableDump, rows: Map<string, Record<string, unknown>[]>, keepMeta: (key: string) => boolean): number {
  let loaded = 0;
  db.tx(() => {
    db.run("PRAGMA defer_foreign_keys = ON");
    const kept = db.raw<{ key: string; value: string | null }>("SELECT key, value FROM _meta").filter((r) => keepMeta(r.key));
    const old = db.raw<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY rowid").map((r) => r.name).filter((t) => t !== "_meta" && !runtimeTable(t));
    // Triggers first: one left on a table still there can name a table already dropped, which SQLite then refuses.
    for (const t of db.raw<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'trigger'")) db.run(`DROP TRIGGER IF EXISTS "${t.name}"`);
    for (const t of old.reverse()) db.run(`DROP TABLE "${t}"`);
    db.run("DELETE FROM _meta");
    db.migrate(info.schema_version);
    // The rows hold their kept values already (services/computed.ts): triggers note nothing while they load.
    db.setMeta(KEPT_QUIET, true);
    const order = info.tables.map((t) => t.name);
    const deferred = new Map<string, string[]>();
    for (const t of info.tables) {
      const cols = tableColumns(db, t.name);
      const list = rows.get(t.name) ?? [];
      if (!cols.length) {
        if (list.length) throw new Error(`Table ${t.name} doesn't exist at schema version ${info.schema_version}`);
        continue;
      }
      const later = deferredColumns(db, t.name, order);
      deferred.set(t.name, later);
      const have = new Set(cols.map((c) => c.name));
      const alias = rowidAlias(cols);
      for (const r of list) {
        const keys = Object.keys(r).filter((k) => have.has(k));
        const names = [...(alias ? [] : ["rowid"]), ...keys.map((k) => `"${k}"`)];
        const values = [...(alias ? [] : [decode(r[ROWID])]), ...keys.map((k) => (later.includes(k) ? null : decode(r[k])))];
        db.run(`INSERT INTO "${t.name}" (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`, ...values);
        loaded++;
      }
    }
    // The references to the same table or to a later one, now that their rows are there.
    for (const t of info.tables) {
      const later = deferred.get(t.name) ?? [];
      if (!later.length) continue;
      const alias = rowidAlias(tableColumns(db, t.name));
      const pk = alias ? tableColumns(db, t.name).find((c) => c.pk)!.name : null;
      for (const r of rows.get(t.name) ?? []) {
        const set = later.filter((k) => r[k] !== null && r[k] !== undefined);
        if (set.length) db.run(`UPDATE "${t.name}" SET ${set.map((k) => `"${k}" = ?`).join(", ")} WHERE rowid = ?`, ...set.map((k) => decode(r[k])), decode(pk ? r[pk] : r[ROWID]));
      }
    }
    for (const q of info.sequences) {
      if (!db.run("UPDATE sqlite_sequence SET seq = ? WHERE name = ?", q.seq, q.name)) db.run("INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)", q.name, q.seq);
    }
    const put = "INSERT INTO _meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value";
    for (const [key, value] of Object.entries(info.meta)) if (!keepMeta(key)) db.run(put, key, value);
    for (const r of kept) db.run(put, r.key, r.value);
    db.run("DELETE FROM _meta WHERE key = ?", KEPT_QUIET);
    // The later migrations of this version, over the loaded rows.
    db.migrate();
  });
  return loaded;
}
