/** A Durable Object's `SqlStorage` on Node's SQLite, for tests that run the real schema (wake.test.ts, plans.test.ts). */
// @ts-ignore: this Workers project has no Node types; vitest runs the file in Node, which has node:sqlite.
import { DatabaseSync } from "node:sqlite";
import { Db } from "../src/db/sql";

/** A Durable Object's SQLite refuses a LIKE or GLOB pattern longer than this many bytes (SQLITE_LIMIT_LIKE_PATTERN_LENGTH).
 *  node:sqlite allows 50,000. */
export const LIKE_PATTERN_LIMIT = 50;

const likeCache = new Map<string, RegExp>();
const asciiLower = (s: string) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());
const bytes = new TextEncoder();

/** SQLite's LIKE (letters A to Z in any case, `%`, `_`, an ESCAPE character), with the Durable Object's pattern limit. */
function like(pattern: unknown, value: unknown, escape?: unknown): number | null {
  if (pattern === null || value === null || escape === null) return null;
  const p = String(pattern);
  if (bytes.encode(p).length > LIKE_PATTERN_LIMIT) throw new Error("LIKE or GLOB pattern too complex");
  const esc = escape === undefined ? null : String(escape);
  const key = `${esc ?? ""}\u0000${p}`;
  let re = likeCache.get(key);
  if (!re) {
    let src = "";
    const chars = [...asciiLower(p)];
    for (let i = 0; i < chars.length; i++) {
      const c = chars[i];
      if (esc !== null && c === esc && i + 1 < chars.length) src += chars[++i].replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
      else if (c === "%") src += ".*";
      else if (c === "_") src += ".";
      else src += c.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
    }
    re = new RegExp(`^${src}$`, "su");
    if (likeCache.size > 1000) likeCache.clear();
    likeCache.set(key, re);
  }
  return re.test(asciiLower(String(value))) ? 1 : 0;
}

/** Enough of `SqlStorage` for `Db`: exec with params, multi-statement scripts, cursors with rowsWritten. LIKE refuses a
 *  pattern over LIKE_PATTERN_LIMIT bytes, as in a Durable Object. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function sqlStorage(d: any): SqlStorage {
  d.function("like", { deterministic: true }, (p: unknown, v: unknown) => like(p, v));
  d.function("like", { deterministic: true }, (p: unknown, v: unknown, e: unknown) => like(p, v, e));
  const total = () => Number((d.prepare("SELECT total_changes() AS n").get() as { n: number }).n);
  return {
    exec(query: string, ...params: unknown[]) {
      let rows: Record<string, unknown>[] = [];
      const before = total();
      const statements = query.trim().replace(/;\s*$/, "");
      if (!params.length && /;\s*\S/.test(statements)) d.exec(query);
      else rows = d.prepare(query).all(...(params as never[])) as Record<string, unknown>[];
      const cursor = {
        rowsWritten: total() - before,
        toArray: () => rows,
        raw: () => rows.map((r) => Object.values(r))[Symbol.iterator](),
        [Symbol.iterator]: () => rows[Symbol.iterator](),
      };
      return cursor;
    },
    get databaseSize() {
      return 0;
    },
  } as unknown as SqlStorage;
}

/** An empty database with the real schema. */
export function memoryDb(): Db {
  const db = new Db(sqlStorage(new DatabaseSync(":memory:", { enableForeignKeyConstraints: false })));
  db.migrate();
  return db;
}
