/** The board cache (src/boardCache/): the change log triggers, when a copy is served, the builder, the clean-up, the
 *  lifecycle, and the Worker merge. The random-write checks (the copy plus the delta, merged as the Worker merges them,
 *  equals what `rowsPayload` computes after each write) are in boardCache.random.*.test.ts. */
import { describe, expect, it } from "vitest";
import {
  CACHE_HEADER, CLEANUP_JOB, FORMAT, copyText, SOURCE_HEADER, SWEEP_KEY, cacheOn, currentSeq, dropBoardCache, finishBuild,
  forgetAllCopies, limits, prepareBuild, queueBuild, serveWholeBoard, sweep,
} from "../src/boardCache/index";
import { mergeAnswer, mergeStream, mergeable } from "../src/boardCache/merge";
import { MIGRATIONS } from "../src/db/schema";
import { backfill } from "../src/services/computed";
import { T0, addRow, board, ctx, db, field, seed, uid } from "./rowQueryWorld";
import { cached, changes, check, files, fresh, liveRows, runBuilds } from "./boardCacheWorld";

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

  it("a purged board leaves no change rows, and a clean-up job names its copy (DATA-4)", async () => {
    const { pruneTrash } = await import("../src/services/retention");
    const w = seed(120);
    await cached(w);
    const key = db.value<string>("SELECT object_key FROM board_cache WHERE board_id = ?", w.main.id)!;
    db.run("DELETE FROM job WHERE kind = ?", CLEANUP_JOB);
    db.run("UPDATE board SET deleted_at = ? WHERE id = ? OR parent_board_id = ?", "2020-01-01T00:00:00.000Z", w.main.id, w.main.id);
    expect(pruneTrash(ctx, 30)).toBeGreaterThan(0);
    expect(db.value("SELECT count(*) FROM board_change")).toBe(0);
    const jobs = db.raw<{ payload: string }>("SELECT payload FROM job WHERE kind = ?", CLEANUP_JOB);
    expect(jobs.map((j) => JSON.parse(j.payload).key)).toEqual([key]);
  });

  it("the sweep deletes change rows of a board without a copy row", async () => {
    const w = seed(120);
    await cached(w);
    db.update("row", { position: 1 }, "id = ?", w.rows[0]);
    expect(changes(w.main.id).length).toBe(1);
    db.run("INSERT INTO board_change (board_id, row_id, seq) VALUES ('gone-board', 'r1', 1)");
    await sweep(ctx);
    expect(db.value("SELECT count(*) FROM board_change WHERE board_id = 'gone-board'")).toBe(0);
    expect(changes(w.main.id).length).toBe(1);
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
