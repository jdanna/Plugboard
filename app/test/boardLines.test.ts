/** The whole-board fast path (src/boardCache/lines.ts) gives what `rowsPayload` gives, for every column type. */
import { describe, expect, it } from "vitest";
import { rowQuery, rowsPayload } from "../src/api/routes/rows";
import { boardLines, someBoardRows, wholeBoardRows } from "../src/boardCache/lines";
import type { Board } from "../src/models";
import { backfill, settle } from "../src/services/computed";
import { DataGraph } from "../src/services/graph";
import { T0, addRow, board, ctx, db, field, seed, uid } from "./rowQueryWorld";

function reference(b: Board): Record<string, unknown>[] {
  const [rows, , g, total] = rowQuery(ctx, b, {});
  return rowsPayload(ctx, b, rows, "values", g, [total, total, 0]).rows as Record<string, unknown>[];
}

function fresh(b: Board): Board {
  return db.get<Board>("board", b.id)!;
}

describe("whole-board fast path", () => {
  it("equals rowsPayload for every column type, as values and as JSON text", () => {
    const w = seed(220);
    const ref = reference(w.main);
    const fast = wholeBoardRows(ctx, w.main);
    expect(fast).not.toBeNull();
    expect(fast!.total).toBe(ref.length);
    expect(fast!.rows).toEqual(ref);
    // The same text: key order and every value. A cached line must be what the slow path sends.
    expect(fast!.rows.map((r) => JSON.stringify(r))).toEqual(ref.map((r) => JSON.stringify(r)));
    const lines = boardLines(ctx, w.main)!;
    expect(lines.lines.every((l, i) => l.startsWith(`{"id":"${ref[i].id}"`))).toBe(true);
  });

  it("gives the same rows for the clients board and the subitems board", () => {
    const w = seed(80);
    for (const b of [w.clients, w.sub]) expect(wholeBoardRows(ctx, fresh(b))!.rows).toEqual(reference(fresh(b)));
  });

  it("counts comments and subitems as rowsPayload does", () => {
    const w = seed(60);
    for (const [i, id] of w.rows.slice(0, 10).entries()) {
      for (let k = 0; k <= i % 3; k++) {
        db.insert("row_comment", { id: uid(), row_id: id, author_id: w.users[0], body: "hi", deleted_at: k === 2 ? T0 : null, created_at: T0, updated_at: T0 });
      }
    }
    const fast = wholeBoardRows(ctx, w.main)!.rows;
    expect(fast).toEqual(reference(w.main));
    expect(fast.some((r) => (r.comment_count as number) > 0)).toBe(true);
    expect(fast.some((r) => (r.subitem_count as number) > 0)).toBe(true);
  });

  it("keeps to the reference after edits, links and trashed rows, once values settle", () => {
    const w = seed(120);
    const row = db.get<{ data: Record<string, unknown> }>("row", w.rows[3])!;
    db.update("row", { data: { ...row.data, [w.f.value]: 777, [w.f.name]: "Changed" } }, "id = ?", w.rows[3]);
    db.run("UPDATE \"row\" SET deleted_at = ? WHERE id = ?", T0, w.rows[4]);
    db.insert("row_link", { id: uid(), field_id: w.f.client, source_row_id: w.rows[5], target_row_id: w.clientRows[0], position: 9, created_at: T0 });
    settle(ctx);
    expect(wholeBoardRows(ctx, w.main)!.rows).toEqual(reference(w.main));
  });

  it("keeps a formula on \"Modified by\" current after a move by another person (DATA-3)", () => {
    const w = seed(30);
    const editor = field(w.main, "Editor", "updated_by");
    const who = field(w.main, "Who", "formula", { expression: "UPPER({Editor})" });
    settle(ctx);
    backfill(ctx, 10_000);
    const id = w.rows[2];
    db.run('UPDATE "row" SET updated_by = ? WHERE id = ?', w.users[0], id);
    settle(ctx);
    // A drag in its group: only position, updated_at and updated_by change.
    db.run('UPDATE "row" SET position = position + 0.5, updated_at = ?, updated_by = ? WHERE id = ?', T0, w.users[1], id);
    settle(ctx);
    const ref = reference(fresh(w.main));
    expect(wholeBoardRows(ctx, fresh(w.main))!.rows).toEqual(ref);
    const mine = ref.find((r) => r.id === id) as { values: Record<string, unknown> };
    const name = db.value<string>('SELECT name FROM "user" WHERE id = ?', w.users[1])!;
    expect(mine.values[who]).toBe(name.toUpperCase());
    expect(editor).toBeTruthy();
  });

  it("keeps no value of a Reference that reads through more than 4 boards, and gives it the same in every read (DATA-7)", () => {
    const w = seed(5);
    // Order → Job → Site → Client → Region → Manager: each board's Reference reads the next board's Reference.
    const boards = ["Order", "Job", "Site", "Client2", "Region", "Manager"].map((n) => board(w.ws, n));
    const names = boards.map((b) => field(b, "Name", "text", {}, true));
    const rows = boards.map((b, i) => addRow(b, { [names[i]]: `${b.name} 1` }));
    const refs: string[] = [];
    for (let i = boards.length - 2; i >= 0; i--) {
      const conn = field(boards[i], "Next", "connection", { target_board_id: boards[i + 1].id, inverse_field_id: null, two_way: false, multiple: true });
      db.insert("row_link", { id: uid(), field_id: conn, source_row_id: rows[i], target_row_id: rows[i + 1], position: 0, created_at: T0 });
      refs[i] = field(boards[i], "Manager", "reference", { connection_field_id: conn, target_field_id: i === boards.length - 2 ? names[i + 1] : refs[i + 1], aggregate: "first" });
    }
    settle(ctx);
    backfill(ctx, 10_000);
    const g = new DataGraph(ctx);
    const hops = (i: number) => g.ftype(g.field(refs[i]) ?? (g.loadBoards([boards[i].id]), g.field(refs[i]))!).hops(g);
    expect([0, 1, 2, 3, 4].map(hops)).toEqual([5, 4, 3, 2, 1]);
    // The Order's column reads through 5 boards: volatile, so no kept value and no fast path.
    expect(g.ftype(g.field(refs[0])!).volatile(g)).toBe(true);
    expect(g.ftype(g.field(refs[1])!).volatile(g)).toBe(false);
    expect(wholeBoardRows(ctx, fresh(boards[0]))).toBeNull();
    expect(wholeBoardRows(ctx, fresh(boards[1]))).not.toBeNull();
    // Every read gives the same value: the board page, and a recompute of the Order alone.
    const value = () => (reference(fresh(boards[0]))[0] as { values: Record<string, unknown> }).values[refs[0]];
    expect(value()).toEqual("Manager 1");
    db.update("row", { data: { [names[5]]: "Manager 2" } }, "id = ?", rows[5]);
    settle(ctx);
    expect(value()).toEqual("Manager 2");
    expect((reference(fresh(boards[1]))[0] as { values: Record<string, unknown> }).values[refs[1]]).toEqual("Manager 2");
    // A filter on the column: the read in SQL (kept values) and the read in JavaScript agree.
    for (const want of ["Manager 2", "Manager 1"]) {
      const q = { filters: [{ field_id: refs[0], op: "eq", value: want }] };
      const js = rowQuery(ctx, fresh(boards[0]), q, null, { idsOnly: true, useSql: false })[1];
      expect(rowQuery(ctx, fresh(boards[0]), q, null, { idsOnly: true })[1], want).toEqual(js);
      expect(js).toEqual(want === "Manager 2" ? [rows[0]] : []);
    }
  });

  it("stops the walk of a long chain one board past the limit, without loading the boards after it (DATA-7)", () => {
    const w = seed(5);
    const boards = Array.from({ length: 9 }, (_, i) => board(w.ws, `Chain ${i}`));
    const names = boards.map((b) => field(b, "Name", "text", {}, true));
    const refs: string[] = [];
    for (let i = boards.length - 2; i >= 0; i--) {
      const conn = field(boards[i], "Next", "connection", { target_board_id: boards[i + 1].id, inverse_field_id: null, two_way: false, multiple: true });
      refs[i] = field(boards[i], "End", "reference", { connection_field_id: conn, target_field_id: i === boards.length - 2 ? names[i + 1] : refs[i + 1], aggregate: "first" });
    }
    const g = new DataGraph(ctx);
    g.loadBoards([boards[0].id]);
    const t = g.ftype(g.field(refs[0])!);
    expect(t.hops(g)).toBe(5);
    // The fifth board on is counted, not read: the walk loaded boards 0 to 4, not 5 to 8.
    expect(boards.map((b) => g.boards.has(b.id))).toEqual([true, true, true, true, true, false, false, false, false]);
    expect(t.volatile(g)).toBe(true);
  });

  it("refuses a board whose kept values are not current, and serves it again after the backfill", () => {
    const w = seed(40);
    db.run("UPDATE board SET computed_version = computed_version + 1 WHERE id = ?", w.main.id);
    expect(wholeBoardRows(ctx, fresh(w.main))).toBeNull();
    backfill(ctx, 10_000);
    expect(wholeBoardRows(ctx, fresh(w.main))!.rows).toEqual(reference(fresh(w.main)));
  });

  it("refuses a board with a volatile column", () => {
    const w = seed(20);
    field(w.main, "Age", "formula", { expression: "TODAY()" });
    settle(ctx);
    backfill(ctx, 10_000);
    expect(wholeBoardRows(ctx, fresh(w.main))).toBeNull();
  });

  it("serves a board without a primary column and an empty board", () => {
    const w = seed(5);
    const plain = board(w.ws, "No primary");
    const notes = field(plain, "Notes", "text");
    addRow(plain, { [notes]: "x" });
    addRow(plain, {});
    backfill(ctx, 1000);
    expect(wholeBoardRows(ctx, fresh(plain))!.rows).toEqual(reference(fresh(plain)));
    const empty = board(w.ws, "Empty");
    field(empty, "Name", "text", {}, true);
    expect(wholeBoardRows(ctx, fresh(empty))).toEqual({ rows: [], total: 0 });
  });

  it("gives some rows in board order and leaves out ids that are not live rows of the board", () => {
    const w = seed(50);
    const want = [w.rows[9], w.rows[2], w.clientRows[0], "00000000-0000-4000-8000-999999999999"];
    db.run("UPDATE \"row\" SET deleted_at = ? WHERE id = ?", T0, w.rows[2]);
    settle(ctx);
    const got = someBoardRows(ctx, w.main, want)!;
    const ref = reference(w.main).filter((r) => r.id === w.rows[9]);
    expect(got).toEqual(ref);
    expect(someBoardRows(ctx, w.main, [])).toEqual([]);
  });
});
