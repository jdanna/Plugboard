/** Reads one entry of an export archive (src/backups/export.ts) without the whole tar: by the archive's index when it
 *  has one (format version 2), by its tar headers when it does not (version 1). `ByteSource` is whatever holds the tar:
 *  an R2 object, or an object at a self-hosted server's own storage provider. */
import { FORMAT, FORMAT_VERSION, GZ, gunzip } from "./export";

export interface ByteSource {
  size: number;
  /** `length` bytes from `offset`; fewer only at the end of the object. */
  range(offset: number, length: number): Promise<Uint8Array>;
}

export interface ArchiveIndex {
  format: string;
  version: number;
  manifest: Manifest;
  /** Path, where the content starts, size. */
  entries: [string, number, number][];
}

export interface ManifestWorkspace {
  id: string;
  name: string;
  boards: number;
  items: number;
  notebooks: number;
  panes: number;
  members: number;
  files: number;
  file_bytes: number;
}

export interface Manifest {
  format: string;
  version: number;
  tenant: { id: string; slug: string; origin: string };
  created_at: string;
  include_files: boolean;
  partial?: boolean;
  /** Set when the archive holds every table (`db/`): a restore of the whole server can read it. */
  database?: { schema_version: number; rows: number };
  workspaces: ManifestWorkspace[];
}

export class ArchiveError extends Error {}

const utf8 = new TextDecoder();
/** Headers are read a window at a time: the entries of an export without files are small and close together. */
const WINDOW = 2 ** 20;

function text(block: Uint8Array, at: number, len: number): string {
  let end = at;
  while (end < at + len && block[end] !== 0) end++;
  return utf8.decode(block.subarray(at, end));
}

/** The size of a tar entry from its header: octal, or the base-256 form (first byte 0x80) of an entry above 8 GiB. */
export function tarSize(h: Uint8Array): number {
  if (h[124] & 0x80) {
    let n = 0;
    for (let i = 125; i < 136; i++) n = n * 256 + h[i];
    return n;
  }
  return parseInt(text(h, 124, 12).trim() || "0", 8);
}

/** Every entry of a tar, from its headers. */
async function scan(bytes: ByteSource): Promise<[string, number, number][]> {
  const entries: [string, number, number][] = [];
  let at = 0;
  let win: Uint8Array = new Uint8Array(0);
  let winAt = 0;
  while (at + 512 <= bytes.size) {
    if (at < winAt || at + 512 > winAt + win.length) {
      win = await bytes.range(at, Math.min(WINDOW, bytes.size - at));
      winAt = at;
      if (win.length < 512) break;
    }
    const h = win.subarray(at - winAt, at - winAt + 512);
    if (h.every((b) => b === 0)) break; // the end of the tar
    const name = text(h, 0, 100);
    const prefix = text(h, 345, 155);
    const size = tarSize(h);
    if (!name || Number.isNaN(size)) throw new ArchiveError("That file isn't a Plugboard export");
    entries.push([prefix ? `${prefix}/${name}` : name, at + 512, size]);
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return entries;
}

export class ArchiveReader {
  private at = new Map<string, [number, number]>();

  /** Entries stored as gzip files (`<name>.gz`, format version 3): they are listed and read under `<name>`. */
  private zipped = new Set<string>();

  private constructor(private bytes: ByteSource, public manifest: Manifest, entries: [string, number, number][]) {
    for (const [path, offset, size] of entries) {
      const gz = path.endsWith(`.json${GZ}`);
      const name = gz ? path.slice(0, -GZ.length) : path;
      this.at.set(name, [offset, size]);
      if (gz) this.zipped.add(name);
    }
  }

  /** `index`: the parsed `<archive>.index.json`, when the archive has one. */
  static async open(bytes: ByteSource, index?: ArchiveIndex | null): Promise<ArchiveReader> {
    let entries = index?.entries;
    let manifest = index?.manifest;
    if (!entries || !manifest) {
      entries = await scan(bytes);
      const m = entries.find(([name]) => name === "manifest.json");
      if (!m) throw new ArchiveError("That export isn't complete: it has no manifest");
      manifest = JSON.parse(utf8.decode(await bytes.range(m[1], m[2]))) as Manifest;
    }
    if (manifest.format !== FORMAT) throw new ArchiveError("That file isn't a Plugboard export");
    if (manifest.version > FORMAT_VERSION) throw new ArchiveError("That backup comes from a newer version of Plugboard: update this server first");
    return new ArchiveReader(bytes, manifest, entries);
  }

  has(name: string): boolean {
    return this.at.has(name);
  }

  /** The paths under a folder (`workspaces/<id>/boards/`). */
  names(prefix: string): string[] {
    return [...this.at.keys()].filter((n) => n.startsWith(prefix));
  }

  size(name: string): number | null {
    return this.at.get(name)?.[1] ?? null;
  }

  async read(name: string): Promise<Uint8Array | null> {
    const e = this.at.get(name);
    if (!e) return null;
    if (!e[1]) return new Uint8Array(0);
    const data = await this.bytes.range(e[0], e[1]);
    if (data.length !== e[1]) throw new ArchiveError(`The backup is cut short: ${name} is not all there`);
    if (!this.zipped.has(name)) return data;
    try {
      return await gunzip(data);
    } catch {
      throw new ArchiveError(`The backup is damaged: ${name} cannot be read`);
    }
  }

  async json<T>(name: string): Promise<T | null> {
    const data = await this.read(name);
    return data ? (JSON.parse(utf8.decode(data)) as T) : null;
  }
}
