/** A Kysely dialect over Durable Object SQLite, for Better Auth. Better Auth runs with `transaction: false`: a TenantDO's
 *  synchronous writes between awaits already commit together, and SQLite in a Durable Object has no BEGIN/COMMIT
 *  statements (only `transactionSync`). */
import {
  type CompiledQuery,
  type DatabaseConnection,
  type Dialect,
  type Driver,
  type QueryResult,
  SqliteAdapter,
  SqliteIntrospector,
  SqliteQueryCompiler,
  type Kysely,
} from "kysely";
import type { Db } from "./sql";

class DOConnection implements DatabaseConnection {
  constructor(private db: Db) {}

  /** Through `Db.exec`, so Better Auth's writes count in `Db.writes`. */
  async executeQuery<R>(q: CompiledQuery): Promise<QueryResult<R>> {
    const { rows, rowsWritten } = this.db.exec(q.sql, ...(q.parameters as never[]));
    return { rows: rows as R[], numAffectedRows: BigInt(rowsWritten) };
  }

  // eslint-disable-next-line require-yield
  async *streamQuery<R>(): AsyncIterableIterator<QueryResult<R>> {
    throw new Error("streaming is not supported");
  }
}

class DODriver implements Driver {
  private conn: DOConnection;
  constructor(db: Db) {
    this.conn = new DOConnection(db);
  }
  async init() {}
  async acquireConnection() {
    return this.conn;
  }
  async beginTransaction() {}
  async commitTransaction() {}
  async rollbackTransaction() {}
  async releaseConnection() {}
  async destroy() {}
}

export class DOSqliteDialect implements Dialect {
  constructor(private db: Db) {}
  createAdapter() {
    return new SqliteAdapter();
  }
  createDriver() {
    return new DODriver(this.db);
  }
  createQueryCompiler() {
    return new SqliteQueryCompiler();
  }
  createIntrospector(db: Kysely<unknown>) {
    return new SqliteIntrospector(db);
  }
}
