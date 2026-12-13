/** An item's values take at most MAX_ITEM_BYTES (src/services/limits.ts): a write past it gets a 413 with the code
 *  `item_too_large`, and its transaction stores nothing. A Durable Object stores at most 2 MB in one row, and the local
 *  runtime does not enforce that, so this check is the one that answers everywhere. */
import { describe, expect, it } from "vitest";
import { actor } from "../src/services/actor";
import { TooLarge } from "../src/services/errors";
import { ITEM_TOO_LARGE, MAX_ITEM_BYTES, checkItemSize } from "../src/services/limits";
import { RowService, getRow } from "../src/services/rows";
import { T0, addRow, board, ctx, db, field, uid } from "./rowQueryWorld";

const me = actor({ type: "system", label: "test" });

function world() {
  const ws = uid();
  db.insert("workspace", { id: ws, name: "W", created_at: T0, updated_at: T0 });
  const b = board(ws, "Notes");
  const name = field(b, "Name", "text", {}, true);
  const notes = field(b, "Notes", "long_text");
  db.insert("board_group", { id: uid(), board_id: b.id, name: "Group", position: 0, created_at: T0, updated_at: T0 });
  const row = addRow(b, { [name]: "One" });
  // New rows take numbers past the world's rows.
  db.run("INSERT INTO seq (name, value) VALUES ('row_number', 100000) ON CONFLICT(name) DO UPDATE SET value = value + 1000");
  return { b, name, notes, row };
}

const refusal = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return e;
  }
  throw new Error("not refused");
};

describe("the size of an item", () => {
  it("counts UTF-8 bytes of the values' JSON", () => {
    expect(() => checkItemSize("x".repeat(MAX_ITEM_BYTES))).not.toThrow();
    expect(() => checkItemSize("x".repeat(MAX_ITEM_BYTES + 1))).toThrow(TooLarge);
    // 400,000 characters of 3 bytes each: 1.2 MB, though the string is short.
    expect(() => checkItemSize("€".repeat(400_000))).toThrow(TooLarge);
    expect(() => checkItemSize("e".repeat(400_000))).not.toThrow();
  });

  it("refuses an edit past the limit with 413 item_too_large, and keeps the item as it was", () => {
    const w = world();
    const e = refusal(() => ctx.db.tx(() => new RowService(ctx, me).update(getRow(ctx, w.row)!, { [w.notes]: "x".repeat(MAX_ITEM_BYTES) }))) as TooLarge;
    expect(e).toBeInstanceOf(TooLarge);
    expect(e.status).toBe(413);
    expect(e.answerCode).toBe(ITEM_TOO_LARGE);
    expect(e.message).toBe("This item would hold 1.1 MB and an item holds at most 1.0 MB. Put large text in a notebook or a file.");
    expect(getRow(ctx, w.row)!.data).toEqual({ [w.name]: "One" });
    // Just under the limit still saves.
    ctx.db.tx(() => new RowService(ctx, me).update(getRow(ctx, w.row)!, { [w.notes]: "x".repeat(MAX_ITEM_BYTES - 1000) }));
    expect(String(getRow(ctx, w.row)!.data[w.notes]).length).toBe(MAX_ITEM_BYTES - 1000);
  });

  // The routes run these in `ctx.db.tx`, whose `transactionSync` takes the new rows back. This world's Db has no storage
  // to roll back: the route tour (bench/smoke/run.mjs) checks that under wrangler dev.
  it("refuses a new item past the limit", () => {
    const w = world();
    expect(refusal(() => ctx.db.tx(() => new RowService(ctx, me).create(w.b, { [w.name]: "Big", [w.notes]: "x".repeat(MAX_ITEM_BYTES) })))).toBeInstanceOf(TooLarge);
  });

  it("refuses an import with an item past the limit", () => {
    const w = world();
    const items: [Record<string, unknown>, string | null][] = [[{ [w.name]: "Small" }, null], [{ [w.name]: "Big", [w.notes]: "x".repeat(MAX_ITEM_BYTES) }, null]];
    expect(refusal(() => ctx.db.tx(() => new RowService(ctx, me).createMany(w.b, items)))).toBeInstanceOf(TooLarge);
  });

});
