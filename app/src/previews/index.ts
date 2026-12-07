/** Preview pictures of uploaded files, which tiles show instead of the files themselves (previews/__init__.py,
 *  previews/render.py): WebP, in the bucket under `previews/` (services/files.ts `previewKey`). A `draw_previews` job
 *  draws them, newest files first, so a file shows one soon after its upload. Previews are never backed up: they can be
 *  drawn again.
 *
 *  The original drew them in a process of its own with Pillow and pdfium. A Worker has neither, so:
 *  - a small picture that browsers show is its own preview ("original": services/files.ts `showsAsItIs`), and nothing
 *    is drawn or stored for it;
 *  - a larger one uploaded in the web app: that browser draws the tile from the file it holds and sends it ("client");
 *  - other pictures are resized by the Cloudflare Images binding (`IMAGES`, wrangler.jsonc), when the Worker has one
 *    (each call is billed, so the cases above come first); without it a browser draws those it can show;
 *  - Office and OpenDocument files: the picture they carry of themselves (`THUMBS`, read from the zip here), resized
 *    the same way;
 *  - PDFs: a Worker can't render one, so the first browser that shows the file draws page 1 with pdf.js and sends it
 *    (`preview` = "client" until then; the preview route answers 204, and PUT stores what the browser drew:
 *    `saveBrowserPreview`);
 *  - any other file gets "none" rather than waiting forever (202). */
import type { Ctx } from "../ctx";
import { ids } from "../db/sql";
import { registerJob } from "../jobs";
import type { StoredFile } from "../models";
import { Invalid } from "../services/errors";
import { enqueue } from "../services/events";
import { extension, fileKind } from "../services/fileKinds";
import { PREVIEW_JOB, PREVIEW_SIZES, SHOWN_PICTURES, browserDrawsPicture, objectKey, previewKey, showsAsItIs } from "../services/files";

export const JOB = PREVIEW_JOB;
export const BATCH = 24; // files per pass
export const TILE = 640, LARGE = 2000;
/** The largest picture handed to the resizer. */
export const MAX_SOURCE = 20 * 2 ** 20;
export const OFFICE = new Set(["docx", "xlsx", "xlsm", "pptx", "odt", "ods", "odp", "pages", "numbers", "key"]);
/** Pictures browsers show themselves; the others get a large preview to look at. */
export const SHOWN = new Set(Object.keys(SHOWN_PICTURES));
/** What the Images binding reads. */
export const RESIZABLE = new Set(["png", "jpg", "jpeg", "gif", "webp", "avif", "heic", "heif", "tif", "tiff"]);
const RESIZABLE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif", "image/heic", "image/heif", "image/tiff"]);
/** The largest embedded picture that is inflated. The inflated chunks and their joined copy are in memory together with
 *  the zip, so this limit is lower than MAX_SOURCE. */
export const MAX_THUMB = 8 * 2 ** 20;
/** Where Office and OpenDocument files keep a picture of themselves, if they do (render.py `THUMBS`). */
export const THUMBS = ["docProps/thumbnail.jpeg", "docProps/thumbnail.jpg", "docProps/thumbnail.png", "Thumbnails/thumbnail.png",
  "preview.jpg", "QuickLook/Thumbnail.jpg"];

/** The Images binding's calls used here (`env.IMAGES`, optional). */
interface Images {
  input(stream: ReadableStream): {
    transform(t: { width: number; height: number; fit: string }): {
      output(o: { format: string; quality: number }): Promise<{ response(): Response }>;
    };
  };
}

/** What the original drew: pictures (never SVG), PDFs and Office files. */
export function drawable(f: Pick<StoredFile, "filename" | "content_type">): boolean {
  const ext = extension(f.filename);
  return OFFICE.has(ext) || ext === "pdf" || f.content_type === "application/pdf"
    || (fileKind(f.filename, f.content_type) === "image" && ext !== "svg" && f.content_type !== "image/svg+xml");
}

/** What this port can draw: pictures the Images binding reads, and Office files (their embedded picture). */
export function resizable(f: Pick<StoredFile, "filename" | "content_type" | "remote" | "size">): boolean {
  const ext = extension(f.filename);
  return drawable(f) && !f.remote && f.size <= MAX_SOURCE
    && (RESIZABLE.has(ext) || OFFICE.has(ext) || (!ext && RESIZABLE_TYPES.has(f.content_type)));
}

/** PDFs up to this size get their first page drawn by a browser (which downloads the whole file to draw it). */
export const BROWSER_PDF_MAX = 50 * 2 ** 20;
/** What a browser draws in this port: PDFs kept in the bucket. */
export function browserDrawn(f: Pick<StoredFile, "filename" | "content_type" | "remote" | "size">): boolean {
  return (extension(f.filename) === "pdf" || f.content_type === "application/pdf") && !f.remote && f.size <= BROWSER_PDF_MAX;
}

/** The largest tile of a browser that is stored as it came. A larger drawing (an older web app sent 1280px ones) is
 *  resized by the Images binding, when there is one. */
export const DIRECT_TILE_MAX = 1024 * 1024;

/** The picture type that the first bytes say: the stored tile goes out with it, so the sender's word is not enough. */
export function pictureType(b: Uint8Array): "image/png" | "image/jpeg" | "image/webp" | null {
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return "image/png";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return "image/webp";
  return null;
}

/** Store the tile a browser drew of a file waiting for one ("client"): a PDF's first page, or a picture.
 *  - Bytes (a drawing up to DIRECT_TILE_MAX): stored as they came, after a check of the picture type. No Images call.
 *  - A stream (a larger drawing): resized to a tile by the Images binding. False without the binding.
 *  False also when the file no longer waits (another browser was first). Throws Invalid when the body isn't a picture. */
export async function saveBrowserPreview(ctx: Ctx, f: StoredFile, body: ReadableStream | ArrayBuffer): Promise<boolean> {
  if (f.preview !== "client") return false;
  let data: ArrayBuffer;
  let type: string;
  if (body instanceof ArrayBuffer) {
    const found = body.byteLength <= DIRECT_TILE_MAX ? pictureType(new Uint8Array(body)) : null;
    if (!found) throw new Invalid("That isn't a picture");
    data = body;
    type = found;
  } else {
    const images = (ctx.env as unknown as { IMAGES?: Images }).IMAGES;
    if (!images) return false;
    try {
      const out = await images.input(body).transform({ width: TILE, height: TILE, fit: "scale-down" }).output({ format: "image/webp", quality: 80 });
      data = await out.response().arrayBuffer();
    } catch {
      throw new Invalid("That isn't a picture");
    }
    if (!data.byteLength) throw new Invalid("That isn't a picture");
    type = "image/webp";
  }
  const key = objectKey(ctx, previewKey(f.storage_key, "tile"));
  await ctx.env.FILES.put(key, data, { httpMetadata: { contentType: type } });
  const saved = ctx.db.run("UPDATE stored_file SET preview = 'ready' WHERE id = ? AND preview = 'client'", f.id);
  if (!saved && !ctx.db.value("SELECT 1 FROM stored_file WHERE id = ? AND preview = 'ready'", f.id)) await ctx.env.FILES.delete(key);
  return Boolean(saved);
}

/** The picture a zip (Office, OpenDocument, iWork) keeps of itself (`THUMBS`), or null. Reads the central directory, so
 *  only the one entry is inflated. */
export async function zipThumbnail(zip: Uint8Array): Promise<Uint8Array | null> {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  let eocd = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 65535); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return null;
  const count = view.getUint16(eocd + 10, true);
  let at = view.getUint32(eocd + 16, true);
  const names = new TextDecoder();
  const found = new Map<string, { method: number; size: number; full: number; local: number }>();
  for (let n = 0; n < count && at + 46 <= zip.length; n++) {
    if (view.getUint32(at, true) !== 0x02014b50) return null;
    const nameLen = view.getUint16(at + 28, true), extra = view.getUint16(at + 30, true), comment = view.getUint16(at + 32, true);
    const name = names.decode(zip.subarray(at + 46, at + 46 + nameLen));
    if (THUMBS.includes(name)) {
      found.set(name, { method: view.getUint16(at + 10, true), size: view.getUint32(at + 20, true), full: view.getUint32(at + 24, true),
        local: view.getUint32(at + 42, true) });
    }
    at += 46 + nameLen + extra + comment;
  }
  const entry = THUMBS.map((t) => found.get(t)).find((e) => e);
  if (!entry || entry.full > MAX_SOURCE || entry.local + 30 > zip.length || view.getUint32(entry.local, true) !== 0x04034b50) return null;
  const start = entry.local + 30 + view.getUint16(entry.local + 26, true) + view.getUint16(entry.local + 28, true);
  const raw = zip.subarray(start, start + entry.size);
  if (entry.method === 0) return raw;
  if (entry.method !== 8) return null;
  if (entry.full > MAX_THUMB) return null;
  return inflateCapped(raw, MAX_THUMB);
}

/** Inflate raw deflate data. Null when the result is empty or longer than `max`. The size that a zip declares is not
 *  reliable, so the stream is read in chunks and cancelled when the total passes `max`. */
export async function inflateCapped(raw: Uint8Array, max: number): Promise<Uint8Array | null> {
  const reader = new Blob([raw]).stream().pipeThrough(new DecompressionStream("deflate-raw")).getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  if (!total) return null;
  const data = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    data.set(c, at);
    at += c.length;
  }
  return data;
}

function mark(ctx: Ctx, fileIds: string[], state: string | null, only?: string): void {
  if (!fileIds.length) return;
  ctx.db.run(`UPDATE stored_file SET preview = ? WHERE id IN (SELECT value FROM json_each(?))${only ? " AND preview = ?" : ""}`,
    ...(only ? [state, ids(fileIds), only] : [state, ids(fileIds)]));
}

async function resize(images: Images, ctx: Ctx, f: StoredFile, size: number): Promise<ArrayBuffer | null> {
  const obj = await ctx.env.FILES.get(objectKey(ctx, f.storage_key));
  if (!obj) return null;
  let source: ReadableStream = obj.body;
  if (OFFICE.has(extension(f.filename))) {
    const thumb = await zipThumbnail(new Uint8Array(await obj.arrayBuffer()));
    if (!thumb) return null;
    source = new Blob([thumb]).stream();
  }
  const out = await images.input(source).transform({ width: size, height: size, fit: "scale-down" }).output({ format: "image/webp", quality: 80 });
  return out.response().arrayBuffer();
}

async function draw(images: Images, ctx: Ctx, f: StoredFile): Promise<void> {
  const drawn: string[] = [];
  let state = "failed";
  try {
    const ext = extension(f.filename);
    // Office files get a tile only, as in the original; pictures browsers can't show get a large preview too.
    const sizes: [string, number][] = [["tile", TILE], ...(SHOWN.has(ext) || OFFICE.has(ext) ? [] : [["large", LARGE] as [string, number]])];
    for (const [name, px] of sizes) {
      const data = await resize(images, ctx, f, px);
      if (!data || !data.byteLength) break;
      const key = objectKey(ctx, previewKey(f.storage_key, name));
      await ctx.env.FILES.put(key, data, { httpMetadata: { contentType: "image/webp" } });
      drawn.push(key);
    }
    if (drawn.length) state = "ready";
  } catch (e) {
    console.log(`no preview of ${f.id}: ${String(e).slice(0, 300)}`);
  }
  if (state === "failed" && !drawn.length && OFFICE.has(extension(f.filename))) state = "none"; // carries no picture
  const saved = ctx.db.run("UPDATE stored_file SET preview = ? WHERE id = ?", state, f.id);
  if (!saved) await Promise.all(drawn.map((key) => ctx.env.FILES.delete(key))); // deleted meanwhile
}

/** Draw a batch of the previews still to make; returns how many files it went through (BATCH: there may be more). */
export async function drawPending(ctx: Ctx): Promise<number> {
  const files = ctx.db.all<StoredFile>("stored_file", "SELECT * FROM stored_file WHERE preview IS NULL ORDER BY created_at DESC LIMIT ?", BATCH);
  if (!files.length) return 0;
  // Anything "making" now was left by a run that died over it: it isn't tried again.
  ctx.db.run("UPDATE stored_file SET preview = 'failed' WHERE preview = 'making'");
  const images = (ctx.env as unknown as { IMAGES?: Images }).IMAGES;
  // In this order: what needs no drawing, what the binding draws, what a browser draws. A browser stores its tile
  // without the binding, so PDFs wait for one on every server; pictures do only where there is no binding (a browser
  // must download the whole picture to draw it).
  const own = files.filter(showsAsItIs);
  const todo = images ? files.filter((f) => !own.includes(f) && resizable(f)) : [];
  const forBrowser = files.filter((f) => !own.includes(f) && !todo.includes(f) && (browserDrawn(f) || browserDrawsPicture(f)));
  mark(ctx, own.map((f) => f.id), "original");
  mark(ctx, forBrowser.map((f) => f.id), "client");
  mark(ctx, files.filter((f) => !own.includes(f) && !todo.includes(f) && !forBrowser.includes(f)).map((f) => f.id), "none");
  for (const f of todo) {
    mark(ctx, [f.id], "making");
    await draw(images!, ctx, f);
  }
  return files.length;
}

/** The preview objects of a stored file, for whoever deletes it. */
export function previewObjects(ctx: Ctx, f: Pick<StoredFile, "storage_key">): string[] {
  return PREVIEW_SIZES.map((s) => objectKey(ctx, previewKey(f.storage_key, s)));
}

registerJob(JOB, async (ctx) => {
  if ((await drawPending(ctx)) >= BATCH) enqueue(ctx, JOB, {}, { maxAttempts: 1 });
}, { restartable: true });

/** Queue a pass (after an upload). One waiting job is enough. */
export function queueDraw(ctx: Ctx): void {
  if (ctx.db.value("SELECT 1 FROM job WHERE kind = ? AND status = 'pending' LIMIT 1", JOB) === undefined) enqueue(ctx, JOB, {}, { maxAttempts: 1 });
}
