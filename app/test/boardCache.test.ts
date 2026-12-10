/** The board cache (src/boardCache/): the change log triggers, when a copy is served, the builder, the clean-up, the
 *  lifecycle, and the Worker merge. The main test runs random writes and checks after each one that the copy plus the
 *  delta, merged as the Worker merges them, equals what `rowsPayload` computes. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { rowQuery, rowsPayload } from "../src/api/routes/rows";
import {
  CACHE_HEADER, CLEANUP_JOB, FORMAT, copyText, SOURCE_HEADER, SWEEP_KEY, buildBoardCache, cacheOn, currentSeq, dropBoardCache, finishBuild,
  forgetAllCopies, limits, prepareBuild, queueBuild, serveWholeBoard, sweep, type Prepared,
} from "../src/boardCache/index";
import { mergeAnswer, mergeStream, mergeable } from "../src/boardCache/merge";
import { MIGRATIONS } from "../src/db/schema";
import type { Board } from "../src/models";
import { backfill, settle } from "../src/services/computed";
import { T0, addRow, board, ctx, db, field, rng, seed, uid, type World } from "./rowQueryWorld";

// ── a files bucket in memory, with what the cache uses ──

interface Stored { text: string; meta: Record<string, string>; uploaded: Date }

function fakeFiles() {
  const objects = new Map<string, Stored>();
  const files = {
    objects,
    gets: 0,
    async put(key: string, value: string, opts?: { customMetadata?: Record<string, string> }) {
      objects.set(key, { text: value, meta: opts?.customMetadata ?? {}, uploaded: new Date() });
      return { key };
    },
    async get(key: string) {
      files.gets++;
      const o = objects.get(key);
      if (!o) return null;
      return { key, customMetadata: o.meta, body: new Blob([o.text]).stream(), text: async () => o.text };
    },
    async delete(keys: string | string[]) {
      for (const k of Array.isArray(keys) ? keys : [keys]) objects.delete(k);
    },
    async list(opts: { prefix?: string; cursor?: string }) {
      const all = [...objects].filter(([k]) => k.startsWith(opts.prefix ?? "")).map(([key, o]) => ({ key, uploaded: o.uploaded }));
      const start = Number(opts.cursor ?? 0);
      const page = all.slice(start, start + 2);
      const truncated = start + 2 < all.length;
      return { objects: page, truncated, cursor: truncated ? String(start + 2) : undefined, delimitedPrefixes: [] };
    },
  };
  return files;
}

let files: ReturnType<typeof fakeFiles>;
const saved = { ...limits };

beforeEach(() => {
  files = fakeFiles();
  Object.assign(ctx.env, { FILES: files });
  Object.assign(limits, { minRows: 50, rebuildAt: 40, maxChanges: 80, rebuildGapMs: 0 });
});
afterEach(() => {
  Object.assign(limits, saved);
});

// ── helpers ──

function fresh(b: Board): Board {
  return db.get<Board>("board", b.id)!;
}

function reference(b: Board): Record<string, unknown>[] {
  const [rows, , g, total] = rowQuery(ctx, fresh(b), {});
  return rowsPayload(ctx, fresh(b), rows, "values", g, [total, total, 0]).rows as Record<string, unknown>[];
}

const byId = (rows: Record<string, unknown>[]) => [...rows].sort((a, b) => String(a.id).localeCompare(String(b.id)));

/** What the browser gets for a whole-board load, the way the Worker makes it. */
async function load(b: Board, refuse = false): Promise<{ source: "cache" | "rows" | "computed"; rows: Record<string, unknown>[]; total: number }> {
  const a = serveWholeBoard(ctx, fresh(b), { refuse });
  if (!a) {
    const rows = reference(b);
    return { source: "computed", rows, total: rows.length };
  }
  if (a.kind === "rows") return { source: "rows", rows: a.rows, total: a.rows.length };
  const obj = await files.get(a.key);
  if (!obj) return load(b, true);
  const text = await new Response(mergeStream(obj.body, { skip: a.skip, rows: a.rows, total: a.total, limit: 10_000, offset: 0 })).text();
  const out = JSON.parse(text) as { rows: Record<string, unknown>[]; total: number; limit: number; offset: number };
  expect(out.limit).toBe(10_000);
  expect(out.offset).toBe(0);
  return { source: "cache", rows: out.rows, total: out.total };
}

/** Run the build jobs that wait, as the alarm would. */
async function runBuilds(): Promise<number> {
  const jobs = db.raw<{ id: number; payload: string }>("SELECT id, payload FROM job WHERE kind = 'board_cache' AND status = 'pending'");
  for (const j of jobs) {
    db.run("DELETE FROM job WHERE id = ?", j.id);
    await buildBoardCache(ctx, JSON.parse(j.payload).board_id);
  }
  return jobs.length;
}

async function check(b: Board, why = ""): Promise<string> {
  const got = await load(b);
  const want = reference(b);
  expect(got.total, why).toBe(want.length);
  expect(byId(got.rows), why).toEqual(byId(want));
  return got.source;
}

function changes(boardId: string): string[] {
  return db.raw<{ row_id: string }>("SELECT row_id FROM board_change WHERE board_id = ? ORDER BY row_id", boardId).map((r) => r.row_id);
}

function liveRows(b: Board): string[] {
  return db.raw<{ id: string }>('SELECT id FROM "row" WHERE board_id = ? AND deleted_at IS NULL', b.id).map((r) => r.id);
}

async function cached(w: World): Promise<void> {
  queueBuild(ctx, w.main.id);
  await runBuilds();
  expect(db.value("SELECT object_key FROM board_cache WHERE board_id = ?", w.main.id)).toBeTruthy();
}

// ── tests ──

describe("migration", () => {
  it("follows the migration before it and adds the tables and triggers", () => {
    const at = MIGRATIONS.findIndex((x) => x.name === "board_cache");
    const m = MIGRATIONS[at];
    expect(m.version).toBe(MIGRATIONS[at - 1].version + 1);
    const names = db.raw<{ name: string }>("SELECT name FROM sqlite_master WHERE name LIKE '%board_c%' ORDER BY name").map((r) => r.name);
    expect(names).toEqual(expect.arrayContaining(["board_cache", "board_change", "tr_board_change_row_insert", "tr_board_change_row_update",
      "tr_board_change_row_delete", "tr_board_change_comment_insert", "tr_board_change_comment_update", "tr_board_change_comment_delete"]));
    expect(names.every((n) => !n.startsWith("_"))).toBe(true);
  });
});

describe("change log triggers", () => {
  it("log nothing for a board without a cache row", () => {
    const w = seed(20);
    db.update("row", { data: { [w.f.name]: "x" } }, "id = ?", w.rows[0]);
    db.insert("row_comment", { id: uid(), row_id: w.rows[1], body: "c", created_at: T0, updated_at: T0 });
    expect(db.value("SELECT count(*) FROM board_change")).toBe(0);
  });

  it("log each kind of write of a board with a cache row, and only what the answer shows", () => {
    const w = seed(20);
    const other = board(w.ws, "Other");
    db.run("INSERT INTO board_cache (board_id) VALUES (?), (?)", w.main.id, other.id);
    const [a, b, c] = w.rows;
    db.update("row", { data: { [w.f.name]: "x" } }, "id = ?", a);
    expect(changes(w.main.id)).toEqual([a]);
    // Columns the answer does not show log nothing.
    db.run('UPDATE "row" SET search_text = ?, computed_cv = 99, title = ? WHERE id = ?', "s", "t", b);
    expect(changes(w.main.id)).toEqual([a]);
    // A comment: insert, soft delete, delete.
    const cm = uid();
    db.insert("row_comment", { id: cm, row_id: b, body: "c", created_at: T0, updated_at: T0 });
    expect(changes(w.main.id)).toEqual([a, b].sort());
    db.run("DELETE FROM board_change");
    db.run("UPDATE row_comment SET body = 'edited' WHERE id = ?", cm);
    expect(changes(w.main.id)).toEqual([]);
    db.run("UPDATE row_comment SET deleted_at = ? WHERE id = ?", T0, cm);
    expect(changes(w.main.id)).toEqual([b]);
    db.run("DELETE FROM board_change");
    db.run("DELETE FROM row_comment WHERE id = ?", cm);
    expect(changes(w.main.id)).toEqual([b]);
    // A subitem logs its parent on the parent's board.
    db.run("DELETE FROM board_change");
    const s = addRow(w.sub, {}, { parent_row_id: c });
    expect(changes(w.main.id)).toEqual([c]);
    db.run("DELETE FROM board_change");
    db.run('UPDATE "row" SET deleted_at = ? WHERE id = ?', T0, s);
    expect(changes(w.main.id)).toEqual([c]);
    db.run("DELETE FROM board_change");
    db.run('UPDATE "row" SET parent_row_id = ?, deleted_at = NULL WHERE id = ?', a, s);
    expect(changes(w.main.id)).toEqual([a, c].sort());
    db.run("DELETE FROM board_change");
    db.run('DELETE FROM "row" WHERE id = ?', s);
    expect(changes(w.main.id)).toEqual([a]);
    // A move to another board logs the row on both.
    db.run("DELETE FROM board_change");
    db.run('UPDATE "row" SET board_id = ? WHERE id = ?', other.id, b);
    expect(changes(w.main.id)).toEqual([b]);
    expect(changes(other.id)).toEqual([b]);
    // A group deleted empties its rows' group: each logs.
    db.run("DELETE FROM board_change");
    const g = db.value<string>('SELECT group_id FROM "row" WHERE board_id = ? AND group_id IS NOT NULL', w.main.id)!;
    const inGroup = db.raw<{ id: string }>('SELECT id FROM "row" WHERE group_id = ? AND board_id = ? ORDER BY id', g, w.main.id).map((r) => r.id);
    db.run("DELETE FROM board_group WHERE id = ?", g);
    expect(changes(w.main.id)).toEqual(inGroup);
    // A row deleted, with its subitems and comments.
    db.run("DELETE FROM board_change");
    db.run('DELETE FROM "row" WHERE id = ?', c);
    expect(changes(w.main.id)).toContain(c);
  });

  it("keep numbers rising after the old entries go", () => {
    const w = seed(10);
    db.run("INSERT INTO board_cache (board_id, seq) VALUES (?, 5)", w.main.id);
    db.update("row", { data: { [w.f.name]: "1" } }, "id = ?", w.rows[0]);
    expect(currentSeq(ctx, w.main.id)).toBe(6);
    db.update("row", { data: { [w.f.name]: "2" } }, "id = ?", w.rows[0]);
    db.update("row", { data: { [w.f.name]: "3" } }, "id = ?", w.rows[1]);
    expect(currentSeq(ctx, w.main.id)).toBe(8);
    expect(db.value("SELECT count(*) FROM board_change")).toBe(2);
    db.run("UPDATE board_cache SET seq = 8");
    db.run("DELETE FROM board_change WHERE seq <= 8");
    db.update("row", { data: { [w.f.name]: "4" } }, "id = ?", w.rows[2]);
    expect(db.value("SELECT seq FROM board_change WHERE row_id = ?", w.rows[2])).toBe(9);
  });
});

describe("serving a whole board", () => {
  it("answers in full and queues a build for a big board, then answers from the copy", async () => {
    const w = seed(120);
    expect(await check(w.main)).toBe("rows");
    expect(db.value("SELECT count(*) FROM job WHERE kind = 'board_cache'")).toBe(1);
    expect(await runBuilds()).toBe(1);
    const key = db.value<string>("SELECT object_key FROM board_cache WHERE board_id = ?", w.main.id)!;
    expect(key.startsWith("t/t/board-cache/")).toBe(true);
    const obj = files.objects.get(key)!;
    expect(obj.meta).toMatchObject({ format: FORMAT, board: w.main.id, rows: String(liveRows(w.main).length) });
    expect(obj.text.endsWith("\n")).toBe(true);
    expect(await check(w.main)).toBe("cache");
    // Without changes, the TenantDO sends no rows.
    const a = serveWholeBoard(ctx, fresh(w.main));
    expect(a).toMatchObject({ kind: "cached", skip: [], rows: [] });
  });

  it("gives no copy to a small board, a subitems board, a board in the trash or with a volatile column", async () => {
    const w = seed(120);
    const small = board(w.ws, "Small");
    field(small, "Name", "text", {}, true);
    for (let i = 0; i < 10; i++) addRow(small, {});
    backfill(ctx, 10_000);
    for (const b of [small, w.sub]) {
      expect(serveWholeBoard(ctx, fresh(b))?.kind).toBe("rows");
      expect(db.value("SELECT count(*) FROM job WHERE kind = 'board_cache'")).toBe(0);
    }
    await cached(w);
    db.run("UPDATE board SET deleted_at = ? WHERE id = ?", T0, w.main.id);
    expect(serveWholeBoard(ctx, fresh(w.main))?.kind).toBe("rows");
    expect(db.value("SELECT count(*) FROM board_cache")).toBe(0);
    db.run("UPDATE board SET deleted_at = NULL WHERE id = ?", w.main.id);
    await cached(w);
    field(w.main, "Age", "formula", { expression: "TODAY()" });
    expect(serveWholeBoard(ctx, fresh(w.main))).toBeNull();
    expect(db.value("SELECT count(*) FROM board_cache")).toBe(0);
    // One for the copy dropped with the trash, one for the copy dropped for the volatile column.
    expect(db.value("SELECT count(*) FROM job WHERE kind = ?", CLEANUP_JOB)).toBe(2);
  });

  it("does not use a copy when the flag is off, and drops it", async () => {
    const w = seed(120);
    await cached(w);
    db.setMeta("entitlements", { plan: "pro", flags: { board_cache: false }, features: {} });
    expect(cacheOn(ctx)).toBe(false);
    expect(await check(w.main)).toBe("rows");
    expect(db.value("SELECT count(*) FROM board_cache")).toBe(0);
    // On by default: a record without the flag, or with it on.
    db.setMeta("entitlements", { plan: "pro", flags: {}, features: {} });
    expect(cacheOn(ctx)).toBe(true);
    db.setMeta("entitlements", { plan: "pro", flags: { board_cache: true }, features: {} });
    expect(cacheOn(ctx)).toBe(true);
    db.run("DELETE FROM _meta WHERE key = 'entitlements'");
    expect(cacheOn(ctx)).toBe(true);
  });

  it("does not use a copy of other columns or of another computed_version", async () => {
    const w = seed(120);
    await cached(w);
    const plain = field(w.main, "Extra", "text");
    db.update("row", { data: { ...db.get<{ data: Record<string, unknown> }>("row", w.rows[0])!.data, [plain]: "x" } }, "id = ?", w.rows[0]);
    // A new column: the kept values are unknown until the backfill, and then the copy has other columns.
    expect(await check(w.main)).toBe("computed");
    backfill(ctx, 100_000);
    expect(await check(w.main)).toBe("rows");
    await runBuilds();
    expect(await check(w.main)).toBe("cache");
    // A user renamed: the boards they show on get a new version (api/app.ts).
    db.run('UPDATE "user" SET name = ? WHERE id = ?', "Renamed", w.users[0]);
    db.run("UPDATE board SET computed_version = computed_version + 1 WHERE workspace_id = ?", w.ws);
    expect(await check(w.main)).toBe("computed");
    backfill(ctx, 100_000);
    expect(await check(w.main)).toBe("rows");
    await runBuilds();
    expect(await check(w.main)).toBe("cache");
  });

  it("answers in full over maxChanges, and queues a build over rebuildAt", async () => {
    const w = seed(120);
    await cached(w);
    for (const id of w.rows.slice(0, limits.rebuildAt + 1)) db.update("row", { position: 5000 }, "id = ?", id);
    expect(await check(w.main)).toBe("cache");
    expect(db.value("SELECT count(*) FROM job WHERE kind = 'board_cache'")).toBe(1);
    db.run("DELETE FROM job");
    for (const id of w.rows.slice(0, limits.maxChanges + 1)) db.update("row", { position: 6000 }, "id = ?", id);
    expect(await check(w.main)).toBe("rows");
    expect(db.value("SELECT count(*) FROM job WHERE kind = 'board_cache'")).toBe(1);
  });

  it("queues at most one build per board, and none within the gap", () => {
    const w = seed(60);
    expect(queueBuild(ctx, w.main.id)).toBe(true);
    expect(queueBuild(ctx, w.main.id)).toBe(false);
    db.run("DELETE FROM job");
    limits.rebuildGapMs = 30_000;
    expect(queueBuild(ctx, w.main.id)).toBe(false);
    expect(queueBuild(ctx, w.main.id, Date.now() + 31_000)).toBe(true);
  });

  it("answers in full when the Worker refuses the copy, and builds a new one", async () => {
    const w = seed(120);
    await cached(w);
    const key = db.value<string>("SELECT object_key FROM board_cache")!;
    files.objects.delete(key);
    expect(await check(w.main)).toBe("rows");
    await runBuilds();
    expect(db.value<string>("SELECT object_key FROM board_cache")).not.toBe(key);
    expect(await check(w.main)).toBe("cache");
  });
});

describe("the builder", () => {
  it("keeps writes made while the copy is stored, for the next delta", async () => {
    const w = seed(120);
    const p = prepareBuild(ctx, w.main.id)!;
    expect(p).not.toBeNull();
    // The object is being stored (an await): writes go on.
    db.update("row", { data: { [w.f.name]: "During the build" } }, "id = ?", w.rows[0]);
    db.insert("row_comment", { id: uid(), row_id: w.rows[1], body: "c", created_at: T0, updated_at: T0 });
    const key = `t/t/board-cache/${w.main.id}/one.ndjson`;
    await files.put(key, copyText(p.lines), { customMetadata: { format: FORMAT } });
    expect(finishBuild(ctx, p, key)).toBe(true);
    expect(changes(w.main.id)).toEqual([w.rows[0], w.rows[1]].sort());
    expect(await check(w.main)).toBe("cache");
  });

  it("does not store a copy when the board's version moved on, or when its row went, or another build took it", async () => {
    const w = seed(120);
    let p = prepareBuild(ctx, w.main.id)!;
    db.run("UPDATE board SET computed_version = computed_version + 1 WHERE id = ?", w.main.id);
    expect(finishBuild(ctx, p, "t/t/board-cache/x/1.ndjson")).toBe(false);
    expect(db.value("SELECT object_key FROM board_cache")).toBeNull();
    expect(db.value("SELECT count(*) FROM job WHERE kind = ?", CLEANUP_JOB)).toBe(1);
    backfill(ctx, 10_000);
    p = prepareBuild(ctx, w.main.id)!;
    dropBoardCache(ctx, [w.main.id]);
    expect(finishBuild(ctx, p, "t/t/board-cache/x/2.ndjson")).toBe(false);
    expect(db.value("SELECT count(*) FROM board_cache")).toBe(0);
    p = prepareBuild(ctx, w.main.id)!;
    const second = prepareBuild(ctx, w.main.id)!;
    expect(finishBuild(ctx, p, "t/t/board-cache/x/3.ndjson")).toBe(false);
    expect(finishBuild(ctx, second, "t/t/board-cache/x/4.ndjson")).toBe(true);
  });

  it("the sweep keeps to its own boards when other databases share the customer's prefix", async () => {
    const { edition } = await import("../src/edition");
    const w = seed(120);
    await cached(w);
    const old = new Date(Date.now() - 2 * 86_400_000);
    files.objects.set(`t/t/board-cache/${w.main.id}/stale.ndjson`, { text: "", meta: {}, uploaded: old });
    files.objects.set("t/t/board-cache/11111111-2222-3333-4444-555555555555/theirs.ndjson", { text: "", meta: {}, uploaded: old });
    edition.sharedBucket = () => true;
    try {
      expect(await sweep(ctx)).toBe(1);
    } finally {
      delete edition.sharedBucket;
    }
    expect(files.objects.has(`t/t/board-cache/${w.main.id}/stale.ndjson`)).toBe(false);
    expect(files.objects.has("t/t/board-cache/11111111-2222-3333-4444-555555555555/theirs.ndjson")).toBe(true);
    // Alone under the prefix, the same sweep deletes it.
    expect(await sweep(ctx)).toBe(1);
  });

  it("deletes a replaced copy after the delay, and the sweep deletes copies no row names", async () => {
    const w = seed(120);
    await cached(w);
    const first = db.value<string>("SELECT object_key FROM board_cache")!;
    queueBuild(ctx, w.main.id);
    await runBuilds();
    const second = db.value<string>("SELECT object_key FROM board_cache")!;
    expect(second).not.toBe(first);
    const job = db.raw<{ payload: string; run_at: string }>("SELECT payload, run_at FROM job WHERE kind = ?", CLEANUP_JOB);
    expect(job.map((j) => JSON.parse(j.payload).key)).toEqual([first]);
    expect(Date.parse(job[0].run_at) - Date.now()).toBeGreaterThan(590_000);
    expect(db.meta(SWEEP_KEY)).toBeTruthy();
    // A purged board: the row goes with it, the object stays until the sweep.
    files.objects.set("t/t/board-cache/gone/old.ndjson", { text: "", meta: {}, uploaded: new Date(Date.now() - 2 * 86_400_000) });
    files.objects.set("t/t/board-cache/gone/new.ndjson", { text: "", meta: {}, uploaded: new Date() });
    files.objects.set("t/other/board-cache/x.ndjson", { text: "", meta: {}, uploaded: new Date(0) });
    expect(await sweep(ctx)).toBe(1);
    expect([...files.objects.keys()].sort()).toEqual([first, second, "t/t/board-cache/gone/new.ndjson", "t/other/board-cache/x.ndjson"].sort());
    // Nothing left: the sweep stops waking.
    db.run("DELETE FROM board_cache");
    for (const k of [...files.objects.keys()]) if (k.startsWith("t/t/")) files.objects.delete(k);
    await sweep(ctx);
    expect(db.meta(SWEEP_KEY)).toBeUndefined();
  });

  it("forgets every copy after the whole database came from elsewhere", async () => {
    const w = seed(120);
    await cached(w);
    db.update("row", { position: 1 }, "id = ?", w.rows[0]);
    forgetAllCopies(db);
    expect(db.value("SELECT count(*) FROM board_cache")).toBe(0);
    expect(db.value("SELECT count(*) FROM board_change")).toBe(0);
  });
});

describe("the Worker merge", () => {
  const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const line = (n: number) => JSON.stringify({ id: id(n), title: `row ${n}`, values: { a: "x\ny" } });
  /** The merge of `text` (a copy's content) through a stream of `chunk`-byte pieces: a plain stream, or a byte stream
   *  (`bytes`, which the merge reads with BYOB reads, as in Workers). `total`: the TenantDO's count. */
  async function merged(text: string, skip: number[], rows: unknown[], chunk = 7, opts: { bytes?: boolean; total?: number } = {}):
    Promise<{ rows: { id: string }[]; total: number }> {
    const bytes = new TextEncoder().encode(text);
    const stream = opts.bytes
      ? new ReadableStream({
        type: "bytes",
        start(c) {
          for (let i = 0; i < bytes.length; i += chunk) c.enqueue(bytes.slice(i, i + chunk));
          c.close();
        },
      }) as ReadableStream<Uint8Array>
      : new ReadableStream<Uint8Array>({
        start(c) {
          for (let i = 0; i < bytes.length; i += chunk) c.enqueue(bytes.subarray(i, i + chunk));
          c.close();
        },
      });
    return JSON.parse(await new Response(mergeStream(stream, { skip: skip.map(id), rows, total: opts.total, limit: 10_000, offset: 0 })).text());
  }
  const copy = (ns: number[]) => copyText(ns.map(line));

  it("drops skipped lines, adds the rows, and counts them, for any piece size and either kind of stream", async () => {
    for (const bytes of [false, true]) {
      for (const chunk of [1, 3, 7, 64, 10_000]) {
        const out = await merged(copy([1, 2, 3, 4]), [2, 9], [{ id: id(2), title: "new" }, { id: id(9) }], chunk, { bytes });
        expect(out.rows.map((r) => r.id)).toEqual([id(1), id(3), id(4), id(2), id(9)]);
        expect(out.total).toBe(5);
        expect((out.rows[0] as unknown as { values: { a: string } }).values.a).toBe("x\ny");
      }
    }
  });

  it("drops the comma of the first kept line when the first lines are skipped, and the last line", async () => {
    for (const chunk of [1, 5, 10_000]) {
      expect((await merged(copy([1, 2, 3]), [1], [], chunk)).rows.map((r) => r.id)).toEqual([id(2), id(3)]);
      expect((await merged(copy([1, 2, 3]), [1, 2], [], chunk)).rows.map((r) => r.id)).toEqual([id(3)]);
      expect((await merged(copy([1, 2, 3]), [3], [], chunk)).rows.map((r) => r.id)).toEqual([id(1), id(2)]);
      expect(await merged(copy([1, 2]), [1, 2], [{ id: id(5) }], chunk)).toMatchObject({ rows: [{ id: id(5) }], total: 1 });
      expect(await merged(copy([1, 2]), [1, 2], [], chunk)).toMatchObject({ rows: [], total: 0 });
    }
  });

  it("streams the copy unchanged when nothing changed and the total is known", async () => {
    for (const bytes of [false, true]) {
      const out = await merged(copy([1, 2, 3]), [], [], 4, { bytes, total: 3 });
      expect(out).toEqual({ rows: [1, 2, 3].map((n) => JSON.parse(line(n))), total: 3, limit: 10_000, offset: 0 });
    }
  });

  it("reads a last line without a newline, an empty copy, and Unicode cut between pieces", async () => {
    expect((await merged([1, 2].map(line).join("\n,"), [], [])).total).toBe(2);
    expect(await merged("", [], [])).toEqual({ rows: [], total: 0, limit: 10_000, offset: 0 });
    expect(await merged("", [], [{ id: id(1) }])).toMatchObject({ total: 1 });
    const uni = JSON.stringify({ id: id(1), title: "Ünïcode café 😀" });
    for (const chunk of [1, 2, 3]) expect((await merged(uni + "\n", [], [], chunk)).rows[0]).toEqual(JSON.parse(uni));
  });

  it("fails on a line without an id", async () => {
    await expect(merged('{"title":"x"}\n', [], [])).rejects.toThrow();
  });

  it("acts only on POST rows/query and GET rows", () => {
    expect(mergeable("POST", `/api/v1/boards/${id(1)}/rows/query`)).toBe(true);
    expect(mergeable("GET", `/api/v1/boards/${id(1)}/rows`)).toBe(true);
    expect(mergeable("POST", `/api/v1/boards/${id(1)}/rows`)).toBe(false);
    expect(mergeable("GET", `/api/v1/boards/${id(1)}/rows/x`)).toBe(false);
    expect(mergeable("GET", `/api/v1/boards/${id(1)}/rows/query`)).toBe(false);
    expect(mergeable("POST", `/api/v1/boards/${id(1)}/rows/order`)).toBe(false);
    expect(mergeable("POST", `/api/v1/boards/${id(1)}/rows/query/x`)).toBe(false);
  });

  it("merges a TenantDO answer, refuses a key of another tenant, and retries without the copy when it is gone", async () => {
    const key = "t/t/board-cache/b/1.ndjson";
    await files.put(key, copyText([1, 2].map(line)), { customMetadata: { format: FORMAT } });
    const answer = (k: string) => new Response(JSON.stringify({ skip: [id(1)], rows: [{ id: id(3) }], limit: 10_000, offset: 0 }),
      { headers: { [CACHE_HEADER]: k, "content-type": "application/json", "cache-control": "no-store", "content-length": "99" } });
    let retries = 0;
    const retry = async () => {
      retries++;
      return new Response('{"rows":[],"total":0}');
    };
    const bucket = files as unknown as R2Bucket;
    const ok = await mergeAnswer(answer(key), bucket, "t/t/board-cache/", retry);
    expect(ok.headers.get(CACHE_HEADER)).toBeNull();
    expect(ok.headers.get(SOURCE_HEADER)).toBe("cache");
    expect(ok.headers.get("cache-control")).toBe("no-store");
    expect(ok.headers.get("content-length")).toBeNull();
    expect(await ok.json()).toEqual({ rows: [JSON.parse(line(2)), { id: id(3) }], total: 2, limit: 10_000, offset: 0 });
    const other = await mergeAnswer(answer("t/other/board-cache/b/1.ndjson"), bucket, "t/t/board-cache/", retry);
    expect(other.status).toBe(500);
    const up = await mergeAnswer(answer("t/t/board-cache/../../other/x"), bucket, "t/t/board-cache/", retry);
    expect(up.status).toBe(500);
    expect(retries).toBe(0);
    expect(await (await mergeAnswer(answer("t/t/board-cache/b/gone.ndjson"), bucket, "t/t/board-cache/", retry)).json()).toEqual({ rows: [], total: 0 });
    await files.put("t/t/board-cache/b/v2.ndjson", "", { customMetadata: { format: "1" } });
    await mergeAnswer(answer("t/t/board-cache/b/v2.ndjson"), bucket, "t/t/board-cache/", retry);
    expect(retries).toBe(2);
  });
});

describe("equivalence under random writes", () => {
  /** Random writes of every kind that changes a row's answer; after each one, the merged answer must equal
   *  `rowsPayload`. Builds run when queued, and some builds race with writes. */
  async function fuzz(seedNo: number, n: number, ops: number): Promise<Record<string, number>> {
    const w = seed(n);
    const r = rng(seedNo);
    const pick = <T>(xs: T[]): T => xs[Math.floor(r() * xs.length)];
    const other = board(w.ws, "Other");
    field(other, "Name", "text", {}, true);
    const groups = db.raw<{ id: string }>("SELECT id FROM board_group WHERE board_id = ?", w.main.id).map((g) => g.id);
    const sources: Record<string, number> = { cache: 0, rows: 0, computed: 0 };
    const rowOf = (id: string) => db.get<{ id: string; data: Record<string, unknown>; board_id: string; deleted_at: string | null }>("row", id);
    const anyRow = () => pick(db.raw<{ id: string }>('SELECT id FROM "row" WHERE board_id = ?', w.main.id)).id;
    const setData = (id: string, patch: Record<string, unknown>) => {
      const row = rowOf(id);
      if (row) db.update("row", { data: { ...row.data, ...patch }, updated_at: new Date(Date.now() + r() * 1e9).toISOString() }, "id = ?", id);
    };
    const subs = () => db.raw<{ id: string }>('SELECT id FROM "row" WHERE board_id = ?', w.sub.id).map((x) => x.id);
    const comments = () => db.raw<{ id: string }>("SELECT id FROM row_comment").map((x) => x.id);
    const links = () => db.raw<{ id: string }>("SELECT id FROM row_link").map((x) => x.id);
    let racing = null as Prepared | null;

    const actions: [string, () => void][] = [
      ["edit name", () => setData(anyRow(), { [w.f.name]: pick(["A", "b", "", "Zed", "Ünï"]) })],
      ["edit number", () => setData(anyRow(), { [w.f.value]: pick([0, 5, -1, 1e6, null]) })],
      ["edit status", () => setData(anyRow(), { [w.f.status]: pick([...w.opts.status.map((o) => o.id), null]) })],
      ["edit people", () => setData(anyRow(), { [w.f.owner]: w.users.filter(() => r() < 0.4) })],
      ["move group", () => db.update("row", { group_id: pick([...groups, null]) }, "id = ?", anyRow())],
      ["move position", () => db.update("row", { position: r() * 1000 }, "id = ?", anyRow())],
      ["trash", () => db.run('UPDATE "row" SET deleted_at = ? WHERE id = ?', T0, anyRow())],
      ["restore", () => db.run('UPDATE "row" SET deleted_at = NULL WHERE id = ?', anyRow())],
      ["delete", () => db.run('DELETE FROM "row" WHERE id = ?', anyRow())],
      ["add", () => addRow(w.main, { [w.f.name]: "New", [w.f.value]: 3 }, { group_id: pick([...groups, null]) })],
      ["to other board", () => db.run('UPDATE "row" SET board_id = ? WHERE id = ?', other.id, anyRow())],
      ["back from other board", () => {
        const id = db.value<string>('SELECT id FROM "row" WHERE board_id = ?', other.id);
        if (id) db.run('UPDATE "row" SET board_id = ? WHERE id = ?', w.main.id, id);
      }],
      ["add subitem", () => addRow(w.sub, {}, { parent_row_id: anyRow() })],
      ["edit subitem hours", () => {
        const s = subs();
        if (s.length) setData(pick(s), { [db.value<string>("SELECT id FROM field WHERE board_id = ? AND type = 'number'", w.sub.id)!]: pick([1, 2, 7, null]) });
      }],
      ["trash subitem", () => {
        const s = subs();
        if (s.length) db.run('UPDATE "row" SET deleted_at = CASE WHEN deleted_at IS NULL THEN ? END WHERE id = ?', T0, pick(s));
      }],
      ["move subitem", () => {
        const s = subs();
        if (s.length) db.update("row", { parent_row_id: anyRow() }, "id = ?", pick(s));
      }],
      ["delete subitem", () => {
        const s = subs();
        if (s.length) db.run('DELETE FROM "row" WHERE id = ?', pick(s));
      }],
      ["comment", () => db.insert("row_comment", { id: uid(), row_id: anyRow(), body: "c", created_at: T0, updated_at: T0 })],
      ["trash comment", () => {
        const c = comments();
        if (c.length) db.run("UPDATE row_comment SET deleted_at = CASE WHEN deleted_at IS NULL THEN ? END WHERE id = ?", T0, pick(c));
      }],
      ["delete comment", () => {
        const c = comments();
        if (c.length) db.run("DELETE FROM row_comment WHERE id = ?", pick(c));
      }],
      ["link", () => db.run("INSERT OR IGNORE INTO row_link (id, field_id, source_row_id, target_row_id, position, created_at) VALUES (?, ?, ?, ?, 0, ?)",
        uid(), w.f.client, anyRow(), pick(w.clientRows), T0)],
      ["unlink", () => {
        const l = links();
        if (l.length) db.run("DELETE FROM row_link WHERE id = ?", pick(l));
      }],
      ["edit client", () => {
        const c = pick(w.clientRows);
        const row = rowOf(c)!;
        db.update("row", { data: { ...row.data, [w.cf.name]: pick(["Acme X", "Bolt", ""]), [w.cf.size]: pick([1, 50, null]),
          [w.cf.industry]: pick(w.opts.industry).id } }, "id = ?", c);
      }],
      ["trash client", () => db.run('UPDATE "row" SET deleted_at = CASE WHEN deleted_at IS NULL THEN ? END WHERE id = ?', T0, pick(w.clientRows))],
      ["delete group", () => {
        if (groups.length > 1) db.run("DELETE FROM board_group WHERE id = ?", groups.splice(Math.floor(r() * groups.length), 1)[0]);
      }],
      ["rename user", () => {
        db.run('UPDATE "user" SET name = ? WHERE id = ?', `U${Math.floor(r() * 100)}`, pick(w.users));
        db.run("UPDATE board SET computed_version = computed_version + 1 WHERE workspace_id = ?", w.ws);
      }],
      ["add column", () => field(w.main, `Col ${uid()}`, pick(["text", "number"]))],
      ["settle", () => settle(ctx)],
      ["start a racing build", () => {
        if (!racing) racing = prepareBuild(ctx, w.main.id);
      }],
    ];

    for (let i = 0; i < ops; i++) {
      const [name, act] = pick(actions);
      act();
      if (racing && r() < 0.3) {
        const p = racing;
        racing = null;
        const key = `t/t/board-cache/${w.main.id}/race-${i}.ndjson`;
        await files.put(key, copyText(p.lines), { customMetadata: { format: FORMAT } });
        finishBuild(ctx, p, key);
      }
      if (r() < 0.7) {
        backfill(ctx, 100_000);
        await runBuilds();
      }
      const source = await check(w.main, `seed ${seedNo}, op ${i}: ${name}`);
      sources[source]++;
    }
    return sources;
  }

  for (const s of [1, 2, 3, 4, 5]) {
    it(`gives rowsPayload's rows after each of 500 random writes (seed ${s})`, async () => {
      const sources = await fuzz(s, 90, 500);
      // The copy is really used, most of the time.
      expect(sources.cache).toBeGreaterThan(200);
    }, 120_000);
  }

  it("gives the same rows on a board of 1,100 items with the production limits", async () => {
    Object.assign(limits, saved, { rebuildGapMs: 0 });
    const sources = await fuzz(9, 1100, 60);
    expect(sources.cache).toBeGreaterThan(20);
  }, 300_000);
});
