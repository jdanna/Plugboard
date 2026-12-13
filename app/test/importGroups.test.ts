/** A spreadsheet import with a group column (src/services/imports.ts `importRows`): a column with too many different
 *  values is refused before any group or item is made. */
import { describe, expect, it } from "vitest";
import { actor } from "../src/services/actor";
import { Invalid } from "../src/services/errors";
import { MAX_IMPORT_GROUPS, importRows } from "../src/services/imports";
import { ctx, db, seed } from "./rowQueryWorld";

describe("the group column of a spreadsheet import", () => {
  it("refuses a column with more than the limit of different values, and makes nothing", () => {
    const w = seed(5);
    const me = actor({ type: "user", user_id: w.users[0], label: "Ana" });
    const groups = db.value<number>("SELECT COUNT(*) FROM board_group WHERE board_id = ?", w.main.id);
    const items = db.value<number>('SELECT COUNT(*) FROM "row" WHERE board_id = ?', w.main.id);
    const rows = Array.from({ length: MAX_IMPORT_GROUPS + 1 }, (_, i) => [`Item ${i}`, `Order ${i}`]);
    const targets = [{ kind: "primary" }, { kind: "group" }];
    let err: unknown;
    try {
      db.tx(() => importRows(ctx, me, w.main, targets, rows, { newBoard: false }));
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(Invalid);
    expect(String((err as Error).message)).toContain(`${MAX_IMPORT_GROUPS + 1} different values`);
    expect(db.value<number>("SELECT COUNT(*) FROM board_group WHERE board_id = ?", w.main.id)).toBe(groups);
    expect(db.value<number>('SELECT COUNT(*) FROM "row" WHERE board_id = ?', w.main.id)).toBe(items);
  });

  it("takes a column at the limit, counting names as the groups match them (trimmed, any case)", () => {
    const w = seed(5);
    const me = actor({ type: "user", user_id: w.users[0], label: "Ana" });
    db.run("INSERT INTO seq (name, value) SELECT 'row_number', MAX(number) FROM \"row\" WHERE true ON CONFLICT(name) DO UPDATE SET value = excluded.value");
    const rows = Array.from({ length: MAX_IMPORT_GROUPS * 2 }, (_, i) => [`Item ${i}`, i % 2 ? ` Team ${i >> 1}` : `team ${i >> 1} `]);
    const out = db.tx(() => importRows(ctx, me, w.main, [{ kind: "primary" }, { kind: "group" }], rows, { newBoard: false }));
    expect(out.created).toBe(MAX_IMPORT_GROUPS * 2);
  });
});
