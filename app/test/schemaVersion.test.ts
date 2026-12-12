/** The schema version (src/db/sql.ts `migrate`): a database that is newer than the code (after a rollback, or on a
 *  self-hosted server that runs an older commit) is noticed and not changed. Also the indexes of migration 5
 *  (src/db/schema.ts): each statement they are for uses them. */
// @ts-ignore: this Workers project has no Node types; vitest runs the file in Node, which has node:sqlite.
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { UNSCHEDULED_SQL } from "../src/automations/schedule";
import { MIGRATIONS } from "../src/db/schema";
import { Db } from "../src/db/sql";
import { memoryDb, sqlStorage } from "./sqlite";

const LAST = Math.max(...MIGRATIONS.map((m) => m.version));

afterEach(() => vi.restoreAllMocks());

describe("a database with a schema newer than the code", () => {
  function newer(): Db {
    const db = memoryDb();
    db.run("INSERT INTO _schema (version, name, applied_at) VALUES (?, 'from_the_future', '2026-01-01T00:00:00.000Z')", LAST + 2);
    return db;
  }

  it("is not ahead when it is current", () => {
    const db = memoryDb();
    expect(db.migrate()).toBe(LAST);
    expect(db.schemaAhead).toBeNull();
  });

  it("sets schemaAhead, does not throw, and logs one error however often it is asked", () => {
    const db = newer();
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(db.migrate()).toBe(LAST + 2);
    expect(db.schemaAhead).toBe(LAST + 2);
    db.migrate(0);
    db.migrate();
    expect(error).toHaveBeenCalledTimes(1);
    expect(String(error.mock.calls[0][0])).toContain(`schema version ${LAST + 2}`);
    // Nothing was applied or recorded.
    expect(db.value("SELECT count(*) FROM _schema")).toBe(MIGRATIONS.length + 1);
  });

  it("throws only when asked to be strict", () => {
    const db = newer();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(() => db.migrate(Infinity, { strict: true })).toThrow(/schema version/);
  });

  it("is noticed by a new object on the same database (the object start after a rollback)", () => {
    const raw = new DatabaseSync(":memory:", { enableForeignKeyConstraints: false });
    new Db(sqlStorage(raw)).migrate();
    raw.exec(`INSERT INTO _schema (version, name, applied_at) VALUES (${LAST + 1}, 'next', 'x')`);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const again = new Db(sqlStorage(raw));
    again.migrate();
    expect(again.schemaAhead).toBe(LAST + 1);
  });

  it("is not ahead while a move holds the schema at an older version", () => {
    const db = new Db(sqlStorage(new DatabaseSync(":memory:", { enableForeignKeyConstraints: false })));
    expect(db.migrate(LAST - 1)).toBe(LAST - 1);
    expect(db.schemaAhead).toBeNull();
    expect(db.migrate()).toBe(LAST);
  });
});

describe("the row indexes of migration 5", () => {
  const plan = (db: Db, q: string, ...p: (string | number)[]) => db.raw<{ detail: string }>(`EXPLAIN QUERY PLAN ${q}`, ...p).map((r) => r.detail).join("; ");

  it("the migrations only add: versions go up by one, and the last one creates indexes only", () => {
    expect(MIGRATIONS.map((m) => m.version)).toEqual(MIGRATIONS.map((_, i) => i + 1));
    const m5 = MIGRATIONS.find((m) => m.version === 5)!;
    const statements = m5.sql.split(";").map((s) => s.trim()).filter(Boolean);
    expect(statements.length).toBe(2);
    for (const s of statements) expect(s).toMatch(/^CREATE INDEX ix_row_/);
  });

  it("ready: each part seeks the board's rows of another version", () => {
    const part = 'SELECT 1 FROM "row" WHERE board_id = ?1 AND deleted_at IS NULL AND';
    const p = plan(memoryDb(), `SELECT 1 FROM (${part} computed_cv IS NULL UNION ALL ${part} computed_cv < ?2 UNION ALL ${part} computed_cv > ?2) LIMIT 1`, "b", 3);
    expect(p).toContain("ix_row_live_board_cv (board_id=? AND computed_cv=?)");
    expect(p).toContain("ix_row_live_board_cv (board_id=? AND computed_cv<?)");
    expect(p).toContain("ix_row_live_board_cv (board_id=? AND computed_cv>?)");
  });

  it("nextPosition: the last position of a board's items, and of a parent's subitems, is a seek in a covering index", () => {
    const db = memoryDb();
    expect(plan(db, 'SELECT coalesce(max(position), 0) FROM "row" WHERE board_id = ? AND parent_row_id IS NULL', "b"))
      .toContain("COVERING INDEX ix_row_board_parent_position (board_id=? AND parent_row_id=?)");
    expect(plan(db, 'SELECT coalesce(max(position), 0) FROM "row" WHERE board_id = ? AND parent_row_id = ?', "b", "p"))
      .toContain("COVERING INDEX ix_row_board_parent_position (board_id=? AND parent_row_id=?)");
  });

  it("ensureRoom: the count of a board's live rows goes through the short index", () => {
    const p = plan(memoryDb(), `SELECT board_id, count(*) AS n FROM "row" WHERE board_id IN (SELECT value FROM json_each(?)) AND deleted_at IS NULL GROUP BY board_id`, '["b"]');
    expect(p).toContain("ix_row_live_board_cv (board_id=?)");
  });
});

describe("the index of migration 14", () => {
  const plan = (db: Db, q: string, ...p: (string | number | null)[]) => db.raw<{ detail: string }>(`EXPLAIN QUERY PLAN ${q}`, ...p).map((r) => r.detail).join("; ");

  it("the alarm's question for a schedule without a time reads the index, not every automation", () => {
    const p = plan(memoryDb(), UNSCHEDULED_SQL, "schedule", null, null, null);
    expect(p).toContain("ix_automation_unscheduled");
    expect(p).not.toMatch(/SCAN a\b(?! USING)/);
  });
});
