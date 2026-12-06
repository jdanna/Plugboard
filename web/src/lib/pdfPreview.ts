/** A PDF's first page drawn in the browser and sent as its preview: the Worker can't render PDFs, so the first signed-in
 *  member to see one draws it (the preview answers 204 until then: app/src/previews `saveBrowserPreview`). */
import { apiUrl, fetchBytes, isPublic } from "./api";
import { filePath } from "./files";
import { loadPdfJs, openPdf } from "./pdfjs";
import type { FileRef } from "./types";

/** The longer side of the drawing: twice the server's 640px tile, as the original rendered it. */
const SIDE = 1280;
/** The most the server takes. */
const MAX_BYTES = 8 * 2 ** 20;
/** Drawings at a time: a gallery of PDFs must not download them all at once. */
const AT_ONCE = 2;

const drawing = new Map<string, Promise<boolean>>();
let running = 0;
const waiting: (() => void)[] = [];

async function slot<T>(work: () => Promise<T>): Promise<T> {
  if (running >= AT_ONCE) await new Promise<void>((go) => waiting.push(go));
  running += 1;
  try {
    return await work();
  } finally {
    running -= 1;
    waiting.shift()?.();
  }
}

function toBlob(canvas: HTMLCanvasElement, type: string, quality: number): Promise<Blob | null> {
  return new Promise((done) => canvas.toBlob(done, type, quality));
}

async function draw(file: FileRef, rowId?: string): Promise<boolean> {
  const js = await loadPdfJs();
  const data = await (await fetchBytes(filePath(file.id, { row: rowId }))).arrayBuffer();
  const pdf = await openPdf(js, data);
  try {
    const page = await pdf.getPage(1);
    const one = page.getViewport({ scale: 1 });
    if (!(one.width > 0 && one.height > 0)) return false;
    const viewport = page.getViewport({ scale: Math.min(SIDE / Math.max(one.width, one.height), 10) });
    const canvas = document.createElement("canvas");
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);
    const g = canvas.getContext("2d");
    if (!g) return false;
    g.fillStyle = "#fff"; // pages without a background are white on paper
    g.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvas, canvasContext: g, viewport }).promise;
    // WebP where the browser makes it (Safari gives PNG instead), JPEG when that is too large.
    let blob = await toBlob(canvas, "image/webp", 0.85);
    if (!blob || blob.size > MAX_BYTES) blob = await toBlob(canvas, "image/jpeg", 0.8);
    if (!blob || blob.size > MAX_BYTES || !/^image\/(png|jpeg|webp)$/.test(blob.type)) return false;
    const res = await fetch(apiUrl(filePath(file.id, { row: rowId, preview: "tile" })), {
      method: "PUT", credentials: "same-origin", headers: { "Content-Type": blob.type }, body: blob,
    });
    return res.status === 204 || res.status === 409; // 409: another browser drew it first
  } finally {
    void pdf.loadingTask.destroy();
  }
}

/** Draw and send the file's preview, once per page load. True when the server has one now. */
export function drawPdfPreview(file: FileRef, rowId?: string): Promise<boolean> {
  if (isPublic() || file.remote) return Promise.resolve(false);
  let p = drawing.get(file.id);
  if (!p) {
    p = slot(() => draw(file, rowId)).catch(() => false);
    drawing.set(file.id, p);
  }
  return p;
}
