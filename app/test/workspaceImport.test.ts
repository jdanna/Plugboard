/** Import → Another workspace (src/services/workspaceImport/): who can import from where, what a copy holds, and the
 *  slices, the limits and the undo of its job (run by the real job runner, src/jobs.ts `runDue`). The source and the
 *  target are in the same database here; test/saas/workspaceImportCells.test.ts has them in two objects. The test
 *  database has no real transactions (test/sqlite.ts), so a rollback is not tested here. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PASSES, runDue } from "../src/jobs";
import type { Board } from "../src/models";
import { type Actor, actor } from "../src/services/actor";
import { Invalid, NotFound } from "../src/services/errors";
import { MARK, derive, startImport, testing } from "../src/services/workspaceImport/importer";
import { type ImportRun, getRun, saveRun } from "../src/services/workspaceImport/runs";
import { callerOf, sourcePages, sourceWorkspaces } from "../src/services/workspaceImport/source";
import { type FakeBucket, bucket } from "./bucket";
import { T0, addRow, board, ctx, db, field, seed, uid } from "./rowQueryWorld";

type World = ReturnType<typeof seed> & {
  target: string;
  files: FakeBucket;
  fileId: string;
  fileField: string;
  notebook: string;
  pane: string;
  folder: string;
  automation: string;
  view: string;
};

const ALL = { comments: true, files: true, automations: true };
const runner = { ctx: () => ctx, after: () => undefined };
const savedPasses = new Map(PASSES);
let slices: string[] = [];
let before: ((phase: string) => void) | null = null;

beforeEach(() => {
  PASSES.clear();
  slices = [];
  before = null;
  testing.before = (phase) => {
    slices.push(phase);
    before?.(phase);
  };
});

afterEach(() => {
  for (const [k, v] of savedPasses) PASSES.set(k, v);
  testing.before = undefined;
});

const count = (sql: string, ...params: unknown[]) => Number(db.value(sql, ...(params as never[])));
const waiting = () => count("SELECT COUNT(*) FROM job WHERE kind LIKE 'workspace_import%' AND status IN ('pending', 'running')");

/** Ring the alarm until the import's jobs (the import, then an undo) have no work left. */
async function drive(): Promise<number> {
  let alarms = 0;
  for (; waiting() && alarms < 500; alarms++) {
    db.run("DELETE FROM job WHERE kind = 'draw_previews'");
    db.run("UPDATE job SET run_at = ? WHERE status = 'pending' AND kind LIKE 'workspace_import%'", new Date().toISOString());
    await runDue(runner);
  }
  return alarms;
}

const addMember = (ws: string, user: string, role = "member", extra: Record<string, unknown> = {}) =>
  db.insert("workspace_member", { id: uid(), workspace_id: ws, user_id: user, role, created_at: T0, ...extra }) as { id: string };

function addUser(name: string): string {
  const id = uid();
  db.insert("user", { id, name, email: `${name.toLowerCase()}@x.test`, emailVerified: 1, createdAt: T0, updatedAt: T0 });
  return id;
}

/** The seeded workspace (the source) with comments, a file, a view, an automation, a folder, a notebook and a pane;
 *  and a second workspace (the target) where Ana and Cara are members and Ben and Dan are not. */
function setup(n = 30): World {
  const w = seed(n);
  db.run("INSERT INTO seq (name, value) SELECT 'row_number', MAX(number) FROM \"row\" WHERE true ON CONFLICT(name) DO UPDATE SET value = excluded.value");
  const files = bucket();
  (ctx.env as unknown as { FILES: FakeBucket }).FILES = files;
  const target = uid();
  db.insert("workspace", { id: target, name: "Target", created_at: T0, updated_at: T0 });
  addMember(target, w.users[0]);
  addMember(target, w.users[2], "admin");
  // Comments, one a reply.
  const c1 = uid();
  db.insert("row_comment", { id: c1, row_id: w.rows[0], author_id: w.users[1], author_label: "Ben", body: "first", created_at: T0, updated_at: T0 });
  db.insert("row_comment", { id: uid(), row_id: w.rows[0], parent_id: c1, author_id: w.users[0], author_label: "Ana", body: "reply", created_at: T0, updated_at: T0 });
  db.insert("row_comment", { id: uid(), row_id: w.rows[1], author_id: w.users[0], author_label: "Ana", body: "second", created_at: T0, updated_at: T0 });
  // A file in a Files column, and its object.
  const fileField = field(w.main, "Docs", "file");
  const fileId = uid();
  const key = `${w.ws}/${fileId}/report.txt`;
  db.insert("stored_file", { id: fileId, workspace_id: w.ws, storage_key: key, filename: "report.txt", content_type: "text/plain", size: 5, created_at: T0, updated_at: T0 });
  files.objects.set(`t/t/${key}`, { data: new TextEncoder().encode("hello"), contentType: "text/plain", uploaded: new Date() });
  const row = db.one<{ data: Record<string, unknown> }>("row", 'SELECT data FROM "row" WHERE id = ?', w.rows[2])!;
  db.run('UPDATE "row" SET data = ? WHERE id = ?', JSON.stringify({ ...row.data, [fileField]: [{ id: fileId, name: "report.txt", size: 5, content_type: "text/plain", created_at: T0 }] }), w.rows[2]);
  // Everyone in People columns: Ben and Dan are not members of the target.
  const owner = db.one<{ data: Record<string, unknown> }>("row", 'SELECT data FROM "row" WHERE id = ?', w.rows[3])!;
  db.run('UPDATE "row" SET data = ? WHERE id = ?', JSON.stringify({ ...owner.data, [w.f.owner]: [...w.users] }), w.rows[3]);
  const view = uid();
  db.insert("board_view", { id: view, board_id: w.main.id, name: "Open deals", type: "table", config: { filters: [{ field_id: w.f.status }] }, position: 1, created_at: T0, updated_at: T0 });
  const automation = uid();
  db.insert("automation", { id: automation, board_id: w.main.id, name: "Notify", enabled: true, trigger: { type: "item_created" }, conditions: [],
    actions: [{ type: "set_value", field_id: w.f.status, value: "x" }], created_by: w.users[0], created_at: T0, updated_at: T0 });
  const folder = uid();
  db.insert("board_folder", { id: folder, workspace_id: w.ws, name: "Sales", color: "blue", position: 0, visibility: "workspace", created_by: w.users[1], created_at: T0, updated_at: T0 });
  db.run("UPDATE board SET folder_id = ? WHERE id = ?", folder, w.main.id);
  const notebook = uid();
  db.insert("notebook", { id: notebook, workspace_id: w.ws, name: "Plan", body: `See the board ${w.main.id}`, folder_id: folder, created_by: w.users[1], created_at: T0, updated_at: T0 });
  const pane = uid();
  db.insert("pane", { id: pane, workspace_id: w.ws, name: "Overview", widgets: [
    { id: "w1", type: "board_view", board_id: w.main.id, view_id: view, x: 0, y: 0, w: 6, h: 4 },
    { id: "w2", type: "board_view", board_id: w.clients.id, view_id: null, x: 6, y: 0, w: 6, h: 4 },
    { id: "w3", type: "notebook", notebook_id: notebook, x: 0, y: 4, w: 6, h: 4 },
  ], created_by: w.users[1], created_at: T0, updated_at: T0 });
  return { ...w, target, files, fileId, fileField, notebook, pane, folder, automation, view };
}

const ana = (w: World) => actor({ type: "user", user_id: w.users[0], label: "Ana" });

async function run(w: World, who: Actor, chosen: { boards?: string[]; notebooks?: string[]; panes?: string[] }, options = ALL): Promise<ImportRun> {
  const started = await startImport(ctx, who, w.target, w.ws, { boards: chosen.boards ?? [], notebooks: chosen.notebooks ?? [], panes: chosen.panes ?? [] }, options);
  await drive();
  return getRun(ctx, started.id)!;
}

const boardsIn = (ws: string) => db.all<Board>("board", "SELECT * FROM board WHERE workspace_id = ? ORDER BY position", ws);
const byName = (ws: string, name: string) => boardsIn(ws).find((b) => b.name === name)!;
const columnsOf = (boardId: string) => db.raw<{ name: string; type: string }>("SELECT name, type FROM field WHERE board_id = ? ORDER BY position, name", boardId).map((f) => `${f.name}:${f.type}`);
const liveRows = (boardId: string) => count('SELECT COUNT(*) FROM "row" WHERE board_id = ? AND deleted_at IS NULL', boardId);

describe("the workspaces a person can import from", () => {
  it("are the other workspaces they are a member of; a key limited to one workspace has none", () => {
    const w = setup();
    expect(sourceWorkspaces(ctx, w.target, ana(w)).map((s) => s.id)).toEqual([w.ws]);
    expect(sourceWorkspaces(ctx, w.ws, ana(w)).map((s) => s.id)).toEqual([w.target]);
    const eve = addUser("Eve");
    addMember(w.target, eve);
    expect(sourceWorkspaces(ctx, w.target, actor({ type: "user", user_id: eve, label: "Eve" }))).toEqual([]);
    const key = actor({ type: "api", user_id: w.users[0], label: "Ana · script", workspace_scope: w.target });
    expect(sourceWorkspaces(ctx, w.target, key)).toEqual([]);
  });

  it("refuse a person who is not a member of the source, and a key limited to the target", async () => {
    const w = setup();
    const eve = addUser("Eve");
    addMember(w.target, eve);
    const asEve = actor({ type: "user", user_id: eve, label: "Eve" });
    expect(() => sourcePages(ctx, w.ws, callerOf(asEve))).toThrow(NotFound);
    await expect(startImport(ctx, asEve, w.target, w.ws, { boards: [w.main.id], notebooks: [], panes: [] }, ALL)).rejects.toThrow(NotFound);
    const key = actor({ type: "api", user_id: w.users[0], label: "Ana · script", workspace_scope: w.target });
    await expect(startImport(ctx, key, w.target, w.ws, { boards: [w.main.id], notebooks: [], panes: [] }, ALL)).rejects.toThrow(NotFound);
    // A viewer of the target cannot make pages there.
    const vic = addUser("Vic");
    addMember(w.target, vic, "viewer");
    addMember(w.ws, vic);
    await expect(startImport(ctx, actor({ type: "user", user_id: vic, label: "Vic" }), w.target, w.ws, { boards: [w.main.id], notebooks: [], panes: [] }, ALL))
      .rejects.toThrow("Requires member access");
    expect(count("SELECT COUNT(*) FROM job WHERE kind = 'workspace_import'")).toBe(0);
  });

  it("list only the pages the person can see: a restricted member sees the pages granted, nobody sees another's private board", async () => {
    const w = setup();
    const secret = board(w.ws, "Ben's notes", { visibility: "private", created_by: w.users[1] });
    field(secret, "Name", "text", {}, true);
    const all = sourcePages(ctx, w.ws, callerOf(ana(w)));
    expect(all.boards.map((b) => b.name).sort()).toEqual(["Clients", "Deals"]);
    expect(all.notebooks.map((p) => p.id)).toEqual([w.notebook]);
    expect(all.panes.map((p) => p.id)).toEqual([w.pane]);
    expect(all.folders.map((f) => f.id)).toEqual([w.folder]);
    expect(all.boards.find((b) => b.id === w.main.id)).toMatchObject({ folder_id: w.folder, items: w.rows.length, partial: false, private: false });
    // Ben sees his private board.
    expect(sourcePages(ctx, w.ws, callerOf(actor({ type: "user", user_id: w.users[1], label: "Ben" }))).boards.map((b) => b.name)).toContain("Ben's notes");
    await expect(startImport(ctx, ana(w), w.target, w.ws, { boards: [secret.id], notebooks: [], panes: [] }, ALL)).rejects.toThrow(NotFound);

    // Cara: restricted in the source to the board Clients.
    const m = db.one<{ id: string }>("workspace_member", "SELECT id FROM workspace_member WHERE workspace_id = ? AND user_id = ?", w.ws, w.users[2])!;
    db.run("UPDATE workspace_member SET restricted = 1 WHERE id = ?", m.id);
    db.insert("member_access", { member_id: m.id, page_type: "board", page_id: w.clients.id, view_ids: null });
    ctx.info.clear();
    const cara = actor({ type: "user", user_id: w.users[2], label: "Cara" });
    const seen = sourcePages(ctx, w.ws, callerOf(cara));
    expect(seen.boards.map((b) => b.id)).toEqual([w.clients.id]);
    expect(seen.notebooks).toEqual([]);
    expect(seen.panes).toEqual([]);
    expect(seen.folders).toEqual([]);
    await expect(startImport(ctx, cara, w.target, w.ws, { boards: [w.main.id], notebooks: [], panes: [] }, ALL)).rejects.toThrow(NotFound);
    const r = await run(w, cara, { boards: [w.clients.id] });
    expect(r.status).toBe("done");
    // Cara cannot manage automations of a board she sees with restricted access: none would be copied (Clients has none).
    expect(boardsIn(w.target).map((b) => b.name)).toEqual(["Clients"]);
  });

  it("copies only the views and items that a grant of some views shows", async () => {
    const w = setup();
    const m = db.one<{ id: string }>("workspace_member", "SELECT id FROM workspace_member WHERE workspace_id = ? AND user_id = ?", w.ws, w.users[2])!;
    db.run("UPDATE workspace_member SET restricted = 1 WHERE id = ?", m.id);
    // The view shows the items whose Status is "Done".
    const done = w.opts.status[2].id;
    db.run("UPDATE board_view SET config = ? WHERE id = ?", JSON.stringify({ filters: [{ field_id: w.f.status, op: "eq", value: done }] }), w.view);
    db.insert("member_access", { member_id: m.id, page_type: "board", page_id: w.main.id, view_ids: [w.view] });
    ctx.info.clear();
    const cara = actor({ type: "user", user_id: w.users[2], label: "Cara" });
    const listed = sourcePages(ctx, w.ws, callerOf(cara)).boards;
    expect(listed).toMatchObject([{ id: w.main.id, partial: true }]);
    const r = await run(w, cara, { boards: [w.main.id] });
    expect(r.status).toBe("done");
    const copy = byName(w.target, "Deals");
    expect(db.raw<{ name: string }>("SELECT name FROM board_view WHERE board_id = ?", copy.id).map((v) => v.name)).toEqual(["Open deals"]);
    const want = count(`SELECT COUNT(*) FROM "row" WHERE board_id = ? AND deleted_at IS NULL AND json_extract(data, '$."${w.f.status}"') = ?`, w.main.id, done);
    expect(liveRows(copy.id)).toBe(want);
    expect(want).toBeLessThan(w.rows.length);
    expect(count("SELECT COUNT(*) FROM automation WHERE board_id = ?", copy.id)).toBe(0);
    expect(r.results![0].notes.join(" ")).toContain("only some views");
  });
});

describe("a copy of boards and pages", () => {
  it("holds the folder, columns, groups, views, items, subitems, comments, links, files and automations", async () => {
    const w = setup();
    const r = await run(w, ana(w), { boards: [w.main.id, w.clients.id], notebooks: [w.notebook], panes: [w.pane] });
    expect(r.status).toBe("done");
    expect(r.error).toBeNull();
    expect(slices).toContain("rows");
    const deals = byName(w.target, "Deals"), clients = byName(w.target, "Clients");
    const sub = boardsIn(w.target).find((b) => b.kind === "subitems")!;
    expect(sub.parent_board_id).toBe(deals.id);
    expect(sub.name).toBe("Deals · Subitems");
    expect(boardsIn(w.target).every((b) => !b.name.includes(MARK))).toBe(true);
    // The folder, with the board and the notebook in it.
    const folder = db.one<{ id: string; name: string; created_by: string }>("board_folder", "SELECT * FROM board_folder WHERE workspace_id = ?", w.target)!;
    expect(folder).toMatchObject({ name: "Sales", created_by: w.users[0] });
    expect(deals.folder_id).toBe(folder.id);
    expect(columnsOf(deals.id)).toEqual(columnsOf(w.main.id));
    expect(columnsOf(clients.id)).toEqual(columnsOf(w.clients.id));
    expect(columnsOf(sub.id)).toEqual(columnsOf(w.sub.id));
    expect(db.raw("SELECT name FROM board_group WHERE board_id = ? ORDER BY position", deals.id)).toEqual(db.raw("SELECT name FROM board_group WHERE board_id = ? ORDER BY position", w.main.id));
    expect(liveRows(deals.id)).toBe(liveRows(w.main.id));
    expect(liveRows(sub.id)).toBe(liveRows(w.sub.id));
    expect(liveRows(clients.id)).toBe(liveRows(w.clients.id));
    // Every new id is new.
    expect(count('SELECT COUNT(*) FROM "row" r WHERE r.board_id = ? AND r.id IN (SELECT id FROM "row" WHERE board_id = ?)', deals.id, w.main.id)).toBe(0);
    // The view names the copy's own column.
    const view = db.one<{ config: { filters: { field_id: string }[] } }>("board_view", "SELECT config FROM board_view WHERE board_id = ?", deals.id)!;
    const status = db.value<string>("SELECT id FROM field WHERE board_id = ? AND name = 'Status'", deals.id);
    expect(view.config.filters[0].field_id).toBe(status);
    // Links connect the copies of the items.
    const client = db.value<string>("SELECT id FROM field WHERE board_id = ? AND name = 'Client'", deals.id)!;
    const cfg = db.one<{ config: Record<string, unknown> }>("field", "SELECT config FROM field WHERE id = ?", client)!.config;
    expect(cfg.target_board_id).toBe(clients.id);
    expect(count("SELECT COUNT(*) FROM row_link WHERE field_id = ?", client)).toBe(count("SELECT COUNT(*) FROM row_link WHERE field_id = ?", w.f.client));
    expect(count("SELECT COUNT(*) FROM row_link l JOIN \"row\" t ON t.id = l.target_row_id WHERE l.field_id = ? AND t.board_id != ?", client, clients.id)).toBe(0);
    expect(r.results!.find((x) => x.source_id === w.main.id)!.links).toBe(count("SELECT COUNT(*) FROM row_link WHERE field_id = ?", w.f.client));
    // Subitems keep their parents.
    expect(count('SELECT COUNT(*) FROM "row" s LEFT JOIN "row" p ON p.id = s.parent_row_id WHERE s.board_id = ? AND (p.id IS NULL OR p.board_id != ?)', sub.id, deals.id)).toBe(0);
    // Comments, with the reply under its parent.
    const first = derive(r.id, w.rows[0]);
    expect(db.raw<{ body: string; parent: string | null }>("SELECT c.body, p.body AS parent FROM row_comment c LEFT JOIN row_comment p ON p.id = c.parent_id WHERE c.row_id = ? ORDER BY c.body", first))
      .toEqual([{ body: "first", parent: null }, { body: "reply", parent: "first" }]);
    expect(r.results!.find((x) => x.source_id === w.main.id)!.comments).toBe(3);
    // People: only members of the target.
    const owner = db.value<string>("SELECT id FROM field WHERE board_id = ? AND name = 'Owner'", deals.id)!;
    const people = db.one<{ data: Record<string, unknown> }>("row", 'SELECT data FROM "row" WHERE id = ?', derive(r.id, w.rows[3]))!.data[owner];
    expect(people).toEqual([w.users[0], w.users[2]]);
    expect(r.results!.find((x) => x.source_id === w.main.id)!.notes.join(" ")).toMatch(/left out of People columns/);
    // The file: a new record and a new object with the same bytes; the item names the new record.
    const docs = db.value<string>("SELECT id FROM field WHERE board_id = ? AND name = 'Docs'", deals.id)!;
    const copied = db.one<{ id: string; storage_key: string; workspace_id: string }>("stored_file", "SELECT * FROM stored_file WHERE workspace_id = ?", w.target)!;
    expect(copied.id).not.toBe(w.fileId);
    expect(copied.storage_key).toBe(`${w.target}/${copied.id}/report.txt`);
    expect(new TextDecoder().decode(w.files.objects.get(`t/t/${copied.storage_key}`)!.data)).toBe("hello");
    expect(w.files.objects.has(`t/t/${w.ws}/${w.fileId}/report.txt`)).toBe(true);
    const value = db.one<{ data: Record<string, any> }>("row", 'SELECT data FROM "row" WHERE id = ?', derive(r.id, w.rows[2]))!.data[docs];
    expect(value.map((f: { id: string }) => f.id)).toEqual([copied.id]);
    // Automations start off.
    expect(db.raw("SELECT name, enabled FROM automation WHERE board_id = ?", deals.id)).toEqual([{ name: "Notify", enabled: 0 }]);
    const steps = db.one<{ actions: { field_id: string }[] }>("automation", "SELECT actions FROM automation WHERE board_id = ?", deals.id)!.actions;
    expect(steps[0].field_id).toBe(status);
    // The notebook names the copy of the board; the pane shows the copies.
    const nb = db.one<{ body: string; folder_id: string; name: string }>("notebook", "SELECT * FROM notebook WHERE workspace_id = ?", w.target)!;
    expect(nb).toMatchObject({ name: "Plan", folder_id: folder.id, body: `See the board ${deals.id}` });
    const pane = db.one<{ widgets: Record<string, unknown>[]; name: string }>("pane", "SELECT * FROM pane WHERE workspace_id = ?", w.target)!;
    expect(pane.name).toBe("Overview");
    expect(pane.widgets.map((x) => x.board_id ?? x.notebook_id)).toEqual([deals.id, clients.id, derive(r.id, w.notebook)]);
    expect(pane.widgets[0].view_id).toBe(derive(r.id, w.view));
    // The source did not change.
    expect(boardsIn(w.ws).length).toBe(3);
    // Audit events, the stage and the working state.
    expect(db.raw<{ action: string }>("SELECT action FROM audit_event WHERE workspace_id = ? ORDER BY id", w.target).map((e) => e.action)).toEqual(["import.started", "import.finished"]);
    expect([...w.files.objects.keys()].filter((k) => k.includes("imports/workspace/"))).toEqual([]);
    expect(count("SELECT COUNT(*) FROM _meta WHERE key LIKE 'ws_import_work:%'")).toBe(0);
  });

  it("leaves out a connection to a board that is not copied, the columns that read through it, and the widgets of pages that are not copied", async () => {
    const w = setup();
    const r = await run(w, ana(w), { boards: [w.main.id], panes: [w.pane] });
    expect(r.status).toBe("done");
    const deals = byName(w.target, "Deals");
    const cols = columnsOf(deals.id);
    expect(cols).not.toContain("Client:connection");
    expect(cols).not.toContain("Industry:reference");
    expect(cols).not.toContain("Client size:reference");
    expect(cols.length).toBe(columnsOf(w.main.id).length - 3);
    expect(count("SELECT COUNT(*) FROM row_link l JOIN field f ON f.id = l.field_id WHERE f.board_id = ?", deals.id)).toBe(0);
    expect(r.results![0].notes.join(" ")).toContain("3 columns were left out");
    const pane = db.one<{ widgets: Record<string, unknown>[] }>("pane", "SELECT * FROM pane WHERE workspace_id = ?", w.target)!;
    expect(pane.widgets.map((x) => x.board_id)).toEqual([deals.id]);
    expect(r.results![1].notes.join(" ")).toContain("2 widgets were left out");
  });

  it("links a record column through the target's connection to the same account, never the source's, and wakes it", async () => {
    const w = setup();
    const connect = (ws: string, account: string) => {
      const id = uid();
      db.insert("integration_connection", { id, workspace_id: ws, provider: "quickbooks", name: "QB", status: "connected", credentials: "", tokens: "",
        account_id: account, account_name: account, settings: {}, cursor: {}, webhook_token: `ih_${id}`, next_sync_at: "2099-01-01T00:00:00.000Z",
        created_at: T0, updated_at: T0 });
      return id;
    };
    const source = connect(w.ws, "co1");
    const target = connect(w.target, "co1");
    for (const [name, account] of [["Invoice", "co1"], ["Other", "co3"]]) {
      field(w.main, name, "record", { connection_id: source, provider: "quickbooks", entity: "Invoice", account_id: account });
    }
    const r = await run(w, ana(w), { boards: [w.main.id] });
    expect(r.status).toBe("done");
    const connOf = (name: string) => db.value<string | null>("SELECT json_extract(config, '$.connection_id') FROM field WHERE board_id = ? AND name = ?",
      byName(w.target, "Deals").id, name);
    expect(connOf("Invoice")).toBe(target);
    expect(connOf("Other")).toBeNull(); // the target has no connection to that account: a sign-in takes it over
    expect(db.value<string>("SELECT next_sync_at FROM integration_connection WHERE id = ?", target)! < "2099").toBe(true);
    expect(db.value<string>("SELECT next_sync_at FROM integration_connection WHERE id = ?", source)).toBe("2099-01-01T00:00:00.000Z");
    expect(r.results![0].notes.join(" ")).toContain("It uses this workspace's connection to the same account");
  });

  it("keeps two-way connections between two copied boards", async () => {
    const w = setup(10);
    // A two-way connection Deals → Clients with its mirror column on Clients.
    const there = field(w.clients, "Deals", "connection", { target_board_id: w.main.id, inverse_field_id: null, two_way: true, multiple: true });
    const here = field(w.main, "Account", "connection", { target_board_id: w.clients.id, inverse_field_id: there, two_way: true, multiple: true });
    db.run("UPDATE field SET config = json_set(config, '$.inverse_field_id', ?) WHERE id = ?", here, there);
    db.insert("row_link", { id: uid(), field_id: here, source_row_id: w.rows[0], target_row_id: w.clientRows[0], position: 0, created_at: T0 });
    db.insert("row_link", { id: uid(), field_id: there, source_row_id: w.clientRows[1], target_row_id: w.rows[1], position: 0, created_at: T0 });
    const r = await run(w, ana(w), { boards: [w.main.id, w.clients.id] });
    expect(r.status).toBe("done");
    const a = derive(r.id, here), b = derive(r.id, there);
    expect(db.one<{ config: Record<string, unknown> }>("field", "SELECT config FROM field WHERE id = ?", a)!.config).toMatchObject({ inverse_field_id: b, two_way: true });
    expect(db.one<{ config: Record<string, unknown> }>("field", "SELECT config FROM field WHERE id = ?", b)!.config).toMatchObject({ inverse_field_id: a });
    expect(db.raw("SELECT source_row_id AS s, target_row_id AS t FROM row_link WHERE field_id IN (?, ?) ORDER BY field_id = ?", a, b, b)).toEqual([
      { s: derive(r.id, w.rows[0]), t: derive(r.id, w.clientRows[0]) }, { s: derive(r.id, w.clientRows[1]), t: derive(r.id, w.rows[1]) },
    ]);
  });

  it("leaves out comments, files and automations when asked, and makes a private page private to the person who imports", async () => {
    const w = setup();
    db.run("UPDATE board SET visibility = 'private', folder_id = NULL, created_by = ? WHERE id = ?", w.users[0], w.main.id);
    const r = await run(w, ana(w), { boards: [w.main.id] }, { comments: false, files: false, automations: false });
    expect(r.status).toBe("done");
    const deals = byName(w.target, "Deals");
    expect(deals).toMatchObject({ visibility: "private", created_by: w.users[0] });
    expect(count("SELECT COUNT(*) FROM row_comment c JOIN \"row\" r ON r.id = c.row_id WHERE r.board_id = ?", deals.id)).toBe(0);
    expect(count("SELECT COUNT(*) FROM automation WHERE board_id = ?", deals.id)).toBe(0);
    expect(count("SELECT COUNT(*) FROM stored_file WHERE workspace_id = ?", w.target)).toBe(0);
    const docs = db.value<string>("SELECT id FROM field WHERE board_id = ? AND name = 'Docs'", deals.id)!;
    expect(db.one<{ data: Record<string, unknown> }>("row", 'SELECT data FROM "row" WHERE id = ?', derive(r.id, w.rows[2]))!.data[docs]).toBeUndefined();
  });

  it("refuses a board over the row limit, more pages than the limit, and a second import while one runs", async () => {
    const w = setup(5);
    const big = board(w.ws, "Big");
    const name = field(big, "Name", "text", {}, true);
    db.run(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 10001)
            INSERT INTO "row" (id, number, board_id, position, data, created_at, updated_at)
            SELECT printf('10000000-0000-4000-8000-%012d', i), 100000 + i, ?, i, json_object(?, 'x'), ?, ? FROM n`, big.id, name, T0, T0);
    await expect(startImport(ctx, ana(w), w.target, w.ws, { boards: [big.id], notebooks: [], panes: [] }, ALL)).rejects.toThrow(Invalid);
    await expect(startImport(ctx, ana(w), w.target, w.ws, { boards: Array.from({ length: 101 }, () => uid()), notebooks: [], panes: [] }, ALL)).rejects.toThrow("Up to 100");
    await startImport(ctx, ana(w), w.target, w.ws, { boards: [w.clients.id], notebooks: [], panes: [] }, ALL);
    await expect(startImport(ctx, ana(w), w.target, w.ws, { boards: [w.clients.id], notebooks: [], panes: [] }, ALL)).rejects.toThrow("already running");
    await drive();
  });

  it("refuses files over the plan's storage", async () => {
    const w = setup(5);
    db.setMeta("entitlements", { plan: "x", storage_bytes: 3, features: {} });
    const r = await run(w, ana(w), { boards: [w.main.id] });
    expect(r.status).toBe("failed");
    expect(r.error).toMatch(/GB of files/);
    expect(r.undone).toBe(true);
    expect(boardsIn(w.target)).toEqual([]);
  });

  it("removes what a failed import made, files and stage included", async () => {
    const w = setup();
    before = (phase) => {
      if (phase === "links") throw new Invalid("The test stops the import");
    };
    const r = await run(w, ana(w), { boards: [w.main.id, w.clients.id], notebooks: [w.notebook], panes: [w.pane] });
    expect(r.status).toBe("failed");
    expect(r.error).toBe("The test stops the import");
    expect(r.undone).toBe(true);
    expect(boardsIn(w.target)).toEqual([]);
    expect(count('SELECT COUNT(*) FROM "row" WHERE board_id NOT IN (SELECT id FROM board)')).toBe(0);
    for (const t of ["notebook", "pane", "board_folder", "stored_file"]) expect(count(`SELECT COUNT(*) FROM ${t} WHERE workspace_id = ?`, w.target)).toBe(0);
    expect([...w.files.objects.keys()].filter((k) => k.startsWith(`t/t/${w.target}/`) || k.includes("imports/workspace/"))).toEqual([]);
    expect(count("SELECT COUNT(*) FROM _meta WHERE key LIKE 'ws_import_work:%'")).toBe(0);
    expect(db.raw<{ action: string }>("SELECT action FROM audit_event WHERE workspace_id = ? ORDER BY id", w.target).map((e) => e.action)).toEqual(["import.started", "import.failed"]);
    // The source did not change.
    expect(boardsIn(w.ws).length).toBe(3);
    // The next import of the same person works.
    before = null;
    expect((await run(w, ana(w), { boards: [w.clients.id] })).status).toBe("done");
  });

  it("runs again after a stop of the Worker in a slice, with the same result", async () => {
    const w = setup();
    let stopped = false;
    before = (phase) => {
      if (phase === "rows" && !stopped) {
        stopped = true;
        throw new Error("the Worker stopped");
      }
    };
    const r = await run(w, ana(w), { boards: [w.main.id, w.clients.id] });
    expect(stopped).toBe(true);
    expect(r.status).toBe("done");
    expect(liveRows(byName(w.target, "Deals").id)).toBe(liveRows(w.main.id));
  });
});

describe("a change of the person's access while the import runs", () => {
  const deactivate = (user: string) =>
    db.run("INSERT INTO user_setting (user_id, deactivated_at, updated_at) VALUES (?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET deactivated_at = excluded.deactivated_at", user, T0, T0);
  const nothingLeft = (w: World) => {
    expect(boardsIn(w.target)).toEqual([]);
    for (const t of ["notebook", "pane", "board_folder", "stored_file"]) expect(count(`SELECT COUNT(*) FROM ${t} WHERE workspace_id = ?`, w.target)).toBe(0);
    expect([...w.files.objects.keys()].filter((k) => k.startsWith(`t/t/${w.target}/`) || k.includes("imports/workspace/"))).toEqual([]);
  };

  it("stops and removes the import of a person who is deactivated after the pages exist", async () => {
    const w = setup();
    before = (phase) => {
      if (phase === "rows") deactivate(w.users[0]);
    };
    const r = await run(w, ana(w), { boards: [w.main.id, w.clients.id], notebooks: [w.notebook] });
    expect(r.status).toBe("failed");
    expect(r.error).toMatch(/deactivated/);
    expect(r.undone).toBe(true);
    nothingLeft(w);
  });

  it("goes on as the owner who takes over from a deactivated person (services/handOver.ts)", async () => {
    const w = setup();
    // Cara is an owner, admin of the target and a member of the source.
    db.run("INSERT INTO user_setting (user_id, superadmin, updated_at) VALUES (?, 1, ?)", w.users[2], T0);
    before = (phase) => {
      if (phase === "rows") deactivate(w.users[0]);
    };
    const r = await run(w, ana(w), { boards: [w.main.id, w.clients.id], notebooks: [w.notebook] });
    expect(r.status).toBe("done");
    expect(r.user).toBe(w.users[2]);
    expect(liveRows(byName(w.target, "Deals").id)).toBe(liveRows(w.main.id));
  });

  it("stops and removes the import of a deactivated person whose access to the source was limited", async () => {
    const w = setup();
    db.run("INSERT INTO user_setting (user_id, superadmin, updated_at) VALUES (?, 1, ?)", w.users[2], T0);
    before = (phase) => {
      if (phase !== "rows") return;
      // Ana now sees one view of Deals only: the owner would copy every row, view and automation.
      const m = db.value<string>("SELECT id FROM workspace_member WHERE workspace_id = ? AND user_id = ?", w.ws, w.users[0])!;
      if (db.value("SELECT restricted FROM workspace_member WHERE id = ?", m) === 1) return;
      db.run("UPDATE workspace_member SET restricted = 1 WHERE id = ?", m);
      const view = db.value<string>("SELECT id FROM board_view WHERE board_id = ? LIMIT 1", w.main.id) ?? null;
      db.insert("member_access", { member_id: m, page_type: "board", page_id: w.main.id, view_ids: view ? [view] : [] });
      ctx.info.clear();
      deactivate(w.users[0]);
    };
    const r = await run(w, ana(w), { boards: [w.main.id, w.clients.id], notebooks: [w.notebook] });
    expect(r.status).toBe("failed");
    expect(r.undone).toBe(true);
    expect(r.user).toBe(w.users[0]);
    nothingLeft(w);
    const detail = JSON.parse(db.value<string>("SELECT detail FROM audit_event WHERE action = 'user.handed_over'")!);
    expect(detail).toMatchObject({ imports_stopped: 1, imports: 0 });
  });

  it("refuses a deactivated person in the source", () => {
    const w = setup(5);
    deactivate(w.users[0]);
    expect(() => sourcePages(ctx, w.ws, callerOf(ana(w)))).toThrow(/deactivated/);
  });

  it.each(["leave", "viewer"])("stops and removes the import of a person who leaves the target, or becomes a viewer there (%s)", async (change) => {
    {
      const w = setup();
      before = (phase) => {
        if (phase !== "rows") return;
        if (change === "leave") db.run("DELETE FROM workspace_member WHERE workspace_id = ? AND user_id = ?", w.target, w.users[0]);
        else db.run("UPDATE workspace_member SET role = 'viewer' WHERE workspace_id = ? AND user_id = ?", w.target, w.users[0]);
        ctx.info.clear();
      };
      const r = await run(w, ana(w), { boards: [w.main.id, w.clients.id], panes: [w.pane] });
      expect(r.status).toBe("failed");
      expect(r.undone).toBe(true);
      nothingLeft(w);
    }
  });

  it("stops at the next board when the person loses a board of the source before it is read", async () => {
    const w = setup();
    before = (phase) => {
      if (phase === "read" && slices.length === 2) db.run("UPDATE board SET visibility = 'private', created_by = ? WHERE id = ?", w.users[1], w.clients.id);
      ctx.info.clear();
    };
    const r = await run(w, ana(w), { boards: [w.main.id, w.clients.id] });
    expect(r.status).toBe("failed");
    expect(r.error).toBe("Board not found");
    expect(r.undone).toBe(true);
    nothingLeft(w);
  });
});

describe("the next import of the same person", () => {
  it("deletes the copies in storage of a finished run, and has the files of a run that was not removed checked again", async () => {
    const w = setup();
    const done = await run(w, ana(w), { boards: [w.clients.id] });
    expect(done.status).toBe("done");
    // A copy that the end of the run could not delete.
    w.files.objects.set(`t/t/imports/workspace/${done.id}/b/x/rows.json`, { data: new TextEncoder().encode("[]"), contentType: "application/json", uploaded: new Date() });

    // A run that failed in the step that makes the pages, and whose removal never ran.
    let id = "";
    before = (phase) => {
      if (phase !== "structure") return;
      // The run is marked failed without its removal (as when the removal ran out of attempts).
      saveRun(ctx, { ...getRun(ctx, id)!, status: "failed", undone: false });
      throw new Invalid("The test stops the import");
    };
    id = (await startImport(ctx, ana(w), w.target, w.ws, { boards: [w.main.id], notebooks: [], panes: [] }, ALL)).id;
    await drive();
    expect(getRun(ctx, id)).toMatchObject({ status: "failed", undone: false });
    const copied = derive(id, w.fileId);
    expect(db.one<{ needs_check: number }>("stored_file", "SELECT needs_check FROM stored_file WHERE id = ?", copied)).toMatchObject({ needs_check: false });

    before = null;
    expect((await run(w, ana(w), { boards: [w.clients.id] })).status).toBe("done");
    expect(db.one<{ needs_check: number }>("stored_file", "SELECT needs_check FROM stored_file WHERE id = ?", copied)).toMatchObject({ needs_check: true });
    expect([...w.files.objects.keys()].filter((k) => k.includes(`imports/workspace/${done.id}/`) || k.includes(`imports/workspace/${id}/`))).toEqual([]);
  });
});
