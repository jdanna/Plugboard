/** The item move service (services/moves.ts, OPS-11): where each column's values go (`planColumns`: the modes "merge",
 *  "add" and "existing", and a mapping), a move of items to another board, a merge of a board into another, and the
 *  refusal of a board in another workspace. */
import { describe, expect, it } from "vitest";
import type { Field, Row } from "../src/models";
import { actor } from "../src/services/actor";
import { Invalid } from "../src/services/errors";
import { boardFields } from "../src/services/fields";
import { mergeItems, moveItems, planColumns } from "../src/services/moves";
import { getRow } from "../src/services/rows";
import { T0, addRow, board, ctx, db, field, uid } from "./rowQueryWorld";

const system = actor({ type: "system", label: "test" });

function workspace(): string {
  const ws = uid();
  db.insert("workspace", { id: ws, name: "W", created_at: T0, updated_at: T0 });
  return ws;
}

/** Two boards of one workspace: Source (Name, Notes, Count, Extra) and Target (Name, notes, Count as files, a group). */
function world() {
  const ws = workspace();
  const src = board(ws, "Source");
  const s = { name: field(src, "Name", "text", {}, true), notes: field(src, "Notes", "long_text"), count: field(src, "Count", "number"),
    extra: field(src, "Extra", "text") };
  const dst = board(ws, "Target");
  const t = { name: field(dst, "Name", "text", {}, true), notes: field(dst, "notes ", "long_text"), count: field(dst, "Count", "file") };
  db.insert("board_group", { id: uid(), board_id: dst.id, name: "Main", position: 0, created_at: T0, updated_at: T0 });
  // The service numbers new rows after the ones the test made.
  db.run("INSERT INTO seq (name, value) VALUES ('row_number', 100000) ON CONFLICT(name) DO UPDATE SET value = 100000");
  return { ws, src, dst, s, t };
}

const plan = (w: ReturnType<typeof world>, mode: string, mapping?: Map<string, string>) =>
  Object.fromEntries(planColumns(boardFields(ctx, w.src.id), boardFields(ctx, w.dst.id), mode, mapping).map((c) => [c.source.name, [c.action, c.target?.name ?? c.name]]));

describe("planColumns", () => {
  it("merge: fills the column of the same name where the values carry, and adds the rest", () => {
    const w = world();
    const p = plan(w, "merge");
    expect(p.Name).toEqual(["primary", "Name"]);
    expect(p.Notes).toEqual(["match", "notes "]);
    expect(p.Extra).toEqual(["add", "Extra"]);
    // Numbers do not carry into a Files column of the same name: a new column with a free name.
    expect(p.Count[0]).toBe("add");
    expect(p.Count[1]).not.toBe("Count");
  });

  it("add: a new column for each; existing: only columns of the same name", () => {
    const w = world();
    expect(plan(w, "add").Notes[0]).toBe("add");
    const e = plan(w, "existing");
    expect(e.Notes).toEqual(["match", "notes "]);
    expect(e.Extra[0]).toBe("drop");
    expect(() => plan(w, "sideways")).toThrow(Invalid);
  });

  it("a mapping places a column by hand, and refuses an unknown column, a column that cannot take the values, and two sources in one target", () => {
    const w = world();
    expect(plan(w, "existing", new Map([[w.s.extra, w.t.notes], [w.s.notes, "drop"]]))).toMatchObject({ Extra: ["map", "notes "], Notes: ["drop", null] });
    expect(plan(w, "existing", new Map([[w.s.extra, "new"]])).Extra).toEqual(["add", "Extra"]);
    expect(() => plan(w, "merge", new Map([["nope", "drop"]]))).toThrow(/Unknown column/);
    expect(() => plan(w, "merge", new Map([[w.s.count, w.t.notes]]))).toThrow(Invalid);
    expect(() => plan(w, "merge", new Map([[w.s.extra, w.t.notes]]))).toThrow(/both go into/);
  });
});

describe("moveItems", () => {
  it("moves items with their values to the target board, and a preview writes nothing", () => {
    const w = world();
    const a = addRow(w.src, { [w.s.name]: "A", [w.s.notes]: "note a", [w.s.extra]: "x" });
    const b = addRow(w.src, { [w.s.name]: "B" });
    const rows = [getRow(ctx, a)!, getRow(ctx, b)!];
    const before = boardFields(ctx, w.dst.id).length;
    const preview = moveItems(ctx, system, rows, w.dst, "merge", { preview: true });
    expect(preview).toMatchObject({ count: 2, row_ids: [] });
    expect(boardFields(ctx, w.dst.id)).toHaveLength(before);
    expect(getRow(ctx, a)!.board_id).toBe(w.src.id);

    const done = moveItems(ctx, system, rows, w.dst, "merge");
    expect(done.row_ids).toEqual([a, b]);
    const moved = getRow(ctx, a)!;
    expect(moved.board_id).toBe(w.dst.id);
    const extra = boardFields(ctx, w.dst.id).find((f: Field) => f.name === "Extra")!;
    expect(moved.data).toMatchObject({ [w.t.name]: "A", [w.t.notes]: "note a", [extra.id]: "x" });
  });

  it("refuses a target board in another workspace, and items already on the target", () => {
    const w = world();
    const other = board(workspace(), "Elsewhere");
    field(other, "Name", "text", {}, true);
    const a = addRow(w.src, { [w.s.name]: "A" });
    expect(() => moveItems(ctx, system, [getRow(ctx, a)!], other, "merge")).toThrow(/in their workspace/);
    expect(getRow(ctx, a)!.board_id).toBe(w.src.id);
    const c = addRow(w.dst, { [w.t.name]: "C" });
    expect(() => moveItems(ctx, system, [getRow(ctx, c)!], w.dst, "merge")).toThrow(/another board/);
  });
});

describe("mergeItems", () => {
  it("copies the items into the target (the source stays), matches groups by name, and refuses another workspace", () => {
    const w = world();
    const g = (db.insert("board_group", { id: uid(), board_id: w.src.id, name: "Open", position: 0, created_at: T0, updated_at: T0 }) as { id: string }).id;
    db.insert("board_group", { id: uid(), board_id: w.dst.id, name: "open", position: 1, created_at: T0, updated_at: T0 });
    const a = addRow(w.src, { [w.s.name]: "A", [w.s.extra]: "x" }, { group_id: g });
    const rows = [getRow(ctx, a)!];
    const preview = mergeItems(ctx, system, w.src, rows, w.dst, "existing", { preview: true });
    expect(preview).toMatchObject({ count: 1, groups: [], row_ids: [] });
    const done = mergeItems(ctx, system, w.src, rows, w.dst, "existing") as { row_ids: string[] };
    expect(done.row_ids).toHaveLength(1);
    const copy = getRow(ctx, done.row_ids[0]) as Row;
    expect(copy.board_id).toBe(w.dst.id);
    expect(copy.data[w.t.name]).toBe("A");
    expect(db.value("SELECT name FROM board_group WHERE id = ?", copy.group_id)).toBe("open");
    expect(getRow(ctx, a)!.board_id).toBe(w.src.id);
    const other = board(workspace(), "Elsewhere");
    expect(() => mergeItems(ctx, system, w.src, rows, other, "merge")).toThrow(/same workspace/);
  });
});
