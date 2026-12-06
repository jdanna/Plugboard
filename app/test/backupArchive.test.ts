/** The export archive (src/backups/export.ts) read back one entry at a time (src/backups/archive.ts, sources.ts): by its
 *  index, and by its tar headers when it has none (an export of format version 1). */
import { describe, expect, it } from "vitest";
import { ArchiveReader } from "../src/backups/archive";
import { INDEX_SUFFIX, deleteExport, writeFullExport } from "../src/backups/export";
import { findSnapshot, listSnapshots, r2Source } from "../src/backups/sources";
import { type FakeBucket, bucket } from "./bucket";
import { ctx, db, seed } from "./rowQueryWorld";

function files(): FakeBucket {
  const b = bucket();
  (ctx.env as unknown as { FILES: FakeBucket }).FILES = b;
  Object.assign(ctx.tenant, { slug: "acme", origin: "https://acme.example" });
  return b;
}

describe("an export archive", () => {
  it("is read by its index: one board, its links, the file list with storage keys", async () => {
    const b = files();
    const w = seed(40);
    const out = await writeFullExport(ctx, { includeFiles: false, folder: "exports/nightly/" });
    expect(b.objects.has(out.objectKey + INDEX_SUFFIX)).toBe(true);

    const source = r2Source(ctx, "nightly", "exports/nightly/", ["nightly"]);
    const list = await listSnapshots([source]);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ source: "nightly", tags: ["nightly"], size: out.bytes });
    const found = findSnapshot([source], list[0].id)!;
    b.rangeReads = 0;
    const archive = (await found.source.open(found.name))!;
    expect(archive.manifest).toMatchObject({ version: 2, include_files: false, tenant: { slug: "acme" } });
    expect(archive.manifest.workspaces[0]).toMatchObject({ id: w.ws });

    const board = (await archive.json<{ board: { id: string }; items: { id: string }[]; links: { id: string; created_at: string }[] }>(`workspaces/${w.ws}/boards/${w.main.id}.json`))!;
    expect(b.rangeReads).toBe(1);
    expect(board.board.id).toBe(w.main.id);
    expect(board.items.map((i) => i.id).sort()).toEqual(db.raw<{ id: string }>('SELECT id FROM "row" WHERE board_id = ?', w.main.id).map((r) => r.id).sort());
    expect(board.links.length).toBeGreaterThan(0);
    expect(board.links[0].id).toBeTruthy();
    expect(archive.names(`workspaces/${w.ws}/boards/`).length).toBe(db.value<number>("SELECT COUNT(*) FROM board WHERE workspace_id = ?", w.ws));
    expect(await archive.read("workspaces/none.json")).toBeNull();
  });

  it("without an index is read by its tar headers, and gives the same entries", async () => {
    const b = files();
    const w = seed(40);
    const out = await writeFullExport(ctx, { includeFiles: false, folder: "exports/nightly/" });
    const source = r2Source(ctx, "nightly", "exports/nightly/", ["nightly"]);
    const name = (await source.list())[0].id.split(".")[1];
    const indexed = (await source.open(name))!;
    b.objects.delete(out.objectKey + INDEX_SUFFIX);
    const scanned = (await source.open(name))!;
    expect(scanned.names("").sort()).toEqual(indexed.names("").sort());
    expect(scanned.manifest).toEqual(indexed.manifest);
    const path = `workspaces/${w.ws}/boards/${w.main.id}.json`;
    expect(await scanned.json(path)).toEqual(await indexed.json(path));
  });

  it("of some boards holds those boards and their subitems boards only, and says it is partial", async () => {
    files();
    const w = seed(20);
    await writeFullExport(ctx, { includeFiles: false, folder: "exports/restore/", boards: [w.main.id] });
    const source = r2Source(ctx, "restore", "exports/restore/", ["restore"]);
    const archive = (await source.open((await source.list())[0].id.split(".")[1]))!;
    expect(archive.manifest.partial).toBe(true);
    const boards = archive.names(`workspaces/${w.ws}/boards/`).map((n) => n.split("/").pop()!.replace(".json", ""));
    expect(boards.sort()).toEqual([w.main.id, w.sub.id].sort());
  });

  it("refuses a newer format, and goes with its index when it is deleted", async () => {
    const b = files();
    seed(5);
    const out = await writeFullExport(ctx, { includeFiles: false });
    const idx = JSON.parse(new TextDecoder().decode(b.objects.get(out.objectKey + INDEX_SUFFIX)!.data));
    idx.manifest.version = 99;
    await expect(ArchiveReader.open({ size: 0, range: async () => new Uint8Array(0) }, idx)).rejects.toThrow(/newer version/);
    await deleteExport(ctx, out.key);
    expect([...b.objects.keys()]).toEqual([]);
  });
});
