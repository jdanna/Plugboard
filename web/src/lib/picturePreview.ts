/** A picture's tile drawn in the browser and sent as its preview, so that the server makes none (a made tile is billed).
 *  - The browser that uploads a picture draws the tile from the file it holds (`sendPictureTile`).
 *  - If that tile never arrived, the first signed-in member to see the file draws it from the stored picture
 *    (`drawPicturePreview`; the preview answers 204 until then, as for a PDF: lib/pdfPreview.ts).
 *  A small picture is its own preview and needs no tile (app/src/services/files.ts `showsAsItIs`). */
import { apiUrl, fetchBytes, isPublic } from "./api";
import { fileExt } from "./fileKinds";
import { filePath } from "./files";
import type { FileRef } from "./types";

/** The longer side of a tile, as the server draws its own (app/src/previews `TILE`). */
export const TILE_SIDE = 640;
/** The most the server stores as it is (app/src/previews `DIRECT_TILE_MAX`). */
export const TILE_MAX_BYTES = 1024 * 1024;
/** A picture up to this size is its own preview (app/src/services/files.ts `ORIGINAL_MAX`). */
export const ORIGINAL_MAX = 200 * 1024;
/** The largest picture a browser draws a tile of (app/src/services/files.ts `BROWSER_PICTURE_MAX`). */
export const PICTURE_MAX = 50 * 2 ** 20;
/** Pictures that browsers show themselves (app/src/services/files.ts `SHOWN_PICTURES`). */
const SHOWN = new Set(["png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "ico"]);

/** Whether the browser draws this file's tile: a picture it shows that is too large to be its own preview. */
export function drawsOwnTile(f: { name: string; size: number; remote?: unknown }): boolean {
  return SHOWN.has(fileExt(f.name)) && !f.remote && f.size > ORIGINAL_MAX && f.size <= PICTURE_MAX;
}

function toBlob(canvas: HTMLCanvasElement, type: string, quality: number): Promise<Blob | null> {
  return new Promise((done) => canvas.toBlob(done, type, quality));
}

/** The picture scaled down to a tile: WebP where the browser makes it, else JPEG on white. Null when the browser cannot
 *  read the picture. */
export async function drawTile(source: Blob): Promise<Blob | null> {
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(source, { imageOrientation: "from-image" });
  } catch {
    return null;
  }
  try {
    if (!(bitmap.width > 0 && bitmap.height > 0)) return null;
    const scale = Math.min(1, TILE_SIDE / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const g = canvas.getContext("2d");
    if (!g) return null;
    g.imageSmoothingQuality = "high";
    g.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const webp = await toBlob(canvas, "image/webp", 0.8);
    if (webp && webp.type === "image/webp" && webp.size <= TILE_MAX_BYTES) return webp;
    // JPEG has no transparency: put the picture on white.
    g.globalCompositeOperation = "destination-over";
    g.fillStyle = "#fff";
    g.fillRect(0, 0, canvas.width, canvas.height);
    const jpeg = await toBlob(canvas, "image/jpeg", 0.8);
    return jpeg && jpeg.type === "image/jpeg" && jpeg.size <= TILE_MAX_BYTES ? jpeg : null;
  } finally {
    bitmap.close();
  }
}

/** Send a tile as the file's preview. True when the server has one now (409: another browser drew it first). */
export async function sendTile(fileId: string, tile: Blob, rowId?: string): Promise<boolean> {
  if (tile.size > TILE_MAX_BYTES || !/^image\/(png|jpeg|webp)$/.test(tile.type)) return false;
  const res = await fetch(apiUrl(filePath(fileId, { row: rowId, preview: "tile" })), {
    method: "PUT", credentials: "same-origin", headers: { "Content-Type": tile.type }, body: tile,
  });
  return res.status === 204 || res.status === 409;
}

/** After an upload: draw the tile from the file the browser holds and send it. It never throws: a tile that does not
 *  arrive is drawn by the first browser that shows the file. */
export async function sendPictureTile(file: File, stored: { id: string }, rowId?: string): Promise<void> {
  try {
    if (!drawsOwnTile(file)) return;
    const tile = await drawTile(file);
    if (tile) await sendTile(stored.id, tile, rowId);
  } catch {
    // the first viewer draws it
  }
}

const drawing = new Map<string, Promise<boolean>>();
let running = 0;
const waiting: (() => void)[] = [];

/** Draw and send the tile of a stored picture, once per page load and two at a time (each one downloads its picture).
 *  True when the server has one now. */
export function drawPicturePreview(file: FileRef, rowId?: string): Promise<boolean> {
  if (isPublic() || file.remote || !drawsOwnTile(file)) return Promise.resolve(false);
  let p = drawing.get(file.id);
  if (!p) {
    p = (async () => {
      if (running >= 2) await new Promise<void>((go) => waiting.push(go));
      running += 1;
      try {
        const tile = await drawTile(await (await fetchBytes(filePath(file.id, { row: rowId }))).blob());
        return tile ? await sendTile(file.id, tile, rowId) : false;
      } catch {
        return false;
      } finally {
        running -= 1;
        waiting.shift()?.();
      }
    })();
    drawing.set(file.id, p);
  }
  return p;
}
