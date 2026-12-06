/** pdf.js, loaded when first needed from the folder the app serves it from (vite.config.ts `virtual:pdfjs`). */
import base from "virtual:pdfjs";
import type { PDFDocumentProxy } from "pdfjs-dist";

export type PdfJs = typeof import("pdfjs-dist");
let lib: Promise<PdfJs> | null = null;

export function loadPdfJs(): Promise<PdfJs> {
  lib ??= (import(/* @vite-ignore */ `${base}pdf.min.mjs`) as Promise<PdfJs>).then((m) => {
    m.GlobalWorkerOptions.workerSrc = `${base}pdf.worker.min.mjs`;
    return m;
  });
  lib.catch(() => { lib = null; });
  return lib;
}

/** Open a PDF's bytes, with the fonts, maps and decoders served beside pdf.js. */
export function openPdf(js: PdfJs, data: ArrayBuffer): Promise<PDFDocumentProxy> {
  return js.getDocument({
    data, cMapUrl: `${base}cmaps/`, cMapPacked: true, standardFontDataUrl: `${base}standard_fonts/`, wasmUrl: `${base}wasm/`, iccUrl: `${base}iccs/`,
  }).promise;
}
