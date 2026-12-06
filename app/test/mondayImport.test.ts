/** The monday.com import (src/services/monday/importer.ts) against a fake monday.com: what comes in, and the limits that
 *  keep one import inside the memory and the time of a Durable Object. The test database has no real transactions
 *  (test/sqlite.ts), so a rollback is not tested here. */
import { describe, expect, it } from "vitest";
import { actor } from "../src/services/actor";
import { LimitReached } from "../src/services/entitlements";
import { BOARDS, ENDPOINT, FORMULAS, ITEMS, ITEMS_WITH_ASSETS, MAX_RESPONSE_BYTES, MondayClient, NEXT_ITEMS, NEXT_ITEMS_WITH_ASSETS,
  SCHEMA, UPDATES, USERS } from "../src/services/monday/client";
import { MARK, MAX_FILE_BYTES, MAX_ITEMS, MAX_UPDATES, importBoards } from "../src/services/monday/importer";
import { type FakeBucket, bucket } from "./bucket";
import { ctx, db, seed } from "./rowQueryWorld";

type Dict = Record<string, any>;

interface Fake {
  boards: Dict[];
  /** board id → items */
  items: Record<string, Dict[]>;
  /** board id → updates */
  updates: Record<string, Dict[]>;
  /** file link → [bytes, send a content-length header] */
  files: Record<string, [Uint8Array, boolean]>;
  /** What happens, in order. */
  log: string[];
  /** Downloads that run at this moment, and the most at one time. */
  active: number;
  most: number;
  /** Called at each request (to look at the database between the steps). */
  onRequest?: (what: string) => void;
}

const json = (data: unknown) => new Response(JSON.stringify({ data }), { headers: { "content-type": "application/json" } });

function fetcher(fake: Fake) {
  return async (input: string, init?: RequestInit): Promise<Response> => {
    if (input !== ENDPOINT) {
      fake.log.push(`GET ${input}`);
      fake.onRequest?.("file");
      const file = fake.files[input];
      if (!file) return new Response("no", { status: 404 });
      fake.active++;
      fake.most = Math.max(fake.most, fake.active);
      const [bytes, declared] = file;
      let sent = 0;
      const body = new ReadableStream<Uint8Array>({
        async pull(c) {
          await new Promise((r) => setTimeout(r, 1));
          if (sent >= bytes.length) {
            fake.active--;
            c.close();
            return;
          }
          c.enqueue(bytes.subarray(sent, sent + 1_000_000));
          sent += 1_000_000;
        },
        cancel() {
          fake.active--;
        },
      });
      return new Response(body, { headers: declared ? { "content-length": String(bytes.length) } : {} });
    }
    const { query, variables } = JSON.parse(String(init!.body)) as { query: string; variables: Dict };
    const page = (all: Dict[], from: number) => ({ cursor: from + variables.limit < all.length ? `${variables.board ?? ""}|${from + variables.limit}` : null, items: all.slice(from, from + variables.limit) });
    if (query === BOARDS) return json({ boards: variables.page === 1 ? fake.boards : [] });
    if (query === USERS) return json({ users: variables.page === 1 ? [{ id: "9", name: "Ana", email: "ana0@x.test" }] : [] });
    if (query === SCHEMA) return json({ boards: fake.boards.filter((b) => variables.ids.includes(b.id)) });
    if (query === ITEMS || query === ITEMS_WITH_ASSETS) {
      fake.log.push(`items ${variables.board}`);
      fake.onRequest?.("items");
      const all = fake.items[variables.board] ?? [];
      return json({ boards: [{ items_page: { ...page(all, 0), cursor: variables.limit < all.length ? `${variables.board}|${variables.limit}` : null } }] });
    }
    if (query === NEXT_ITEMS || query === NEXT_ITEMS_WITH_ASSETS) {
      const [board, from] = String(variables.cursor).split("|");
      const all = fake.items[board] ?? [];
      const at = Number(from);
      return json({ next_items_page: { cursor: at + variables.limit < all.length ? `${board}|${at + variables.limit}` : null, items: all.slice(at, at + variables.limit) } });
    }
    if (query === UPDATES) {
      fake.log.push(`updates ${variables.board} page ${variables.page}`);
      const all = fake.updates[variables.board] ?? [];
      return json({ boards: [{ updates: all.slice((variables.page - 1) * 100, variables.page * 100) }] });
    }
    if (query === FORMULAS) return json({ boards: [{ items_page: { cursor: null, items: [] } }] });
    throw new Error("unexpected query");
  };
}

const text = (id: string, value: string) => ({ id, type: "text", text: value, value: JSON.stringify(value) });

/** Two boards: "Deals" (items in two groups, a text column, a file column, a connection to "Clients") and "Clients". */
function world(deals = 620): Fake {
  const clients = Array.from({ length: 3 }, (_, i) => ({ id: `c${i}`, name: `Client ${i}`, group: { id: "g" }, column_values: [text("city", `City ${i}`)] }));
  const items = Array.from({ length: deals }, (_, i) => ({
    id: `d${i}`, name: `Deal ${i}`, group: { id: i % 2 ? "late" : "early" },
    column_values: [
      text("note", `note ${i}`),
      { id: "client", type: "board_relation", text: "", value: null, linked_item_ids: [`c${i % 3}`], display_value: `Client ${i % 3}` },
      { id: "docs", type: "file", text: "", value: i < 3 ? JSON.stringify({ files: [{ assetId: `a${i}`, name: `f${i}.bin` }] }) : null },
    ],
    assets: i < 3 ? [{ id: `a${i}`, name: `f${i}.bin`, public_url: `https://files.example/f${i}`, file_size: 2_500_000 }] : [],
  }));
  return {
    boards: [
      { id: "100", name: "Deals", type: "board", description: null, items_count: deals,
        groups: [{ id: "early", title: "Early", position: "1" }, { id: "late", title: "Late", position: "2" }],
        columns: [{ id: "name", title: "Name", type: "name", settings: "{}" }, { id: "note", title: "Note", type: "text", settings: "{}" },
          { id: "client", title: "Client", type: "board_relation", settings: JSON.stringify({ boardIds: [200] }) },
          { id: "docs", title: "Docs", type: "file", settings: "{}" }] },
      { id: "200", name: "Clients", type: "board", description: null, items_count: 3, groups: [{ id: "g", title: "All", position: "1" }],
        columns: [{ id: "name", title: "Name", type: "name", settings: "{}" }, { id: "city", title: "City", type: "text", settings: "{}" }] },
    ],
    items: { "100": items, "200": clients },
    updates: { "100": Array.from({ length: 230 }, (_, i) => ({ id: `u${i}`, item_id: `d${i % 5}`, text_body: `update ${i}`, created_at: `2026-01-01T00:${String(i % 60).padStart(2, "0")}:00Z`,
      creator: { name: "Ana" }, replies: i === 0 ? [{ id: "r", text_body: "reply", created_at: "2026-02-01T00:00:00Z", creator: { name: "Bo" } }] : [] })) },
    files: Object.fromEntries([0, 1, 2].map((i) => [`https://files.example/f${i}`, [new Uint8Array(2_500_000).fill(i + 1), i !== 1] as [Uint8Array, boolean]])),
    log: [], active: 0, most: 0,
  };
}

function setup() {
  const w = seed(5);
  // The seed numbers its items by itself; the counter the app uses must be past them, as it is in a real database.
  db.run("INSERT INTO seq (name, value) SELECT 'row_number', MAX(number) FROM \"row\" WHERE true ON CONFLICT(name) DO UPDATE SET value = excluded.value");
  const files = bucket();
  (ctx.env as unknown as { FILES: FakeBucket }).FILES = files;
  const me = actor({ type: "user", user_id: w.users[0], label: "Ana" });
  return { w, files, me };
}

const count = (sql: string, ...params: unknown[]) => Number(db.value(sql, ...(params as never[])));

describe("the monday.com import", () => {
  it("brings boards, items, connections, files and comments, in steps", async () => {
    const { w, files, me } = setup();
    const fake = world();
    const progress: string[] = [];
    // A second "request" that runs when the import pauses: it sees the boards while they fill.
    const seen: number[] = [];
    let timer: ReturnType<typeof setInterval> | null = setInterval(() => {
      const id = db.raw<{ id: string }>("SELECT id FROM board WHERE name = ?", `Deals${MARK}`)[0]?.id;
      if (id) seen.push(count('SELECT COUNT(*) FROM "row" WHERE board_id = ?', id));
    }, 0);
    const results = await importBoards(ctx, me, w.ws, "key", ["100", "200"], { fetcher: fetcher(fake), progress: (m) => progress.push(m) });
    clearInterval(timer);
    timer = null;

    expect(results.map((r) => [r.name, r.items, r.comments, r.files, r.problem_count])).toEqual([["Deals", 620, 231, 3, 0], ["Clients", 3, 0, 0, 0]]);
    const deals = String(results[0].board_id);
    expect(db.value("SELECT name FROM board WHERE id = ?", deals)).toBe("Deals");
    expect(db.value("SELECT name FROM board WHERE id = ?", String(results[1].board_id))).toBe("Clients");
    expect(count("SELECT COUNT(*) FROM board WHERE name LIKE ?", `%${MARK}`)).toBe(0);
    expect(count("SELECT COUNT(*) FROM _meta WHERE key LIKE 'monday_import:%'")).toBe(0);
    expect(count('SELECT COUNT(*) FROM "row" WHERE board_id = ?', deals)).toBe(620);
    expect(db.raw<{ name: string }>("SELECT name FROM board_group WHERE board_id = ? ORDER BY position", deals).map((g) => g.name)).toEqual(["Early", "Late"]);
    // Every item is connected to its client.
    const link = db.raw<{ id: string }>("SELECT id FROM field WHERE board_id = ? AND type = 'connection'", deals)[0].id;
    expect(count("SELECT COUNT(*) FROM row_link WHERE field_id = ?", link)).toBe(620);
    expect(count("SELECT COUNT(*) FROM row_comment")).toBe(231);
    expect(count("SELECT COUNT(*) FROM stored_file")).toBe(3);
    expect(files.objects.size).toBe(3);
    // One file at a time.
    expect(fake.most).toBe(1);
    // The items came in several transactions: another request saw the board with a part of its items.
    expect(seen.some((n) => n > 0 && n < 620)).toBe(true);
    expect(progress).toContain("Adding updates as comments");
  });

  it("deletes what it made when a later step fails, and the stored files", async () => {
    const { w, files, me } = setup();
    const fake = world();
    const boards = count("SELECT COUNT(*) FROM board");
    const rows = count('SELECT COUNT(*) FROM "row"');
    let calls = 0;
    const progress = (m: string) => {
      // The third chunk of items fails.
      if (m.startsWith("Adding items") && ++calls === 3) throw new Error("stop");
    };
    await expect(importBoards(ctx, me, w.ws, "key", ["100", "200"], { fetcher: fetcher(fake), progress })).rejects.toThrow("stop");
    expect(count("SELECT COUNT(*) FROM board")).toBe(boards);
    expect(count('SELECT COUNT(*) FROM "row"')).toBe(rows);
    expect(count("SELECT COUNT(*) FROM stored_file")).toBe(0);
    expect(count("SELECT COUNT(*) FROM _meta WHERE key LIKE 'monday_import:%'")).toBe(0);
    expect(files.objects.size).toBe(0);
  });

  it("puts the boards of an import that stopped with the object in the trash, at the same person's next import", async () => {
    const { w, me } = setup();
    // What an import leaves when the object stops after its first step.
    const left = db.insert("board", { id: "00000000-0000-4000-8000-00000000aaaa", workspace_id: w.ws, name: `Old${MARK}`, kind: "board", position: 99,
      created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z" }) as unknown as { id: string };
    const renamed = db.insert("board", { id: "00000000-0000-4000-8000-00000000bbbb", workspace_id: w.ws, name: "Kept by a person", kind: "board", position: 98,
      created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z" }) as unknown as { id: string };
    db.setMeta("monday_import:dead", { workspace: w.ws, user: me.user_id, boards: [left.id, renamed.id], at: "2026-01-01T00:00:00.000Z" });
    db.setMeta("monday_import:other", { workspace: w.ws, user: w.users[1], boards: [w.main.id], at: "2026-01-01T00:00:00.000Z" });
    const fake = world(4);
    fake.items["100"].forEach((it) => (it.assets = []));
    await importBoards(ctx, me, w.ws, "key", ["200"], { fetcher: fetcher(fake), includeFiles: false });
    expect(db.value("SELECT deleted_at FROM board WHERE id = ?", left.id)).not.toBeNull();
    expect(db.value("SELECT deleted_at FROM board WHERE id = ?", renamed.id)).toBeNull();
    expect(db.meta("monday_import:dead")).toBeUndefined();
    // Another person's entry stays.
    expect(db.meta("monday_import:other")).toBeDefined();
    expect(db.value("SELECT deleted_at FROM board WHERE id = ?", w.main.id)).toBeNull();
  });

  it("leaves out a file over the size limit and lists it, without a download when monday.com gives the size", async () => {
    const { w, files, me } = setup();
    const fake = world(4);
    fake.items["100"][0].assets[0].file_size = MAX_FILE_BYTES + 1;
    // No size from monday.com and no content-length: the download stops at the limit.
    fake.items["100"][1].assets[0].file_size = null;
    fake.files["https://files.example/f1"] = [new Uint8Array(MAX_FILE_BYTES + 2_000_000), false];
    const [deals] = await importBoards(ctx, me, w.ws, "key", ["100", "200"], { fetcher: fetcher(fake) });
    expect(deals.files).toBe(1);
    expect(deals.problem_count).toBe(2);
    expect((deals.problems as { message: string }[]).map((p) => p.message)).toEqual([
      "'f0.bin' wasn't copied: A file is larger than 25 MB, the most that an import copies",
      "'f1.bin' wasn't copied: A file is larger than 25 MB, the most that an import copies"]);
    expect(fake.log).not.toContain("GET https://files.example/f0");
    expect(fake.active).toBe(0);
    expect(files.objects.size).toBe(1);
  });

  it("checks the plan's storage before each file is stored", async () => {
    const { w, files, me } = setup();
    const fake = world(4);
    // Room for two files of 2.5 MB, not for three.
    db.setMeta("entitlements", { storage_bytes: 6_000_000 });
    const boards = count("SELECT COUNT(*) FROM board");
    await expect(importBoards(ctx, me, w.ws, "key", ["100", "200"], { fetcher: fetcher(fake) })).rejects.toThrow(LimitReached);
    expect(fake.log.filter((l) => l.startsWith("GET"))).toEqual(["GET https://files.example/f0", "GET https://files.example/f1"]);
    expect(files.objects.size).toBe(0);
    expect(count("SELECT COUNT(*) FROM board")).toBe(boards);
    // The size monday.com gives can be wrong: the true size is checked too.
    files.objects.clear();
    fake.log.length = 0;
    fake.items["100"].forEach((it) => it.assets.forEach((a: Dict) => (a.file_size = 10)));
    await expect(importBoards(ctx, me, w.ws, "key", ["100", "200"], { fetcher: fetcher(fake) })).rejects.toThrow(LimitReached);
    expect(files.objects.size).toBe(0);
  });

  it("reads a limited number of updates of a board and says so", async () => {
    const { w, me } = setup();
    const fake = world(4);
    fake.updates["100"] = Array.from({ length: MAX_UPDATES + 950 }, (_, i) => ({ id: `u${i}`, item_id: "d0", text_body: `u ${i}`, created_at: "2026-01-01T00:00:00Z", creator: { name: "Ana" }, replies: [] }));
    const [deals] = await importBoards(ctx, me, w.ws, "key", ["100", "200"], { fetcher: fetcher(fake), includeFiles: false });
    expect(deals.comments).toBe(MAX_UPDATES);
    expect((deals.notes as string[]).some((n) => n.includes("up to 5,000 updates"))).toBe(true);
    // 51 pages of 100, not all 60.
    expect(fake.log.filter((l) => l.startsWith("updates 100")).length).toBe(51);
  });

  it("refuses more items than one import holds, and more data than the object can hold", async () => {
    const { w, me } = setup();
    const fake = world(4);
    fake.boards[0].items_count = MAX_ITEMS;
    await expect(importBoards(ctx, me, w.ws, "key", ["100", "200"], { fetcher: fetcher(fake) })).rejects.toThrow("up to 10,000 can be imported at once");
    fake.boards[0].items_count = 4;
    // 17 MB of text in the items of one board.
    fake.items["100"] = Array.from({ length: 1700 }, (_, i) => ({ id: `d${i}`, name: `Deal ${i}`, group: { id: "early" }, column_values: [text("note", "x".repeat(10_000))] }));
    const boards = count("SELECT COUNT(*) FROM board");
    await expect(importBoards(ctx, me, w.ws, "key", ["100", "200"], { fetcher: fetcher(fake) })).rejects.toThrow("too much data to import at once");
    expect(count("SELECT COUNT(*) FROM board")).toBe(boards);
  });
});

describe("the monday.com client", () => {
  it("stops the read of an answer that is too long", async () => {
    let cancelled = false;
    const chunk = new Uint8Array(1_000_000).fill(32);
    const endless = async () => new Response(new ReadableStream<Uint8Array>({
      pull: (c) => c.enqueue(chunk),
      cancel: () => {
        cancelled = true;
      },
    }, { highWaterMark: 0 }));
    const mc = new MondayClient("key", { fetcher: endless });
    await expect(mc.boards()).rejects.toThrow("monday.com sent more data than one answer may hold");
    expect(cancelled).toBe(true);
    expect(MAX_RESPONSE_BYTES).toBe(8 * 1024 * 1024);
  });

  it("downloads a file into one buffer when the length is declared, and refuses a longer one before the body is read", async () => {
    const bytes = new Uint8Array(3_000_000).fill(7);
    let pulled = 0;
    const file = (declared: number | null) => async () => new Response(new ReadableStream<Uint8Array>({
      pull(c) {
        if (pulled >= bytes.length) return c.close();
        c.enqueue(bytes.subarray(pulled, pulled + 500_000));
        pulled += 500_000;
      },
    }, { highWaterMark: 0 }), { headers: declared === null ? {} : { "content-length": String(declared) } });
    for (const declared of [3_000_000, null, 1_000_000, 4_000_000]) {
      pulled = 0;
      const got = await new MondayClient("key", { fetcher: file(declared) }).download("https://files.example/a");
      expect(got.length).toBe(3_000_000);
      expect(got.every((b) => b === 7)).toBe(true);
    }
    pulled = 0;
    await expect(new MondayClient("key", { fetcher: file(3_000_000), maxBytes: 2_000_000 }).download("https://files.example/a")).rejects.toThrow("A file is larger than 1 MB");
    expect(pulled).toBe(0);
    await expect(new MondayClient("key", { fetcher: file(null), maxBytes: 2_000_000 }).download("https://files.example/a")).rejects.toThrow("A file is larger than");
  });
});
