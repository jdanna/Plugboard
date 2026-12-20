/** A board restored from a snapshot (src/backups/restore.ts): as a copy, and in place. The snapshot is a real export of
 *  the seeded world, read back through its index. */
import { describe, expect, it } from "vitest";
import { writeFullExport } from "../src/backups/export";
import { type BoardSnapshot, applyBoard, listBoards, readBoard } from "../src/backups/restore";
import { r2Source } from "../src/backups/sources";
import type { Activity } from "../src/models";
import { withTexts } from "../src/services/activity";
import { actor } from "../src/services/actor";
import { type FakeBucket, bucket } from "./bucket";
import { T0, addRow, board, ctx, db, field, link, seed, uid } from "./rowQueryWorld";

type World = ReturnType<typeof seed>;

async function snapshot(w: World, opts: { history?: boolean } = {}): Promise<BoardSnapshot> {
  (ctx.env as unknown as { FILES: FakeBucket }).FILES = bucket();
  Object.assign(ctx.tenant, { slug: "acme", origin: "https://acme.example" });
  // The seed numbers its items by itself; the counter the app uses must be past them, as it is in a real database.
  db.run("INSERT INTO seq (name, value) SELECT 'row_number', MAX(number) FROM \"row\" WHERE true ON CONFLICT(name) DO UPDATE SET value = excluded.value");
  await writeFullExport(ctx, { includeFiles: false, folder: "exports/nightly/" });
  const source = r2Source(ctx, "nightly", "exports/nightly/", ["nightly"]);
  const archive = (await source.open((await source.list())[0].id.split(".")[1]))!;
  expect((await listBoards(archive, w.ws)).map((b) => b.id).sort()).toEqual([w.main.id, w.clients.id, w.sub.id].sort());
  return readBoard(archive, w.ws, w.main.id, opts);
}

const me = (w: World) => actor({ type: "user", user_id: w.users[0], label: "Ana" });

/** A board's content without its ids: columns by name, each item's values by column name, its links and subitems. */
function content(boardId: string) {
  const fields = db.raw<{ id: string; name: string; type: string }>("SELECT id, name, type FROM field WHERE board_id = ? ORDER BY position, name", boardId);
  const names = new Map(fields.map((f) => [f.id, f.name]));
  const rows = db.all<{ id: string; title: string; data: Record<string, unknown>; position: number; deleted_at: string | null }>("row",
    'SELECT id, title, data, position, deleted_at FROM "row" WHERE board_id = ? ORDER BY position, created_at, title', boardId);
  return {
    columns: fields.map((f) => `${f.name}:${f.type}`),
    groups: db.raw<{ name: string }>("SELECT name FROM board_group WHERE board_id = ? ORDER BY position", boardId).map((g) => g.name),
    items: rows.map((r) => ({
      title: r.title,
      trashed: r.deleted_at !== null,
      values: Object.fromEntries(Object.entries(r.data ?? {}).map(([k, v]) => [names.get(k) ?? k, v]).sort(([a], [b]) => (String(a) < String(b) ? -1 : 1))),
      links: db.raw<{ t: string }>("SELECT target_row_id AS t FROM row_link WHERE source_row_id = ? ORDER BY target_row_id", r.id).map((l) => l.t),
      subitems: db.value<number>('SELECT COUNT(*) FROM "row" WHERE parent_row_id = ?', r.id),
    })),
  };
}

const sound = () => expect(db.raw("PRAGMA foreign_key_check")).toEqual([]);

describe("a board restored as a copy", () => {
  it("has new ids and the same content, beside the board, which does not change", async () => {
    const w = seed(60);
    db.insert("automation", { id: uid(), board_id: w.main.id, name: "A", enabled: true, trigger: { type: "row.created" }, conditions: [],
      actions: [{ type: "set", field_id: w.f.status }], run_count: 3, created_at: T0, updated_at: T0 });
    const before = content(w.main.id);
    const boards = db.value<number>("SELECT COUNT(*) FROM board")!;
    const snap = await snapshot(w);
    const r = db.tx(() => applyBoard(ctx, me(w), w.ws, snap, "copy"));

    expect(r).toMatchObject({ copy: true, items_trashed: 0, links_dropped: 0, columns_dropped: 0, files_missing: 0 });
    expect(r.board_id).not.toBe(w.main.id);
    expect(r.name).toMatch(/^Deals \(restored \d{4}-\d\d-\d\d\)$/);
    expect(db.value<number>("SELECT COUNT(*) FROM board")).toBe(boards + 2); // the copy and its subitems board
    expect(content(r.board_id)).toEqual(before);
    expect(content(w.main.id)).toEqual(before);
    expect(r.counts.items).toBe(60);
    expect(r.counts.subitems).toBe(db.value<number>('SELECT COUNT(*) FROM "row" WHERE board_id = ?', w.sub.id));

    // Nothing of the copy points at the old board: columns, formulas, the subitems board, the automation.
    const copyText = JSON.stringify([
      db.raw("SELECT * FROM field WHERE board_id = ?", r.board_id), db.raw("SELECT * FROM automation WHERE board_id = ?", r.board_id),
      db.raw("SELECT * FROM board WHERE id = ? OR parent_board_id = ?", r.board_id, r.board_id)]);
    for (const id of [w.main.id, w.sub.id, w.f.value, w.f.status, w.f.client]) expect(copyText).not.toContain(id);
    expect(copyText).toContain(w.clients.id); // the connection still reads the Clients board
    expect(db.raw<{ enabled: number; run_count: number }>("SELECT enabled, run_count FROM automation WHERE board_id = ?", r.board_id)).toEqual([{ enabled: 0, run_count: 0 }]);
    const numbers = db.raw<{ number: number }>('SELECT number FROM "row"').map((x) => x.number);
    expect(new Set(numbers).size).toBe(numbers.length);
    sound();
  });

  it("takes the given name, makes a private board's copy private to who restores it, and leaves out what is gone", async () => {
    const w = seed(20);
    db.run("UPDATE board SET visibility = 'private', own_visibility = 1, created_by = ? WHERE id = ?", w.users[1], w.main.id);
    const fileId = uid();
    const files = field(w.main, "Files", "file");
    db.run(`UPDATE "row" SET data = json_set(data, '$."${files}"', json(?)) WHERE id = ?`, JSON.stringify([{ id: fileId, name: "a.pdf", size: 3 }]), w.rows[0]);
    const snap = await snapshot(w);
    // Since the snapshot: a client is deleted for good, and so is the user who made some items.
    const gone = w.clientRows[0];
    const linksToGone = db.value<number>("SELECT COUNT(*) FROM row_link WHERE target_row_id = ?", gone);
    db.run("DELETE FROM row_link WHERE target_row_id = ?", gone);
    db.run('DELETE FROM "row" WHERE id = ?', gone);
    db.run('UPDATE "row" SET created_by = NULL WHERE created_by = ?', w.users[3]);
    db.run("DELETE FROM workspace_member WHERE user_id = ?", w.users[3]);
    db.run('DELETE FROM "user" WHERE id = ?', w.users[3]);

    const r = db.tx(() => applyBoard(ctx, me(w), w.ws, snap, "copy", { name: "Deals, as of Monday" }));
    expect(r.name).toBe("Deals, as of Monday");
    expect(r.links_dropped).toBe(linksToGone);
    expect(r.files_missing).toBe(1); // its record is gone, and a nightly holds no files
    expect(db.one<{ visibility: string; created_by: string }>("board", "SELECT visibility, created_by FROM board WHERE id = ?", r.board_id))
      .toMatchObject({ visibility: "private", created_by: w.users[0] });
    expect(db.value<number>('SELECT COUNT(*) FROM "row" WHERE board_id = ? AND created_by = ?', r.board_id, w.users[3])).toBe(0);
    sound();
  });
});

describe("a board restored in place", () => {
  it("goes back to the snapshot: items changed back and put back, later items to the trash, later columns gone", async () => {
    const w = seed(40);
    db.insert("public_link", { id: uid(), workspace_id: w.ws, kind: "board", board_id: w.main.id, token: "tok", created_by: w.users[0], created_at: T0, updated_at: T0 });
    db.insert("row_comment", { id: uid(), row_id: w.rows[0], body: "then", author_label: "Ana", created_at: T0, updated_at: T0 });
    const before = content(w.main.id);
    const sub = content(w.sub.id);
    const snap = await snapshot(w);

    // Since the snapshot.
    db.run(`UPDATE "row" SET title = 'changed', data = '{}', group_id = NULL WHERE id = ?`, w.rows[1]);
    db.run("DELETE FROM row_link WHERE source_row_id = ?", w.rows[2]);
    db.run('DELETE FROM "row" WHERE parent_row_id = ?', w.rows[2]);
    db.run('DELETE FROM "row" WHERE id = ?', w.rows[2]); // deleted for good
    const later = addRow(w.main, { [w.f.name]: "made later" });
    link(w.f.client, later, w.clientRows[1]);
    const laterField = field(w.main, "Later", "text");
    db.run("DELETE FROM field WHERE id = ?", w.f.email);
    db.run("DELETE FROM board_group WHERE board_id = ?", w.main.id);
    db.run("UPDATE board SET name = 'Renamed', deleted_at = ? WHERE id = ?", T0, w.main.id);
    db.insert("row_comment", { id: uid(), row_id: w.rows[0], body: "later", author_label: "Ben", created_at: "2099-01-01T00:00:00.000Z", updated_at: T0 });

    const r = db.tx(() => applyBoard(ctx, me(w), w.ws, snap, "replace"));
    expect(r).toMatchObject({ board_id: w.main.id, name: "Deals", copy: false, items_trashed: 1, links_dropped: 0, columns_dropped: 0 });

    const after = content(w.main.id);
    expect(after.columns).toEqual(before.columns);
    expect(after.groups).toEqual(before.groups);
    expect(after.items.filter((i) => !i.trashed)).toEqual(before.items);
    expect(after.items.filter((i) => i.trashed).map((i) => i.values.Name)).toEqual(["made later"]);
    expect(content(w.sub.id)).toEqual(sub);
    expect(db.value("SELECT 1 FROM field WHERE id = ?", laterField)).toBeUndefined();
    expect(db.value("SELECT deleted_at FROM board WHERE id = ?", w.main.id)).toBeNull();
    // What the snapshot does not hold stays: the public link. A comment made since goes, the one from then stays.
    expect(db.value<number>("SELECT COUNT(*) FROM public_link WHERE board_id = ?", w.main.id)).toBe(1);
    expect(db.raw<{ body: string }>("SELECT body FROM row_comment WHERE row_id = ?", w.rows[0]).map((c) => c.body)).toEqual(["then"]);
    // The same ids as then, the item that was deleted for good included, with its number.
    expect(db.value<number>('SELECT COUNT(*) FROM "row" WHERE id = ?', w.rows[2])).toBe(1);
    const numbers = db.raw<{ number: number }>('SELECT number FROM "row"').map((x) => x.number);
    expect(new Set(numbers).size).toBe(numbers.length);
    sound();

    // A second time changes nothing more.
    const again = db.tx(() => applyBoard(ctx, me(w), w.ws, snap, "replace"));
    expect(again.items_trashed).toBe(0);
    expect(content(w.main.id).items.filter((i) => !i.trashed)).toEqual(before.items);
  });

  it("leaves an item that was moved to another board since where it is, with its values, subitems and comments", async () => {
    const w = seed(30);
    // An item with subitems and links.
    const x = w.rows.find((id) => db.value<number>('SELECT COUNT(*) FROM "row" WHERE parent_row_id = ?', id)! > 0
      && db.value<number>("SELECT COUNT(*) FROM row_link WHERE source_row_id = ?", id)! > 0)!;
    expect(x).toBeTruthy();
    const snap = await snapshot(w);

    // Since the snapshot: x moves to board B (a move keeps the ids; its subitems go to B's subitems board, its links go).
    const b = board(w.ws, "Other");
    const name = field(b, "Name", "text", {}, true);
    const bSub = board(w.ws, "Other subitems", { kind: "subitems", parent_board_id: b.id });
    db.run("DELETE FROM row_link WHERE source_row_id = ? OR target_row_id = ?", x, x);
    db.run(`UPDATE "row" SET board_id = ?, group_id = NULL, title = 'on B', data = ? WHERE id = ?`, b.id, JSON.stringify({ [name]: "on B" }), x);
    db.run('UPDATE "row" SET board_id = ? WHERE parent_row_id = ?', bSub.id, x);
    const subs = db.value<number>('SELECT COUNT(*) FROM "row" WHERE parent_row_id = ? AND board_id = ?', x, bSub.id);
    db.insert("row_comment", { id: uid(), row_id: x, body: "on B", author_label: "Ben", created_at: "2099-01-01T00:00:00.000Z", updated_at: T0 });

    const r = db.tx(() => applyBoard(ctx, me(w), w.ws, snap, "replace"));
    expect(r.items_elsewhere).toBe(1);
    expect(r.items_trashed).toBe(0);
    const row = db.one<{ board_id: string; title: string; deleted_at: string | null; data: Record<string, unknown> }>("row", 'SELECT board_id, title, deleted_at, data FROM "row" WHERE id = ?', x)!;
    expect(row).toMatchObject({ board_id: b.id, title: "on B", deleted_at: null, data: { [name]: "on B" } });
    expect(db.value<number>('SELECT COUNT(*) FROM "row" WHERE parent_row_id = ? AND board_id = ? AND deleted_at IS NULL', x, bSub.id)).toBe(subs);
    expect(db.raw<{ body: string }>("SELECT body FROM row_comment WHERE row_id = ?", x).map((c) => c.body)).toContain("on B");
    // No column of the restored board links the item that is on B now.
    expect(db.value<number>("SELECT COUNT(*) FROM row_link WHERE source_row_id = ? OR target_row_id = ?", x, x)).toBe(0);
    expect(r.counts.items).toBe(29);
    sound();
  });

  it("brings back a board that was deleted for good, with the ids it had", async () => {
    const w = seed(15);
    const before = content(w.main.id);
    const snap = await snapshot(w);
    for (const b of [w.sub.id, w.main.id]) {
      db.run('DELETE FROM row_link WHERE field_id IN (SELECT id FROM field WHERE board_id = ?)', b);
      for (const t of ['"row"', "field", "board_group", "board_view", "board_preset", "automation"]) db.run(`DELETE FROM ${t} WHERE board_id = ?`, b);
      db.run("DELETE FROM board WHERE id = ?", b);
    }
    const r = db.tx(() => applyBoard(ctx, me(w), w.ws, snap, "replace"));
    expect(r.board_id).toBe(w.main.id);
    expect(content(w.main.id)).toEqual(before);
    expect(db.value("SELECT parent_board_id FROM board WHERE id = ?", w.sub.id)).toBe(w.main.id);
    sound();
  });

  it("gives a board that was deleted for good its history, inbound hooks and public links back", async () => {
    const w = seed(15);
    const sub = db.value<string>('SELECT id FROM "row" WHERE board_id = ? LIMIT 1', w.sub.id)!;
    for (const [row, board] of [[w.rows[0], w.main.id], [w.rows[1], w.main.id], [sub, w.sub.id]]) {
      db.insert("row_activity", { row_id: row, board_id: board, actor_type: "user", actor_id: w.users[0], actor_label: "Ana", action: "updated",
        field_id: w.f.name, field_name: "Name", old_value: { v: "a" }, new_value: { v: "b" }, meta: {}, created_at: T0 });
    }
    // A text column's entry keeps a text that equals its value only once (`text_is_value`): the restore keeps both texts.
    db.insert("row_activity", { row_id: w.rows[2], board_id: w.main.id, actor_type: "user", actor_id: w.users[0], actor_label: "Ana", action: "updated",
      field_id: w.f.name, field_name: "Name", old_value: "before", new_value: "after", old_text: null, new_text: null,
      meta: { field_type: "text", text_is_value: ["old", "new"] }, created_at: T0 });
    const hook = uid();
    db.insert("inbound_hook", { id: hook, board_id: w.main.id, name: "Form", token: "hook-token", mode: "create", config: { map: {} }, enabled: true,
      created_by: w.users[0], created_at: T0, updated_at: T0 });
    db.insert("public_link", { id: uid(), workspace_id: w.ws, kind: "board", board_id: w.main.id, token: "link-token", created_by: w.users[0], created_at: T0, updated_at: T0 });
    const read = () => db.all<Activity>("row_activity", "SELECT * FROM row_activity ORDER BY id").map(withTexts);
    const history = read();
    expect(history[3]).toMatchObject({ old_text: "before", new_text: "after" });
    const snap = await snapshot(w, { history: true });
    expect(snap.activity).toHaveLength(4);
    for (const b of [w.sub.id, w.main.id]) {
      db.run('DELETE FROM row_link WHERE field_id IN (SELECT id FROM field WHERE board_id = ?)', b);
      for (const t of ["inbound_hook", "public_link", '"row"', "field", "board_group", "board_view", "board_preset", "automation"]) db.run(`DELETE FROM ${t} WHERE board_id = ?`, b);
      db.run("DELETE FROM board WHERE id = ?", b);
    }
    db.run("DELETE FROM row_activity"); // the rows' cascade
    db.tx(() => applyBoard(ctx, me(w), w.ws, snap, "replace"));
    expect(read()).toEqual(history);
    expect(db.one<{ token: string; enabled: boolean; config: unknown }>("inbound_hook", "SELECT token, enabled, config FROM inbound_hook WHERE id = ?", hook))
      .toEqual({ token: "hook-token", enabled: true, config: { map: {} } });
    expect(db.value("SELECT token FROM public_link WHERE board_id = ?", w.main.id)).toBe("link-token");
    sound();
  });

  it("does not put history back on a board that still exists, and reads an archive without the newer keys", async () => {
    const w = seed(10);
    db.insert("row_activity", { row_id: w.rows[0], board_id: w.main.id, actor_type: "user", actor_id: w.users[0], action: "updated", meta: {}, created_at: T0 });
    const snap = await snapshot(w, { history: true });
    db.run("DELETE FROM row_activity");
    delete (snap.main as { inbound_hooks?: unknown }).inbound_hooks;
    db.tx(() => applyBoard(ctx, me(w), w.ws, snap, "replace"));
    expect(db.value<number>("SELECT COUNT(*) FROM row_activity")).toBe(0);
    sound();
  });

  it("drops a column that connects to a board that is gone, and its links", async () => {
    const w = seed(15);
    const snap = await snapshot(w);
    const links = db.value<number>("SELECT COUNT(*) FROM row_link WHERE field_id = ?", w.f.client);
    db.run("DELETE FROM row_link WHERE field_id = ?", w.f.client);
    for (const t of ['"row"', "field"]) db.run(`DELETE FROM ${t} WHERE board_id = ?`, w.clients.id);
    db.run("DELETE FROM board WHERE id = ?", w.clients.id);
    const r = db.tx(() => applyBoard(ctx, me(w), w.ws, snap, "replace"));
    expect(r.columns_dropped).toBe(1);
    expect(r.links_dropped).toBe(links);
    expect(db.value("SELECT 1 FROM field WHERE id = ?", w.f.client)).toBeUndefined();
    expect(db.value<string>(`SELECT data FROM "row" WHERE id = ?`, w.rows[0])).not.toContain(w.f.client);
    sound();
  });
});

describe("a restored record column whose connection is gone", () => {
  const connect = (ws: string, account: string, at = T0) => {
    const id = uid();
    db.insert("integration_connection", { id, workspace_id: ws, provider: "quickbooks", name: "QB", status: "connected", credentials: "", tokens: "",
      account_id: account, account_name: account, settings: {}, cursor: {}, webhook_token: `ih_${id}`, created_at: at, updated_at: at });
    return id;
  };
  const record = (b: Parameters<typeof field>[0], name: string, conn: string, account: string) =>
    field(b, name, "record", { connection_id: conn, provider: "quickbooks", entity: "Invoice", account_id: account });
  const connOf = (boardId: string, name: string) =>
    db.value<string | null>("SELECT json_extract(config, '$.connection_id') FROM field WHERE board_id = ? AND name = ?", boardId, name);

  for (const mode of ["copy", "replace"] as const) {
    it(`links through a connection to the same account made before the restore (${mode})`, async () => {
      const w = seed(5);
      const old = connect(w.ws, "co1");
      const kept = connect(w.ws, "co2");
      record(w.main, "Invoice", old, "co1");
      record(w.main, "Other", old, "co3");
      record(w.main, "Live", kept, "co2");
      const snap = await snapshot(w);
      db.run("DELETE FROM integration_connection WHERE id = ?", old);
      // Two connections to the same account: the oldest wins.
      const later = connect(w.ws, "co1", "2026-03-01T00:00:00.000Z");
      const made = connect(w.ws, "co1", "2026-02-01T00:00:00.000Z");
      const r = db.tx(() => applyBoard(ctx, me(w), w.ws, snap, mode));
      expect(connOf(r.board_id, "Invoice")).toBe(made);
      expect(later).not.toBe(made);
      expect(connOf(r.board_id, "Other")).toBe(old); // no connection to that account: it waits for one
      expect(connOf(r.board_id, "Live")).toBe(kept);
      sound();
    });
  }
});
