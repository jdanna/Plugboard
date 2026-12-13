/** Changes that lower the billed use and must not change what a person sees:
 *  - an export can compress its entries (src/backups/export.ts; the hosted nightly export: test/saas/costSavings.test.ts);
 *  - a small picture is its own preview, and a browser's tile is stored as it came (src/previews, src/services/files.ts);
 *  - API requests are counted in memory during a burst (src/services/entitlements.ts);
 *  - the "was updated" email waits and merges the edits of one row (src/services/notifications.ts). */
import { beforeEach, describe, expect, it } from "vitest";
import { INDEX_SUFFIX, writeFullExport } from "../src/backups/export";
import { r2Source } from "../src/backups/sources";
import { MIGRATIONS } from "../src/db/schema";
import type { StoredFile } from "../src/models";
import { DIRECT_TILE_MAX, drawPending, pictureType, saveBrowserPreview } from "../src/previews";
import { API_COUNT_FLUSH_MS, API_COUNT_FLUSH_REQUESTS, API_USAGE, apiRequestsUsed, countApiRequest } from "../src/services/entitlements";
import { Invalid } from "../src/services/errors";
import { ROW_UPDATED, domainEvent, eventToDict, hooks } from "../src/services/events";
import { ORIGINAL_MAX, firstPreviewState, objectKey, previewKey, servePreview } from "../src/services/files";
import { UPDATE_DELAY_SECONDS, UPDATE_JOB, mergeChanges } from "../src/services/notifications";
import { type FakeBucket, bucket } from "./bucket";
import { ctx, db, seed } from "./rowQueryWorld";
import { memoryDb } from "./sqlite";

function files(): FakeBucket {
  const b = bucket();
  (ctx.env as unknown as { FILES: FakeBucket }).FILES = b;
  Object.assign(ctx.tenant, { slug: "acme", origin: "https://acme.example" });
  return b;
}

describe("a compressed export", () => {
  it("compresses each JSON entry, and a reader gets the same entries under the same names", async () => {
    const b = files();
    const w = seed(60);
    const plain = await writeFullExport(ctx, { includeFiles: false, folder: "exports/plain/" });
    const small = await writeFullExport(ctx, { includeFiles: false, folder: "exports/nightly/", compress: true });
    expect(plain.manifest.version).toBe(2);
    expect(small.manifest).toMatchObject({ version: 3, compressed: true });
    expect(small.bytes).toBeLessThan(plain.bytes);
    expect(small.fingerprint).toBe(plain.fingerprint);

    const open = async (name: string, folder: string) => {
      const s = r2Source(ctx, name, folder, [name]);
      return (await s.open((await s.list())[0].id.split(".")[1]))!;
    };
    const a = await open("plain", "exports/plain/"), z = await open("nightly", "exports/nightly/");
    const path = `workspaces/${w.ws}/boards/${w.main.id}.json`;
    expect(z.names("").sort()).toEqual(a.names("").sort());
    expect(await z.json(path)).toEqual(await a.json(path));
    expect(await z.json(`workspaces/${w.ws}/workspace.json`)).toEqual(await a.json(`workspaces/${w.ws}/workspace.json`));
    // Without the index the reader finds the same entries by the tar headers.
    b.objects.delete(small.objectKey + INDEX_SUFFIX);
    const scanned = await open("nightly", "exports/nightly/");
    expect(await scanned.json(path)).toEqual(await a.json(path));
  });
});

describe("preview pictures", () => {
  const file = (over: Partial<StoredFile>): StoredFile => ({ id: crypto.randomUUID(), workspace_id: "w", storage_key: `w/${crypto.randomUUID()}/a.png`,
    filename: "a.png", content_type: "image/png", size: 1000, uploaded_by: null, unreferenced_since: null, needs_check: true, preview: null, remote: null,
    created_at: "2026-12-01T00:00:00.000Z", updated_at: "2026-12-01T00:00:00.000Z", ...over });
  const WEBP = new Uint8Array([0x52, 0x49, 0x46, 0x46, 1, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 1, 2, 3]);

  it("a small picture is its own preview; a large one waits for the browser that said it sends the tile", () => {
    expect(firstPreviewState({ filename: "a.png", remote: null, size: ORIGINAL_MAX })).toBe("original");
    expect(firstPreviewState({ filename: "a.png", remote: null, size: ORIGINAL_MAX + 1 })).toBeNull();
    expect(firstPreviewState({ filename: "a.JPG", remote: null, size: ORIGINAL_MAX + 1 }, true)).toBe("client");
    expect(firstPreviewState({ filename: "a.heic", remote: null, size: 10 }, true)).toBeNull();
    expect(firstPreviewState({ filename: "a.svg", remote: null, size: 10 })).toBeNull();
    expect(firstPreviewState({ filename: "a.pdf", remote: null, size: 10 }, true)).toBeNull();
    expect(firstPreviewState({ filename: "a.png", remote: { provider: "dropbox" }, size: 10 })).toBeNull();
  });

  it("serves the original as the tile of a small picture, with the type of its extension", async () => {
    const b = files();
    const f = file({ preview: "original", content_type: "text/html" });
    await b.put(objectKey(ctx, f.storage_key), new Uint8Array([1, 2, 3]));
    const res = await servePreview(ctx, f, "tile");
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
    await expect(servePreview(ctx, f, "large")).rejects.toThrow("No preview");
  });

  it("stores a browser's tile as it came, after a check of its first bytes, with no Images binding", async () => {
    const b = files();
    const w = seed(5);
    const f = file({ workspace_id: w.ws, preview: "client", size: ORIGINAL_MAX + 1 });
    db.insert("stored_file", f);
    expect(pictureType(new TextEncoder().encode("<html>"))).toBeNull();
    await expect(saveBrowserPreview(ctx, f, new TextEncoder().encode("<html><script>").buffer as ArrayBuffer)).rejects.toThrow(Invalid);
    await expect(saveBrowserPreview(ctx, f, new ArrayBuffer(DIRECT_TILE_MAX + 1))).rejects.toThrow(Invalid);
    expect(await saveBrowserPreview(ctx, f, WEBP.buffer as ArrayBuffer)).toBe(true);
    expect(b.objects.get(objectKey(ctx, previewKey(f.storage_key, "tile")))!.contentType).toBe("image/webp");
    const now = db.get<StoredFile>("stored_file", f.id)!;
    expect(now.preview).toBe("ready");
    expect((await servePreview(ctx, now, "tile")).headers.get("content-type")).toBe("image/webp");
    // A second browser is too late.
    expect(await saveBrowserPreview(ctx, now, WEBP.buffer as ArrayBuffer)).toBe(false);
  });

  it("the job gives each new file its state without the binding: original, client or none", async () => {
    files();
    const w = seed(5);
    const add = (name: string, size: number) => {
      const f = file({ workspace_id: w.ws, filename: name, size, storage_key: `${w.ws}/${crypto.randomUUID()}/${name}` });
      db.insert("stored_file", f);
      return f.id;
    };
    const small = add("logo.png", 5000), photo = add("photo.jpg", 3_000_000), pdf = add("doc.pdf", 9000), heic = add("p.heic", 9000), zip = add("a.zip", 9000);
    await drawPending(ctx);
    const state = (id: string) => db.value("SELECT preview FROM stored_file WHERE id = ?", id);
    expect([state(small), state(photo), state(pdf), state(heic), state(zip)]).toEqual(["original", "client", "client", "none", "none"]);
  });
});

describe("the count of API requests", () => {
  const stored = (d: ReturnType<typeof memoryDb>) => Number(d.value("SELECT coalesce(sum(CAST(value AS INTEGER)), 0) FROM _meta WHERE key LIKE ?", `${API_USAGE}%`));

  it("writes the first request at once, then once for a burst, and always knows the whole number", () => {
    const d = memoryDb();
    const t0 = Date.parse("2026-12-10T10:00:00.000Z");
    countApiRequest(d, t0);
    expect(stored(d)).toBe(1);
    for (let i = 1; i <= 30; i++) countApiRequest(d, t0 + i * 10);
    expect(stored(d)).toBe(1); // 30 wait in memory
    countApiRequest(d, t0 + API_COUNT_FLUSH_MS);
    expect(stored(d)).toBe(32);
    for (let i = 1; i < API_COUNT_FLUSH_REQUESTS; i++) countApiRequest(d, t0 + API_COUNT_FLUSH_MS + i);
    expect(stored(d)).toBe(32);
    countApiRequest(d, t0 + API_COUNT_FLUSH_MS + API_COUNT_FLUSH_REQUESTS);
    expect(stored(d)).toBe(32 + API_COUNT_FLUSH_REQUESTS);
  });

  it("the limit check counts the requests that wait", () => {
    const d = memoryDb();
    const now = Date.now();
    for (let i = 0; i < 3; i++) countApiRequest(d, now + i);
    expect(stored(d)).toBe(1);
    expect(apiRequestsUsed(d)).toBe(3);
  });

  it("a request on the next day writes the day before first", () => {
    const d = memoryDb();
    const t0 = Date.parse("2026-12-10T23:59:59.000Z");
    countApiRequest(d, t0);
    countApiRequest(d, t0 + 100);
    countApiRequest(d, t0 + 2000);
    expect(d.meta(`${API_USAGE}2026-12-10`)).toBe(2);
    expect(apiRequestsUsed(d) >= 0).toBe(true);
  });

  it("the first counter of a day drops the counters before the previous month", () => {
    const d = memoryDb();
    for (const day of ["2025-12-31", "2026-09-30", "2026-10-31", "2026-11-01", "2026-11-30", "2026-12-01"]) d.setMeta(`${API_USAGE}${day}`, 5);
    d.setMeta("usage:runs:2026-01", 3);
    countApiRequest(d, Date.parse("2026-12-10T10:00:00.000Z"));
    const keys = d.raw<{ key: string }>("SELECT key FROM _meta WHERE key LIKE 'usage:%' ORDER BY key").map((r) => r.key);
    expect(keys).toEqual([`${API_USAGE}2026-11-01`, `${API_USAGE}2026-11-30`, `${API_USAGE}2026-12-01`, `${API_USAGE}2026-12-10`, "usage:runs:2026-01", "usage:storage"]);
    // January: the previous month is December of the year before.
    countApiRequest(d, Date.parse("2027-01-02T10:00:00.000Z"));
    const left = d.raw<{ key: string }>("SELECT key FROM _meta WHERE key LIKE 'usage:api:%' ORDER BY key").map((r) => r.key);
    expect(left).toEqual([`${API_USAGE}2026-12-01`, `${API_USAGE}2026-12-10`, `${API_USAGE}2027-01-02`]);
  });
});

describe("the email about an updated item", () => {
  beforeEach(() => db.run("DELETE FROM job"));

  it("merges the changes of one column: the first old value, the last new value", () => {
    const merged = mergeChanges(
      [{ field_id: "a", field_name: "Status", old_text: "New", new_text: "Doing" }, { field_id: "b", field_name: "Due", old_text: "", new_text: "Mon" }],
      [{ field_id: "a", field_name: "Status", old_text: "Doing", new_text: "Done" }, { field_id: "c", field_name: "Note", old_text: "", new_text: "x" }]);
    expect(merged).toEqual([
      { field_id: "a", field_name: "Status", old_text: "New", new_text: "Done" },
      { field_id: "b", field_name: "Due", old_text: "", new_text: "Mon" },
      { field_id: "c", field_name: "Note", old_text: "", new_text: "x" },
    ]);
  });

  it("queues one delayed job for the edits of one row by one person, and a job of its own for another row", () => {
    const edit = (row: string, user: string, field: string, from: string, to: string) => {
      const e = domainEvent({ type: ROW_UPDATED, workspace_id: "w", board_id: "b", row_id: row,
        actor: { type: "user", user_id: user, label: "Ana", depth: 0 } as never,
        data: { changes: [{ field_id: field, field_name: field, field_type: "text", old_text: from, new_text: to }] } });
      hooks.queueNotify!(ctx, e, { event: eventToDict(e) });
    };
    const before = Date.now();
    edit("r1", "u1", "Status", "New", "Doing");
    edit("r1", "u1", "Status", "Doing", "Done");
    edit("r1", "u1", "Due", "", "Mon");
    edit("r2", "u1", "Status", "New", "Doing");
    edit("r1", "u2", "Status", "Done", "New");
    const jobs = db.all<{ kind: string; ref: string; run_at: string; payload: { event: { data: { changes: Record<string, string>[] } } } }>("job", "SELECT * FROM job ORDER BY id");
    expect(jobs.map((j) => [j.kind, j.ref])).toEqual([[UPDATE_JOB, "r1:u1"], [UPDATE_JOB, "r2:u1"], [UPDATE_JOB, "r1:u2"]]);
    expect(Date.parse(jobs[0].run_at)).toBeGreaterThanOrEqual(before + UPDATE_DELAY_SECONDS * 1000);
    expect(jobs[0].payload.event.data.changes.map((c) => [c.field_name, c.old_text, c.new_text])).toEqual([["Status", "New", "Done"], ["Due", "", "Mon"]]);
  });
});

describe("the schema", () => {
  it("has no index that only costs writes", () => {
    const d = memoryDb();
    const names = d.raw<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index'").map((r) => r.name);
    for (const gone of ["ix_row_activity_board_id", "ix_row_board_parent", "ix_row_created_by", "ix_row_updated_by"]) expect(names).not.toContain(gone);
    expect(names).toEqual(expect.arrayContaining(["ix_row_board_parent_position", "ix_row_activity_row_created", "ix_row_group_id", "ix_row_parent_row_id"]));
    expect(MIGRATIONS.find((m) => m.name === "drop_unused_indexes")!.version).toBe(7);
  });
});
