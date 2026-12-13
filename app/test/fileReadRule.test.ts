/** The read rule of a file in a long text (AUTH-1): only the forms that the write check reads (`{{file:<id>}}` and
 *  `/api/v1/files/<id>`) make a row "show" a file. A bare id in the text gives no access. */
import { describe, expect, it } from "vitest";
import type { StoredFile } from "../src/models";
import { PRIVATE } from "../src/models";
import { actor } from "../src/services/actor";
import { canReadFile } from "../src/services/files";
import { T0, addRow, board, ctx, db, field, seed, uid } from "./rowQueryWorld";

function file(ws: string, by: string): StoredFile {
  const id = uid();
  db.insert("stored_file", { id, workspace_id: ws, storage_key: `${ws}/${id}`, filename: "a.pdf", content_type: "application/pdf", size: 1,
    uploaded_by: by, created_at: T0, updated_at: T0 });
  return db.get<StoredFile>("stored_file", id)!;
}

describe("a file in a long text (AUTH-1)", () => {
  it("is readable only through a token or an address, never through a bare id", () => {
    const w = seed(4);
    const [owner, other] = w.users;
    // A private board of the owner holds the file; the other member cannot see that board.
    const hidden = board(w.ws, "Private", { visibility: PRIVATE, created_by: owner });
    const notes = field(hidden, "Notes", "long_text");
    const f = file(w.ws, owner);
    addRow(hidden, { [notes]: `{{file:${f.id}}}` });
    const me = actor({ type: "user", user_id: other, label: "O" });
    expect(canReadFile(ctx, f, me)).toBe(false);

    // The other member writes the bare id into a row of a board that they can see.
    const own = addRow(w.main, { [w.f.notes]: `see ${f.id} and ${f.id.toUpperCase()}` });
    ctx.info.clear();
    expect(canReadFile(ctx, f, me, own)).toBe(false);
    expect(canReadFile(ctx, f, me)).toBe(false);

    // The forms that the write check reads still count (the write checks the writer's access to the file).
    const shown = addRow(w.main, { [w.f.notes]: `![a](/api/v1/files/${f.id.toUpperCase()})` });
    ctx.info.clear();
    expect(canReadFile(ctx, f, me, shown)).toBe(true);
    db.run('DELETE FROM "row" WHERE id = ?', shown);
    const token = addRow(w.main, { [w.f.notes]: `x {{file:${f.id}}} y` });
    ctx.info.clear();
    expect(canReadFile(ctx, f, me)).toBe(true);
    expect(canReadFile(ctx, f, me, token)).toBe(true);
  });
});
