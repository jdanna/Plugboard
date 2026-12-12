/** Guards of the data layer (audit 2026-12-11, DATA-*): what `Db.writes` counts, and more below. */
import { describe, expect, it } from "vitest";
import { searchCached } from "../src/integrations/records";
import * as audit from "../src/services/audit";
import { titleMatcher } from "../src/services/search";
import { containsSql } from "../src/services/validation";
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

describe("search texts longer than a LIKE pattern may be (DATA-2)", () => {
  const LONG = "Replace the compressor of the cold room in building 4 before June";

  it("the test database refuses a LIKE pattern over 50 bytes, as a Durable Object does", () => {
    const db = memoryDb();
    expect(db.value("SELECT 'Abc_d' LIKE ? ESCAPE '\\'", "%b%\\_D")).toBe(1);
    expect(db.value("SELECT 'abc' LIKE ?", "x".repeat(50))).toBe(0);
    expect(() => db.value("SELECT 'abc' LIKE ?", "x".repeat(51))).toThrow("LIKE or GLOB pattern too complex");
  });

  it("containsSql matches as LIKE '%q%' does, for any length", () => {
    const db = memoryDb();
    const texts = ["Alpha", "ALPHA beta", "Ünïcode Café", "100% sure", "a_b\\c", "", null];
    for (const q of ["alp", "A", "ü", "Ü", "café", "CAFÉ", "%", "_", "\\", "0% S", ""]) {
      const [sql, param] = containsSql("t", q);
      for (const t of texts) {
        const want = db.value("SELECT ? LIKE ? ESCAPE '\\'", t, "%" + q.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_") + "%");
        expect(db.value(`SELECT ${sql} FROM (SELECT ? AS t)`, param, t), `${t} / ${q}`).toBe(want);
      }
    }
    const [sql, param] = containsSql("t", LONG.toUpperCase());
    expect(db.value(`SELECT ${sql} FROM (SELECT ? AS t)`, param, `Item: ${LONG}.`)).toBe(1);
  });

  it("the audit log, the cached records and the title search answer a long text", () => {
    const db = memoryDb();
    db.insert("audit_event", { at: "2026-01-01T00:00:00Z", actor_type: "user", actor_label: "Ana", action: "board.created", target_label: LONG });
    db.insert("audit_event", { at: "2026-01-01T00:00:00Z", actor_type: "user", actor_label: "Ana", action: "boards.renamed", target_label: "x" });
    expect(audit.list({ db }, { q: LONG.toLowerCase() }).items).toHaveLength(1);
    expect(audit.list({ db }, { action: "BOARD" }).items.map((e) => e.action)).toEqual(["board.created"]);
    expect(audit.list({ db }, { action: "board.created" }).items).toHaveLength(1);
    db.run("PRAGMA foreign_keys = OFF");
    db.insert("external_record", { connection_id: "c", entity: "e", external_id: "1", display: LONG, fetched_at: "2026-01-01T00:00:00Z" });
    expect(searchCached({ db } as never, "c", "e", LONG.slice(2), 10)).toHaveLength(1);
    const m = titleMatcher(LONG);
    expect(m.sql).not.toBeNull();
    expect(db.value(`SELECT 1 FROM (SELECT ? AS title) WHERE ${m.sql}`, `#4 ${LONG.toUpperCase()}`, ...m.params)).toBe(1);
  });
});
