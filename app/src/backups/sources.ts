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

const STAMP = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})-[0-9a-f]{8}$/;

/** Export archives under one folder of this customer's prefix in the files bucket (`exports/nightly/`). A snapshot's
 *  name is its folder there: `<stamp>-<8 hex>`. */
export function r2Source(ctx: Ctx, name: string, folder: string, tags: string[]): SnapshotSource {
  if (!folder.startsWith(EXPORTS) || !folder.endsWith("/")) throw new Error(`${folder} is not an export folder`);
  const prefix = r2Key(ctx, folder);

  async function tarOf(snapshot: string): Promise<R2Object | null> {
    if (!STAMP.test(snapshot)) return null;
    const listed = await ctx.env.FILES.list({ prefix: `${prefix}${snapshot}/`, limit: 10 });
    return listed.objects.find((o) => o.key.endsWith(".tar")) ?? null;
  }

  return {
    name,
    async list() {
      const out: SnapshotInfo[] = [];
      let cursor: string | undefined;
      do {
        const listed = await ctx.env.FILES.list({ prefix, cursor, limit: 1000 });
        for (const o of listed.objects) {
          const [snapshot, file] = o.key.slice(prefix.length).split("/");
          const m = STAMP.exec(snapshot ?? "");
          if (!m || !file?.endsWith(".tar")) continue;
          out.push({ id: `${name}.${snapshot}`, source: name, time: `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}.000Z`, tags, size: o.size });
        }
        cursor = listed.truncated ? listed.cursor : undefined;
      } while (cursor);
      return out.sort((a, b) => (a.time < b.time ? 1 : -1));
    },
    async open(snapshot) {
      const tar = await tarOf(snapshot);
      if (!tar) return null;
      const bytes: ByteSource = {
        size: tar.size,
        async range(offset, length) {
          const obj = await ctx.env.FILES.get(tar.key, { range: { offset, length } });
          if (!obj) throw new Error("The backup was removed while it was read");
          return new Uint8Array(await obj.arrayBuffer());
        },
      };
      const idx = await ctx.env.FILES.get(tar.key + INDEX_SUFFIX);
      const index = idx ? ((await idx.json()) as ArchiveIndex) : null;
      return ArchiveReader.open(bytes, index);
    },
  };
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
