/** PERF-4: a change of a person's name gives a new version only to the boards whose kept values can show a name
 *  (src/services/computed.ts `invalidateNames`), and the kept values of those boards still follow the new name. */
import { describe, expect, it } from "vitest";
import { backfill, invalidateNames } from "../src/services/computed";
import { T0, addRow, board, ctx, db, field, uid } from "./rowQueryWorld";

const MEMBER = "b.workspace_id IN (SELECT workspace_id FROM workspace_member WHERE user_id = ?)";
const cv = (id: string) => Number(db.value("SELECT computed_version FROM board WHERE id = ?", id));

function world() {
  const user = uid();
  db.insert("user", { id: user, name: "Ana", email: "ana@x.test", emailVerified: 1, createdAt: T0, updatedAt: T0 });
  const ws = uid(), other = uid();
  for (const w of [ws, other]) db.insert("workspace", { id: w, name: "W", created_at: T0, updated_at: T0 });
  db.insert("workspace_member", { id: uid(), workspace_id: ws, user_id: user, role: "member", created_at: T0 });
  const people = board(ws, "Tasks");
  field(people, "Name", "text", {}, true);
  const owner = field(people, "Owner", "people");
  const created = board(ws, "Log");
  field(created, "Name", "text", {}, true);
  field(created, "By", "created_by");
  const plain = board(ws, "Plain");
  field(plain, "Name", "text", {}, true);
  // Reads the Tasks board: a lookup can show the owner's name.
  const reader = board(ws, "Reader");
  field(reader, "Name", "text", {}, true);
  field(reader, "Task", "connection", { target_board_id: people.id, multiple: true });
  // Another workspace, where the person is not a member.
  const away = board(other, "Away");
  field(away, "Owner", "people");
  return { user, people, owner, created, plain, reader, away };
}

describe("a change of a name", () => {
  it("gives a new version only to the boards that show names and the boards that read from them", () => {
    const w = world();
    const before = Object.fromEntries(["people", "created", "plain", "reader", "away"].map((k) => [k, cv((w as any)[k].id)]));
    const got = invalidateNames(ctx, MEMBER, w.user);
    expect(got).toEqual(new Set([w.people.id, w.created.id, w.reader.id]));
    expect(cv(w.people.id)).toBe(before.people + 1);
    expect(cv(w.created.id)).toBe(before.created + 1);
    expect(cv(w.reader.id)).toBe(before.reader + 1);
    expect(cv(w.plain.id)).toBe(before.plain);
    expect(cv(w.away.id)).toBe(before.away);
  });

  it("still brings the search text of a People board to the new name", () => {
    const w = world();
    const row = addRow(w.people, { [w.owner]: [w.user] });
    backfill(ctx, 10_000);
    expect(String(db.value('SELECT search_text FROM "row" WHERE id = ?', row))).toContain("ana");
    db.run('UPDATE "user" SET name = ? WHERE id = ?', "Beatrix", w.user);
    invalidateNames(ctx, MEMBER, w.user);
    backfill(ctx, 10_000);
    expect(String(db.value('SELECT search_text FROM "row" WHERE id = ?', row))).toContain("beatrix");
  });
});
