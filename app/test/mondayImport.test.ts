/** The monday.com import (src/services/monday/importer.ts) against a fake monday.com: what comes in, the slices of its
 *  job (run by the real job runner, src/jobs.ts `runDue`), what happens after an error or a stop of the Worker, the
 *  sealed API key, the undo, and the limits. The test database has no real transactions (test/sqlite.ts), so a rollback
 *  is not tested here. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Defer, JOB_HANDLERS, type JobRow, PASSES, runDue } from "../src/jobs";
import { actor } from "../src/services/actor";
import { Invalid } from "../src/services/errors";
import { BOARDS, ENDPOINT, FORMULAS, ITEMS, ITEMS_WITH_ASSETS, MAX_RESPONSE_BYTES, MondayClient, NEXT_ITEMS, NEXT_ITEMS_WITH_ASSETS,
  SCHEMA, UPDATES, USERS } from "../src/services/monday/client";
import { MARK, MAX_FILE_BYTES, MAX_ITEMS, MAX_UPDATES, type Phase, startImport, testing } from "../src/services/monday/importer";
import { type ImportRun, STOPPED_MESSAGE, getRun } from "../src/services/monday/runs";
import { type FakeBucket, bucket } from "./bucket";
import { T0, ctx, db, seed } from "./rowQueryWorld";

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
  // The key that seals the API key (a TenantDO gives its own secret).
  (ctx.owner as unknown as { secret: () => string }).secret = () => "a secret of the test tenant";
  const me = actor({ type: "user", user_id: w.users[0], label: "Ana" });
  return { w, files, me };
}

const KEY = "the-monday-api-key";
const runner = { ctx: () => ctx, after: () => undefined };
const savedPasses = new Map(PASSES);
/** The phase of each slice that ran. */
let slices: Phase[] = [];
/** Called before each slice, after `slices` has it. */
let before: ((phase: Phase) => void) | null = null;

beforeEach(() => {
  PASSES.clear();
  slices = [];
  before = null;
  testing.sleep = async () => undefined;
  testing.before = (phase) => {
    slices.push(phase);
    before?.(phase);
  };
});

afterEach(() => {
  for (const [k, v] of savedPasses) PASSES.set(k, v);
  testing.fetcher = testing.sleep = testing.before = undefined;
});

const importJob = () => db.one<JobRow & { last_error: string | null }>("job", "SELECT * FROM job WHERE kind = 'monday_import' ORDER BY id DESC LIMIT 1")!;
const waiting = () => count("SELECT COUNT(*) FROM job WHERE kind LIKE 'monday_import%' AND status IN ('pending', 'running')");

/** Ring the alarm until the import's jobs (the import, then an undo) have no work left. A job that waits after an
 *  error runs at once. Returns the number of alarms. */
async function drive(): Promise<number> {
  let alarms = 0;
  for (; waiting() && alarms < 500; alarms++) {
    // The pictures of the new files are another module's work.
    db.run("DELETE FROM job WHERE kind = 'draw_previews'");
    db.run("UPDATE job SET run_at = ? WHERE status = 'pending' AND kind LIKE 'monday_import%'", new Date().toISOString());
    await runDue(runner);
  }
  return alarms;
}

async function start(fake: Fake, w: { ws: string }, me: ReturnType<typeof actor>, boards: string[], opts: { includeFiles?: boolean } = {}): Promise<ImportRun> {
  testing.fetcher = fetcher(fake);
  return startImport(ctx, me, w.ws, KEY, boards, opts);
}

/** Start an import and run its jobs to the end. Returns the run as it is then. */
async function run(fake: Fake, w: { ws: string }, me: ReturnType<typeof actor>, boards: string[], opts: { includeFiles?: boolean } = {}): Promise<ImportRun> {
  const started = await start(fake, w, me, boards, opts);
  await drive();
  return getRun(ctx, started.id)!;
}

const results = (r: ImportRun) => r.results as Record<string, any>[];
const workKeys = () => count("SELECT COUNT(*) FROM _meta WHERE key LIKE 'monday_work:%'");

const count = (sql: string, ...params: unknown[]) => Number(db.value(sql, ...(params as never[])));

describe("the monday.com import", () => {
  it("brings boards, items, connections, files and comments, in slices that the page can follow", async () => {
    const { w, files, me } = setup();
    const fake = world();
    // What a poll sees before each slice: the rows of the board that fills, and the step.
    const seen: number[] = [];
    const messages = new Set<string>();
    let id = "";
    before = () => {
      const board = db.raw<{ id: string }>("SELECT id FROM board WHERE name = ?", `Deals${MARK}`)[0]?.id;
      if (board) seen.push(count('SELECT COUNT(*) FROM "row" WHERE board_id = ?', board));
      messages.add(String(getRun(ctx, id)!.message));
      // The API key is sealed while the import runs: it is in no job row and in no `_meta` value.
      expect(count("SELECT COUNT(*) FROM job WHERE payload LIKE ?", `%${KEY}%`)).toBe(0);
      expect(count("SELECT COUNT(*) FROM _meta WHERE value LIKE ?", `%${KEY}%`)).toBe(0);
      expect(String(db.meta<{ key: string }>(`monday_work:${id}:main`)!.key)).toMatch(/^g1\./);
    };
    const started = await start(fake, w, me, ["100", "200"]);
    id = started.id;
    expect(started.status).toBe("running");
    expect(importJob().payload).toEqual({ run: id });
    await drive();
    const done = getRun(ctx, id)!;

    expect(done.status).toBe("done");
    expect(results(done).map((r) => [r.name, r.items, r.comments, r.files, r.problem_count])).toEqual([["Deals", 620, 231, 3, 0], ["Clients", 3, 0, 0, 0]]);
    const deals = String(results(done)[0].board_id);
    expect(db.value("SELECT name FROM board WHERE id = ?", deals)).toBe("Deals");
    expect(db.value("SELECT name FROM board WHERE id = ?", String(results(done)[1].board_id))).toBe("Clients");
    expect(count("SELECT COUNT(*) FROM board WHERE name LIKE ?", `%${MARK}`)).toBe(0);
    expect(count('SELECT COUNT(*) FROM "row" WHERE board_id = ?', deals)).toBe(620);
    expect(db.raw<{ name: string }>("SELECT name FROM board_group WHERE board_id = ? ORDER BY position", deals).map((g) => g.name)).toEqual(["Early", "Late"]);
    // Every item is connected to its client.
    const link = db.raw<{ id: string }>("SELECT id FROM field WHERE board_id = ? AND type = 'connection'", deals)[0].id;
    expect(count("SELECT COUNT(*) FROM row_link WHERE field_id = ?", link)).toBe(620);
    expect(count("SELECT COUNT(*) FROM row_comment")).toBe(231);
    expect(count("SELECT COUNT(*) FROM stored_file")).toBe(3);
    // The three files stay. What the import read from monday.com is deleted.
    expect(files.objects.size).toBe(3);
    // One file at a time.
    expect(fake.most).toBe(1);
    // A page of items per slice: 620 items are four pages, and each of the two boards needs one more slice to see its end.
    expect(slices.filter((p) => p === "rows").length).toBe(4 + 1 + 1);
    expect(slices.filter((p) => p === "structure").length).toBe(1);
    expect(seen.some((n) => n > 0 && n < 620)).toBe(true);
    expect([...messages]).toEqual(expect.arrayContaining(["Starting", "Reading “Deals” from monday.com", "Adding items to “Deals”", "Adding updates as comments on “Deals”"]));
    // The end: no working state, so no key, sealed or not.
    expect(workKeys()).toBe(0);
    expect(count("SELECT COUNT(*) FROM _meta WHERE value LIKE '%g1.%'")).toBe(0);
    expect(count("SELECT COUNT(*) FROM job WHERE kind = 'monday_import'")).toBe(0); // done: the job leaves no row
  });

  it("continues where it was after an error of a slice and after a stop of the Worker", async () => {
    const { w, me } = setup();
    const fake = world();
    let faults = 0;
    let parked = false;
    before = (phase) => {
      // The second slice of items fails one time with an error that is not a refusal.
      if (phase === "rows" && slices.filter((p) => p === "rows").length === 2 && !faults++) throw new Error("a fault of storage");
      // The first slice of connections does not start: the job waits, as it does between two alarms.
      if (phase === "links" && !parked) {
        parked = true;
        throw new Defer(3600);
      }
    };
    const started = await start(fake, w, me, ["100", "200"], { includeFiles: false });
    for (let n = 0; n < 50 && !parked; n++) {
      db.run("UPDATE job SET run_at = ? WHERE status = 'pending' AND run_at < ?", new Date().toISOString(), new Date(Date.now() + 600_000).toISOString());
      await runDue(runner);
    }
    expect(parked).toBe(true);
    expect(faults).toBe(1);
    expect(importJob().last_error).toBe("a fault of storage");
    expect(getRun(ctx, started.id)!.status).toBe("running");
    // The alarm died while the job ran a slice: the job is left `running`.
    db.run("UPDATE job SET status = 'running', attempts = attempts + 1, run_at = ? WHERE id = ?", new Date().toISOString(), importJob().id);
    await drive();
    const done = getRun(ctx, started.id)!;
    expect(done.status).toBe("done");
    // Nothing came in two times.
    expect(results(done).map((r) => [r.name, r.items, r.comments])).toEqual([["Deals", 620, 231], ["Clients", 3, 0]]);
    expect(count('SELECT COUNT(*) FROM "row" WHERE board_id = ?', String(results(done)[0].board_id))).toBe(620);
    expect(count("SELECT COUNT(*) FROM row_comment")).toBe(231);
    expect(count("SELECT COUNT(*) FROM row_link WHERE field_id IN (SELECT id FROM field WHERE board_id = ?)", String(results(done)[0].board_id))).toBe(620);
  });

  it("deletes what it made when a later step fails, the stored files, and the API key", async () => {
    const { w, files, me } = setup();
    const fake = world();
    const boards = count("SELECT COUNT(*) FROM board");
    const rows = count('SELECT COUNT(*) FROM "row"');
    let id = "";
    let failed: ImportRun | null = null;
    before = (phase) => {
      // The third slice of items is refused.
      if (phase === "rows" && slices.filter((p) => p === "rows").length === 3) throw new Invalid("stop");
    };
    const started = await start(fake, w, me, ["100", "200"]);
    id = started.id;
    // One alarm at a time, to see the run between the failure and the end of the undo.
    for (let n = 0; n < 100 && waiting(); n++) {
      db.run("DELETE FROM job WHERE kind = 'draw_previews'");
      await runDue(runner);
      const now = getRun(ctx, id)!;
      if (now.status === "failed" && !failed) failed = now;
    }
    const end = getRun(ctx, id)!;
    expect(end.status).toBe("failed");
    expect(end.error).toBe("stop");
    expect(end.undone).toBe(true);
    expect(end.boards).toEqual([]);
    expect(count("SELECT COUNT(*) FROM board")).toBe(boards);
    expect(count('SELECT COUNT(*) FROM "row"')).toBe(rows);
    expect(count("SELECT COUNT(*) FROM stored_file")).toBe(0);
    expect(files.objects.size).toBe(0);
    expect(workKeys()).toBe(0);
    expect(count("SELECT COUNT(*) FROM _meta WHERE value LIKE '%g1.%'")).toBe(0);
    // The same person can import again, and the old run goes.
    const again = await run(world(4), w, me, ["200"]);
    expect(again.status).toBe("done");
    expect(getRun(ctx, id)).toBeUndefined();
  });

  it("deletes the API key at the failure, before the undo runs", async () => {
    const { w, me } = setup();
    before = (phase) => {
      if (phase === "plan") throw new Invalid("stop");
    };
    // What the undo job finds when it starts.
    const undo = JOB_HANDLERS.get("monday_import_undo")!;
    let found: unknown[] = [];
    let second = "";
    JOB_HANDLERS.set("monday_import_undo", async (c, payload, job) => {
      const failed = getRun(ctx, String(payload.run))!;
      found = [failed.status, failed.undone, db.meta<{ key: string | null }>(`monday_work:${failed.id}:main`)!.key, count("SELECT COUNT(*) FROM _meta WHERE value LIKE '%g1.%'")];
      // A second import waits for the undo.
      second = await start(world(4), w, me, ["200"]).then(() => "started", (e: Error) => e.message);
      return undo(c, payload, job);
    });
    try {
      const end = await run(world(4), w, me, ["200"]);
      expect(found).toEqual(["failed", false, null, 0]);
      expect(second).toContain("still being removed");
      expect(end.undone).toBe(true);
    } finally {
      JOB_HANDLERS.set("monday_import_undo", undo);
    }
  });

  it("fails with a general text after an error that returns at each attempt, and removes what it made", async () => {
    const { w, me } = setup();
    const boards = count("SELECT COUNT(*) FROM board");
    before = (phase) => {
      if (phase === "links") throw new Error("a bug");
    };
    const end = await run(world(4), w, me, ["100", "200"], { includeFiles: false });
    expect([end.status, end.error, end.undone]).toEqual(["failed", "The import failed.", true]);
    expect(slices.filter((p) => p === "links").length).toBe(5);
    expect(count("SELECT COUNT(*) FROM board")).toBe(boards);
  });

  it("fails a run whose job is gone, and removes what the import made", async () => {
    const { w, files, me } = setup();
    const boards = count("SELECT COUNT(*) FROM board");
    let parked = false;
    before = (phase) => {
      if (phase === "links" && !parked) {
        parked = true;
        throw new Defer(3600);
      }
    };
    const started = await start(world(4), w, me, ["100", "200"]);
    for (let n = 0; n < 50 && !parked; n++) {
      db.run("DELETE FROM job WHERE kind = 'draw_previews'");
      await runDue(runner);
    }
    expect(count("SELECT COUNT(*) FROM board")).toBe(boards + 2);
    // The Worker stopped while the job ran, and the job had no attempt left (or a restore of the server dropped it).
    db.run("UPDATE job SET status = 'failed' WHERE id = ?", importJob().id);
    await runDue(runner);
    await drive();
    const end = getRun(ctx, started.id)!;
    expect([end.status, end.error, end.undone]).toEqual(["failed", STOPPED_MESSAGE, true]);
    expect(count("SELECT COUNT(*) FROM board")).toBe(boards);
    expect(files.objects.size).toBe(0);
    expect(workKeys()).toBe(0);
  });

  it("runs one import per person at a time", async () => {
    const { w, me } = setup();
    await start(world(4), w, me, ["200"]);
    await expect(start(world(4), w, me, ["200"])).rejects.toThrow("An import is already running");
    await drive();
    expect((await run(world(4), w, me, ["200"])).status).toBe("done");
  });

  it("puts the boards of an import that nothing removed in the trash, at the same person's next import", async () => {
    const { w, me } = setup();
    // What an import of the release before this one left when the object stopped after its first step.
    const left = db.insert("board", { id: "00000000-0000-4000-8000-00000000aaaa", workspace_id: w.ws, name: `Old${MARK}`, kind: "board", position: 99,
      created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z" }) as unknown as { id: string };
    const renamed = db.insert("board", { id: "00000000-0000-4000-8000-00000000bbbb", workspace_id: w.ws, name: "Kept by a person", kind: "board", position: 98,
      created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z" }) as unknown as { id: string };
    db.setMeta("monday_import:dead", { workspace: w.ws, user: me.user_id, boards: [left.id, renamed.id], at: "2026-01-01T00:00:00.000Z" });
    db.setMeta("monday_import:other", { workspace: w.ws, user: w.users[1], boards: [w.main.id], at: "2026-01-01T00:00:00.000Z" });
    // A run that failed, and whose undo job is gone too.
    const marked = db.insert("board", { id: "00000000-0000-4000-8000-00000000cccc", workspace_id: w.ws, name: `Half${MARK}`, kind: "board", position: 97,
      created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z" }) as unknown as { id: string };
    db.setMeta("monday_import:failed", { id: "failed", workspace: w.ws, user: me.user_id, status: "failed", undone: false, boards: [marked.id], at: "2026-01-02T00:00:00.000Z" });
    db.setMeta("monday_work:failed:main", { key: null });
    const end = await run(world(4), w, me, ["200"], { includeFiles: false });
    expect(end.status).toBe("done");
    expect(db.value("SELECT deleted_at FROM board WHERE id = ?", left.id)).not.toBeNull();
    expect(db.value("SELECT deleted_at FROM board WHERE id = ?", marked.id)).not.toBeNull();
    expect(db.value("SELECT deleted_at FROM board WHERE id = ?", renamed.id)).toBeNull();
    expect(db.meta("monday_import:dead")).toBeUndefined();
    expect(db.meta("monday_import:failed")).toBeUndefined();
    expect(workKeys()).toBe(0);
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
    const [deals] = results(await run(fake, w, me, ["100", "200"]));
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
    const first = await run(fake, w, me, ["100", "200"]);
    expect([first.status, first.undone]).toEqual(["failed", true]);
    expect(first.error).toContain("doesn't fit");
    expect(fake.log.filter((l) => l.startsWith("GET"))).toEqual(["GET https://files.example/f0", "GET https://files.example/f1"]);
    expect(files.objects.size).toBe(0);
    expect(count("SELECT COUNT(*) FROM board")).toBe(boards);
    // The size monday.com gives can be wrong: the true size is checked too.
    fake.log.length = 0;
    fake.items["100"].forEach((it) => it.assets.forEach((a: Dict) => (a.file_size = 10)));
    const second = await run(fake, w, me, ["100", "200"]);
    expect([second.status, second.undone]).toEqual(["failed", true]);
    expect(files.objects.size).toBe(0);
  });

  it("reads a limited number of updates of a board and says so", async () => {
    const { w, me } = setup();
    const fake = world(4);
    fake.updates["100"] = Array.from({ length: MAX_UPDATES + 950 }, (_, i) => ({ id: `u${i}`, item_id: "d0", text_body: `u ${i}`, created_at: "2026-01-01T00:00:00Z", creator: { name: "Ana" }, replies: [] }));
    const [deals] = results(await run(fake, w, me, ["100", "200"], { includeFiles: false }));
    expect(deals.comments).toBe(MAX_UPDATES);
    expect((deals.notes as string[]).some((n) => n.includes("up to 5,000 updates"))).toBe(true);
    // 51 pages of 100, not all 60.
    expect(fake.log.filter((l) => l.startsWith("updates 100")).length).toBe(51);
    // Some hundred threads per slice.
    expect(slices.filter((p) => p === "comments").length).toBeGreaterThan(10);
  });

  it("brings a dropdown and a status over the option limits in part, says so, and does not fail (GAPC-7)", async () => {
    const { w, me } = setup();
    const fake = world(4);
    const long = `Long ${"x".repeat(295)}`;
    const many = Array.from({ length: 1_001 }, (_, i) => ({ id: i + 1, name: i === 1 ? long : `Tag ${i}` }));
    const statuses = Array.from({ length: 1_005 }, (_, i) => ({ index: i, label: i === 0 ? long : `State ${i}` }));
    fake.boards[0].columns.push({ id: "tags", title: "Tags", type: "dropdown", settings: JSON.stringify({ labels: many }) },
      { id: "state", title: "State", type: "status", settings: JSON.stringify({ labels: statuses }) });
    // Item 1 names a tag that is left out, item 2 a status that is left out: each is one problem.
    const values: [string[], string][] = [[[long, "Tag 5"], long], [["Tag 1000"], "State 3"], [[long], "State 1003"], [["Tag 2", "Tag 3"], long]];
    fake.items["100"].forEach((it, i) => {
      const [tags, st] = values[i];
      it.column_values.push({ id: "tags", type: "dropdown", text: tags.join(", "), value: null, values: tags.map((label) => ({ label })) },
        { id: "state", type: "status", text: st, value: null, label: st });
    });
    const done = await run(fake, w, me, ["100", "200"], { includeFiles: false });
    expect(done.status).toBe("done");
    const [deals] = results(done);
    expect(deals.items).toBe(4);
    const notes = deals.notes as string[];
    expect(notes).toContain("'Tags' changed: only its first 1,000 labels came in (a column has at most 1,000 options); 1 labels were cut to 200 characters");
    expect(notes).toContain("'State' changed: only its first 1,000 labels came in (a column has at most 1,000 options); 1 labels were cut to 200 characters");
    const field = (name: string) => db.one<{ config: { options: { label: string }[] } }>("field", "SELECT * FROM field WHERE board_id = ? AND name = ?", String(deals.board_id), name)!;
    for (const name of ["Tags", "State"]) {
      const opts = field(name).config.options;
      expect(opts).toHaveLength(1_000);
      expect(Math.max(...opts.map((o) => o.label.length))).toBe(200);
    }
    // The long label finds its cut option. "Tag 1000" and "State 1003" were left out: problems of their items, which come in.
    const rows = db.raw<{ data: string }>('SELECT data FROM "row" WHERE board_id = ?', String(deals.board_id));
    for (const name of ["Tags", "State"]) {
      const cut = (field(name).config.options as { id: string; label: string }[]).find((o) => o.label.startsWith("Long"))!;
      expect(rows.filter((r) => r.data.includes(cut.id)), name).toHaveLength(2);
    }
    expect(deals.problem_count).toBe(2);
  });

  it("notes a board of which fewer items came in than monday.com counted (GAPE-5)", async () => {
    const { w, me } = setup();
    const fake = world(4);
    fake.boards[0].items_count = 6;
    const [deals, clients] = results(await run(fake, w, me, ["100", "200"], { includeFiles: false }));
    expect(deals.items).toBe(4);
    expect((deals.notes as string[]).some((n) => n.includes("monday.com counted 6 items on the board, and the import read 4"))).toBe(true);
    expect((clients.notes as string[]).some((n) => n.includes("monday.com counted"))).toBe(false);
  });

  it("refuses more items than one import holds, and holds one page of a large board at a time", async () => {
    const { w, files, me } = setup();
    const fake = world(4);
    fake.boards[0].items_count = MAX_ITEMS;
    const boards = count("SELECT COUNT(*) FROM board");
    const refused = await run(fake, w, me, ["100", "200"]);
    expect(refused.status).toBe("failed");
    expect(refused.error).toContain("up to 10,000 can be imported at once");
    expect(count("SELECT COUNT(*) FROM board")).toBe(boards);
    fake.boards[0].items_count = 4;
    // 17 MB of text in the items of one board: each page of 200 items is stored, and none stays in memory.
    fake.items["100"] = Array.from({ length: 1700 }, (_, i) => ({ id: `d${i}`, name: `Deal ${i}`, group: { id: "early" }, column_values: [text("note", "x".repeat(10_000))] }));
    let most = 0;
    before = () => {
      most = Math.max(most, ...[...files.objects.values()].map((o) => o.data.byteLength));
    };
    const [deals] = results(await run(fake, w, me, ["100", "200"], { includeFiles: false }));
    expect(deals.items).toBe(1700);
    expect(slices.filter((p) => p === "read").length).toBeGreaterThanOrEqual(9);
    expect(most).toBeLessThan(5_000_000);
    expect(files.objects.size).toBe(0);
    // It imports 1,700 items in many slices: under the release gate's parallel checks it can take longer than 5 seconds.
  }, 30_000);
});

describe("the monday.com client", () => {
  it("asks again after an answer that breaks off or is not JSON, and never reads it as an empty page (GAPE-5)", async () => {
    const page = JSON.stringify({ data: { boards: [{ id: "1", name: "B", type: "board" }] } });
    const broken = () => new Response(new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode(page.slice(0, 10)));
        c.error(new Error("connection reset"));
      },
    }));
    const answers = [broken, () => new Response("<html>busy</html>", { status: 200 }), () => new Response("{}", { status: 200 }), () => new Response(page)];
    let calls = 0;
    const mc = new MondayClient("key", { fetcher: async () => answers[calls++](), sleep: async () => undefined });
    expect(await mc.boards()).toEqual([{ id: "1", name: "B", type: "board" }]);
    expect(calls).toBe(4);
    // Every answer unreadable: the read fails; it does not end as an empty list.
    const html = new MondayClient("key", { fetcher: async () => new Response("<html>busy</html>", { status: 200 }), sleep: async () => undefined });
    await expect(html.itemsPage("1", null)).rejects.toThrow(/could not be read/);
    // A refusal with an unreadable body still names the status.
    const bad = new MondayClient("key", { fetcher: async () => new Response("<html>no</html>", { status: 400 }), sleep: async () => undefined });
    await expect(bad.boards()).rejects.toThrow("monday.com answered 400");
  });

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

describe("a deactivation while the monday.com import runs (BKUP-13)", () => {
  const deactivate = (user: string) =>
    db.run("INSERT INTO user_setting (user_id, deactivated_at, updated_at) VALUES (?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET deactivated_at = excluded.deactivated_at", user, T0, T0);

  it("stops and removes the import when no owner can take over", async () => {
    const { w, me } = setup();
    before = (phase) => {
      if (phase === "rows") deactivate(w.users[0]);
    };
    const r = await run(world(), w, me, ["100", "200"]);
    expect(r.status).toBe("failed");
    expect(r.error).toMatch(/deactivated/);
    expect(r.undone).toBe(true);
    expect(count("SELECT COUNT(*) FROM board WHERE name LIKE ?", `%${MARK}`)).toBe(0);
  });

  it("goes on as the owner who takes over (services/handOver.ts)", async () => {
    const { w, me } = setup();
    db.run("INSERT INTO user_setting (user_id, superadmin, updated_at) VALUES (?, 1, ?)", w.users[1], T0);
    before = (phase) => {
      if (phase === "rows") deactivate(w.users[0]);
    };
    const r = await run(world(), w, me, ["100", "200"]);
    expect(r.status).toBe("done");
    expect(r.user).toBe(w.users[1]);
    expect(db.value("SELECT role FROM workspace_member WHERE workspace_id = ? AND user_id = ?", w.ws, w.users[1])).toBe("admin");
  });
});
