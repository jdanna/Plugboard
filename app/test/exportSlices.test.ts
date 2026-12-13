/** An export written in slices (src/backups/export.ts `exportSlice`): each slice saves the upload, its parts and the place
 *  in R2, and the next slice goes on. The archive is the same as one written in one go. Also: the part size follows the
 *  archive's size, and a board that cannot be read does not stop the export. */
import { describe, expect, it, vi } from "vitest";
import { ArchiveReader } from "../src/backups/archive";
import { EXPORT_REF, INDEX_SUFFIX, MAX_PART, exportSlice, partSizeFor, writeFullExport } from "../src/backups/export";
import { EXPORT_JOB } from "../src/backups/downloads";
import { addRun, runs } from "../src/backups/runs";
import { Defer, JOB_HANDLERS, type JobRow } from "../src/jobs";
import { Invalid } from "../src/services/errors";
import { type FakeBucket, bucket } from "./bucket";
import { T0, ctx, db, seed, uid } from "./rowQueryWorld";

function files(): FakeBucket {
  const b = bucket();
  (ctx.env as unknown as { FILES: FakeBucket }).FILES = b;
  Object.assign(ctx.tenant, { slug: "acme", origin: "https://acme.example" });
  return b;
}

function job(): JobRow {
  const id = Number(db.value("INSERT INTO job (kind, payload, status, attempts, max_attempts, run_at, created_at) VALUES ('test_export', '{}', 'running', 1, 1, ?, ?) RETURNING id", T0, T0));
  return { id, kind: "test_export", payload: {}, row_id: null, ref: null, status: "running", attempts: 1, max_attempts: 1, run_at: T0, created_at: T0 };
}

/** Run the job's slices until the export is done, as the runner does: the payload of the row goes to the next run. */
async function sliced(opts: Parameters<typeof exportSlice>[2], budget: Parameters<typeof exportSlice>[3]) {
  const j = job();
  let slices = 0;
  for (;;) {
    slices++;
    j.payload = JSON.parse(String(db.value("SELECT payload FROM job WHERE id = ?", j.id)));
    try {
      return { out: await exportSlice(ctx, j, opts, budget), slices };
    } catch (e) {
      if (!(e instanceof Defer)) throw e;
    }
  }
}

async function read(b: FakeBucket, key: string): Promise<ArchiveReader> {
  const tar = b.objects.get(`t/${ctx.tenant.id}/${key}`)!.data;
  const index = JSON.parse(new TextDecoder().decode(b.objects.get(`t/${ctx.tenant.id}/${key}${INDEX_SUFFIX}`)!.data));
  return ArchiveReader.open({ size: tar.length, range: async (o, l) => tar.subarray(o, o + l) }, index);
}

describe("an export in slices", () => {
  it("gives the same entries and fingerprint as one in one go, and leaves no state behind", async () => {
    const b = files();
    const w = seed(60);
    // A second board, so the export has more than one step of boards.
    db.insert("board", { id: uid(), workspace_id: w.ws, name: "Second", kind: "board", position: 9, created_at: T0, updated_at: T0 });
    const whole = await writeFullExport(ctx, { includeFiles: false, compress: true, named: false });
    const { out, slices } = await sliced({ includeFiles: false, compress: true, named: false }, { ms: Infinity, items: 1, fileBytes: Infinity });
    expect(slices).toBeGreaterThan(3);
    expect(out.fingerprint).toBe(whole.fingerprint);
    const [a, c] = [await read(b, whole.key), await read(b, out.key)];
    expect(c.names("").sort()).toEqual(a.names("").sort());
    for (const name of a.names("workspaces/")) expect(await c.json(name)).toEqual(await a.json(name));
    // The state and the tail are deleted at the end; the payload no longer names the export.
    expect([...b.objects.keys()].filter((k) => k.includes("export-state") || k.includes("export-tail"))).toEqual([]);
    expect([...b.uploads.values()].every((u) => u.state === "done")).toBe(true);
  });

  it("a stop between the tail and the state goes on from the earlier state with its own tail, and a tail that does not match starts again", async () => {
    const b = files();
    const w = seed(60);
    db.insert("board", { id: uid(), workspace_id: w.ws, name: "Second", kind: "board", position: 9, created_at: T0, updated_at: T0 });
    const whole = await writeFullExport(ctx, { includeFiles: false, compress: true, named: false });
    const tiny = { ms: Infinity, items: 1, fileBytes: Infinity };
    const opts = { includeFiles: false, compress: true, named: false };
    const j = job();
    const payload = () => (j.payload = JSON.parse(String(db.value("SELECT payload FROM job WHERE id = ?", j.id))));
    // Two slices that save.
    for (let i = 0; i < 2; i++) {
      await expect(exportSlice(ctx, j, opts, tiny)).rejects.toBeInstanceOf(Defer);
      payload();
    }
    // The next slice writes its tail, and the Worker stops before the state is written: the state put and the delete
    // of the old tail never happen.
    const put = b.put.bind(b);
    const del = b.delete.bind(b);
    let stopped = false;
    b.put = (async (key: string, value: unknown, o?: never) => {
      if (key.endsWith("export-state.json")) {
        stopped = true;
        return;
      }
      return put(key, value, o);
    }) as typeof b.put;
    b.delete = (async (keys: string | string[]) => (stopped ? undefined : del(keys))) as typeof b.delete;
    await expect(exportSlice(ctx, j, opts, tiny)).rejects.toBeInstanceOf(Defer);
    expect(stopped).toBe(true);
    b.put = put;
    b.delete = del;
    // The job's row still names the folder (the runner kept the payload of the slice before).
    let out: Awaited<ReturnType<typeof exportSlice>> | null = null;
    for (let i = 0; i < 1000 && !out; i++) {
      payload();
      out = await exportSlice(ctx, j, opts, tiny).catch((e) => {
        if (e instanceof Defer) return null;
        throw e;
      });
    }
    expect(out!.fingerprint).toBe(whole.fingerprint);
    const [a, c] = [await read(b, whole.key), await read(b, out!.key)];
    for (const name of a.names("workspaces/")) expect(await c.json(name)).toEqual(await a.json(name));

    // A tail whose bytes do not match the state: the export starts again in a new folder, and the old upload is aborted.
    const k = job();
    await expect(exportSlice(ctx, k, opts, tiny)).rejects.toBeInstanceOf(Defer);
    k.payload = JSON.parse(String(db.value("SELECT payload FROM job WHERE id = ?", k.id)));
    const folder = String(k.payload[EXPORT_REF]);
    const tailKey = [...b.objects.keys()].find((key) => key.includes(folder) && key.includes("export-tail-"))!;
    b.objects.get(tailKey)!.data = new Uint8Array([1, 2, 3]);
    await expect(exportSlice(ctx, k, opts, tiny)).rejects.toBeInstanceOf(Defer);
    k.payload = JSON.parse(String(db.value("SELECT payload FROM job WHERE id = ?", k.id)));
    expect(k.payload[EXPORT_REF]).not.toBe(folder);
    expect([...b.objects.keys()].some((key) => key.includes(folder))).toBe(false);
    expect([...b.uploads.values()].filter((u) => u.state === "aborted")).toHaveLength(1);
  });

  it("goes on with the same upload after a slice that could not start, and aborts it after a failed step", async () => {
    const b = files();
    seed(30);
    const j = job();
    await expect(exportSlice(ctx, j, { includeFiles: false }, { ms: Infinity, items: 1, fileBytes: Infinity })).rejects.toBeInstanceOf(Defer);
    j.payload = JSON.parse(String(db.value("SELECT payload FROM job WHERE id = ?", j.id)));
    expect(typeof j.payload[EXPORT_REF]).toBe("string");
    // The state cannot be read: nothing is lost, and the next run goes on with the same upload.
    const spy = vi.spyOn(b, "get").mockRejectedValueOnce(new Error("R2 is down"));
    await expect(exportSlice(ctx, j, { includeFiles: false })).rejects.toThrow(/R2 is down/);
    spy.mockRestore();
    const out = await exportSlice(ctx, j, { includeFiles: false });
    expect(out.bytes).toBeGreaterThan(0);
    expect([...b.uploads.values()].map((u) => u.state)).toEqual(["done"]);

    // A step that fails: the upload is aborted, the state deleted, and the payload names no export.
    const k = job();
    await expect(exportSlice(ctx, k, { includeFiles: false }, { ms: Infinity, items: 1, fileBytes: Infinity })).rejects.toBeInstanceOf(Defer);
    k.payload = JSON.parse(String(db.value("SELECT payload FROM job WHERE id = ?", k.id)));
    const put = vi.spyOn(b, "put").mockRejectedValue(new Error("no space"));
    await expect(exportSlice(ctx, k, { includeFiles: false }, { ms: Infinity, items: 1, fileBytes: Infinity })).rejects.toThrow(/no space/);
    put.mockRestore();
    expect([...b.uploads.values()].map((u) => u.state)).toEqual(["done", "aborted"]);
    expect([...b.objects.keys()].filter((key) => key.includes("export-state"))).toEqual([]);
    expect(JSON.parse(String(db.value("SELECT payload FROM job WHERE id = ?", k.id)))[EXPORT_REF]).toBeNull();
  });
});

describe("the part size of an export", () => {
  it("grows with the archive so that it stays below 10,000 parts, and refuses what one archive cannot hold", () => {
    expect(partSizeFor(0)).toBe(8 * 2 ** 20);
    expect(partSizeFor(50 * 2 ** 30)).toBe(8 * 2 ** 20);
    const big = 120 * 2 ** 30;
    const size = partSizeFor(big);
    expect(size % 2 ** 20).toBe(0);
    expect(Math.ceil(big / size)).toBeLessThanOrEqual(9000);
    expect(partSizeFor(250 * 2 ** 30)).toBeLessThanOrEqual(MAX_PART);
    expect(() => partSizeFor(1024 * 2 ** 30)).toThrow(Invalid);
  });
});

describe("a board that cannot be read", () => {
  it("is named in the manifest, and the export goes on", async () => {
    const b = files();
    const w = seed(10);
    // Make the main board's rows unreadable: a row with JSON that does not parse.
    db.run(`UPDATE "row" SET data = '{not json' WHERE id = ?`, w.rows[0]);
    const out = await writeFullExport(ctx, { includeFiles: false });
    const failed = (out.manifest.failed_boards ?? []) as { board_id: string }[];
    expect(failed.map((f) => f.board_id)).toEqual([w.main.id]);
    const archive = await read(b, out.key);
    expect(archive.has(`workspaces/${w.ws}/boards/${w.main.id}.json`)).toBe(false);
    expect(archive.has(`workspaces/${w.ws}/boards/${w.clients.id}.json`)).toBe(true);
  });

  it("is named in the run of a download", async () => {
    files();
    const w = seed(10);
    db.run(`UPDATE "row" SET data = '{not json' WHERE id = ?`, w.rows[0]);
    const run = addRun(ctx, { kind: "download", params: { include_files: false } });
    const j = job();
    j.payload = { run_id: run.id };
    db.run("UPDATE job SET payload = ? WHERE id = ?", JSON.stringify(j.payload), j.id);
    const handler = JOB_HANDLERS.get(EXPORT_JOB)!;
    for (let i = 0; i < 100; i++) {
      try {
        await handler(ctx, j.payload, j);
        break;
      } catch (e) {
        if (!(e instanceof Defer)) throw e;
        j.payload = JSON.parse(String(db.value("SELECT payload FROM job WHERE id = ?", j.id)));
      }
    }
    const done = runs(ctx).find((r) => r.id === run.id)!;
    expect(done.status).toBe("done");
    expect(done.result.failed_boards).toEqual([{ id: w.main.id, name: db.value("SELECT name FROM board WHERE id = ?", w.main.id) }]);
  });
});
