/** Public links: who may manage a board's form links (follow-up of audit finding B8), and the version a public page polls
 *  (audit finding E8): it changes when what the page shows changes, and only then or when its time bucket ends. */
import { describe, expect, it } from "vitest";
import { matchesTag, target } from "../src/api/routes/publicLinks";
import type { Board, PublicLink } from "../src/models";
import { actor } from "../src/services/actor";
import { settle } from "../src/services/computed";
import { Forbidden, NotFound } from "../src/services/errors";
import * as pl from "../src/services/publicLinks";
import { T0, type World, ctx, db, field, seed, uid } from "./rowQueryWorld";

const person = (id: string) => actor({ type: "user", user_id: id, label: "P" });

function view(b: Board, filters: Record<string, unknown>[] = []): string {
  const id = uid();
  db.insert("board_view", { id, board_id: b.id, name: "V", type: "table", config: { filters }, position: 0, created_at: T0, updated_at: T0 });
  return id;
}

/** Limit `userId` to these pages: board id → view ids (null: every view). */
function restrict(w: World, userId: string, boards: Record<string, string[] | null>): void {
  const m = db.one<{ id: string }>("workspace_member", "SELECT * FROM workspace_member WHERE workspace_id = ? AND user_id = ?", w.ws, userId)!;
  db.run("UPDATE workspace_member SET restricted = 1 WHERE id = ?", m.id);
  for (const [page, views] of Object.entries(boards)) db.insert("member_access", { member_id: m.id, page_type: "board", page_id: page, view_ids: views });
  ctx.info.clear();
}

describe("form links and a member granted some views of a board", () => {
  it("refuses to list, make, change or delete them, and keeps the granted views' links", () => {
    const w = seed(5);
    const granted = view(w.main), other = view(w.main);
    restrict(w, w.users[3], { [w.main.id]: [granted] });
    restrict(w, w.users[2], { [w.main.id]: null });
    // Listing, making, and (through the link's target) changing or deleting a form link all ask `target`.
    expect(() => target(ctx, person(w.users[3]), { board_id: w.main.id })).toThrow(Forbidden);
    expect(target(ctx, person(w.users[3]), { view_id: granted }).kind).toBe("view");
    expect(() => target(ctx, person(w.users[3]), { view_id: other })).toThrow(NotFound);
    // The whole board, granted alone or with the rest of the workspace: forms are allowed.
    expect(target(ctx, person(w.users[2]), { board_id: w.main.id }).kind).toBe("form");
    expect(target(ctx, person(w.users[0]), { board_id: w.main.id }).kind).toBe("form");
  });
});

describe("the version of a public page", () => {
  const NOW = Date.parse("2026-06-01T00:00:00.000Z"); // the start of a time bucket

  function viewLink(w: World): PublicLink {
    const link = { id: uid(), workspace_id: w.ws, token: `tok${uid()}`, kind: "view", board_id: w.main.id, view_id: view(w.main),
      pane_id: null, notebook_id: null, label: null, password_hash: null, form: null, created_by: w.users[0], created_at: T0, updated_at: T0 };
    db.insert("public_link", link);
    return link as unknown as PublicLink;
  }
  const versionOf = (link: PublicLink, now = NOW) => pl.contentVersion(ctx, pl.load(ctx, link), now);

  it("stays the same while nothing changes, and changes with the rows, kept values and columns", () => {
    const w = seed(20);
    const link = viewLink(w);
    let last = versionOf(link);
    expect(versionOf(link)).toBe(last);
    expect(versionOf(link, NOW + 60_000)).toBe(last);
    const changed = () => {
      const v = versionOf(link);
      expect(v).not.toBe(last);
      last = v;
    };

    // A write that does not touch `updated_at` (a column's values cleared, say) still counts.
    db.run(`UPDATE "row" SET data = json_set(data, '$."${w.f.notes}"', 'a much longer text than any the seed wrote') WHERE id = ?`, w.rows[0]);
    changed();
    db.run(`UPDATE "row" SET deleted_at = ? WHERE id = ?`, T0, w.rows[1]);
    changed();
    db.run(`UPDATE "row" SET position = position + 1000 WHERE id = ?`, w.rows[2]);
    changed();

    // A client's new name reaches the deals linked to it through their kept values, not through their own writes.
    const linked = db.raw<{ id: string }>("SELECT target_row_id AS id FROM row_link WHERE field_id = ? LIMIT 1", w.f.client)[0].id;
    db.run(`UPDATE "row" SET data = json_set(data, '$."${w.cf.name}"', 'A client with a much longer name') WHERE id = ?`, linked);
    settle(ctx);
    changed();

    db.run("UPDATE field SET name = 'Deal notes' WHERE id = ?", w.f.notes);
    changed();
    db.run("UPDATE board_group SET name = 'Won' WHERE board_id = ? AND position = 1", w.main.id);
    changed();
  });

  it("changes at least every SAFETY_MS, and every VOLATILE_MS on a board with a volatile column", () => {
    const w = seed(5);
    const link = viewLink(w);
    expect(versionOf(link, NOW + pl.VOLATILE_MS)).toBe(versionOf(link));
    expect(versionOf(link, NOW + pl.SAFETY_MS)).not.toBe(versionOf(link));
    field(w.main, "Age", "formula", { expression: "TODAY()" });
    expect(versionOf(link, NOW + pl.VOLATILE_MS)).not.toBe(versionOf(link));
  });

  it("is matched in If-None-Match as a list or a weak tag", () => {
    expect(matchesTag('"abc"', '"abc"')).toBe(true);
    expect(matchesTag('W/"abc"', '"abc"')).toBe(true);
    expect(matchesTag('"x", W/"abc"', '"abc"')).toBe(true);
    expect(matchesTag('"abcd"', '"abc"')).toBe(false);
    expect(matchesTag(undefined, '"abc"')).toBe(false);
  });
});
