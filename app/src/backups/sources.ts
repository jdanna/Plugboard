/** Where snapshots are read from: a place that holds export archives (src/backups/export.ts). The hosted service keeps
 *  its nightly exports in the files bucket (`r2Source`); a self-hosted server keeps snapshots at the storage providers its
 *  admin added. Each edition says which sources it has through `edition.snapshotSources`. */
import type { Ctx } from "../ctx";
import { r2Key } from "../storage";
import { type ArchiveIndex, ArchiveReader, type ByteSource } from "./archive";
import { EXPORTS, INDEX_SUFFIX } from "./export";

export interface SnapshotInfo {
  /** `<source name>.<name in the source>`: what the restore routes take. Letters, digits, `-`, `_` and one `.`. */
  id: string;
  source: string;
  /** When it was made (ISO). */
  time: string;
  /** What made it: `nightly`, `manual`, `restore` (before a restore). */
  tags: string[];
  size: number;
}

export interface SnapshotSource {
  /** A short name, unique among the edition's sources: letters, digits, `-` and `_`. */
  name: string;
  /** Newest first. */
  list(): Promise<SnapshotInfo[]>;
  /** The archive of one snapshot (`name`: the part of its id after the source), or null when it is gone. */
  open(name: string): Promise<ArchiveReader | null>;
}

/** What holds archives: the files bucket, or a storage provider. Keys are relative to the holder's own root. */
export interface ObjectStore {
  list(prefix: string): Promise<{ key: string; size: number }[]>;
  /** `length` bytes of an object from `offset`. */
  range(key: string, offset: number, length: number): Promise<Uint8Array>;
  /** A small JSON object, or null when there is none. */
  json<T>(key: string): Promise<T | null>;
}

export const STAMP = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})-[0-9a-f]{8}$/;

/** The archives under one folder of a store. A snapshot's name is its folder there: `<stamp>-<8 hex>`, which holds the
 *  archive (`….tar`) and its index. */
export function storeSource(name: string, store: ObjectStore, folder: string, tags: string[]): SnapshotSource {
  return {
    name,
    async list() {
      const out: SnapshotInfo[] = [];
      for (const o of await store.list(folder)) {
        const [snapshot, file] = o.key.slice(folder.length).split("/");
        const m = STAMP.exec(snapshot ?? "");
        if (!m || !file?.endsWith(".tar")) continue;
        out.push({ id: `${name}.${snapshot}`, source: name, time: `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}.000Z`, tags, size: o.size });
      }
      return out.sort((a, b) => (a.time < b.time ? 1 : -1));
    },
    async open(snapshot) {
      if (!STAMP.test(snapshot)) return null;
      const tar = (await store.list(`${folder}${snapshot}/`)).find((o) => o.key.endsWith(".tar"));
      if (!tar) return null;
      const bytes: ByteSource = { size: tar.size, range: (offset, length) => store.range(tar.key, offset, length) };
      return ArchiveReader.open(bytes, await store.json<ArchiveIndex>(tar.key + INDEX_SUFFIX));
    },
  };
}

/** This customer's part of the files bucket as a store. */
export function r2Store(ctx: Ctx): ObjectStore {
  const root = r2Key(ctx, "");
  return {
    async list(prefix) {
      const out: { key: string; size: number }[] = [];
      let cursor: string | undefined;
      do {
        const listed = await ctx.env.FILES.list({ prefix: root + prefix, cursor, limit: 1000 });
        for (const o of listed.objects) out.push({ key: o.key.slice(root.length), size: o.size });
        cursor = listed.truncated ? listed.cursor : undefined;
      } while (cursor);
      return out;
    },
    async range(key, offset, length) {
      const obj = await ctx.env.FILES.get(root + key, { range: { offset, length } });
      if (!obj) throw new Error("The backup was removed while it was read");
      return new Uint8Array(await obj.arrayBuffer());
    },
    async json<T>(key: string) {
      const obj = await ctx.env.FILES.get(root + key);
      return obj ? ((await obj.json()) as T) : null;
    },
  };
}

/** Export archives under one folder of this customer's prefix in the files bucket (`exports/nightly/`). */
export function r2Source(ctx: Ctx, name: string, folder: string, tags: string[]): SnapshotSource {
  if (!folder.startsWith(EXPORTS) || !folder.endsWith("/")) throw new Error(`${folder} is not an export folder`);
  return storeSource(name, r2Store(ctx), folder, tags);
}

/** The source and the snapshot's name in it, from a snapshot id; null for an id of no source. */
export function findSnapshot(sources: SnapshotSource[], id: string): { source: SnapshotSource; name: string } | null {
  const dot = id.indexOf(".");
  if (dot < 1) return null;
  const source = sources.find((s) => s.name === id.slice(0, dot));
  return source ? { source, name: id.slice(dot + 1) } : null;
}

/** Every snapshot of every source, newest first. A source that fails (a provider that is down) is left out. */
export async function listSnapshots(sources: SnapshotSource[]): Promise<SnapshotInfo[]> {
  const lists = await Promise.all(sources.map((s) => s.list().catch(() => [] as SnapshotInfo[])));
  return lists.flat().sort((a, b) => (a.time < b.time ? 1 : -1));
}
