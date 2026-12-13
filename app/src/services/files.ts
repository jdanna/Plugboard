/** Stored files (services/files.py, storage/s3.py, storage/keys.py): references, read checks, the orphan sweep's marks,
 *  uploads to R2 (`storeUpload`) and how a file's bytes and previews go out (`serveFile`, `servePreview`). Objects keep the
 *  original's keys: `<workspace>/<file>/<name>`, previews at `previews/<workspace>/<file>/<size>.webp`. */
import type { Ctx } from "../ctx";
import { checkStorage } from "./entitlements";
import { ids, nowIso, uuid } from "../db/sql";
import { typesWith } from "../fields/base";
import type { Field, Notebook, Row, StoredFile } from "../models";
import { type Actor, trusted } from "./actor";
import { canSeeNotebook, requireRow } from "./access";
import { Invalid, NotFound } from "./errors";
import { enqueue } from "./events";
import { baseType, cleanType, guessType } from "./fileKinds";
import { r2Key } from "../storage";
import { getMembership } from "./memberships";
import { fileIds } from "./refs";

/** Files that may have lost their last holder (a row or notebook dropped them): the orphan sweep checks them again. */
export function markForCheck(ctx: Ctx, fileIds: Iterable<unknown>): void {
  const list = [...new Set([...fileIds].map((i) => String(i)).filter((i) => /^[0-9a-f-]{36}$/i.test(i)))];
  if (list.length) ctx.db.run("UPDATE stored_file SET needs_check = 1 WHERE id IN (SELECT value FROM json_each(?))", ids(list));
}

/** Files that a row or a notebook of `workspaceId` holds from now on (a write put them in): the orphan sweep need not
 *  look for them (PERF-5). Call it in the database stretch of that write, so a rollback undoes it too. A new upload
 *  then costs the sweep nothing, because the write that names it clears its flag. A file of another workspace stays
 *  as it is. */
export function markHeld(ctx: Ctx, workspaceId: string, fileIds: Iterable<unknown>): void {
  const list = [...new Set([...fileIds].map((i) => String(i)).filter((i) => /^[0-9a-f-]{36}$/i.test(i)))];
  if (!list.length) return;
  ctx.db.run(`UPDATE stored_file SET needs_check = 0, unreferenced_since = NULL
    WHERE id IN (SELECT value FROM json_each(?)) AND workspace_id = ? AND (needs_check <> 0 OR unreferenced_since IS NOT NULL)`, ids(list), workspaceId);
}

/** A file's upload time as Files values keep it, to the second. */
export function uploadedAt(at: string): string {
  return new Date(at).toISOString().slice(0, 19) + "Z";
}

/** A file as references to it name it, the id aside (Files columns' values say the same). */
export function fileRef(f: StoredFile): Record<string, unknown> {
  const ref: Record<string, unknown> = { name: f.filename, size: f.size, content_type: f.content_type, created_at: uploadedAt(f.created_at) };
  if (f.remote) ref.stored_in = String(f.remote.provider || "");
  return ref;
}

function uploadTypes(): { all: string[]; markdown: Set<string> } {
  const markdown = typesWith("markdown");
  return { all: [...typesWith("acceptsUploads"), ...markdown], markdown: new Set(markdown) };
}

/** Whether a long text's Markdown shows or attaches the file: a `{{file:<id>}}` token or a `/api/v1/files/<id>` address
 *  (`fileIds`). A bare id does not count. */
function shows(text: unknown, fileId: string): boolean {
  return fileIds(text).includes(fileId.toLowerCase());
}

/** Whether one of the row's Files columns holds the file or its long text shows it. */
function rowShows(ctx: Ctx, row: Row, fileId: string): boolean {
  const { all, markdown } = uploadTypes();
  const cols = ctx.db.raw<{ id: string; type: string }>(
    "SELECT id, type FROM field WHERE board_id = ? AND type IN (SELECT value FROM json_each(?))", row.board_id, ids(all));
  for (const c of cols) {
    const v = (row.data ?? {})[c.id];
    if (typeof v === "string" && markdown.has(c.type)) {
      // The same parser as the write check (fields/basic.ts): a bare id in the text shows nothing.
      if (shows(v, fileId)) return true;
    } else if (Array.isArray(v) && v.some((x) => x && typeof x === "object" && x.id === fileId)) return true;
  }
  return false;
}

/** Whoever uploaded a file can read it; anyone else needs access to a row whose Files column holds it or whose long
 *  text shows it, or to a notebook showing it. `rowId` names a row said to hold the file, looked at first. */
export function canReadFile(ctx: Ctx, f: StoredFile, act: Actor, rowId?: string | null): boolean {
  if (act.user_id && f.uploaded_by === act.user_id) return true;
  if (rowId) {
    try {
      const [row, board] = requireRow(ctx, rowId, act, { includeDeleted: true });
      if (board.workspace_id === f.workspace_id && rowShows(ctx, row, f.id)) return true;
    } catch (e) {
      if (!(e instanceof NotFound)) throw e;
    }
  }
  const notebooks = ctx.db.all<Notebook>("notebook",
    `SELECT * FROM notebook WHERE workspace_id = ? AND deleted_at IS NULL
       AND EXISTS (SELECT 1 FROM json_each(notebook.file_ids) WHERE value = ?) LIMIT 50`, f.workspace_id, f.id);
  if (notebooks.length) {
    const m = act.user_id ? getMembership(ctx, f.workspace_id, act.user_id) : undefined;
    for (const nb of notebooks) if (trusted(act) || (m && canSeeNotebook(ctx, nb, m))) return true;
  }
  const { all, markdown } = uploadTypes();
  const fields = ctx.db.raw<{ id: string; board_id: string; type: string }>(
    `SELECT field.id, field.board_id, field.type FROM field JOIN board ON board.id = field.board_id
      WHERE board.workspace_id = ? AND board.deleted_at IS NULL AND field.type IN (SELECT value FROM json_each(?))`,
    f.workspace_id, ids(all));
  if (!fields.length) return false;
  const seen = new Set<string>();
  for (const col of fields) {
    const path = `$."${col.id}"`;
    const md = markdown.has(col.type);
    // A long text: only the forms that `fileIds` reads, then the same parser confirms each row.
    const rows = md
      ? ctx.db.raw<{ id: string; v: unknown }>(
        `SELECT id, json_extract(data, ?) AS v FROM "row" WHERE board_id = ?
            AND (instr(lower(json_extract(data, ?)), '{{file:' || ?) > 0 OR instr(lower(json_extract(data, ?)), '/api/v1/files/' || ?) > 0) LIMIT 50`,
        path, col.board_id, path, f.id.toLowerCase(), path, f.id.toLowerCase())
      : ctx.db.raw<{ id: string; v: unknown }>(
        `SELECT id FROM "row" WHERE board_id = ? AND EXISTS (SELECT 1 FROM json_each(data, ?) e WHERE json_extract(e.value, '$.id') = ?) LIMIT 50`,
        col.board_id, path, f.id);
    for (const r of rows) {
      if (md && !shows(r.v, f.id)) continue;
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      try {
        requireRow(ctx, r.id, act, { includeDeleted: true });
        return true;
      } catch (e) {
        if (!(e instanceof NotFound)) throw e;
      }
      if (seen.size >= 50) return false;
    }
  }
  return false;
}

// ── storage (storage/s3.py, storage/keys.py) ──

export const PREVIEWS = "previews/";
/** The job that draws preview pictures (src/previews registers its handler). */
export const PREVIEW_JOB = "draw_previews";
/** A tile's, and a full-window one only for pictures browsers can't show themselves (HEIC, TIFF…): src/previews. */
export const PREVIEW_SIZES = ["tile", "large"] as const;
/** Pictures that browsers show themselves, and the type each one goes out with as its own preview. */
export const SHOWN_PICTURES: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", avif: "image/avif", bmp: "image/bmp", ico: "image/x-icon",
};
/** A picture up to this size is its own preview (`preview` = "original"): a tile of it would save little, and each tile
 *  made by the Images binding is billed. */
export const ORIGINAL_MAX = 200 * 1024;
/** The largest picture a browser is asked to draw a tile of (it holds the decoded picture in memory). */
export const BROWSER_PICTURE_MAX = 50 * 2 ** 20;
type Sized = Pick<StoredFile, "filename" | "remote" | "size">;
const shownExt = (f: Pick<StoredFile, "filename">): string => (/\.([A-Za-z0-9]+)$/.exec(f.filename)?.[1] ?? "").toLowerCase();

/** Whether the file is a small picture that browsers show: it needs no preview picture. */
export function showsAsItIs(f: Sized): boolean {
  return shownExt(f) in SHOWN_PICTURES && !f.remote && f.size > 0 && f.size <= ORIGINAL_MAX;
}

/** Whether a browser can draw the file's tile itself: a picture it shows, kept in the bucket. */
export function browserDrawsPicture(f: Sized): boolean {
  return shownExt(f) in SHOWN_PICTURES && !f.remote && f.size > ORIGINAL_MAX && f.size <= BROWSER_PICTURE_MAX;
}

/** The preview state of a new file: "original" (a small picture), "client" (the uploading browser said that it sends
 *  the tile, `browserTile`), or null (the `draw_previews` job decides). */
export function firstPreviewState(f: Sized, browserTile = false): string | null {
  if (showsAsItIs(f)) return "original";
  return browserTile && browserDrawsPicture(f) ? "client" : null;
}
/** The largest upload, in MB (the original's MAX_UPLOAD_MB). The customer's `max_upload_mb` setting may lower it. */
export const MAX_UPLOAD_MB = 100;

/** The R2 object key of a storage key: `t/<tenant id>/<storage key>` (src/storage.ts). Every customer shares the bucket,
 *  so every FILES call goes through this; the database keeps the key without the prefix (`stored_file.storage_key`). */
export function objectKey(ctx: Ctx, storageKey: string): string {
  return r2Key(ctx, storageKey);
}

/** Uploads are `<workspace>/<file>/<name>`; their previews `previews/<workspace>/<file>/<size>.webp`. */
export function previewKey(storageKey: string, size: string): string {
  const [workspace, fileId] = storageKey.split("/");
  return `${PREVIEWS}${workspace}/${fileId}/${size}.webp`;
}

export function previewKeys(storageKey: string): string[] {
  return PREVIEW_SIZES.map((s) => previewKey(storageKey, s));
}

export function safeName(name: string | null | undefined): string {
  const last = (name || "file").replaceAll("\\", "/").split("/").pop()!.trim() || "file";
  // eslint-disable-next-line no-control-regex
  const clean = last.replace(/[\x00-\x1f]/g, "").slice(0, 255);
  // A name of dots only (`.`, `..`) is a path segment that a URL drops: an S3 store would put such files on one key.
  return /^\.*$/.test(clean) ? "file" : clean;
}

export function maxUploadBytes(ctx: Ctx): number {
  const v = ctx.db.value<string>("SELECT value FROM instance_setting WHERE key = 'max_upload_mb'");
  const own = v === undefined || v === null ? NaN : Number(JSON.parse(v));
  const mb = Number.isFinite(own) && own > 0 ? Math.min(own, MAX_UPLOAD_MB) : MAX_UPLOAD_MB;
  return mb * 1024 * 1024;
}

/** Refuse an upload over the limit (the original's `upload_size`). Returns the size. */
export function checkUploadSize(ctx: Ctx, size: number): number {
  const max = maxUploadBytes(ctx);
  if (size > max) throw new Invalid(`File exceeds ${Math.round(max / 1024 / 1024)} MB`);
  return size;
}

// ── large request bodies ──

/** A request body above this size is "large". The API reads an upload into memory (a multipart form is not streamed),
 *  and a Durable Object has 128 MB: one upload of 100 MB fits, two at the same time do not. */
export const LARGE_BODY_BYTES = 16 * 2 ** 20;

/** The route that takes a file as the request body and sends it to R2 as a stream (api/routes/files.ts). */
export const STREAMED_UPLOAD_PATH = "/api/v1/files/raw";

/** True for a request to the streamed upload route. */
export function isStreamedUpload(request: Pick<Request, "method"> & { url?: string }): boolean {
  if (request.method !== "PUT" || !request.url) return false;
  try {
    return new URL(request.url).pathname === STREAMED_UPLOAD_PATH;
  } catch {
    return false;
  }
}

/** True when the request brings a large body, or a body of unknown length (no Content-Length), that the API reads into
 *  memory. A streamed upload is not such a body: the route never reads it into memory. The bytes go from the request
 *  to R2 one chunk at a time, so many streamed uploads can run at the same time. The route refuses a request without
 *  Content-Length before it reads the body. */
export function hasLargeBody(request: Pick<Request, "method" | "headers" | "body"> & { url?: string }): boolean {
  if (request.method === "GET" || request.method === "HEAD" || request.method === "OPTIONS" || request.body === null) return false;
  if (isStreamedUpload(request)) return false;
  const raw = request.headers.get("content-length");
  if (raw === null || !/^\d+$/.test(raw.trim())) return true;
  return Number(raw) > LARGE_BODY_BYTES;
}

/** One request with a large body at a time (api/deps.ts `largeBodyTurn`). The others wait in the order they came; a waiting request
 *  holds no body in memory (the API has not read it yet). `enter` gives the function that ends the turn, or null when
 *  the wait was too long or too many requests wait: the caller then answers 429 with Retry-After. */
export class LargeBodyGate {
  private busy = false;
  private waiting: (() => void)[] = [];

  constructor(private readonly maxWaitMs = 120_000, private readonly maxWaiting = 8) {}

  async enter(): Promise<(() => void) | null> {
    if (this.busy) {
      if (this.waiting.length >= this.maxWaiting) return null;
      const turn = await new Promise<boolean>((resolve) => {
        const wake = () => {
          clearTimeout(timer);
          resolve(true);
        };
        const timer = setTimeout(() => {
          this.waiting = this.waiting.filter((w) => w !== wake);
          resolve(false);
        }, this.maxWaitMs);
        this.waiting.push(wake);
      });
      if (!turn) return null;
    }
    this.busy = true;
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      // The turn goes to the next request directly: `busy` stays set, so no new request can take it first.
      const next = this.waiting.shift();
      if (next) next();
      else this.busy = false;
    };
  }
}

/** What `storeUpload` takes: a `File` from a multipart form, or bytes with a name. */
export interface Upload {
  name: string;
  type?: string | null;
  size: number;
  /** Something R2 can store with a known length. */
  body: Blob | ArrayBuffer | ArrayBufferView | string;
}

export function asUpload(file: File | Upload): Upload {
  return file instanceof Blob ? { name: (file as File).name || "file", type: file.type || null, size: file.size, body: file } : file;
}

/** Where a Files column keeps its files when that is a connected service (services/fileStorage.ts registers itself here,
 *  so this module doesn't import it). `put` returns null when the column keeps its files in the bucket; `open` serves a
 *  remote file's bytes. */
export const remoteStorage: {
  put?: (ctx: Ctx, actor: Actor, workspaceId: string, field: Field, upload: Upload) => Promise<StoredFile | null>;
  open?: (ctx: Ctx, f: StoredFile, opts: { download: boolean; range: string | null }) => Promise<Response>;
} = {};

/** The object stored and its record, not yet in the database (`saveFile` adds it). Whoever adds it later must delete the
 *  object (`storage_key`) if the record is never saved. Await it outside any `ctx.db.tx`. */
export async function putFile(ctx: Ctx, actor: Actor, workspaceId: string, file: File | Upload): Promise<StoredFile> {
  const up = asUpload(file);
  checkUploadSize(ctx, up.size);
  const id = uuid();
  const name = safeName(up.name);
  const ctype = cleanType(up.type) || guessType(name) || "application/octet-stream";
  const key = `${workspaceId}/${id}/${name}`;
  await ctx.env.FILES.put(objectKey(ctx, key), up.body as ArrayBuffer, { httpMetadata: { contentType: ctype } });
  return fileRecord(actor, workspaceId, id, key, name, ctype, up.size);
}

function fileRecord(actor: Actor, workspaceId: string, id: string, key: string, name: string, ctype: string, size: number, browserTile = false): StoredFile {
  const now = nowIso();
  return { id, workspace_id: workspaceId, storage_key: key, filename: name, content_type: ctype, size, uploaded_by: actor.user_id,
    unreferenced_since: null, needs_check: true, preview: firstPreviewState({ filename: name, remote: null, size }, browserTile), remote: null,
    created_at: now, updated_at: now };
}

/** A file that arrives as a stream of exactly `size` bytes (the request's Content-Length). */
export interface StreamedUpload {
  name: string;
  type?: string | null;
  size: number;
  /** null only for an empty file. */
  body: ReadableStream<Uint8Array> | null;
  /** The uploading browser sends the picture's tile itself (`PUT /files/{id}/preview`), so none is made here. */
  browserTile?: boolean;
}

/** The stream with a known length, which R2 needs. `FixedLengthStream` (a Workers class) fails when the bytes are more
 *  or fewer than `size`. `seen.bytes` counts the bytes that passed, so the caller can tell a short body from an R2 error. */
function exactLength(body: ReadableStream<Uint8Array>, size: number, seen: { bytes: number }): ReadableStream<Uint8Array> {
  const count = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      seen.bytes += chunk.byteLength;
      if (seen.bytes > size) controller.error(new Invalid("The file is longer than its Content-Length"));
      else controller.enqueue(chunk);
    },
  });
  return body.pipeThrough(count).pipeThrough(new FixedLengthStream(size));
}

/** Store a file that arrives as a stream, and its record. The bytes go to R2 chunk by chunk: the file is never whole
 *  in memory. The checks are those of `storeUpload`: the size limit, and the plan's storage before and after the write.
 *  The file goes to the bucket only: a column that keeps its files in a connected service needs `storeUpload`.
 *  Do the access checks first. Await it outside any `ctx.db.tx`. */
export async function storeStream(ctx: Ctx, actor: Actor, workspaceId: string, up: StreamedUpload): Promise<StoredFile> {
  if (!Number.isSafeInteger(up.size) || up.size < 0) throw new Invalid("Send the Content-Length of the upload");
  checkUploadSize(ctx, up.size);
  checkStorage(ctx, up.size);
  if (up.size > 0 && !up.body) throw new Invalid("The file did not arrive whole. Send it again.");
  const id = uuid();
  const name = safeName(up.name);
  const ctype = cleanType(up.type) || guessType(name) || "application/octet-stream";
  const key = `${workspaceId}/${id}/${name}`;
  const drop = () => ctx.waitUntil(ctx.env.FILES.delete(objectKey(ctx, key)).catch(() => undefined));
  const seen = { bytes: 0 };
  let stored: { size: number } | null | undefined;
  try {
    const value = up.size > 0 ? exactLength(up.body!, up.size, seen) : new ArrayBuffer(0);
    stored = await ctx.env.FILES.put(objectKey(ctx, key), value, { httpMetadata: { contentType: ctype } });
  } catch (e) {
    // R2 keeps no object after a failed write. The delete covers a failure after the write.
    drop();
    if (e instanceof Invalid) throw e;
    // The client stopped, or sent fewer or more bytes than it declared.
    if (up.size > 0 && seen.bytes !== up.size) throw new Invalid("The file did not arrive whole. Send it again.");
    throw e;
  }
  if (stored && stored.size !== up.size) {
    drop();
    throw new Invalid("The file did not arrive whole. Send it again.");
  }
  return saveChecked(ctx, fileRecord(actor, workspaceId, id, key, name, ctype, up.size, up.browserTile));
}

/** Add the record of a file that is written already, or delete the file when the record cannot be added. */
function saveChecked(ctx: Ctx, f: StoredFile): StoredFile {
  try {
    // The check before the write does not see uploads that ran at the same time (each one awaited its own write). This
    // check and the insert have no await between them, so the sum of the records never passes the plan's storage.
    if (!f.remote) checkStorage(ctx, f.size);
    return saveFile(ctx, f);
  } catch (e) {
    // The storage is full, or the workspace went away meanwhile: don't leave the object behind.
    if (!f.remote) ctx.waitUntil(ctx.env.FILES.delete(objectKey(ctx, f.storage_key)).catch(() => undefined));
    throw e;
  }
}

/** Add a stored file's record (synchronous: call it in the request's database stretch). */
export function saveFile(ctx: Ctx, f: StoredFile): StoredFile {
  ctx.db.insert("stored_file", f);
  // Its preview picture is drawn by a job (src/previews); one waiting job covers every new file. A file that is its own
  // preview, or whose tile the browser sends, needs no job.
  if (f.preview === null && ctx.db.value("SELECT 1 FROM job WHERE kind = ? AND status = 'pending' LIMIT 1", PREVIEW_JOB) === undefined) enqueue(ctx, PREVIEW_JOB, {}, { maxAttempts: 1 });
  return f;
}

/** Store an upload and its record: the helper every upload route calls (files, File columns, imports).
 *  1. Do the access checks first (synchronous).
 *  2. `await storeUpload(...)` outside any `ctx.db.tx`: the bytes go to R2, then the record is inserted.
 *  3. Put the returned file's id into a Files value (`fileRef(f)` gives the rest) in your own database stretch.
 *  `field`: the Files column it's for, which may keep its files in a connected service (`remoteStorage`); else the bucket.
 *  Refuses files over the size limit with Invalid (422). */
export async function storeUpload(ctx: Ctx, actor: Actor, workspaceId: string, file: File | Upload, opts: { field?: Field | null } = {}): Promise<StoredFile> {
  const up = asUpload(file);
  checkUploadSize(ctx, up.size);
  if (!(opts.field && remoteStorage.put)) checkStorage(ctx, up.size);
  let f: StoredFile | null = null;
  if (opts.field && remoteStorage.put) f = await remoteStorage.put(ctx, actor, workspaceId, opts.field, up);
  f ??= await putFile(ctx, actor, workspaceId, up);
  return saveChecked(ctx, f);
}

/** A file as the upload route returns it. */
export function serializeFile(f: StoredFile): Record<string, unknown> {
  const out: Record<string, unknown> = { id: f.id, name: f.filename, size: f.size, content_type: f.content_type, created_at: f.created_at ?? null };
  if (f.remote) out.stored_in = String(f.remote.provider || "");
  return out;
}

// ── serving (api/routes/files.py) ──

export const INLINE_TYPES = ["image/", "video/", "audio/", "application/pdf", "text/plain"];

/** The first and last byte a Range header asks for: null for the whole file (no header, or one we don't read, such as
 *  several ranges). Invalid when the file has no such bytes. */
export function byteRange(header: string | null | undefined, size: number): [number, number] | null {
  const m = /^bytes=(\d*)-(\d*)$/.exec((header ?? "").trim());
  if (!m || !(m[1] || m[2])) return null;
  let first: number, last: number;
  if (m[1]) {
    first = Number(m[1]);
    last = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  } else {
    first = Math.max(size - Number(m[2]), 0);
    last = size - 1;
  }
  if (m[1] && m[2] && Number(m[2]) < Number(m[1])) return null;
  if (first > last || first >= size) throw new Invalid("No such range");
  return [first, last];
}

/** Python's `urllib.parse.quote(name)`: everything but letters, digits and `_.-~/` percent-encoded. */
function quote(s: string): string {
  return encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`).replaceAll("%2F", "/");
}

/** How a file's bytes go out, stored or from a connected service alike: inline only when it's a type browsers display
 *  safely (never SVG), and sandboxed, so nothing in it ever runs script, even if opened directly. */
export function fileHeaders(filename: string, contentType: string, opts: { download: boolean; cache?: string }): Record<string, string> {
  // The media type alone, in lower case: a parameter (`image/svg+xml; charset=utf-8`) does not make SVG inline.
  const type = baseType(contentType);
  const inline = !opts.download && INLINE_TYPES.some((t) => type.startsWith(t)) && type !== "image/svg+xml";
  return {
    "Content-Disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${quote(filename)}`,
    "Cache-Control": opts.cache ?? "private, max-age=3600",
    "Accept-Ranges": "bytes",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "sandbox; default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'",
  };
}

/** A stored file's bytes, streamed from R2, shown inline only when it's a type browsers display safely (never SVG).
 *  Ranges let players seek (Safari plays nothing without them). One kept in a connected service comes from there when
 *  `remote` is allowed; without it, such a file isn't served (public pages). */
export async function serveFile(ctx: Ctx, f: StoredFile, opts: { download?: boolean; range?: string | null; remote?: boolean } = {}): Promise<Response> {
  const download = Boolean(opts.download);
  if (f.remote) {
    if (!opts.remote || !remoteStorage.open) throw new NotFound("File not found");
    return remoteStorage.open(ctx, f, { download, range: opts.range ?? null });
  }
  let span: [number, number] | null;
  try {
    span = byteRange(opts.range, f.size);
  } catch (e) {
    if (!(e instanceof Invalid)) throw e;
    return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${f.size}` } });
  }
  const obj = await ctx.env.FILES.get(objectKey(ctx, f.storage_key), span ? { range: { offset: span[0], length: span[1] - span[0] + 1 } } : undefined);
  if (!obj) throw new NotFound("File not found");
  const headers: Record<string, string> = { ...fileHeaders(f.filename, f.content_type, { download }), "Content-Type": f.content_type };
  if (span) {
    headers["Content-Range"] = `bytes ${span[0]}-${span[1]}/${f.size}`;
    headers["Content-Length"] = String(span[1] - span[0] + 1);
  } else headers["Content-Length"] = String(obj.size);
  return new Response(obj.body, { status: span ? 206 : 200, headers });
}

/** A picture of the file. 202 while it's still to be drawn, 204 while it waits for a browser to draw it (a PDF or a
 *  large picture: src/previews `saveBrowserPreview`), 404 when there's none. A small picture is its own tile
 *  ("original"). */
const TILE_TYPES = new Set(["image/webp", "image/jpeg", "image/png"]);
export async function servePreview(ctx: Ctx, f: StoredFile, size: string): Promise<Response> {
  if (f.preview === null || f.preview === "making") return new Response(null, { status: 202, headers: { "Cache-Control": "no-store" } });
  if (f.preview === "client" && size === "tile") return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
  const own = f.preview === "original" && size === "tile" ? SHOWN_PICTURES[shownExt(f)] : undefined;
  if (f.preview !== "ready" && !own) throw new NotFound("No preview");
  const obj = await ctx.env.FILES.get(objectKey(ctx, own ? f.storage_key : previewKey(f.storage_key, size)));
  if (!obj) throw new NotFound("No preview");
  // A tile that a browser drew keeps the type it was checked as (WebP, JPEG or PNG).
  const kept = obj.httpMetadata?.contentType ?? "";
  const type = own ?? (TILE_TYPES.has(kept) ? kept : "image/webp");
  return new Response(obj.body, {
    headers: { "Content-Type": type, "Cache-Control": "private, max-age=86400", "X-Content-Type-Options": "nosniff", "Content-Length": String(obj.size) },
  });
}
