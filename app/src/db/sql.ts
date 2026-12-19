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

/** `_meta` key that the first write to a data table sets: the data may differ from the newest export since the key was
 *  last cleared (src/saas/backups/nightly.ts). It lives in the database, so a write of any path counts: a request, an
 *  alarm, an RPC method, Better Auth. */
export const CHANGED_KEY = "data_changed";

/** Tables whose writes never change what an export holds: bookkeeping, sign-in, logs, caches and the settings that an
 *  export leaves out. A table that is not named here counts as data. A write that names no table we can read counts too. */
const QUIET_TABLES = new Set([
  "_meta", "_schema", "seq", "job", "session", "verification", "password_reset", "api_key", "account", "twofactor", "passkey",
  "row_dirty", "board_dirty", "board_cache", "board_change", "audit_event", "automation_run", "webhook_delivery", "notification", "update_notice",
  "external_record", "integration_connection", "integration_identity", "integration_usage", "user_setting", "nav_position", "user_dashboard",
  "instance_setting", "invite", "field_width", "webhook_subscription",
]);
/** The table a write statement names first (INSERT INTO, REPLACE INTO, UPDATE, DELETE FROM). */
const WRITE_TABLE = /^\s*(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|REPLACE\s+INTO|UPDATE(?:\s+OR\s+\w+)?|DELETE\s+FROM)\s+["`]?(\w+)/i;

/** Columns whose updates never change what an export holds: the bookkeeping of the file sweep (services/retention.ts)
 *  and of preview pictures. An UPDATE of such a table that sets only these columns is quiet. The export's `files.json`
 *  leaves them out. */
const QUIET_COLUMNS: Record<string, Set<string>> = {
  stored_file: new Set(["needs_check", "unreferenced_since", "preview", "updated_at"]),
};
const UPDATE_SET = /^\s*UPDATE(?:\s+OR\s+\w+)?\s+["`]?(\w+)["`]?\s+SET\s+/i;

/** The columns that an UPDATE sets, or null when the SET part cannot be read. */
function setColumns(query: string, from: number): string[] | null {
  const cols: string[] = [];
  let depth = 0;
  let start = from;
  let quote: string | null = null;
  const take = (end: number) => {
    const name = /^\s*["`]?(\w+)["`]?\s*=/.exec(query.slice(start, end))?.[1];
    if (!name) return false;
    cols.push(name.toLowerCase());
    return true;
  };
  for (let i = from; i < query.length; i++) {
    const ch = query[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') quote = ch;
    else if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (depth === 0 && ch === ",") {
      if (!take(i)) return null;
      start = i + 1;
    } else if (depth === 0 && /\s/.test(ch) && /^\s(?:WHERE|FROM|RETURNING)\b/i.test(query.slice(i, i + 11))) {
      return take(i) ? cols : null;
    }
  }
  return take(query.length) ? cols : null;
}

/** Whether a statement that wrote rows can change what an export holds. */
export function writesData(query: string): boolean {
  const table = WRITE_TABLE.exec(query)?.[1]?.toLowerCase();
  if (!table) return true;
  if (QUIET_TABLES.has(table)) return false;
  const quiet = QUIET_COLUMNS[table];
  const set = quiet ? UPDATE_SET.exec(query) : null;
  if (!quiet || !set) return true;
  const cols = setColumns(query, set[0].length);
  return !cols || !cols.length || cols.some((c) => !quiet.has(c));
}

export class Db {
  constructor(readonly sql: SqlStorage, readonly storage?: DurableObjectStorage) {}

  /** Rows written since this object started, by every statement that goes through this class (`run`, `raw`, `one`,
   *  `value` and the helpers on them, and Better Auth through `exec`). A request that moved it may have changed when
   *  background work is due (TenantDO.afterRequest), and kept answers (formula tiles) are valid only while it stays. */
  writes = 0;

  /** Count the rows a statement wrote, and set CHANGED_KEY at each write to a data table. No flag in memory says that
   *  the key is set: a rollback, a move's reset or any other `DELETE FROM _meta` can take the key away. */
  private wrote(query: string, rows: number): void {
    if (rows <= 0) return;
    this.writes += rows;
    if (!writesData(query)) return;
    try {
      // A conflict writes no row, so a key that is set costs one index read.
      this.sql.exec("INSERT INTO _meta (key, value) VALUES (?, 'true') ON CONFLICT(key) DO NOTHING", CHANGED_KEY);
    } catch {
      // No `_meta` yet (a test database, an object before its first migration): the next write tries again.
    }
  }

  /** Whether the data may have changed since `clearChanged` (CHANGED_KEY is set). */
  changed(): boolean {
    return this.value("SELECT 1 FROM _meta WHERE key = ?", CHANGED_KEY) !== undefined;
  }

  /** Clear CHANGED_KEY: the next write to a data table sets it again. */
  clearChanged(): void {
    this.run("DELETE FROM _meta WHERE key = ?", CHANGED_KEY);
  }

  /** Set CHANGED_KEY by hand: the data must count as changed (an export failed, the database came back from a restore). */
  markChanged(): void {
    this.setMeta(CHANGED_KEY, true);
  }

  /** Run a statement, read all its rows, and count the rows it wrote. */
  exec(query: string, ...params: Param[]): { rows: Record<string, SqlValue>[]; rowsWritten: number } {
    const cur = this.sql.exec(query, ...params.map(bind));
    const rows = cur.toArray() as Record<string, SqlValue>[];
    this.wrote(query, cur.rowsWritten);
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
    this.wrote(query, cur.rowsWritten);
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
    this.wrote(query, cur.rowsWritten);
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
        // The migration's own SQL does not pass `wrote`, and it can change what an export holds.
        this.markChanged();
      };
      if (this.storage) this.storage.transactionSync(run);
      else run();
      current = m.version;
    }
    return current;
  }
}
