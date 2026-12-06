/** A Durable Object's `SqlStorage` on Node's SQLite, for tests that run the real schema (wake.test.ts, plans.test.ts). */
// @ts-ignore: this Workers project has no Node types; vitest runs the file in Node, which has node:sqlite.
import { DatabaseSync } from "node:sqlite";
import { Db } from "../src/db/sql";

/** Enough of `SqlStorage` for `Db`: exec with params, multi-statement scripts, cursors with rowsWritten. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function sqlStorage(d: any): SqlStorage {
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
