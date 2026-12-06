/** A minimal PDF writer: one image per page (deflated RGB, so text stays crisp), placed at a given box. Enough for the
 *  PDF exports, which draw each page in the browser (PdfMaker.tsx) and need no fonts or vector content. */

export interface PdfImage {
  /** Pixels across and down. */
  width: number;
  height: number;
  /** RGB bytes (3 per pixel, rows top to bottom), zlib-deflated. */
  data: Uint8Array;
}

/** An image on a page; positions are points (1/72 in) from the page's top-left corner. */
export interface PdfPage { image: PdfImage; x: number; y: number; w: number; h: number }

export interface Paper { width: number; height: number }
export const LETTER: Paper = { width: 612, height: 792 };
export const A4: Paper = { width: 595.28, height: 841.89 };
export const landscape = (p: Paper): Paper => ({ width: p.height, height: p.width });

const enc = new TextEncoder();
const num = (n: number) => String(Math.round(n * 100) / 100);

/** A PDF text string for the document's title: UTF-16BE in hex, so any characters survive. */
function pdfText(s: string): string {
  let hex = "FEFF";
  for (let i = 0; i < s.length; i++) hex += s.charCodeAt(i).toString(16).padStart(4, "0");
  return `<${hex.toUpperCase()}>`;
}

export function buildPdf(pages: PdfPage[], paper: Paper, title: string): Blob {
  const parts: Uint8Array[] = [];
  const offsets: number[] = [];
  let size = 0;
  const push = (b: Uint8Array | string) => {
    const bytes = typeof b === "string" ? enc.encode(b) : b;
    parts.push(bytes);
    size += bytes.length;
  };
  const object = (id: number, body: string, stream?: Uint8Array) => {
    offsets[id] = size;
    push(`${id} 0 obj\n${body}\n`);
    if (stream) {
      push("stream\n");
      push(stream);
      push("\nendstream\n");
    }
    push("endobj\n");
  };

  // 1 catalog, 2 page tree, 3 info, then three per page: the page, its contents, its image.
  const pageId = (i: number) => 4 + i * 3;
  push("%PDF-1.4\n%âãÏÓ\n");
  object(1, "<< /Type /Catalog /Pages 2 0 R >>");
  object(2, `<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, i) => `${pageId(i)} 0 R`).join(" ")}] >>`);
  object(3, `<< /Title ${pdfText(title)} /Producer (Plugboard) >>`);
  pages.forEach((p, i) => {
    const id = pageId(i);
    const content = enc.encode(`q ${num(p.w)} 0 0 ${num(p.h)} ${num(p.x)} ${num(paper.height - p.y - p.h)} cm /Im0 Do Q`);
    object(id, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${num(paper.width)} ${num(paper.height)}] `
      + `/Resources << /XObject << /Im0 ${id + 2} 0 R >> >> /Contents ${id + 1} 0 R >>`);
    object(id + 1, `<< /Length ${content.length} >>`, content);
    object(id + 2, `<< /Type /XObject /Subtype /Image /Width ${p.image.width} /Height ${p.image.height} /ColorSpace /DeviceRGB `
      + `/BitsPerComponent 8 /Filter /FlateDecode /Length ${p.image.data.length} >>`, p.image.data);
  });
  const count = 4 + pages.length * 3;
  const xref = size;
  push(`xref\n0 ${count}\n0000000000 65535 f \n`);
  for (let id = 1; id < count; id++) push(`${String(offsets[id]).padStart(10, "0")} 00000 n \n`);
  push(`trailer\n<< /Size ${count} /Root 1 0 R /Info 3 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  return new Blob(parts as BlobPart[], { type: "application/pdf" });
}

/** A canvas as a PdfImage: its RGB pixels, deflated (zlib, as FlateDecode expects). */
export async function canvasImage(canvas: HTMLCanvasElement): Promise<PdfImage> {
  const { width, height } = canvas;
  const rgba = canvas.getContext("2d")!.getImageData(0, 0, width, height).data;
  const rgb = new Uint8Array(width * height * 3);
  for (let i = 0, j = 0; i < rgba.length; i += 4, j += 3) {
    rgb[j] = rgba[i];
    rgb[j + 1] = rgba[i + 1];
    rgb[j + 2] = rgba[i + 2];
  }
  const stream = new Blob([rgb]).stream().pipeThrough(new CompressionStream("deflate"));
  return { width, height, data: new Uint8Array(await new Response(stream).arrayBuffer()) };
}
