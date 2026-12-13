/** The preview of a change of a column's type (src/services/fields.ts `typeChangeLoss`, `POST /fields/{id}/type-check`):
 *  it counts the values that the change would delete, the same ones that the change deletes, and it writes nothing. */
import { describe, expect, it } from "vitest";
import type { Field } from "../src/models";
import { actor } from "../src/services/actor";
import { Invalid } from "../src/services/errors";
import { FieldService } from "../src/services/fields";
import { T0, addRow, board, ctx, db, field, uid } from "./rowQueryWorld";

const me = actor({ type: "system", label: "test" });
const getField = (id: string) => db.get<Field>("field", id)!;
const values = (boardId: string, fieldId: string) =>
  db.raw<{ v: string | null }>(`SELECT json_extract(data, '$."' || ? || '"') AS v FROM "row" WHERE board_id = ? ORDER BY number`, fieldId, boardId).map((r) => r.v);

function world() {
  const ws = uid();
  db.insert("workspace", { id: ws, name: "W", created_at: T0, updated_at: T0 });
  const b = board(ws, "Deals");
  const name = field(b, "Name", "text", {}, true);
  const notes = field(b, "Notes", "text");
  addRow(b, { [name]: "A", [notes]: "12" });
  addRow(b, { [name]: "B", [notes]: "abc" });
  addRow(b, { [name]: "C" });
  addRow(b, { [name]: "D", [notes]: "3.5" });
  addRow(b, { [name]: "E", [notes]: "not a number" }, { deleted_at: T0 });
  return { b, name, notes };
}

describe("the type change preview", () => {
  it("counts the values that a number column cannot hold, trashed items too", () => {
    const w = world();
    const loss = new FieldService(ctx, me).typeChangeLoss(getField(w.notes), "number", {});
    expect(loss).toEqual({ type: "number", values: 4, lost: 2, lost_in_trash: 1, changed: 0 });
  });

  it("changes nothing", () => {
    const w = world();
    const before = values(w.b.id, w.notes);
    new FieldService(ctx, me).typeChangeLoss(getField(w.notes), "number", {});
    expect(getField(w.notes).type).toBe("text");
    expect(values(w.b.id, w.notes)).toEqual(before);
  });

  it("counts the same values that the change then deletes", () => {
    const w = world();
    const fields = new FieldService(ctx, me);
    const loss = fields.typeChangeLoss(getField(w.notes), "number", {});
    const had = values(w.b.id, w.notes).filter((v) => v !== null).length;
    fields.update(getField(w.notes), { type: "number", config: {} });
    const kept = values(w.b.id, w.notes).filter((v) => v !== null).length;
    expect(had - kept).toBe(loss.lost);
    expect(kept).toBe(loss.values - loss.lost);
  });

  it("counts every value when the new type does not convert", () => {
    const w = world();
    const loss = new FieldService(ctx, me).typeChangeLoss(getField(w.notes), "formula", { expression: "1" });
    expect(loss).toMatchObject({ values: 4, lost: 4, lost_in_trash: 1 });
  });

  it("loses nothing for a type that holds every value, and for the same type", () => {
    const w = world();
    const fields = new FieldService(ctx, me);
    expect(fields.typeChangeLoss(getField(w.notes), "long_text", {})).toMatchObject({ values: 4, lost: 0 });
    expect(fields.typeChangeLoss(getField(w.notes), "text", {})).toMatchObject({ values: 0, lost: 0 });
  });

  it("refuses what the change refuses", () => {
    const w = world();
    const fields = new FieldService(ctx, me);
    expect(() => fields.typeChangeLoss(getField(w.notes), "no_such_type", {})).toThrow(Invalid);
    expect(() => fields.typeChangeLoss(getField(w.name), "checkbox", {})).toThrow(Invalid);
  });

  it("counts the values that the change keeps only in part", () => {
    const ws = uid();
    db.insert("workspace", { id: ws, name: "W", created_at: T0, updated_at: T0 });
    const b = board(ws, "Tasks");
    field(b, "Name", "text", {}, true);
    const opts = [{ id: "o1", label: "Red", color: "red" }, { id: "o2", label: "Blue", color: "blue" }];
    const tags = field(b, "Tags", "multi_select", { options: opts });
    const size = field(b, "Size", "number", { decimals: 2 });
    const note = field(b, "Note", "text");
    addRow(b, { [tags]: ["o1", "o2"], [size]: 3.7, [note]: "3.50" });
    addRow(b, { [tags]: ["o2"], [size]: 4, [note]: "12" });
    const fields = new FieldService(ctx, me);
    expect(fields.typeChangeLoss(getField(tags), "single_select", { options: opts })).toMatchObject({ values: 2, lost: 0, changed: 1 });
    expect(fields.typeChangeLoss(getField(size), "rating", {})).toMatchObject({ values: 2, lost: 0, changed: 1 });
    // A number written as text that the number column keeps whole is no change.
    expect(fields.typeChangeLoss(getField(note), "number", {})).toMatchObject({ values: 2, lost: 0, changed: 0 });
    // A leading zero (a postal code) or more digits than a number holds is content that the number column drops.
    const zip = field(b, "Zip", "text");
    addRow(b, { [zip]: "02134" });
    addRow(b, { [zip]: "007" });
    addRow(b, { [zip]: "12345678901234567890" });
    addRow(b, { [zip]: "0.25" });
    addRow(b, { [zip]: "+4.10" });
    expect(fields.typeChangeLoss(getField(zip), "number", {})).toMatchObject({ values: 5, lost: 0, changed: 3 });
    expect(fields.typeChangeLoss(getField(size), "text", {})).toMatchObject({ values: 2, lost: 0, changed: 0 });
  });
});
