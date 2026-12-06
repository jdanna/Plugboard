/** A PDF's pages, one under another, drawn by pdf.js as they come near (the browser's own viewer won't show the sandboxed
 *  files the API serves, and phones' show one page or none). Text can be selected; links don't work. */
import { useEffect, useRef, useState } from "react";
import type { PDFDocumentProxy, PDFPageProxy, RenderTask } from "pdfjs-dist";
import { Spinner } from "./ui/primitives";
import { fetchBytes } from "../lib/api";
import { type PdfJs, loadPdfJs as load, openPdf } from "../lib/pdfjs";

/** Canvases are drawn at the screen's density, but no larger than this many pixels (phones refuse bigger ones). */
const MAX_PIXELS = 16_000_000;
const GAP = 12;

export function PdfView({ path, zoom }: { path: string; zoom: number }) {
  const [doc, setDoc] = useState<{ pdf: PDFDocumentProxy; js: PdfJs; sizes: [number, number][] } | null>(null);
  const [error, setError] = useState("");
  const [width, setWidth] = useState(0);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let gone = false, pdf: PDFDocumentProxy | null = null;
    const abort = new AbortController();
    setDoc(null);
    setError("");
    (async () => {
      const [js, data] = await Promise.all([load(), fetchBytes(path, { signal: abort.signal }).then((r) => r.arrayBuffer())]);
      if (gone) return;
      pdf = await openPdf(js, data);
      if (gone) { void pdf.loadingTask.destroy(); return; }
      const first = (await pdf.getPage(1)).getViewport({ scale: 1 });
      // Pages take the first one's size until they're drawn, so a long document opens at once.
      if (!gone) setDoc({ pdf, js, sizes: Array.from({ length: pdf.numPages }, () => [first.width, first.height]) });
    })().catch((e) => { if (!gone) setError(e?.name === "PasswordException" ? "This PDF has a password. Download it to open it." : "This PDF can't be shown."); });
    return () => {
      gone = true;
      abort.abort();
      if (pdf) void pdf.loadingTask.destroy();
    };
  }, [path]);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  // The widest page that fits, up to a comfortable reading width, times the zoom.
  const fit = Math.min(Math.max(width - 2 * GAP, 100), 920) * zoom;
  return (
    <div className="pdf-view" ref={box} tabIndex={0}>
      {error ? <div className="viewer-note">{error}</div> : !doc || !width ? <div className="viewer-note"><Spinner /></div> : (
        doc.sizes.map((size, i) => (
          <PdfPage key={i} pdf={doc.pdf} js={doc.js} n={i + 1} size={size} width={fit}
            onSize={(s) => setDoc((d) => d && { ...d, sizes: d.sizes.map((x, j) => (j === i ? s : x)) })} />
        ))
      )}
    </div>
  );
}

function PdfPage({ pdf, js, n, size, width, onSize }: {
  pdf: PDFDocumentProxy; js: PdfJs; n: number; size: [number, number]; width: number; onSize: (s: [number, number]) => void;
}) {
  const el = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const text = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(false);
  useEffect(() => {
    const io = new IntersectionObserver(([e]) => setNear(e.isIntersecting), { root: el.current!.parentElement, rootMargin: "800px 0px" });
    io.observe(el.current!);
    return () => io.disconnect();
  }, []);
  const scale = width / size[0];
  useEffect(() => {
    if (!near) return;
    let gone = false, task: RenderTask | null = null, page: PDFPageProxy | null = null;
    (async () => {
      page = await pdf.getPage(n);
      if (gone) return;
      const natural = page.getViewport({ scale: 1 });
      if (Math.abs(natural.width - size[0]) > 0.5 || Math.abs(natural.height - size[1]) > 0.5) return onSize([natural.width, natural.height]);
      const viewport = page.getViewport({ scale });
      const c = canvas.current!;
      const ratio = Math.min(devicePixelRatio || 1, Math.sqrt(MAX_PIXELS / (viewport.width * viewport.height)));
      // Drawn aside, then swapped in, so zooming doesn't blank the page.
      const next = document.createElement("canvas");
      next.width = Math.floor(viewport.width * ratio);
      next.height = Math.floor(viewport.height * ratio);
      task = page.render({ canvas: next, viewport, transform: ratio === 1 ? undefined : [ratio, 0, 0, ratio, 0, 0] });
      await task.promise;
      if (gone) return;
      c.width = next.width;
      c.height = next.height;
      c.getContext("2d")!.drawImage(next, 0, 0);
      text.current!.replaceChildren();
      await new js.TextLayer({ textContentSource: page.streamTextContent(), container: text.current!, viewport }).render();
    })().catch(() => {});  // canceled, or a page that can't be drawn: it stays blank
    return () => {
      gone = true;
      task?.cancel();
      page?.cleanup();
    };
  }, [near, scale, size[1]]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div ref={el} className="pdf-page" data-page={n} style={{ width, height: size[1] * scale, "--total-scale-factor": scale } as React.CSSProperties}>
      <canvas ref={canvas} />
      <div ref={text} className="pdf-text" />
    </div>
  );
}
