/** Guards of the data layer (audit 2026-12-11, DATA-*): what `Db.writes` counts, and more below. */
import { describe, expect, it } from "vitest";
import { memoryDb } from "./sqlite";

describe("Db.writes (DATA-9)", () => {
  it("counts writes through raw, one, value and run, and not reads", () => {
    const db = memoryDb();
    const start = db.writes;
    db.raw("SELECT key FROM _meta");
    db.one("_meta", "SELECT * FROM _meta");
    db.value("SELECT count(*) FROM _meta");
    expect(db.writes).toBe(start);
    db.run("INSERT INTO _meta (key, value) VALUES ('a', '1')");
    expect(db.writes).toBe(start + 1);
    db.raw("INSERT INTO _meta (key, value) VALUES ('b', '1') RETURNING key");
    expect(db.writes).toBe(start + 2);
    db.one("_meta", "UPDATE _meta SET value = '2' WHERE key = 'a' RETURNING *");
    expect(db.writes).toBe(start + 3);
    db.value("DELETE FROM _meta WHERE key IN ('a', 'b') RETURNING key");
    expect(db.writes).toBe(start + 5);
  });

  it("counts the writes of Better Auth's Kysely connection", async () => {
    const { DOSqliteDialect } = await import("../src/db/kysely");
    const db = memoryDb();
    const conn = await new DOSqliteDialect(db).createDriver().acquireConnection();
    const start = db.writes;
    const res = await conn.executeQuery({ sql: "INSERT INTO _meta (key, value) VALUES (?, ?)", parameters: ["k", "v"], query: {} as never, queryId: {} as never });
    expect(res.numAffectedRows).toBe(1n);
    expect(db.writes).toBe(start + 1);
  });
});
