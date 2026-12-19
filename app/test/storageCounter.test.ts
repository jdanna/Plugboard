/** PERF-10: the bytes of an object's files are a `_meta` counter that triggers keep (migration 15), so a storage check
 *  reads one row and does not sum every file row. */
import { describe, expect, it } from "vitest";
import { STORAGE_COUNTER, recountStorage, storageBytes } from "../src/services/entitlements";
import { rng } from "./rowQueryWorld";
import { memoryDb } from "./sqlite";

const T0 = "2026-01-01T00:00:00.000Z";

describe("the storage counter", () => {
  it("random inserts, deletes and size changes keep the counter equal to the sum", () => {
    const db = memoryDb();
    db.insert("workspace", { id: "w1", name: "W", created_at: T0, updated_at: T0 });
    db.insert("workspace", { id: "w2", name: "V", created_at: T0, updated_at: T0 });
    const r = rng(11);
    const ids: string[] = [];
    const sum = () => Number(db.value("SELECT coalesce(sum(size), 0) FROM stored_file"));
    for (let i = 0; i < 300; i++) {
      const p = r();
      if (p < 0.5 || !ids.length) {
        const id = `f${i}`;
        db.insert("stored_file", { id, workspace_id: r() < 0.5 ? "w1" : "w2", storage_key: `k/${id}`, filename: "a", content_type: "text/plain",
          size: Math.floor(r() * 100_000), created_at: T0, updated_at: T0 });
        ids.push(id);
      } else if (p < 0.75) {
        const id = ids.splice(Math.floor(r() * ids.length), 1)[0];
        db.run("DELETE FROM stored_file WHERE id = ?", id);
      } else {
        db.run("UPDATE stored_file SET size = ? WHERE id = ?", Math.floor(r() * 100_000), ids[Math.floor(r() * ids.length)]);
      }
      expect(db.meta<number>(STORAGE_COUNTER)).toBe(sum());
    }
    // A deleted workspace deletes its files by cascade: the counter follows.
    db.run("PRAGMA foreign_keys = ON");
    db.run("DELETE FROM workspace WHERE id = 'w1'");
    expect(storageBytes(db)).toBe(sum());
  });

  it("counts again when the row is missing, and the daily recount corrects a wrong counter", () => {
    const db = memoryDb();
    db.insert("workspace", { id: "w1", name: "W", created_at: T0, updated_at: T0 });
    db.insert("stored_file", { id: "a", workspace_id: "w1", storage_key: "k/a", filename: "a", content_type: "text/plain", size: 700, created_at: T0, updated_at: T0 });
    db.run("DELETE FROM _meta WHERE key = ?", STORAGE_COUNTER);
    // Without the row the triggers write nothing.
    db.insert("stored_file", { id: "b", workspace_id: "w1", storage_key: "k/b", filename: "b", content_type: "text/plain", size: 300, created_at: T0, updated_at: T0 });
    expect(db.meta(STORAGE_COUNTER)).toBeUndefined();
    expect(storageBytes(db)).toBe(1000);
    expect(db.meta(STORAGE_COUNTER)).toBe(1000);
    db.setMeta(STORAGE_COUNTER, 5);
    expect(recountStorage(db)).toBe(1000);
    expect(storageBytes(db)).toBe(1000);
  });

  it("the migration seeds the counter with the sum of the files that exist", () => {
    const db = memoryDb();
    db.insert("workspace", { id: "w1", name: "W", created_at: T0, updated_at: T0 });
    db.run("DROP TRIGGER tr_storage_insert");
    db.insert("stored_file", { id: "a", workspace_id: "w1", storage_key: "k/a", filename: "a", content_type: "text/plain", size: 1234, created_at: T0, updated_at: T0 });
    db.run("DELETE FROM _meta WHERE key = ?", STORAGE_COUNTER);
    db.run("DROP TRIGGER tr_storage_delete");
    db.run("DROP TRIGGER tr_storage_update");
    db.run("DROP INDEX ix_stored_file_in_check");
    db.run("DROP TABLE integration_usage");
    db.run("ALTER TABLE integration_connection DROP COLUMN last_hook_at");
    db.run("DROP TABLE update_notice");
    db.run("DELETE FROM _schema WHERE version >= 15");
    db.migrate();
    expect(db.meta(STORAGE_COUNTER)).toBe(1234);
  });
});
