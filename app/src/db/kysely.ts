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
import { bind } from "./sql";

class DOConnection implements DatabaseConnection {
  constructor(private sql: SqlStorage) {}

  async executeQuery<R>(q: CompiledQuery): Promise<QueryResult<R>> {
    const cur = this.sql.exec(q.sql, ...(q.parameters as unknown[]).map((p) => bind(p as never)));
    const rows = cur.toArray() as R[];
    return { rows, numAffectedRows: BigInt(cur.rowsWritten) };
  }

  // eslint-disable-next-line require-yield
  async *streamQuery<R>(): AsyncIterableIterator<QueryResult<R>> {
    throw new Error("streaming is not supported");
  }
}

class DODriver implements Driver {
  private conn: DOConnection;
  constructor(sql: SqlStorage) {
    this.conn = new DOConnection(sql);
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
  constructor(private sql: SqlStorage) {}
  createAdapter() {
    return new SqliteAdapter();
  }
  createDriver() {
    return new DODriver(this.sql);
  }
  createQueryCompiler() {
    return new SqliteQueryCompiler();
  }
  createIntrospector(db: Kysely<unknown>) {
    return new SqliteIntrospector(db);
  }
}
