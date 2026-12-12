/** A thin layer over the Durable Object's synchronous SQLite API (`ctx.storage.sql`).
 *
 *  Every call is synchronous: a TenantDO runs one request at a time between awaits, so business logic that only touches
 *  the database needs no locks (the original's advisory locks and `FOR UPDATE` have no counterpart here). Writes made in
 *  one synchronous stretch commit together; `tx()` makes a stretch atomic even if it throws.
 *
 *  Values: JSON columns are parsed and serialized by table (schema.JSON_COLUMNS), booleans by table (BOOL_COLUMNS).
 *  Durable Object SQLite allows at most 100 bound parameters per statement, so lists of ids go in as one JSON array:
 *  `WHERE id IN (SELECT value FROM json_each(?))` with `ids(list)`. */
import { BOOL_COLUMNS, JSON_COLUMNS, MIGRATIONS } from "./schema";

export type SqlValue = string | number | null | ArrayBuffer;
type Param = SqlValue | boolean | undefined | Date | object;

export function bind(v: Param): SqlValue {
  if (v === undefined || v === null) return null;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (v instanceof Date) return v.toISOString();
  if (v instanceof ArrayBuffer) return v;
  if (ArrayBuffer.isView(v)) return (v as Uint8Array).slice().buffer as ArrayBuffer;
  if (typeof v === "object") return JSON.stringify(v);
  return v as SqlValue;
}

/** A JSON array parameter for `json_each(?)`. */
export function ids(list: Iterable<string | number>): string {
  return JSON.stringify([...list]);
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function uuid(): string {
  return crypto.randomUUID();
}

const jsonSets = new Map(Object.entries(JSON_COLUMNS).map(([t, cols]) => [t, new Set(cols)]));
const boolSets = new Map(Object.entries(BOOL_COLUMNS).map(([t, cols]) => [t, new Set(cols)]));

/** Parse a raw row of `table` (JSON text → values, 0/1 → booleans). */
export function decode<T>(table: string, raw: Record<string, SqlValue> | undefined | null): T {
  if (!raw) return raw as T;
  const js = jsonSets.get(table);
  const bs = boolSets.get(table);
  if (!js && !bs) return raw as T;
  const out: Record<string, unknown> = { ...raw };
  if (js) for (const c of js) if (c in out && typeof out[c] === "string") out[c] = JSON.parse(out[c] as string);
  if (bs) for (const c of bs) if (c in out && out[c] !== null) out[c] = out[c] === 1 || out[c] === true;
  return out as T;
}

/** A value for `table.column`: JSON columns hold JSON text (a string value too), the rest go through `bind`. */
export function encodeColumn(table: string, column: string, v: unknown): Param {
  if (v === null || v === undefined) return null;
  if (jsonSets.get(table)?.has(column)) return JSON.stringify(v);
  return v as Param;
}

function quote(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

export class Db {
  constructor(readonly sql: SqlStorage, readonly storage?: DurableObjectStorage) {}

  /** Rows written since this object started, by every statement that goes through this class (`run`, `raw`, `one`,
   *  `value` and the helpers on them, and Better Auth through `exec`). A request that moved it may have changed when
   *  background work is due (TenantDO.afterRequest), and kept answers (formula tiles) are valid only while it stays. */
  writes = 0;

  /** Run a statement, read all its rows, and count the rows it wrote. */
  exec(query: string, ...params: Param[]): { rows: Record<string, SqlValue>[]; rowsWritten: number } {
    const cur = this.sql.exec(query, ...params.map(bind));
    const rows = cur.toArray() as Record<string, SqlValue>[];
    this.writes += cur.rowsWritten;
    return { rows, rowsWritten: cur.rowsWritten };
  }

  /** Raw rows. */
  raw<T = Record<string, SqlValue>>(query: string, ...params: Param[]): T[] {
    return this.exec(query, ...params).rows as T[];
  }

  /** Rows of `table`, decoded. */
  all<T>(table: string, query: string, ...params: Param[]): T[] {
    return this.raw<Record<string, SqlValue>>(query, ...params).map((r) => decode<T>(table, r));
  }

  /** The first row of `table`, decoded, or undefined. */
  one<T>(table: string, query: string, ...params: Param[]): T | undefined {
    const cur = this.sql.exec(query, ...params.map(bind));
    let first: Record<string, SqlValue> | undefined;
    for (const r of cur) {
      first = r as Record<string, SqlValue>;
      break;
    }
    // A write with RETURNING does all its writes before the first row comes.
    this.writes += cur.rowsWritten;
    return first === undefined ? undefined : decode<T>(table, first);
  }

  /** One scalar value (first column of the first row). */
  value<T = SqlValue>(query: string, ...params: Param[]): T | undefined {
    const cur = this.sql.exec(query, ...params.map(bind));
    let first: T | undefined;
    for (const r of cur.raw()) {
      first = r[0] as T;
      break;
    }
    this.writes += cur.rowsWritten;
    return first;
  }

  /** Run a statement; returns the number of rows written. */
  run(query: string, ...params: Param[]): number {
    return this.exec(query, ...params).rowsWritten;
  }

  /** Insert one row; JSON and boolean columns are encoded by `bind`. Returns the values inserted. */
  insert<T extends object>(table: string, values: T): T {
    const keys = Object.keys(values).filter((k) => (values as Record<string, unknown>)[k] !== undefined);
    const q = `INSERT INTO ${quote(table)} (${keys.map(quote).join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`;
    this.run(q, ...keys.map((k) => encodeColumn(table, k, (values as Record<string, unknown>)[k])));
    return values;
  }

  /** Insert one row and return its INTEGER PRIMARY KEY. */
  insertId(table: string, values: object): number {
    this.insert(table, values);
    return Number(this.value("SELECT last_insert_rowid()"));
  }

  /** Update columns of the row(s) matching `where`. */
  update(table: string, patch: object, where: string, ...params: Param[]): number {
    const keys = Object.keys(patch).filter((k) => (patch as Record<string, unknown>)[k] !== undefined);
    if (!keys.length) return 0;
    const q = `UPDATE ${quote(table)} SET ${keys.map((k) => `${quote(k)} = ?`).join(", ")} WHERE ${where}`;
    return this.run(q, ...keys.map((k) => encodeColumn(table, k, (patch as Record<string, unknown>)[k])), ...params);
  }

  /** Lookup by primary key `id`. */
  get<T>(table: string, id: string | number | null | undefined): T | undefined {
    if (id === null || id === undefined) return undefined;
    return this.one<T>(table, `SELECT * FROM ${quote(table)} WHERE id = ?`, id);
  }

  /** Rows of `table` whose `column` is in `values` (any number of them). */
  whereIn<T>(table: string, column: string, values: Iterable<string | number>, extra = "", ...params: Param[]): T[] {
    const list = [...values];
    if (!list.length) return [];
    return this.all<T>(table, `SELECT * FROM ${quote(table)} WHERE ${quote(column)} IN (SELECT value FROM json_each(?))${extra ? ` ${extra}` : ""}`,
      ids(list), ...params);
  }

  /** Run `fn` atomically: every write commits, or none does if it throws. Nested calls join the outer one. */
  tx<T>(fn: () => T): T {
    if (!this.storage || this.depth > 0) {
      this.depth++;
      try {
        return fn();
      } finally {
        this.depth--;
      }
    }
    this.depth++;
    try {
      return this.storage.transactionSync(fn);
    } finally {
      this.depth--;
    }
  }
  private depth = 0;

  /** The TenantDO's own settings (`_meta`): its id, slug, secrets, plan. */
  meta<T = unknown>(key: string): T | undefined {
    const v = this.value<string>("SELECT value FROM _meta WHERE key = ?", key);
    return v === undefined || v === null ? undefined : (JSON.parse(v) as T);
  }
  setMeta(key: string, value: unknown): void {
    this.run("INSERT INTO _meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, JSON.stringify(value));
  }

  /** The next value of a named counter (row numbers). */
  next(name: string): number {
    this.run("INSERT INTO seq (name, value) VALUES (?, 1) ON CONFLICT(name) DO UPDATE SET value = value + 1", name);
    return Number(this.value("SELECT value FROM seq WHERE name = ?", name));
  }

  /** The schema version found by the last `migrate` when it is newer than this code's last migration; null otherwise.
   *  That happens after a rollback of the Worker, or on a self-hosted server that runs an older commit. Migrations
   *  only add, so this code can usually still read. A write can be wrong (a new column that the newer code keeps in
   *  step stays behind), so the caller must refuse writes while this is set. */
  schemaAhead: number | null = null;
  private aheadLogged = false;

  /** Apply pending migrations in order, each in its own transaction. Returns the schema version. With `upTo`, stop at
   *  that version (0: only this object's bookkeeping tables): a moved-in customer gets the schema its data was written
   *  under, and the later migrations run over the loaded rows (src/move/move.ts).
   *
   *  A stored version that this code does not know sets `schemaAhead` and logs one error for this object. It does not
   *  throw, unless `strict` is set. */
  migrate(upTo = Infinity, opts: { strict?: boolean } = {}): number {
    this.sql.exec("CREATE TABLE IF NOT EXISTS _schema (version INTEGER NOT NULL, name TEXT NOT NULL, applied_at TEXT NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS _meta (key TEXT PRIMARY KEY, value TEXT)");
    let current = Number(this.value("SELECT COALESCE(MAX(version), 0) FROM _schema") ?? 0);
    const known = MIGRATIONS.reduce((max, m) => Math.max(max, m.version), 0);
    this.schemaAhead = current > known ? current : null;
    if (this.schemaAhead !== null) {
      const message = `The database has schema version ${current}, and this code knows only version ${known}. Run the newer code again.`;
      if (!this.aheadLogged) console.error(message);
      this.aheadLogged = true;
      if (opts.strict) throw new Error(message);
      return current;
    }
    for (const m of MIGRATIONS) {
      if (m.version <= current) continue;
      if (m.version > upTo) break;
      const run = () => {
        this.sql.exec(m.sql);
        this.run("INSERT INTO _schema (version, name, applied_at) VALUES (?, ?, ?)", m.version, m.name, nowIso());
      };
      if (this.storage) this.storage.transactionSync(run);
      else run();
      current = m.version;
    }
    return current;
  }
}
