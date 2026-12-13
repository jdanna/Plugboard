/** The customer's own full export: everything in this installation as one tar file in R2 (JSON plus files).
 *
 *  It replaces the original's "Download everything" (backups/runner.py: a `pg_dump` and the bucket, encrypted). Here the
 *  platform keeps the backups (Durable Object point-in-time recovery, nightly exports); this file is the copy a customer
 *  takes away. Layout of the tar:
 *    manifest.json                               format, tenant, when, counts per workspace
 *    users.json                                  the accounts (id, name, email, picture): no passwords, sessions or keys
 *    workspaces/<id>/workspace.json              the workspace, its members (role, access), folders and a list of its boards
 *    workspaces/<id>/boards/<board id>.json      board, columns, groups, views, presets, automations, items (stored values
 *                                                in `values`, readable ones by column name in `fields`: null in the nightly
 *                                                export), links, comments, inbound hooks and public links
 *    workspaces/<id>/activity/<board id>/<n>.json the history of the board's items, 5,000 rows a page
 *    workspaces/<id>/notebooks/<id>.json         a notebook (Markdown body)
 *    workspaces/<id>/panes/<id>.json             a pane (widget layout)
 *    workspaces/<id>/files.json                  the stored files' records, each with its `path` in the tar
 *    files/<workspace id>/<file id>/<name>       the files themselves (when asked for)
 *  Beside the tar, `<name>.tar.index.json` holds the manifest and where each entry is, so a restore reads one board with a
 *  range request (src/backups/archive.ts). Version 1 had no index, no `storage_key` in files.json and no link ids.
 *  Version 3 (the hosted nightly export, `compress`) holds each JSON entry but the manifest as a gzip file of its own
 *  (`….json.gz`), so one entry can still be read by range.
 *  Left out on purpose: password hashes, sessions, API keys, webhook secrets and integration credentials.
 *
 *  The tar goes to R2 as a multipart upload, a part at a time, so neither the export nor any file is held in memory whole.
 *  The part size follows the size of the archive (`partSizeFor`), so an upload stays below 10,000 parts.
 *  Rows are read a board at a time between awaits: the export is not one snapshot, as edits made while it runs may or may
 *  not be in it. A job writes a long export in slices (`exportSlice`): each slice runs in its own alarm, and the state
 *  between two slices (the upload, its parts, the place) is kept in R2 beside the archive. A reader accepts an archive
 *  without the newer keys (activity, hooks, links, `failed_boards`). */
import { createHash } from "node:crypto";
import { DUMP_INFO, dumpTables } from "./tables";
import type { Ctx } from "../ctx";
import { nowIso } from "../db/sql";
import { Defer, type JobRow, keepPayload, registerJob } from "../jobs";
import type { Activity, Board, Field, Notebook, Pane, Row, StoredFile, Workspace } from "../models";
import { ROW_COLUMNS } from "../models";
import { withTexts } from "../services/activity";
import { Invalid } from "../services/errors";
import { boardFields } from "../services/fields";
import { objectKey } from "../services/files";
import { DataGraph } from "../services/graph";
import { r2Key } from "../storage";

export const EXPORTS = "exports/";
export const FORMAT = "plugboard-export";
/** The newest version this code reads. Version 3 has JSON entries that are gzip files (`<path>.json.gz`): only an export
 *  written with `compress` is one. Any other export is still version 2, so an older server reads it. */
export const FORMAT_VERSION = 3;
export const PLAIN_VERSION = 2;
/** What a compressed entry's path ends with. A reader gives the entry under its path without it (src/backups/archive.ts). */
export const GZ = ".gz";

/** Gzip, as the platform's streams do it (Workers and Node have both classes). */
export async function gzip(data: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await new Response(new Blob([data]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer());
}

export async function gunzip(data: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());
}
/** The index of an archive is the object at its key plus this. */
export const INDEX_SUFFIX = ".index.json";
/** R2 multipart parts are all one size, the last aside, and at least 5 MiB. An upload holds at most 10,000 parts. */
const MIN_PART = 8 * 2 ** 20;
/** The parts that the size of a part is planned for: 10,000 less a margin for the JSON entries, which are estimated. */
const PLANNED_PARTS = 9000;
/** The largest part this code sends. A part is held in memory, and a Worker has 128 MB. */
export const MAX_PART = 64 * 2 ** 20;

/** The size of each part of an upload of about `total` bytes: at least 8 MiB, rounded up to a MiB, and large enough
 *  that the upload stays below 10,000 parts. More than MAX_PART throws: the archive would be too large for one object. */
export function partSizeFor(total: number): number {
  const want = Math.ceil(Math.max(0, total) / PLANNED_PARTS);
  const size = Math.max(MIN_PART, Math.ceil(want / 2 ** 20) * 2 ** 20);
  if (size > MAX_PART) {
    throw new Invalid(`The archive would hold about ${Math.ceil(total / 2 ** 30)} GiB, more than one archive can hold (${Math.floor((MAX_PART * PLANNED_PARTS) / 2 ** 30)} GiB). Export without the files`);
  }
  return size;
}

const utf8 = new TextEncoder();

/** What a tar upload holds so far: enough to go on with it in a later slice (`ExportState.tar`). The bytes after the
 *  last full part (`tail`) are kept beside it. */
interface TarProgress {
  parts: R2UploadedPart[];
  bytes: number;
  entries: [string, number, number][];
}

/** Tar (ustar) into an R2 multipart upload. */
class TarUpload {
  private buf: Uint8Array;
  private used = 0;
  private parts: R2UploadedPart[];
  bytes: number;
  /** Every entry: its path, where its content starts in the tar, and its size. */
  entries: [string, number, number][];

  constructor(private upload: R2MultipartUpload, private part: number, from?: TarProgress & { tail: Uint8Array }) {
    this.buf = new Uint8Array(part);
    this.parts = from ? [...from.parts] : [];
    this.bytes = from?.bytes ?? 0;
    this.entries = from ? [...from.entries] : [];
    if (from?.tail.length) {
      this.buf.set(from.tail);
      this.used = from.tail.length;
    }
  }

  /** Where the upload is, and the bytes after its last full part. */
  progress(): TarProgress & { tail: Uint8Array } {
    return { parts: this.parts, bytes: this.bytes, entries: this.entries, tail: this.buf.slice(0, this.used) };
  }

  get partCount(): number {
    return this.parts.length;
  }

  private async write(data: Uint8Array): Promise<void> {
    let at = 0;
    while (at < data.length) {
      const n = Math.min(data.length - at, this.part - this.used);
      this.buf.set(data.subarray(at, at + n), this.used);
      this.used += n;
      at += n;
      if (this.used === this.part) await this.flush();
    }
    this.bytes += data.length;
  }

  private async flush(): Promise<void> {
    if (!this.used) return;
    if (this.parts.length >= 10_000) throw new Error("The archive needs more than 10,000 parts: it is larger than its plan");
    this.parts.push(await this.upload.uploadPart(this.parts.length + 1, this.buf.slice(0, this.used)));
    this.used = 0;
  }

  private async pad(size: number): Promise<void> {
    if (size % 512) await this.write(new Uint8Array(512 - (size % 512)));
  }

  async addBytes(path: string, data: Uint8Array, mtime: number): Promise<void> {
    await this.write(tarHeader(path, data.length, mtime));
    this.entries.push([path, this.bytes, data.length]);
    await this.write(data);
    await this.pad(data.length);
  }

  async addJson(path: string, value: unknown, mtime: number): Promise<void> {
    await this.addBytes(path, utf8.encode(JSON.stringify(value)), mtime);
  }

  /** A stream of exactly `size` bytes (an R2 object). A shorter one is padded, so the archive stays readable. */
  async addStream(path: string, size: number, body: ReadableStream<Uint8Array>, mtime: number): Promise<void> {
    await this.write(tarHeader(path, size, mtime));
    this.entries.push([path, this.bytes, size]);
    let left = size;
    const reader = body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      const chunk = value.length > left ? value.subarray(0, left) : value;
      await this.write(chunk);
      left -= chunk.length;
      if (!left) {
        await reader.cancel().catch(() => undefined);
        break;
      }
    }
    while (left > 0) {
      const n = Math.min(left, this.part);
      await this.write(new Uint8Array(n));
      left -= n;
    }
    await this.pad(size);
  }

  async finish(): Promise<void> {
    await this.write(new Uint8Array(1024)); // two empty blocks end a tar
    await this.flush();
    await this.upload.complete(this.parts);
  }
}

/** The largest size that the ustar size field holds in octal (11 digits): 8 GiB less one byte. */
export const OCTAL_SIZE_MAX = 8 ** 11 - 1;

/** A ustar header. A size above OCTAL_SIZE_MAX is written in the base-256 form of GNU tar (and pax readers): the
 *  first byte of the field is 0x80, and the other 11 bytes hold the size big-endian. `tar` and `scan` read both forms. */
export function tarHeader(path: string, size: number, mtime: number): Uint8Array {
  const h = new Uint8Array(512);
  const put = (text: string, at: number, len: number) => h.set(utf8.encode(text).subarray(0, len), at);
  const octal = (n: number, at: number, len: number) => put(n.toString(8).padStart(len - 1, "0"), at, len - 1);
  const [prefix, name] = splitPath(path);
  put(name, 0, 100);
  octal(0o644, 100, 8);
  octal(0, 108, 8);
  octal(0, 116, 8);
  if (size > OCTAL_SIZE_MAX) {
    h[124] = 0x80;
    let n = BigInt(size);
    for (let i = 135; i > 124; i--) {
      h[i] = Number(n & 0xffn);
      n >>= 8n;
    }
  } else octal(size, 124, 12);
  octal(mtime, 136, 12);
  h.fill(32, 148, 156); // the checksum counts its own field as spaces
  h[156] = 48; // a regular file
  put("ustar", 257, 5);
  put("00", 263, 2);
  put(prefix, 345, 155);
  let sum = 0;
  for (const b of h) sum += b;
  put(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8);
  return h;
}

/** A path as ustar holds it: up to 155 bytes of folders and 100 of name. Paths here are built to fit (`tarName`). */
function splitPath(path: string): [string, string] {
  if (utf8.encode(path).length <= 100) return ["", path];
  const i = path.lastIndexOf("/");
  return [path.slice(0, i), path.slice(i + 1)];
}

/** A file's name cut to what a tar header holds (100 bytes), keeping its extension. `files.json` has the full name. */
export function tarName(name: string): string {
  const clean = name.replace(/[\x00-\x1f/\\]/g, "_") || "file";
  if (utf8.encode(clean).length <= 100) return clean;
  const dot = clean.lastIndexOf(".");
  const ext = dot > 0 && clean.length - dot <= 11 ? clean.slice(dot) : "";
  let stem = clean.slice(0, clean.length - ext.length);
  while (utf8.encode(stem + ext).length > 100) stem = stem.slice(0, -1);
  return stem + ext;
}


/** Where an export is, in numbers and with no name of the customer's: for a watcher that must not see names (the
 *  staff's page). `bytes` is what the archive holds so far. */
export interface ExportDetail {
  stage: "database" | "boards" | "files" | "finishing";
  /** The workspace that is written now (from 1), and how many there are. */
  workspace: number;
  workspaces: number;
  /** The files of this workspace that are written, and how many it has. */
  files_done: number;
  files: number;
  bytes: number;
}

/** What a slice of an export is told while it runs. Functions do not go into the saved state: each slice passes them. */
export interface ExportHooks {
  /** Called between steps with what's being written. */
  progress?: (text: string) => void;
  /** Called at each workspace and at each file with the place in numbers. It may throw to stop the export: the upload
   *  is then aborted and nothing is kept. */
  detail?: (d: ExportDetail) => void;
}

export interface ExportOptions extends ExportHooks {
  /** The files themselves, not only their records (default true). */
  includeFiles?: boolean;
  /** Where under the customer's prefix it goes (default `exports/`; must start with it). */
  folder?: string;
  /** Only these boards (and their subitems boards), with their workspaces' records and file lists: the copy kept before
   *  a board is restored in place. The manifest says `partial`. */
  boards?: string[];
  /** Write each JSON entry (the manifest aside) as a gzip file of its own: format version 3. For exports that this
   *  service keeps and reads itself (the nightly export), not for a file that a person downloads. */
  compress?: boolean;
  /** The `fingerprint` of the last export. When this export has the same one, nothing is kept and the result says
   *  `skipped`: the last export already holds this content. */
  unlessFingerprint?: string | null;
  /** Also every table as rows (`db/`, src/backups/tables.ts): what a restore of the whole server loads. It holds
   *  password hashes and sealed credentials. Only a self-hosted server's snapshot sets it. */
  tables?: boolean;
  /** Each item's readable values by column name (`fields`), besides the stored ones (default true). A restore reads
   *  only the stored values, and the readable ones cost a computation of every value: the nightly export leaves them out. */
  named?: boolean;
}

export interface ExportResult {
  /** The storage key (as `stored_file.storage_key`: without the customer's prefix; `objectKey(ctx, key)` is the R2 key). */
  key: string;
  /** The R2 object key: `t/<tenant id>/exports/<name>`. */
  objectKey: string;
  /** The storage key of the archive's folder (`exports/…/<stamp>-<id>/`): the archive and its index are in it. */
  folderKey: string;
  filename: string;
  bytes: number;
  manifest: Record<string, unknown>;
  /** A hash of every JSON entry's path and content, the manifest aside (it holds the time). Two exports of the same
   *  data have the same one. */
  fingerprint: string;
  /** True when `unlessFingerprint` matched: no object was kept, and `key` names nothing. */
  skipped?: boolean;
}

/** Rows of history (`row_activity`) in one archive entry: a board's history is read and written a page at a time. */
const ACTIVITY_PAGE = 5000;

/** One board as an archive holds it (`workspaces/<id>/boards/<board id>.json`). `named: false` leaves out each item's
 *  readable values (`fields`): a copy of the board (services/workspaceImport/) needs only the stored ones, and the
 *  readable ones cost a computation of every value. `links: true` adds the board's inbound hooks and public links
 *  (`inbound_hooks`, `public_links`), which a restore of a board that was deleted for good puts back. */
export function boardExport(ctx: Ctx, board: Board, opts: { named?: boolean; links?: boolean } = {}): Record<string, unknown> {
  const all = (table: string, where: string, ...params: string[]) => ctx.db.all<Record<string, unknown>>(table, `SELECT * FROM ${table} WHERE ${where}`, ...params);
  const fields: Field[] = boardFields(ctx, board.id);
  const rows = ctx.db.all<Row>("row", `SELECT ${ROW_COLUMNS} FROM "row" WHERE board_id = ? ORDER BY position, number`, board.id);
  const readable = opts.named ?? true;
  const g = new DataGraph(ctx);
  if (readable) {
    g.loadBoards([board.id]);
    g.load(rows.filter((r) => r.deleted_at === null));
  }
  const items = rows.map((r) => {
    let named: unknown = null;
    if (r.deleted_at === null && readable) {
      try {
        named = (g.rowDict(r, { named: true, values: false }) as { fields?: unknown }).fields ?? null;
      } catch {
        named = null; // a column that can't be computed doesn't stop the export: `values` still has what's stored
      }
    }
    return { id: r.id, number: r.number, group_id: r.group_id, parent_row_id: r.parent_row_id, position: r.position, title: r.title,
      values: r.data ?? {}, fields: named, created_by: r.created_by, updated_by: r.updated_by, created_at: r.created_at,
      updated_at: r.updated_at, deleted_at: r.deleted_at, deleted_by: r.deleted_by };
  });
  return {
    board, fields,
    groups: all("board_group", "board_id = ? ORDER BY position", board.id),
    views: all("board_view", "board_id = ? ORDER BY position", board.id),
    presets: all("board_preset", "board_id = ? ORDER BY position", board.id),
    automations: all("automation", "board_id = ? ORDER BY created_at", board.id),
    items,
    links: ctx.db.raw(`SELECT l.id, l.field_id, l.source_row_id, l.target_row_id, l.position, l.created_at FROM row_link l JOIN field f ON f.id = l.field_id
                        WHERE f.board_id = ? ORDER BY l.source_row_id, l.position`, board.id),
    comments: ctx.db.raw(`SELECT c.id, c.row_id, c.parent_id, c.author_id, c.author_label, c.body, c.created_at, c.updated_at FROM row_comment c
                           JOIN "row" r ON r.id = c.row_id WHERE r.board_id = ? AND c.deleted_at IS NULL ORDER BY c.created_at`, board.id),
    // The token of a hook or a link is its own secret, as stored. The archive is as private as the board.
    ...(opts.links ? {
      inbound_hooks: all("inbound_hook", "board_id = ? ORDER BY created_at", board.id),
      public_links: all("public_link", "board_id = ? ORDER BY created_at", board.id),
    } : {}),
  };
}

/** Where the history pages of a board are in an archive: `workspaces/<id>/activity/<board id>/<page>.json`. */
export const activityPath = (workspaceId: string, boardId: string, page: number): string => `workspaces/${workspaceId}/activity/${boardId}/${page}.json`;

/** How much one slice of a sliced export does before it stops (src/backups/export.ts `exportSlice`). The clock moves only
 *  while the slice waits for the network, so the counts are the limits that always work. */
export interface SliceBudget {
  ms: number;
  /** Items (rows) of boards. */
  items: number;
  /** Bytes of files. */
  fileBytes: number;
}

export const SLICE: SliceBudget = { ms: 15_000, items: 20_000, fileBytes: 512 * 2 ** 20 };
const WHOLE: SliceBudget = { ms: Infinity, items: Infinity, fileBytes: Infinity };
/** Files read in one go from the database. */
const FILE_PAGE = 200;

type Phase = "tables" | "users" | "boards" | "workspace" | "pages" | "files" | "files_json" | "manifest";

/** An export between two slices. It is kept in R2 beside the archive (`<folder>export-state.json`), with the bytes after
 *  the last full part (`<folder>export-tail-<n>.bin`, a new key at each save). The job's payload names the folder.
 *  The state is written last and names its tail with the tail's length and SHA-256: a stop between the two writes
 *  leaves the earlier state with the earlier tail, and a tail that does not match is refused (`ExportStateError`). */
interface ExportState {
  v: 1;
  /** The saves so far: the number of the next tail's key. */
  saves?: number;
  /** The tail that this state goes with. */
  tail?: { key: string; bytes: number; sha: string };
  key: string;
  folderKey: string;
  filename: string;
  at: string;
  mtime: number;
  uploadId: string;
  partSize: number;
  opts: { includeFiles: boolean; compress: boolean; boards: string[] | null; tables: boolean; named: boolean; unlessFingerprint: string | null };
  tar: TarProgress;
  /** Each JSON entry's path, size and SHA-256: the fingerprint is made of them at the end. */
  hashes: [string, number, string][];
  summary: Record<string, unknown>[];
  /** Boards that could not be written (an error in one board does not stop the export). */
  failed: { workspace_id: string; board_id: string; error: string }[];
  database: { schema_version: number; rows: number } | null;
  workspaces: string[];
  cur: {
    phase: Phase;
    /** The workspace now (an index of `workspaces`). */
    ws: number;
    /** The current workspace's boards, and the next one to write. */
    boards: string[];
    board: number;
    /** What the current workspace's `workspace.json` lists, and its item count. */
    listed: Record<string, unknown>[];
    items: number;
    /** The last file written (created_at, id), the files that were missing, and the counts. */
    fileAfter: [string, string] | null;
    missing: string[];
    filesDone: number;
    files: number;
  };
}

const stateKey = (folderKey: string) => `${folderKey}export-state.json`;
const tailKey = (folderKey: string, n: number) => `${folderKey}export-tail-${n}.bin`;
const TAILS = "export-tail-";

/** The saved state of an export does not match its tail, or cannot be read: the export must start again. */
export class ExportStateError extends Error {}

const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");

/** One export, written in steps. `writeFullExport` runs every step at once; `exportSlice` runs the steps of one slice and
 *  keeps the state in R2 for the next one. */
class ExportWriter {
  private constructor(private ctx: Ctx, private s: ExportState, private upload: R2MultipartUpload, private tar: TarUpload) {}

  get folderKey(): string {
    return this.s.folderKey;
  }

  static async begin(ctx: Ctx, opts: ExportOptions): Promise<ExportWriter> {
    const includeFiles = opts.includeFiles ?? true;
    const at = nowIso();
    const stamp = at.slice(0, 19).replaceAll(":", "").replaceAll("-", "");
    const filename = `plugboard-export-${ctx.tenant.slug}-${stamp}Z.tar`;
    const folder = opts.folder && opts.folder.startsWith(EXPORTS) ? opts.folder : EXPORTS;
    const folderKey = `${folder}${stamp}-${crypto.randomUUID().slice(0, 8)}/`;
    const key = `${folderKey}${filename}`;
    const only = opts.boards ?? null;
    let workspaces = ctx.db.raw<{ id: string }>("SELECT id FROM workspace ORDER BY created_at").map((w) => w.id);
    if (only) {
      const theirs = new Set(ctx.db.raw<{ w: string }>("SELECT DISTINCT workspace_id AS w FROM board WHERE id IN (SELECT value FROM json_each(?))", JSON.stringify(only)).map((r) => r.w));
      workspaces = workspaces.filter((w) => theirs.has(w));
    }
    // The part size follows what the archive will hold: the files, and the database for the JSON (an estimate above it).
    const fileBytes = includeFiles
      ? Number(ctx.db.value("SELECT COALESCE(SUM(size), 0) FROM stored_file WHERE remote IS NULL AND workspace_id IN (SELECT value FROM json_each(?))", JSON.stringify(workspaces)) ?? 0)
      : 0;
    let dbBytes = 0;
    try {
      dbBytes = Number(ctx.db.sql.databaseSize) || 0;
    } catch {
      dbBytes = 0;
    }
    const partSize = partSizeFor(fileBytes + 2 * dbBytes);
    const upload = await ctx.env.FILES.createMultipartUpload(r2Key(ctx, key), { httpMetadata: { contentType: "application/x-tar" } });
    const s: ExportState = {
      v: 1, key, folderKey, filename, at, mtime: Math.floor(Date.parse(at) / 1000), uploadId: upload.uploadId, partSize,
      opts: { includeFiles, compress: Boolean(opts.compress), boards: only, tables: Boolean(opts.tables) && !only, named: opts.named ?? true,
        unlessFingerprint: opts.unlessFingerprint ?? null },
      tar: { parts: [], bytes: 0, entries: [] }, hashes: [], summary: [], failed: [], database: null, workspaces,
      cur: { phase: opts.tables && !only ? "tables" : "users", ws: 0, boards: [], board: 0, listed: [], items: 0, fileAfter: null, missing: [], filesDone: 0, files: 0 },
    };
    return new ExportWriter(ctx, s, upload, new TarUpload(upload, partSize));
  }

  /** The export whose state is in `folderKey`, or null when there is none (it finished, failed, or never saved). */
  static async resume(ctx: Ctx, folderKey: string): Promise<ExportWriter | null> {
    if (!folderKey.startsWith(EXPORTS)) return null;
    const stored = await ctx.env.FILES.get(r2Key(ctx, stateKey(folderKey)));
    if (!stored) return null;
    let s: ExportState;
    try {
      s = JSON.parse(await stored.text()) as ExportState;
    } catch {
      throw new ExportStateError("The saved state of the export cannot be read");
    }
    if (!s.tail) throw new ExportStateError("The saved state of the export names no tail");
    const tail = await ctx.env.FILES.get(r2Key(ctx, s.tail.key));
    if (!tail) throw new ExportStateError("The saved bytes of the export are missing");
    const bytes = new Uint8Array(await tail.arrayBuffer());
    if (bytes.length !== s.tail.bytes || sha256(bytes) !== s.tail.sha) throw new ExportStateError("The saved bytes of the export do not match its state");
    const upload = ctx.env.FILES.resumeMultipartUpload(r2Key(ctx, s.key), s.uploadId);
    return new ExportWriter(ctx, s, upload, new TarUpload(upload, s.partSize, { ...s.tar, tail: bytes }));
  }

  /** Keep the state for the next slice: the tail under a new key first, then the state that names it, then the
   *  earlier tail goes. */
  async save(): Promise<void> {
    const { tail, ...tar } = this.tar.progress();
    const before = this.s.tail?.key ?? null;
    const n = (this.s.saves ?? 0) + 1;
    const key = tailKey(this.s.folderKey, n);
    await this.ctx.env.FILES.put(r2Key(this.ctx, key), tail);
    const next: ExportState = { ...this.s, tar, saves: n, tail: { key, bytes: tail.length, sha: sha256(tail) } };
    await this.ctx.env.FILES.put(r2Key(this.ctx, stateKey(this.s.folderKey)), JSON.stringify(next), { httpMetadata: { contentType: "application/json" } });
    this.s = next;
    if (before) await this.ctx.env.FILES.delete(r2Key(this.ctx, before)).catch(() => undefined);
  }

  /** Delete the saved state and every tail (after the end, or with an abort). */
  async forget(): Promise<void> {
    await forgetState(this.ctx, this.s.folderKey);
  }

  async abort(): Promise<void> {
    await this.upload.abort().catch(() => undefined);
    await this.forget().catch(() => undefined);
  }

  /** One JSON entry: counted in the fingerprint, and written plain or as a gzip file. */
  private async json(path: string, value: unknown): Promise<void> {
    const data = utf8.encode(JSON.stringify(value));
    this.s.hashes.push([path, data.length, sha256(data)]);
    if (this.s.opts.compress) await this.tar.addBytes(path + GZ, await gzip(data), this.s.mtime);
    else await this.tar.addBytes(path, data, this.s.mtime);
  }

  private detail(hooks: ExportHooks, stage: ExportDetail["stage"]): void {
    const c = this.s.cur;
    hooks.detail?.({ stage, workspace: stage === "finishing" ? this.s.workspaces.length : c.ws + 1, workspaces: this.s.workspaces.length,
      files_done: stage === "files" ? c.filesDone : 0, files: stage === "files" ? c.files : 0, bytes: this.tar.bytes });
  }

  /** Run steps until the export is done (the result) or the budget is spent (null: call again after `save`). */
  async run(budget: SliceBudget, hooks: ExportHooks = {}): Promise<ExportResult | null> {
    const ctx = this.ctx;
    const s = this.s;
    const c = s.cur;
    const say = hooks.progress ?? (() => undefined);
    const started = Date.now();
    let items = 0;
    let fileBytes = 0;
    const spent = () => Date.now() - started >= budget.ms || items >= budget.items || fileBytes >= budget.fileBytes;
    const only = s.opts.boards ? new Set(s.opts.boards) : null;
    for (;;) {
      if (c.phase === "manifest") return this.finish(hooks);
      if (spent()) return null;
      const wsId = s.workspaces[c.ws];
      const ws = wsId ? ctx.db.get<Workspace>("workspace", wsId) : undefined;
      const base = `workspaces/${wsId}`;
      switch (c.phase) {
        case "tables": {
          // The tables first, read in one go: they are the database of one moment.
          say("Writing the database");
          hooks.detail?.({ stage: "database", workspace: 0, workspaces: s.workspaces.length, files_done: 0, files: 0, bytes: this.tar.bytes });
          const dump = dumpTables(ctx.db);
          await this.tar.addJson(DUMP_INFO, dump.info, s.mtime);
          for (const [path, data] of dump.chunks) await this.tar.addBytes(path, data, s.mtime);
          s.database = { schema_version: dump.info.schema_version, rows: dump.info.tables.reduce((n, t) => n + t.rows, 0) };
          c.phase = "users";
          break;
        }
        case "users":
          await this.json("users.json", ctx.db.raw('SELECT id, name, email, image, createdAt AS created_at FROM "user" ORDER BY createdAt'));
          c.phase = "boards";
          c.board = 0;
          c.boards = [];
          break;
        case "boards": {
          if (c.ws >= s.workspaces.length) {
            c.phase = "manifest";
            break;
          }
          if (!ws) {
            // Deleted while the export ran: it is left out.
            c.ws++;
            break;
          }
          if (c.board === 0 && !c.boards.length) {
            say(`Writing ${ws.name}`);
            this.detail(hooks, "boards");
            c.boards = ctx.db.raw<{ id: string; parent_board_id: string | null }>("SELECT id, parent_board_id FROM board WHERE workspace_id = ? ORDER BY position, created_at", ws.id)
              .filter((b) => !only || only.has(b.id) || (b.parent_board_id !== null && only.has(b.parent_board_id))).map((b) => b.id);
            c.listed = [];
            c.items = 0;
          }
          if (c.board >= c.boards.length) {
            c.phase = "workspace";
            break;
          }
          const board = ctx.db.get<Board>("board", c.boards[c.board]);
          c.board++;
          if (!board || board.workspace_id !== ws.id) break;
          let data: Record<string, unknown>;
          try {
            data = boardExport(ctx, board, { named: s.opts.named, links: true });
          } catch (e) {
            // One board that cannot be read does not stop the export: the manifest names it.
            s.failed.push({ workspace_id: ws.id, board_id: board.id, error: String(e instanceof Error ? e.message : e).slice(0, 500) });
            console.warn(`export: board ${board.id} could not be written:`, e);
            break;
          }
          const rows = data.items as { deleted_at: string | null }[];
          c.items += rows.length;
          items += rows.length;
          c.listed.push({ id: board.id, name: board.name, kind: board.kind, parent_board_id: board.parent_board_id, folder_id: board.folder_id,
            visibility: board.visibility, created_by: board.created_by, deleted_at: board.deleted_at, items: rows.filter((r) => r.deleted_at === null).length });
          await this.json(`${base}/boards/${board.id}.json`, data);
          // The history of its items, a page at a time: a board can hold much of it.
          let after = 0;
          for (let page = 0; ; page++) {
            const list = ctx.db.all<Activity>("row_activity", `SELECT a.* FROM row_activity a JOIN "row" r ON r.id = a.row_id WHERE r.board_id = ? AND a.id > ? ORDER BY a.id LIMIT ${ACTIVITY_PAGE}`, board.id, after);
            if (!list.length) break;
            after = Number(list[list.length - 1].id);
            // Both texts of each entry, as a reader sees them (`withTexts`): the archive does not depend on how the
            // database keeps a text that equals its value.
            await this.json(activityPath(ws.id, board.id, page), list.map(withTexts));
            items += list.length;
            if (list.length < ACTIVITY_PAGE) break;
          }
          break;
        }
        case "workspace": {
          if (!ws) {
            c.phase = "boards";
            c.ws++;
            break;
          }
          const members = ctx.db.all<Record<string, unknown>>("workspace_member", "SELECT * FROM workspace_member WHERE workspace_id = ? ORDER BY created_at", ws.id);
          const access = ctx.db.all<Record<string, unknown>>("member_access",
            "SELECT a.* FROM member_access a JOIN workspace_member m ON m.id = a.member_id WHERE m.workspace_id = ?", ws.id);
          await this.json(`${base}/workspace.json`, {
            workspace: ws, members, access,
            folders: ctx.db.all("board_folder", "SELECT * FROM board_folder WHERE workspace_id = ? ORDER BY position", ws.id),
            boards: c.listed,
          });
          c.phase = "pages";
          break;
        }
        case "pages": {
          if (ws && !only) {
            for (const nb of ctx.db.all<Notebook>("notebook", "SELECT * FROM notebook WHERE workspace_id = ? ORDER BY position", ws.id)) await this.json(`${base}/notebooks/${nb.id}.json`, nb);
            for (const p of ctx.db.all<Pane>("pane", "SELECT * FROM pane WHERE workspace_id = ? ORDER BY position", ws.id)) await this.json(`${base}/panes/${p.id}.json`, p);
          }
          c.phase = "files";
          c.fileAfter = null;
          c.missing = [];
          c.filesDone = 0;
          c.files = ws ? Number(ctx.db.value("SELECT COUNT(*) FROM stored_file WHERE workspace_id = ?", ws.id) ?? 0) : 0;
          break;
        }
        case "files": {
          if (!ws || !s.opts.includeFiles) {
            c.phase = "files_json";
            break;
          }
          const [afterAt, afterId] = c.fileAfter ?? ["", ""];
          const page = ctx.db.all<StoredFile>("stored_file", `SELECT * FROM stored_file WHERE workspace_id = ? AND (created_at > ? OR (created_at = ? AND id > ?))
            ORDER BY created_at, id LIMIT ${FILE_PAGE}`, ws.id, afterAt, afterAt, afterId);
          if (!page.length) {
            c.phase = "files_json";
            break;
          }
          for (const f of page) {
            c.fileAfter = [f.created_at, f.id];
            c.filesDone++;
            if (f.remote) continue; // kept in a connected service: its record says where
            if (c.filesDone % 25 === 1) say(`Writing ${ws.name}: files (${c.filesDone} of ${c.files})`);
            this.detail(hooks, "files");
            const obj = await ctx.env.FILES.get(objectKey(ctx, f.storage_key));
            if (!obj) {
              c.missing.push(f.id);
              continue;
            }
            await this.tar.addStream(filePath(ws.id, f), obj.size, obj.body, s.mtime);
            fileBytes += obj.size;
            if (spent()) break;
          }
          break;
        }
        case "files_json": {
          if (ws) {
            const files = ctx.db.all<StoredFile>("stored_file", "SELECT * FROM stored_file WHERE workspace_id = ? ORDER BY created_at, id", ws.id);
            const missing = new Set(c.missing);
            const [lastAt, lastId] = c.fileAfter ?? ["", ""];
            // A file added after the files were written has no copy in the archive.
            const written = (f: StoredFile) => s.opts.includeFiles && !f.remote && !missing.has(f.id) && (f.created_at < lastAt || (f.created_at === lastAt && f.id <= lastId));
            await this.json(`${base}/files.json`, files.map((f) => ({
              id: f.id, name: f.filename, content_type: f.content_type, size: f.size, uploaded_by: f.uploaded_by, created_at: f.created_at,
              storage_key: f.storage_key,
              stored_in: f.remote ? String(f.remote.provider || "") : null,
              path: written(f) ? filePath(ws.id, f) : null,
            })));
            const notebooks = only ? 0 : Number(ctx.db.value("SELECT COUNT(*) FROM notebook WHERE workspace_id = ?", ws.id) ?? 0);
            const panes = only ? 0 : Number(ctx.db.value("SELECT COUNT(*) FROM pane WHERE workspace_id = ?", ws.id) ?? 0);
            s.summary.push({ id: ws.id, name: ws.name, boards: c.listed.filter((b) => b.kind === "board").length, items: c.items, notebooks, panes,
              members: Number(ctx.db.value("SELECT COUNT(*) FROM workspace_member WHERE workspace_id = ?", ws.id) ?? 0), files: files.length,
              file_bytes: files.reduce((n, f) => n + (f.remote ? 0 : f.size), 0) });
          }
          c.ws++;
          c.phase = "boards";
          c.boards = [];
          c.board = 0;
          break;
        }
      }
    }
  }

  private async finish(hooks: ExportHooks): Promise<ExportResult> {
    const ctx = this.ctx;
    const s = this.s;
    const fingerprint = createHash("sha256").update(s.hashes.map(([path, size, hash]) => `${path}\0${size}\0${hash}\n`).join("")).digest("hex");
    const key = s.key;
    // The same content as the last export: keep nothing. Parts that went out already are dropped with the upload.
    if (s.opts.unlessFingerprint && s.opts.unlessFingerprint === fingerprint) {
      await this.abort();
      return { key, objectKey: r2Key(ctx, key), folderKey: s.folderKey, filename: s.filename, bytes: 0, manifest: {}, fingerprint, skipped: true };
    }
    const version = s.opts.compress ? FORMAT_VERSION : PLAIN_VERSION;
    const manifest = { format: FORMAT, version, tenant: { id: ctx.tenant.id, slug: ctx.tenant.slug, origin: ctx.tenant.origin },
      created_at: s.at, include_files: s.opts.includeFiles, ...(s.opts.boards ? { partial: true } : {}), ...(s.opts.compress ? { compressed: true } : {}),
      workspaces: s.summary, ...(s.database ? { database: s.database } : {}), ...(s.failed.length ? { failed_boards: s.failed } : {}) };
    await this.tar.addJson("manifest.json", manifest, s.mtime);
    hooks.progress?.("Finishing");
    this.detail(hooks, "finishing");
    await this.tar.finish();
    // The index goes last: an archive without one is still whole, and is read by its headers.
    await ctx.env.FILES.put(r2Key(ctx, key + INDEX_SUFFIX), JSON.stringify({ format: FORMAT, version, bytes: this.tar.bytes, manifest, entries: this.tar.entries }),
      { httpMetadata: { contentType: "application/json" } });
    await this.forget().catch(() => undefined);
    return { key, objectKey: r2Key(ctx, key), folderKey: s.folderKey, filename: s.filename, bytes: this.tar.bytes, manifest, fingerprint };
  }
}

/** Where a stored file is in an archive. */
function filePath(workspaceId: string, f: StoredFile): string {
  return `files/${workspaceId}/${f.id}/${tarName(f.filename)}`;
}

/** Write the full export to R2 under `t/<tenant id>/exports/` and return where it is, in one go. Await it outside any
 *  `ctx.db.tx`. The caller decides how long the object lives and deletes it (`deleteExport`). A long export runs better
 *  as a job of slices (`exportSlice`). */
export async function writeFullExport(ctx: Ctx, opts: ExportOptions = {}): Promise<ExportResult> {
  const w = await ExportWriter.begin(ctx, opts);
  try {
    return (await w.run(WHOLE, opts))!;
  } catch (e) {
    await w.abort();
    throw e;
  }
}

/** Delete the saved state of the export in `folderKey` and every tail of it. */
async function forgetState(ctx: Ctx, folderKey: string): Promise<void> {
  const keys = [r2Key(ctx, stateKey(folderKey))];
  const listed = await ctx.env.FILES.list({ prefix: r2Key(ctx, `${folderKey}${TAILS}`), limit: 1000 });
  keys.push(...listed.objects.map((o) => o.key));
  await ctx.env.FILES.delete(keys);
}

/** The boards that an export could not write (`manifest.failed_boards`): the archive lacks them. */
export function failedBoards(out: Pick<ExportResult, "manifest">): { workspace_id: string; board_id: string; error: string }[] {
  const list = (out.manifest as { failed_boards?: unknown }).failed_boards;
  return Array.isArray(list) ? (list as { workspace_id: string; board_id: string; error: string }[]) : [];
}

/** The boards that an export could not write, with their names, for the person who asked for the export. */
export function failedBoardNames(ctx: Ctx, out: Pick<ExportResult, "manifest">): { id: string; name: string }[] {
  return failedBoards(out).map((f) => ({ id: f.board_id, name: String(ctx.db.value("SELECT name FROM board WHERE id = ?", f.board_id) ?? f.board_id) }));
}

/** The payload key of a job that writes an export in slices: the folder of the export that runs. */
export const EXPORT_REF = "export_folder";

/** One slice of an export that a job writes (each slice is one run of the job). The first slice starts the export with
 *  `opts`; a later one goes on with the export that the job's payload names (EXPORT_REF), and `opts` gives only the
 *  hooks. Returns the result when the export is done; otherwise it saves the state and throws `Defer`, so the job runs
 *  again. An error aborts the upload and deletes the state; the job's next attempt starts again from the beginning.
 *  `budget` is for tests. */
export async function exportSlice(ctx: Ctx, job: JobRow, opts: ExportOptions, budget: SliceBudget = SLICE): Promise<ExportResult> {
  const ref = typeof job.payload?.[EXPORT_REF] === "string" ? String(job.payload[EXPORT_REF]) : null;
  let resumed: ExportWriter | null = null;
  try {
    resumed = ref ? await ExportWriter.resume(ctx, ref) : null;
  } catch (e) {
    if (!(e instanceof ExportStateError)) throw e; // R2 could not be read now: the next run tries again
    // The saved state does not fit its bytes: drop that export and start again.
    console.warn(`the export in ${ref} starts again:`, e.message);
    await dropBroken(ctx, ref!);
  }
  const w = resumed ?? (await ExportWriter.begin(ctx, opts));
  let out: ExportResult | null;
  try {
    out = await w.run(budget, opts);
    if (!out) await w.save();
  } catch (e) {
    await w.abort();
    keepPayload(ctx, job, { ...job.payload, [EXPORT_REF]: null });
    throw e;
  }
  if (out) {
    keepPayload(ctx, job, { ...job.payload, [EXPORT_REF]: null });
    return out;
  }
  keepPayload(ctx, job, { ...job.payload, [EXPORT_REF]: w.folderKey });
  throw new Defer(0);
}

/** Abort the upload of an export whose state cannot be used, and delete its state. */
async function dropBroken(ctx: Ctx, folderKey: string): Promise<void> {
  try {
    const stored = await ctx.env.FILES.get(r2Key(ctx, stateKey(folderKey)));
    const s = stored ? (JSON.parse(await stored.text()) as Partial<ExportState>) : null;
    if (s?.key && s.uploadId) await ctx.env.FILES.resumeMultipartUpload(r2Key(ctx, s.key), s.uploadId).abort();
  } catch {
    // An upload that cannot be aborted goes with the bucket's rule for unfinished uploads.
  }
  await forgetState(ctx, folderKey).catch(() => undefined);
}

/** Stop the export that a job's payload names (the job was cancelled or replaced). */
export async function abortSlices(ctx: Ctx, payload: Record<string, unknown>): Promise<void> {
  const ref = typeof payload[EXPORT_REF] === "string" ? String(payload[EXPORT_REF]) : null;
  if (!ref) return;
  let w: ExportWriter | null = null;
  try {
    w = await ExportWriter.resume(ctx, ref);
  } catch {
    await dropBroken(ctx, ref);
    return;
  }
  if (w) await w.abort();
}

export async function deleteExport(ctx: Ctx, key: string): Promise<void> {
  if (key.startsWith(EXPORTS)) await ctx.env.FILES.delete([r2Key(ctx, key), r2Key(ctx, key + INDEX_SUFFIX)]);
}

/** Deletes an export the platform asked for (TenantDO.exportData) when its link expires. */
export const DELETE_EXPORT_JOB = "delete_export";
registerJob(DELETE_EXPORT_JOB, async (ctx, payload) => {
  await deleteExport(ctx, String(payload.key ?? ""));
});
