/** The customer's own full export: everything in this installation as one tar file in R2 (JSON plus files).
 *
 *  It replaces the original's "Download everything" (backups/runner.py: a `pg_dump` and the bucket, encrypted). Here the
 *  platform keeps the backups (Durable Object point-in-time recovery, nightly exports); this file is the copy a customer
 *  takes away. Layout of the tar:
 *    manifest.json                               format, tenant, when, counts per workspace
 *    users.json                                  the accounts (id, name, email, picture): no passwords, sessions or keys
 *    workspaces/<id>/workspace.json              the workspace, its members (role, access), folders and a list of its boards
 *    workspaces/<id>/boards/<board id>.json      board, columns, groups, views, presets, automations, items (stored values
 *                                                in `values`, readable ones by column name in `fields`), links, comments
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
 *  Rows are read a board at a time between awaits: the export is not one snapshot, as edits made while it runs may or may
 *  not be in it. */
import { createHash } from "node:crypto";
import { DUMP_INFO, dumpTables } from "./tables";
import type { Ctx } from "../ctx";
import { nowIso } from "../db/sql";
import { registerJob } from "../jobs";
import type { Board, Field, Notebook, Pane, Row, StoredFile, Workspace } from "../models";
import { ROW_COLUMNS } from "../models";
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
/** R2 multipart parts are all one size, the last aside, and at least 5 MiB. */
const PART = 8 * 2 ** 20;

const utf8 = new TextEncoder();

/** Tar (ustar) into an R2 multipart upload. */
class TarUpload {
  private buf = new Uint8Array(PART);
  private used = 0;
  private parts: R2UploadedPart[] = [];
  bytes = 0;
  /** Every entry: its path, where its content starts in the tar, and its size. */
  entries: [string, number, number][] = [];

  constructor(private upload: R2MultipartUpload) {}

  private async write(data: Uint8Array): Promise<void> {
    let at = 0;
    while (at < data.length) {
      const n = Math.min(data.length - at, PART - this.used);
      this.buf.set(data.subarray(at, at + n), this.used);
      this.used += n;
      at += n;
      if (this.used === PART) await this.flush();
    }
    this.bytes += data.length;
  }

  private async flush(): Promise<void> {
    if (!this.used) return;
    this.parts.push(await this.upload.uploadPart(this.parts.length + 1, this.buf.slice(0, this.used)));
    this.used = 0;
  }

  private header(path: string, size: number, mtime: number): Uint8Array {
    const h = new Uint8Array(512);
    const put = (text: string, at: number, len: number) => h.set(utf8.encode(text).subarray(0, len), at);
    const octal = (n: number, at: number, len: number) => put(n.toString(8).padStart(len - 1, "0"), at, len - 1);
    const [prefix, name] = splitPath(path);
    put(name, 0, 100);
    octal(0o644, 100, 8);
    octal(0, 108, 8);
    octal(0, 116, 8);
    octal(size, 124, 12);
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

  private async pad(size: number): Promise<void> {
    if (size % 512) await this.write(new Uint8Array(512 - (size % 512)));
  }

  async addBytes(path: string, data: Uint8Array, mtime: number): Promise<void> {
    await this.write(this.header(path, data.length, mtime));
    this.entries.push([path, this.bytes, data.length]);
    await this.write(data);
    await this.pad(data.length);
  }

  async addJson(path: string, value: unknown, mtime: number): Promise<void> {
    await this.addBytes(path, utf8.encode(JSON.stringify(value)), mtime);
  }

  /** A stream of exactly `size` bytes (an R2 object). A shorter one is padded, so the archive stays readable. */
  async addStream(path: string, size: number, body: ReadableStream<Uint8Array>, mtime: number): Promise<void> {
    await this.write(this.header(path, size, mtime));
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
    if (left) await this.write(new Uint8Array(left));
    await this.pad(size);
  }

  async finish(): Promise<void> {
    await this.write(new Uint8Array(1024)); // two empty blocks end a tar
    await this.flush();
    await this.upload.complete(this.parts);
  }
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

export interface ExportOptions {
  /** The files themselves, not only their records (default true). */
  includeFiles?: boolean;
  /** Called between steps with what's being written. */
  progress?: (text: string) => void;
  /** Called at each workspace and at each file with the place in numbers. It may throw to stop the export: the upload
   *  is then aborted and nothing is kept. */
  detail?: (d: ExportDetail) => void;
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
  /** A hash of every entry's path and content, the manifest aside (it holds the time). Two exports of the same data
   *  have the same one. */
  fingerprint: string;
  /** True when `unlessFingerprint` matched: no object was kept, and `key` names nothing. */
  skipped?: boolean;
}

/** One board as an archive holds it (`workspaces/<id>/boards/<board id>.json`). `named: false` leaves out each item's
 *  readable values (`fields`): a copy of the board (services/workspaceImport/) needs only the stored ones, and the
 *  readable ones cost a computation of every value. */
export function boardExport(ctx: Ctx, board: Board, opts: { named?: boolean } = {}): Record<string, unknown> {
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
  };
}

/** Write the full export to R2 under `t/<tenant id>/exports/` and return where it is. Await it outside any `ctx.db.tx`.
 *  The caller decides how long the object lives and deletes it (`deleteExport`). */
export async function writeFullExport(ctx: Ctx, opts: ExportOptions = {}): Promise<ExportResult> {
  const includeFiles = opts.includeFiles ?? true;
  const say = opts.progress ?? (() => undefined);
  const at = nowIso();
  const mtime = Math.floor(Date.parse(at) / 1000);
  const stamp = at.slice(0, 19).replaceAll(":", "").replaceAll("-", "");
  const filename = `plugboard-export-${ctx.tenant.slug}-${stamp}Z.tar`;
  const folder = opts.folder && opts.folder.startsWith(EXPORTS) ? opts.folder : EXPORTS;
  const folderKey = `${folder}${stamp}-${crypto.randomUUID().slice(0, 8)}/`;
  const key = `${folderKey}${filename}`;
  const only = opts.boards ? new Set(opts.boards) : null;
  const upload = await ctx.env.FILES.createMultipartUpload(r2Key(ctx, key), { httpMetadata: { contentType: "application/x-tar" } });
  const tar = new TarUpload(upload);
  const hash = createHash("sha256");
  /** One JSON entry: counted in the fingerprint, and written plain or as a gzip file. */
  const json = async (path: string, value: unknown): Promise<void> => {
    const data = utf8.encode(JSON.stringify(value));
    hash.update(`${path}\0${data.length}\0`).update(data);
    if (opts.compress) await tar.addBytes(path + GZ, await gzip(data), mtime);
    else await tar.addBytes(path, data, mtime);
  };
  try {
    let workspaces = ctx.db.all<Workspace>("workspace", "SELECT * FROM workspace ORDER BY created_at");
    if (only) {
      const theirs = new Set(ctx.db.raw<{ w: string }>("SELECT DISTINCT workspace_id AS w FROM board WHERE id IN (SELECT value FROM json_each(?))", JSON.stringify([...only])).map((r) => r.w));
      workspaces = workspaces.filter((w) => theirs.has(w.id));
    }
    const summary: Record<string, unknown>[] = [];
    // The tables first, read in one go: they are the database of one moment.
    let database: { schema_version: number; rows: number } | null = null;
    if (opts.tables && !only) {
      say("Writing the database");
      opts.detail?.({ stage: "database", workspace: 0, workspaces: workspaces.length, files_done: 0, files: 0, bytes: tar.bytes });
      const dump = dumpTables(ctx.db);
      await tar.addJson(DUMP_INFO, dump.info, mtime);
      for (const [path, data] of dump.chunks) await tar.addBytes(path, data, mtime);
      database = { schema_version: dump.info.schema_version, rows: dump.info.tables.reduce((n, t) => n + t.rows, 0) };
    }
    await json("users.json", ctx.db.raw('SELECT id, name, email, image, createdAt AS created_at FROM "user" ORDER BY createdAt'));
    let wsIndex = 0;
    for (const ws of workspaces) {
      wsIndex++;
      say(`Writing ${ws.name}`);
      opts.detail?.({ stage: "boards", workspace: wsIndex, workspaces: workspaces.length, files_done: 0, files: 0, bytes: tar.bytes });
      const base = `workspaces/${ws.id}`;
      const members = ctx.db.all<Record<string, unknown>>("workspace_member", "SELECT * FROM workspace_member WHERE workspace_id = ? ORDER BY created_at", ws.id);
      const access = ctx.db.all<Record<string, unknown>>("member_access",
        "SELECT a.* FROM member_access a JOIN workspace_member m ON m.id = a.member_id WHERE m.workspace_id = ?", ws.id);
      const boards = ctx.db.all<Board>("board", "SELECT * FROM board WHERE workspace_id = ? ORDER BY position, created_at", ws.id)
        .filter((b) => !only || only.has(b.id) || (b.parent_board_id !== null && only.has(b.parent_board_id)));
      let items = 0;
      // What a restore lists without opening each board's file.
      const listed: Record<string, unknown>[] = [];
      for (const board of boards) {
        const data = boardExport(ctx, board);
        const rows = data.items as { deleted_at: string | null }[];
        items += rows.length;
        listed.push({ id: board.id, name: board.name, kind: board.kind, parent_board_id: board.parent_board_id, folder_id: board.folder_id,
          visibility: board.visibility, created_by: board.created_by, deleted_at: board.deleted_at, items: rows.filter((r) => r.deleted_at === null).length });
        await json(`${base}/boards/${board.id}.json`, data);
      }
      await json(`${base}/workspace.json`, {
        workspace: ws, members, access,
        folders: ctx.db.all("board_folder", "SELECT * FROM board_folder WHERE workspace_id = ? ORDER BY position", ws.id),
        boards: listed,
      });
      const notebooks = only ? [] : ctx.db.all<Notebook>("notebook", "SELECT * FROM notebook WHERE workspace_id = ? ORDER BY position", ws.id);
      for (const nb of notebooks) await json(`${base}/notebooks/${nb.id}.json`, nb);
      const panes = only ? [] : ctx.db.all<Pane>("pane", "SELECT * FROM pane WHERE workspace_id = ? ORDER BY position", ws.id);
      for (const p of panes) await json(`${base}/panes/${p.id}.json`, p);
      const files = ctx.db.all<StoredFile>("stored_file", "SELECT * FROM stored_file WHERE workspace_id = ? ORDER BY created_at", ws.id);
      const paths = new Map(files.map((f) => [f.id, `files/${ws.id}/${f.id}/${tarName(f.filename)}`]));
      const missing: string[] = [];
      if (includeFiles) {
        let n = 0;
        for (const f of files) {
          if (f.remote) continue; // kept in a connected service: its record says where
          if (n++ % 25 === 0) say(`Writing ${ws.name}: files (${n} of ${files.length})`);
          opts.detail?.({ stage: "files", workspace: wsIndex, workspaces: workspaces.length, files_done: n - 1, files: files.length, bytes: tar.bytes });
          const obj = await ctx.env.FILES.get(objectKey(ctx, f.storage_key));
          if (!obj) {
            missing.push(f.id);
            continue;
          }
          await tar.addStream(paths.get(f.id)!, obj.size, obj.body, mtime);
        }
      }
      await json(`${base}/files.json`, files.map((f) => ({
        id: f.id, name: f.filename, content_type: f.content_type, size: f.size, uploaded_by: f.uploaded_by, created_at: f.created_at,
        storage_key: f.storage_key,
        stored_in: f.remote ? String(f.remote.provider || "") : null,
        path: includeFiles && !f.remote && !missing.includes(f.id) ? paths.get(f.id) : null,
      })));
      summary.push({ id: ws.id, name: ws.name, boards: boards.filter((b) => b.kind === "board").length, items, notebooks: notebooks.length,
        panes: panes.length, members: members.length, files: files.length, file_bytes: files.reduce((n, f) => n + (f.remote ? 0 : f.size), 0) });
    }
    const fingerprint = hash.digest("hex");
    // The same content as the last export: keep nothing. Parts that went out already are dropped with the upload.
    if (opts.unlessFingerprint && opts.unlessFingerprint === fingerprint) {
      await upload.abort().catch(() => undefined);
      return { key, objectKey: r2Key(ctx, key), folderKey, filename, bytes: 0, manifest: {}, fingerprint, skipped: true };
    }
    const version = opts.compress ? FORMAT_VERSION : PLAIN_VERSION;
    const manifest = { format: FORMAT, version, tenant: { id: ctx.tenant.id, slug: ctx.tenant.slug, origin: ctx.tenant.origin },
      created_at: at, include_files: includeFiles, ...(only ? { partial: true } : {}), ...(opts.compress ? { compressed: true } : {}), workspaces: summary,
      ...(database ? { database } : {}) };
    await tar.addJson("manifest.json", manifest, mtime);
    say("Finishing");
    opts.detail?.({ stage: "finishing", workspace: workspaces.length, workspaces: workspaces.length, files_done: 0, files: 0, bytes: tar.bytes });
    await tar.finish();
    // The index goes last: an archive without one is still whole, and is read by its headers.
    await ctx.env.FILES.put(r2Key(ctx, key + INDEX_SUFFIX), JSON.stringify({ format: FORMAT, version, bytes: tar.bytes, manifest, entries: tar.entries }),
      { httpMetadata: { contentType: "application/json" } });
    return { key, objectKey: r2Key(ctx, key), folderKey, filename, bytes: tar.bytes, manifest, fingerprint };
  } catch (e) {
    await upload.abort().catch(() => undefined);
    throw e;
  }
}

export async function deleteExport(ctx: Ctx, key: string): Promise<void> {
  if (key.startsWith(EXPORTS)) await ctx.env.FILES.delete([r2Key(ctx, key), r2Key(ctx, key + INDEX_SUFFIX)]);
}

/** Deletes an export the platform asked for (TenantDO.exportData) when its link expires. */
export const DELETE_EXPORT_JOB = "delete_export";
registerJob(DELETE_EXPORT_JOB, async (ctx, payload) => {
  await deleteExport(ctx, String(payload.key ?? ""));
});
