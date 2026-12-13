/** Item history keeps each text once and whole, merges saves of one column within 5 minutes, keeps the last 10 edits of
 *  an item (5 near a full database); an almost full database refuses new items and imports, and edits and deletes still
 *  work (src/services/activity.ts, src/services/retention.ts `historyEdits`, src/services/entitlements.ts `checkDbRoom`). */
import { afterEach, describe, expect, it } from "vitest";
import { type BoardSnapshot, applyBoard } from "../src/backups/restore";
import { nowIso } from "../src/db/sql";
import type { Activity } from "../src/models";
import { MERGE_MS, withTexts } from "../src/services/activity";
import { actor } from "../src/services/actor";
import { DB_FULL_FRACTION, DB_LIMIT_BYTES, LimitReached } from "../src/services/entitlements";
import { mergeRetention, retention } from "../src/services/instance";
import { HISTORY_FULL_COUNT, HISTORY_FULL_FRACTION, historyEdits, nearFull, run } from "../src/services/retention";
import { RowService, getRow } from "../src/services/rows";
import { T0, addRow, board, ctx, db, field, uid } from "./rowQueryWorld";

const me = actor({ type: "system", label: "test" });

function world() {
  const ws = uid();
  db.insert("workspace", { id: ws, name: "W", created_at: T0, updated_at: T0 });
  const b = board(ws, "Notes");
  const name = field(b, "Name", "text", {}, true);
  const notes = field(b, "Notes", "long_text");
  const row = addRow(b, { [name]: "One" });
  return { b, name, notes, row };
}

const edit = (rowId: string, values: Record<string, unknown>) => ctx.db.tx(() => new RowService(ctx, me).update(getRow(ctx, rowId)!, values));
const entries = (rowId: string) => db.all<Activity>("row_activity", "SELECT * FROM row_activity WHERE row_id = ? ORDER BY id", rowId);
const historyBytes = () => Number(db.value(`SELECT coalesce(sum(length(CAST(old_value AS BLOB))) + sum(length(CAST(new_value AS BLOB)))
  + sum(coalesce(length(CAST(old_text AS BLOB)), 0)) + sum(coalesce(length(CAST(new_text AS BLOB)), 0)) + sum(length(CAST(meta AS BLOB))), 0) FROM row_activity`));

describe("the history of a text edit", () => {
  it("keeps each text once, and a reader gets both texts back", () => {
    const w = world();
    const a = "a".repeat(15_000), b = "b".repeat(15_000);
    edit(w.row, { [w.notes]: a });
    later(w.row);
    edit(w.row, { [w.notes]: b });
    const [, second] = entries(w.row);
    expect(second.old_text).toBeNull();
    expect(second.new_text).toBeNull();
    const back = withTexts(second);
    expect(back.old_text).toBe(a);
    expect(back.new_text).toBe(b);
    expect(back.old_value).toBe(a);
    expect(back.meta).toEqual({ field_type: "long_text" }); // the key of the store stays inside
  });

  it("keeps a long text whole: history cuts nothing", () => {
    const w = world();
    edit(w.row, { [w.notes]: "x".repeat(50_000) });
    later(w.row);
    edit(w.row, { [w.notes]: "y".repeat(50_000) });
    const last = withTexts(entries(w.row).at(-1)!);
    expect(last.meta.truncated).toBeUndefined();
    expect(String(last.new_text)).toHaveLength(50_000);
    expect(String(last.old_value)).toHaveLength(50_000);
  });

  it("of a column whose text differs from its value keeps both as before", () => {
    const w = world();
    const n = field(w.b, "Amount", "number");
    edit(w.row, { [n]: 5 });
    const [e] = entries(w.row);
    expect(e.new_value).toBe(5);
    expect(e.new_text).toBe("5");
    expect(withTexts(e)).toEqual(e);
  });
});

/** Move the item's last entry back past the merge window, as if the next save came later. */
function later(rowId: string) {
  db.run("UPDATE row_activity SET created_at = ? WHERE id = (SELECT max(id) FROM row_activity WHERE row_id = ?)",
    new Date(Date.now() - MERGE_MS - 1000).toISOString(), rowId);
}

describe("saves of the same column within 5 minutes", () => {
  it("merge into one edit that keeps the first old value and the last new value", () => {
    const w = world();
    edit(w.row, { [w.notes]: "one" });
    later(w.row);
    edit(w.row, { [w.notes]: "two" });
    edit(w.row, { [w.notes]: "three" });
    edit(w.row, { [w.notes]: "four" });
    const list = entries(w.row).map(withTexts);
    expect(list).toHaveLength(2);
    expect([list[1].old_value, list[1].new_value]).toEqual(["one", "four"]);
  });

  it("do not merge across another column, another actor, or after 5 minutes", () => {
    const w = world();
    edit(w.row, { [w.notes]: "a" });
    edit(w.row, { [w.name]: "Renamed" });
    edit(w.row, { [w.notes]: "b" });
    ctx.db.tx(() => new RowService(ctx, actor({ type: "system", label: "other" })).update(getRow(ctx, w.row)!, { [w.notes]: "c" }));
    later(w.row);
    ctx.db.tx(() => new RowService(ctx, actor({ type: "system", label: "other" })).update(getRow(ctx, w.row)!, { [w.notes]: "d" }));
    expect(entries(w.row).map((e) => withTexts(e).new_value)).toEqual(["a", "Renamed", "b", "c", "d"]);
  });

  it("delete the edit when the value goes back to where it started", () => {
    const w = world();
    edit(w.row, { [w.notes]: "start" });
    later(w.row);
    edit(w.row, { [w.notes]: "typo" });
    edit(w.row, { [w.notes]: "start" });
    expect(entries(w.row)).toHaveLength(1);
  });
});

describe("the edits an item keeps", () => {
  function fill(fraction: number) {
    Object.defineProperty(db.sql, "databaseSize", { get: () => Math.ceil(DB_LIMIT_BYTES * fraction), configurable: true });
  }
  afterEach(() => fill(0));

  it("are 10 by default and at most, fewer when an owner sets fewer, and 5 while the database is near full", () => {
    world();
    expect(retention(ctx).row_activity.count).toBe(10);
    expect(historyEdits(ctx)).toBe(10);
    db.insert("instance_setting", { key: "retention", value: { row_activity: { count: 50_000 } }, updated_at: nowIso() });
    expect(historyEdits(ctx)).toBe(10);
    expect(() => mergeRetention({}, { row_activity: { count: 11 } })).toThrow();
    expect(mergeRetention({}, { row_activity: { count: 3 } }).row_activity.count).toBe(3);
    // Notifications: 100 a person by default and at most.
    expect(retention(ctx).notifications.count).toBe(100);
    expect(() => mergeRetention({}, { notifications: { count: 101 } })).toThrow();
    expect(() => mergeRetention({}, { notifications: { count: null } })).toThrow();
    expect(() => mergeRetention({}, { row_activity: { count: null } })).toThrow();
    fill(HISTORY_FULL_FRACTION);
    expect(nearFull(ctx)).toBe(true);
    expect(historyEdits(ctx)).toBe(HISTORY_FULL_COUNT);
  });

  it("are trimmed by the pass to the lower number near full, whole edits only", async () => {
    const w = world();
    for (let i = 0; i < 12; i++) {
      edit(w.row, { [w.notes]: `v${i}` });
      later(w.row);
    }
    await run(ctx);
    expect(entries(w.row)).toHaveLength(10);
    fill(HISTORY_FULL_FRACTION);
    await run(ctx);
    const left = entries(w.row).map(withTexts);
    expect(left).toHaveLength(HISTORY_FULL_COUNT);
    expect(left.at(-1)!.new_value).toBe("v11");
  });
});

describe("an almost full database", () => {
  function fill(fraction: number) {
    Object.defineProperty(db.sql, "databaseSize", { get: () => Math.ceil(DB_LIMIT_BYTES * fraction), configurable: true });
  }

  it("refuses a new item with LimitReached, and still takes edits, deletes and restores", () => {
    const w = world();
    fill(DB_FULL_FRACTION);
    const svc = new RowService(ctx, me);
    let refused: unknown;
    try {
      ctx.db.tx(() => svc.create(w.b, { [w.name]: "Two" }));
    } catch (e) {
      refused = e;
    }
    expect(refused).toBeInstanceOf(LimitReached);
    expect((refused as LimitReached).limit).toBe("database");
    edit(w.row, { [w.name]: "Renamed" });
    ctx.db.tx(() => svc.delete(getRow(ctx, w.row)!));
    ctx.db.tx(() => svc.restore(getRow(ctx, w.row)!));
    expect(getRow(ctx, w.row)!.deleted_at).toBeNull();
  });

  it("refuses a board restore as a copy, and not in place", () => {
    const w = world();
    fill(DB_FULL_FRACTION);
    const refusal = (mode: "copy" | "replace") => {
      try {
        ctx.db.tx(() => applyBoard(ctx, me, w.b.workspace_id, {} as BoardSnapshot, mode));
      } catch (e) {
        return e;
      }
      return null;
    };
    expect(refusal("copy")).toBeInstanceOf(LimitReached);
    expect(refusal("replace")).not.toBeInstanceOf(LimitReached); // it fails later on the empty snapshot, not on the guard
  });

  it("takes a new item just under the limit", () => {
    const w = world();
    fill(DB_FULL_FRACTION - 0.01);
    db.run("INSERT INTO seq (name, value) VALUES ('row_number', 100) ON CONFLICT(name) DO UPDATE SET value = 100"); // past the world's rows
    expect(ctx.db.tx(() => new RowService(ctx, me).create(w.b, { [w.name]: "Two" })).id).toBeTruthy();
  });
});
