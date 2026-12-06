/** Writes that must not disturb more than they change:
 *  - a column's description, icon, width or position leaves the board's kept values alone (src/services/fields.ts
 *    `save`), and a row's position leaves the row's kept values alone (src/services/rows.ts `saveRow`): SQLite fires an
 *    `UPDATE OF` trigger for every column in the SET list, changed or not;
 *  - rows found by title for a connection column come from one scan of the target board per graph
 *    (src/services/graph.ts `findRowsByTitle`), and the graph still finds rows written after that scan;
 *  - a subitem whose item is in the trash is not restored alone (`RowService.restore`). */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Board, Field, Row } from "../src/models";
import { actor } from "../src/services/actor";
import { backfill } from "../src/services/computed";
import { Invalid } from "../src/services/errors";
import { FieldService } from "../src/services/fields";
import { DataGraph } from "../src/services/graph";
import { RowService, getRow, saveRow } from "../src/services/rows";
import { T0, addRow, board, ctx, db, field, uid } from "./rowQueryWorld";

const me = actor({ type: "system", label: "test" });
const dirtyBoards = () => db.raw<{ board_id: string }>("SELECT board_id FROM board_dirty").map((r) => r.board_id);
const dirtyRows = () => db.raw<{ row_id: string }>("SELECT row_id FROM row_dirty").map((r) => r.row_id).sort();
const getField = (id: string) => db.get<Field>("field", id)!;

function world() {
  const ws = uid();
  db.insert("workspace", { id: ws, name: "W", created_at: T0, updated_at: T0 });
  const clients = board(ws, "Clients");
  const cname = field(clients, "Name", "text", {}, true);
  db.insert("board_group", { id: uid(), board_id: clients.id, name: "G", position: 0, created_at: T0, updated_at: T0 });
  const deals = board(ws, "Deals");
  const dname = field(deals, "Name", "text", {}, true);
  const value = field(deals, "Value", "number", { decimals: 0 });
  const client = field(deals, "Client", "connection", { target_board_id: clients.id, inverse_field_id: null, two_way: false, multiple: true });
  const group = uid();
  db.insert("board_group", { id: group, board_id: deals.id, name: "G", position: 0, created_at: T0, updated_at: T0 });
  return { ws, clients, cname, deals, dname, value, client, group };
}

/** The seeded rows number themselves; the counter the app uses must be past them, as it is in a real database. */
function numbered(): void {
  db.run("INSERT INTO seq (name, value) SELECT 'row_number', COALESCE(MAX(number), 0) FROM \"row\" WHERE true ON CONFLICT(name) DO UPDATE SET value = excluded.value");
}

/** Everything settled: no dirty row or board is left from the set-up. */
function settled(): void {
  backfill(ctx, 60_000);
  expect(dirtyBoards()).toEqual([]);
  expect(dirtyRows()).toEqual([]);
}

afterEach(() => vi.restoreAllMocks());

describe("a column change", () => {
  it("of the description, icon, width, position or header leaves board_dirty empty", () => {
    const w = world();
    settled();
    const fields = new FieldService(ctx, me);
    fields.update(getField(w.value), { description: "What the deal is worth" });
    expect(dirtyBoards()).toEqual([]);
    fields.update(getField(w.value), { icon: "coin", width: 240, position: 9, header: "icon", fit_width: true });
    expect(dirtyBoards()).toEqual([]);
    expect(getField(w.value)).toMatchObject({ description: "What the deal is worth", icon: "coin", width: 240, position: 9, header: "icon", fit_width: true });
    expect(getField(w.value).updated_at).not.toBe(T0);
  });

  it("of the name leaves board_dirty empty", () => {
    const w = world();
    settled();
    new FieldService(ctx, me).update(getField(w.value), { name: "Worth" });
    expect(getField(w.value).name).toBe("Worth");
    expect(dirtyBoards()).toEqual([]);
  });

  it("of the config marks the board", () => {
    const w = world();
    settled();
    new FieldService(ctx, me).update(getField(w.value), { config: { decimals: 2 } });
    expect(getField(w.value).config).toMatchObject({ decimals: 2 });
    expect(dirtyBoards()).toEqual([w.deals.id]);
  });

  it("with the same config as before does not mark the board", () => {
    const w = world();
    // Once, so that the stored config is in the form the type keeps it in.
    new FieldService(ctx, me).update(getField(w.value), { config: { decimals: 0 } });
    settled();
    new FieldService(ctx, me).update(getField(w.value), { config: { decimals: 0 }, description: "same config" });
    expect(getField(w.value).description).toBe("same config");
    expect(dirtyBoards()).toEqual([]);
  });
});

describe("a row save", () => {
  it("of a new position only does not make the row dirty, and the position is stored", () => {
    const w = world();
    const id = addRow(w.deals, { [w.dname]: "A" }, { group_id: w.group });
    settled();
    const row = getRow(ctx, id)!;
    new RowService(ctx, me).update(row, null, { position: 42.5 });
    expect(getRow(ctx, id)!.position).toBe(42.5);
    expect(dirtyRows()).toEqual([]);
  });

  it("of a new value makes the row dirty", () => {
    const w = world();
    const id = addRow(w.deals, { [w.dname]: "A" }, { group_id: w.group });
    settled();
    new RowService(ctx, me).update(getRow(ctx, id)!, { [w.value]: 5 });
    expect(getRow(ctx, id)!.data[w.value]).toBe(5);
    expect(dirtyRows()).toEqual([id]);
  });

  it("writes each changed column and no other: group, trash state, title", () => {
    const w = world();
    const id = addRow(w.deals, { [w.dname]: "A" }, { group_id: w.group, title: "A" });
    settled();
    const row = getRow(ctx, id)!;
    saveRow(ctx, row);
    expect(dirtyRows()).toEqual([]);
    row.deleted_at = "2026-02-02T00:00:00.000Z";
    row.title = "B";
    row.group_id = null;
    saveRow(ctx, row);
    expect(getRow(ctx, id)).toMatchObject({ deleted_at: "2026-02-02T00:00:00.000Z", title: "B", group_id: null, position: row.position });
    expect(dirtyRows()).toEqual([id]);
  });
});

describe("rows found by title", () => {
  /** Count the statements that read every title of a board. */
  function countTitleScans(): () => number {
    let n = 0;
    const exec = db.sql.exec.bind(db.sql);
    vi.spyOn(db.sql, "exec").mockImplementation(((q: string, ...p: unknown[]) => {
      if (/AS t FROM "row" WHERE board_id = \? AND deleted_at IS NULL/.test(q)) n++;
      return exec(q, ...(p as never[]));
    }) as typeof db.sql.exec);
    return () => n;
  }
  const links = (rowId: string) => db.raw<{ t: string }>("SELECT target_row_id AS t FROM row_link WHERE source_row_id = ? ORDER BY position, target_row_id", rowId).map((r) => r.t);

  it("an import of 200 rows with a connection column scans the target board once", () => {
    const w = world();
    const acme = addRow(w.clients, { [w.cname]: "Acme" });
    const bolt = addRow(w.clients, { [w.cname]: "Bolt Ltd" });
    addRow(w.clients, { [w.cname]: "Gone" }, { deleted_at: T0 });
    numbered();
    const scans = countTitleScans();
    const items = Array.from({ length: 200 }, (_, i) => [{ [w.dname]: `deal ${i}`, [w.client]: i % 2 ? "acme" : "BOLT LTD, Acme" }, null] as [Record<string, unknown>, string | null]);

    const [rows, problems] = new RowService(ctx, me, { quiet: true }).createMany(w.deals, items);
    expect(problems).toEqual([]);
    expect(scans()).toBe(1);
    expect(links(rows[1].id)).toEqual([acme]);
    expect(links(rows[0].id).sort()).toEqual([acme, bolt].sort());
  });

  it("a title with no live row is refused, as before", () => {
    const w = world();
    addRow(w.clients, { [w.cname]: "Gone" }, { deleted_at: T0 });
    numbered();
    const [, problems] = new RowService(ctx, me, { quiet: true }).createMany(w.deals, [[{ [w.dname]: "d", [w.client]: "Gone" }, null]]);
    expect(problems).toEqual([[0, "Client", "No row titled 'Gone' in the connected board"]]);
  });

  it("of two rows with one title the first in the board's order is found", () => {
    const w = world();
    const first = addRow(w.clients, { [w.cname]: "Twin" });
    addRow(w.clients, { [w.cname]: "twin" });
    const g = new DataGraph(ctx);
    expect(g.findRowsByTitle(w.clients.id, ["TWIN"])).toEqual(new Map([["twin", first]]));
    expect(g.rows.has(first)).toBe(true);
  });

  it("a board that links to itself finds a row made earlier in the same import", () => {
    const ws = uid();
    db.insert("workspace", { id: ws, name: "W", created_at: T0, updated_at: T0 });
    const b = board(ws, "Tasks");
    const name = field(b, "Name", "text", {}, true);
    const after = field(b, "After", "connection", { target_board_id: b.id, inverse_field_id: null, two_way: false, multiple: true });
    db.insert("board_group", { id: uid(), board_id: b.id, name: "G", position: 0, created_at: T0, updated_at: T0 });
    const scans = countTitleScans();
    const [rows, problems] = new RowService(ctx, me, { quiet: true }).createMany(b, [
      [{ [name]: "Plan" }, null],
      [{ [name]: "Build", [after]: "Plan" }, null],
      [{ [name]: "Ship", [after]: "build" }, null],
    ]);
    expect(problems).toEqual([]);
    expect(links(rows[1].id)).toEqual([rows[0].id]);
    expect(links(rows[2].id)).toEqual([rows[1].id]);
    expect(scans()).toBe(1);
  });

  it("the graph follows a rename and a trashed row that it is told about", () => {
    const w = world();
    const acme = addRow(w.clients, { [w.cname]: "Acme" });
    const g = new DataGraph(ctx);
    expect(g.findRowsByTitle(w.clients.id, ["acme"]).get("acme")).toBe(acme);

    const row = getRow(ctx, acme)!;
    row.data = { [w.cname]: "Apex" };
    g.noteTitle(row);
    expect(g.findRowsByTitle(w.clients.id, ["acme", "apex"])).toEqual(new Map([["apex", acme]]));

    row.deleted_at = T0;
    g.noteTitle(row);
    expect(g.findRowsByTitle(w.clients.id, ["apex"]).size).toBe(0);
  });
});

describe("a subitem in the trash", () => {
  function family() {
    const w = world();
    const sub = board(w.ws, "Deals subitems", { kind: "subitems", parent_board_id: w.deals.id }) as Board;
    const sname = field(sub, "Name", "text", {}, true);
    const parent = addRow(w.deals, { [w.dname]: "Parent" }, { group_id: w.group });
    const child = addRow(sub, { [sname]: "Child" }, { parent_row_id: parent });
    return { ...w, sub, parent, child };
  }
  const live = (id: string) => (getRow(ctx, id) as Row).deleted_at === null;

  it("is not restored alone while its item is in the trash", () => {
    const f = family();
    const rows = new RowService(ctx, me);
    rows.delete(getRow(ctx, f.child)!);
    rows.delete(getRow(ctx, f.parent)!);
    expect(() => rows.restore(getRow(ctx, f.child)!)).toThrow(Invalid);
    expect(live(f.child)).toBe(false);
  });

  it("is restored when its item is live, and with its item when they went together", () => {
    const f = family();
    const rows = new RowService(ctx, me);
    rows.delete(getRow(ctx, f.child)!);
    rows.restore(getRow(ctx, f.child)!);
    expect(live(f.child)).toBe(true);

    rows.delete(getRow(ctx, f.parent)!);
    expect(live(f.child)).toBe(false);
    rows.restore(getRow(ctx, f.parent)!);
    expect(live(f.parent)).toBe(true);
    expect(live(f.child)).toBe(true);
  });
});
