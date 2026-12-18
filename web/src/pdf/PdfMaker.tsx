/** PDF exports, made in the browser and downloaded like the CSV and Excel files (asked for through request.ts; PdfHost,
 *  mounted by AppShell, makes them one at a time). The page is drawn off-screen in PRINT_SCHEME (black on white, whatever the reader's colors) at the paper's
 *  printable width, 1px = 0.75pt, read as a workspace viewer would see it. Each page is captured as an image
 *  (html-to-image, which draws through the browser's own renderer) and the images become the PDF (writer.ts). A board is
 *  laid out page by page with its column headers repeated; notebooks, long text and panes are drawn whole and cut between
 *  blocks (paginate.ts). */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Spinner } from "../components/ui/primitives";
import { useToast } from "../components/ui/toast";
import { getFontEmbedCSS, toCanvas } from "html-to-image";
import { Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { fieldUI } from "../fields/registry";
import type { PageKind } from "../layout/pageTypes";
import { useWorkspace, WorkspaceContext } from "../layout/workspace";
import { api, saveFile } from "../lib/api";
import { useNotebook, usePane } from "../lib/hooks";
import { lazyNamed } from "../lib/lazy";
import type { ExportTable } from "../lib/types";
import { GROUP_COLUMN, selectionBody } from "../pages/exportOptions";
import { schemeVars } from "../theme/engine";
import { PRINT_SCHEME } from "../theme/schemes";
import type { Widget } from "../widgets/types";
import { WidgetGrid } from "../widgets/WidgetGrid";
import { ExportBoundary, useFirst } from "./guard";
import { boardPages, pageStarts, type Segment } from "./paginate";
import { pdfDone, usePdfQueue, type LongTextPdf, type PagePdf, type QueuedPdf } from "./request";
import { A4, buildPdf, canvasImage, landscape as turned, LETTER, type Paper, type PdfPage } from "./writer";

// The editor (TipTap) loads only for notebooks and long text.
const NotebookBody = lazyNamed(() => import("./EditorBody"), "NotebookBody");
const LongTextBody = lazyNamed(() => import("./EditorBody"), "LongTextBody");

interface Run<J extends QueuedPdf = QueuedPdf> { job: J; onProgress: (message: string) => void; onDone: (error?: unknown) => void }
type PageRun = Run<PagePdf & { key: number }>;

const MARGIN = 36; // points: half an inch
const PT_PER_PX = 0.75;
const SCALE = 2; // image pixels per CSS pixel (about 190 dpi)
/** Board tables with more columns than this go across the page. */
const PORTRAIT_COLUMNS = 5;
/** Waiting longer than this for a notebook or pane to finish loading, it's captured as it is. */
const SETTLE_MAX_MS = 20_000;
/** Text with a run this long and no spaces (links, addresses) may break anywhere, so it can't widen its column. */
const LONG_WORD = /\S{24,}/;
const PRINT_VARS = schemeVars(PRINT_SCHEME) as CSSProperties;
const noop = () => {};

interface Sheet { paper: Paper; width: number; pageH: number }

/** Letter where it's the custom (the US and Canada), A4 elsewhere; sizes in CSS pixels inside half-inch margins. */
function sheetFor(across: boolean): Sheet {
  const lang = typeof navigator === "undefined" ? "" : navigator.language;
  const base = /^(en|es|fr)-(US|CA|MX)$/i.test(lang) ? LETTER : A4;
  const paper = across ? turned(base) : base;
  return { paper, width: (paper.width - 2 * MARGIN) / PT_PER_PX, pageH: (paper.height - 2 * MARGIN) / PT_PER_PX };
}

/** Makes the PDFs asked for, one at a time, showing how far it's got. */
export function PdfHost() {
  const [job] = usePdfQueue();
  const toast = useToast();
  const [progress, setProgress] = useState("");
  // The key of the last run that ended. A run's render error and its capture can both report the end, and each report
  // would take a job off the queue: only the first one counts.
  const ended = useRef<number | null>(null);
  if (!job) return null;
  const done = (e?: unknown) => {
    if (ended.current === job.key) return;
    ended.current = job.key;
    if (e) toast.error(`Couldn't export ${job.name} as a PDF`, e);
    setProgress("");
    pdfDone();
  };
  const onProgress = (message: string) => { if (ended.current !== job.key) setProgress(message); };
  return (
    <>
      <ExportBoundary key={job.key} onError={done}>
        <Job job={job} onProgress={onProgress} onDone={done} />
      </ExportBoundary>
      <div className="pdf-progress" role="status"><Spinner /> Exporting {job.name}{progress ? ` · ${progress}` : "…"}</div>
    </>
  );
}

const KINDS: Record<PageKind, (run: PageRun) => ReactNode> = {
  board: (run) => <BoardPdf {...run} />,
  notebook: (run) => <NotebookPdf {...run} />,
  pane: (run) => <PanePdf {...run} />,
};

function Job({ job, ...run }: Run) {
  return job.kind === "long_text" ? <LongTextPdfDoc job={job} {...run} /> : KINDS[job.kind]({ job, ...run });
}

/** Off-screen, in the print colors, read as a viewer (no editing controls). */
function Stage({ width, sheetRef, children }: { width: number; sheetRef: React.Ref<HTMLDivElement>; children: ReactNode }) {
  const ws = useWorkspace();
  const ctx = useMemo(() => ({ workspace: ws && { ...ws, role: "viewer" as const }, setWorkspace: noop }), [ws]);
  return createPortal(
    <div className="pdf-stage" style={PRINT_VARS} aria-hidden>
      <WorkspaceContext.Provider value={ctx}>
        <div ref={sheetRef} className="pdf-sheet" style={{ width }}>{children}</div>
      </WorkspaceContext.Provider>
    </div>,
    document.body,
  );
}

/** Capture the pages' images and save the PDF; `page(i)` draws page i. */
async function finish(run: Run, sheet: Sheet, title: string, count: number, page: (i: number) => Promise<HTMLCanvasElement>) {
  try {
    const out: PdfPage[] = [];
    for (let i = 0; i < count; i++) {
      run.onProgress(count > 1 ? `Page ${i + 1} of ${count}` : "Making the PDF");
      const canvas = await page(i);
      const w = canvas.width / SCALE * PT_PER_PX;
      const h = canvas.height / SCALE * PT_PER_PX;
      // Shrunk to fit when taller than the page (a board row longer than a page gets one of its own).
      const fit = Math.min(1, (sheet.paper.height - 2 * MARGIN) / h);
      out.push({ image: await canvasImage(canvas), x: MARGIN, y: MARGIN, w: w * fit, h: h * fit });
    }
    saveFile(buildPdf(out, sheet.paper, title), `${title}.pdf`);
    run.onDone();
  } catch (e) {
    run.onDone(e instanceof Event ? new Error("Part of the page couldn't be drawn.") : e);
  }
}

/** A transparent pixel, for an image that can't be fetched (it's left blank rather than failing the export). */
const BLANK = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
/** Images without a source (the editor keeps some) would load the page itself as one. */
const drawn = (n: HTMLElement) => !(n instanceof HTMLImageElement && !n.getAttribute("src"));

const capture = (node: HTMLElement, width: number, height: number, fontEmbedCSS: string, offset = 0) =>
  toCanvas(node, {
    width, height, pixelRatio: SCALE, backgroundColor: "#ffffff", fontEmbedCSS, filter: drawn, imagePlaceholder: BLANK,
    style: offset ? { transform: `translateY(${-offset}px)` } : undefined,
  });

// ── boards ─────────────────────────────────────────────────────────────
interface BoardLayout { pages: Segment[][]; cols: number[] }

function BoardPdf(run: PageRun) {
  const { job } = run;
  // One entry per run, read once: the page layout holds row indexes into this table, so nothing may refetch it meanwhile.
  const table = useQuery({
    queryKey: ["export-table", job.id, job.key],
    queryFn: () => api.post<ExportTable>(`/boards/${job.id}/export`, { format: "table", ...selectionBody(job.selection ?? {}) }),
    retry: false, staleTime: Infinity, gcTime: 0, refetchOnWindowFocus: false, refetchOnReconnect: false,
  });
  useEffect(() => { if (table.error) run.onDone(table.error); }, [table.error]); // eslint-disable-line react-hooks/exhaustive-deps
  // The table as first loaded, even if something invalidates the query (a live update resets every query).
  const t = useFirst(table.data);
  const groupAt = t ? t.columns.findIndex((c) => c.id === GROUP_COLUMN) : -1;
  const columns = t ? t.columns.filter((c) => c.id !== GROUP_COLUMN) : [];
  const sheet = useMemo(() => sheetFor(columns.length > PORTRAIT_COLUMNS), [columns.length]);
  const sections = useMemo(() => {
    if (!t) return [];
    const all = t.rows.map((_, i) => i);
    if (groupAt < 0) return [{ name: "", rows: all, titled: false }];
    return t.groups.map((g) => ({ name: g.name, rows: all.filter((i) => t.rows[i].group_id === g.id), titled: true })).filter((s) => s.rows.length);
  }, [t, groupAt]);
  const order = useMemo(() => sections.flatMap((s) => s.rows), [sections]);
  const sheetRef = useRef<HTMLDivElement>(null);
  const [layout, setLayout] = useState<BoardLayout | null>(null);
  const started = useRef(false);

  // First the whole table, to measure; then the pages, laid out with those measurements.
  useLayoutEffect(() => {
    const el = sheetRef.current;
    if (!t || !el || layout) return;
    const h = (sel: string) => el.querySelector(sel)?.getBoundingClientRect().height ?? 0;
    const rowH: number[] = [];
    el.querySelectorAll<HTMLElement>("tr[data-r]").forEach((tr) => { rowH[Number(tr.dataset.r)] = tr.getBoundingClientRect().height; });
    const cols = Array.from(el.querySelectorAll("thead th"), (th) => th.getBoundingClientRect().width);
    const pages = boardPages(sections, rowH, sheet.pageH - 2, { headH: h(".pdf-head"), titleH: h(".pdf-section-title"), theadH: h("thead") });
    setLayout({ pages, cols });
  }, [t, sections, sheet, layout]);

  useEffect(() => {
    const el = sheetRef.current;
    if (!t || !el || !layout || started.current) return;
    started.current = true; // once, though development mode runs effects twice
    let fonts = "";
    const nodes = Array.from(el.querySelectorAll<HTMLElement>(".pdf-board-page"));
    void finish(run, sheet, t.title, nodes.length, async (i) => {
      fonts ||= await getFontEmbedCSS(el);
      return capture(nodes[i], sheet.width, nodes[i].scrollHeight, fonts);
    });
  }, [layout]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!t) return null;
  const align = (type: string) => fieldUI(type).align ?? "left";
  const cells = (r: number) => t.rows[r].cells.filter((_, i) => i !== groupAt);
  const head = <BoardHead title={t.title} count={t.rows.length} />;
  const thead = <thead><tr>{columns.map((c) => <th key={c.id} style={{ textAlign: align(c.type) }}>{c.name}</th>)}</tr></thead>;
  const row = (r: number) => (
    <tr key={r} data-r={r}>{cells(r).map((v, i) => (
      <td key={i} className={LONG_WORD.test(v) ? "long" : undefined} style={{ textAlign: align(columns[i].type) }}>{v}</td>
    ))}</tr>
  );
  const sectionTitle = (s: { name: string; rows: number[] }) => <div className="pdf-section-title">{s.name} <span className="pdf-count">{s.rows.length}</span></div>;
  return (
    <Stage width={sheet.width} sheetRef={sheetRef}>
      {!layout ? (
        <>
          {head}
          {sectionTitle(sections[0] ?? { name: "Group", rows: [] })}
          <table className="pdf-table">{thead}<tbody>{order.map(row)}</tbody></table>
        </>
      ) : layout.pages.map((segments, p) => (
        <div key={p} className="pdf-board-page">
          {p === 0 && head}
          {segments.map((seg, k) => (
            <div key={k}>
              {seg.heading && sectionTitle(sections[seg.section])}
              <table className="pdf-table fixed">
                <colgroup>{layout.cols.map((w, i) => <col key={i} style={{ width: w }} />)}</colgroup>
                {thead}<tbody>{seg.rows.map(row)}</tbody>
              </table>
            </div>
          ))}
          {p === 0 && !segments.length && <p className="pdf-meta">No items.</p>}
        </div>
      ))}
    </Stage>
  );
}

function BoardHead({ title, count }: { title: string; count: number }) {
  const today = new Date().toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" });
  return (
    <div className="pdf-head">
      <div className="pdf-title display">{title}</div>
      <div className="pdf-meta">{count.toLocaleString()} {count === 1 ? "item" : "items"} · exported {today}</div>
    </div>
  );
}

// ── notebooks and panes: drawn whole, cut between blocks ───────────────
/** What a page may end before (tops) and mustn't cut through. */
const NOTEBOOK_BLOCKS = ".pdf-title, .ProseMirror :is(h1, h2, h3, h4, h5, h6, p, tr, pre, img, hr)";
const PANE_BLOCKS = ".pdf-title, .widget-cell";

function NotebookPdf(run: PageRun) {
  const nb = useNotebook(run.job.id);
  useEffect(() => { if (nb.error) run.onDone(nb.error); }, [nb.error]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <Drawn run={run} title={nb.data?.name ?? run.job.name} showTitle={!nb.data || !opensWith(nb.data.body, nb.data.name)} across={false}
      ready={!!nb.data} blocks={NOTEBOOK_BLOCKS}>
      {nb.data && <Suspense fallback={<div aria-busy="true" />}><NotebookBody notebook={nb.data} /></Suspense>}
    </Drawn>
  );
}

/** A long text cell: the item's name as the heading, the column's under it. */
function LongTextPdfDoc(run: Run<LongTextPdf & { key: number }>) {
  const { job } = run;
  return (
    <Drawn run={run} file={job.name} title={job.title} subtitle={job.subtitle} showTitle={!opensWith(job.text, job.title)} across={false}
      ready blocks={NOTEBOOK_BLOCKS}>
      <Suspense fallback={<div aria-busy="true" />}><LongTextBody text={job.text} workspaceId={job.workspaceId} /></Suspense>
    </Drawn>
  );
}

/** A document that opens with its own name as the heading doesn't need it twice. */
const opensWith = (body: string, name: string) => body.trimStart().toLowerCase().startsWith(`# ${name.trim().toLowerCase()}`);

function PanePdf(run: PageRun) {
  const pane = usePane(run.job.id);
  useEffect(() => { if (pane.error) run.onDone(pane.error); }, [pane.error]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <Drawn run={run} title={pane.data?.name ?? run.job.name} across ready={!!pane.data} blocks={PANE_BLOCKS}>
      {pane.data && (pane.data.widgets.length
        ? <WidgetGrid widgets={pane.data.widgets as Widget[]} onChange={noop} editable={false} />
        : <p className="pdf-meta">Nothing on this pane.</p>)}
    </Drawn>
  );
}

/** `title` heads the document and, without `file`, names the file. */
function Drawn({ run, title, subtitle, file, showTitle = true, across, ready, blocks, children }: {
  run: Run; title: string; subtitle?: string; file?: string; showTitle?: boolean; across: boolean; ready: boolean; blocks: string; children: ReactNode;
}) {
  const sheet = useMemo(() => sheetFor(across), [across]);
  const sheetRef = useRef<HTMLDivElement>(null);
  const settled = useSettled(ready, sheetRef);
  const started = useRef(false);
  useEffect(() => {
    const el = sheetRef.current;
    if (!settled || !el || started.current) return;
    started.current = true;
    const top = el.getBoundingClientRect().top;
    const spans = Array.from(el.querySelectorAll(blocks), (b) => {
      const r = b.getBoundingClientRect();
      return { top: r.top - top, bottom: r.bottom - top };
    });
    const total = el.scrollHeight;
    const starts = pageStarts(total, sheet.pageH, spans.map((s) => s.top), spans);
    let fonts = "";
    void finish(run, sheet, file ?? title, starts.length, async (i) => {
      fonts ||= await getFontEmbedCSS(el);
      return capture(el, sheet.width, (starts[i + 1] ?? total) - starts[i], fonts, starts[i]);
    });
  }, [settled]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <Stage width={sheet.width} sheetRef={sheetRef}>
      {showTitle && <div className="pdf-title display">{title}</div>}
      {subtitle && <div className="pdf-meta">{subtitle}</div>}
      {children}
    </Stage>
  );
}

/** True once nothing in the sheet has been loading for a moment (queries, skeletons, images, fonts), or after
 *  SETTLE_MAX_MS. Images load eagerly here: lazy ones never would, off-screen. */
function useSettled(enabled: boolean, ref: React.RefObject<HTMLDivElement | null>) {
  const qc = useQueryClient();
  const [settled, setSettled] = useState(false);
  useEffect(() => {
    if (!enabled) return;
    const started = Date.now();
    let quiet = 0;
    let timer = 0;
    let stopped = false;
    const tick = async () => {
      const el = ref.current;
      const images = el ? Array.from(el.querySelectorAll("img")) : [];
      images.forEach((img) => { if (img.loading === "lazy") img.loading = "eager"; });
      // Queries loading for the first time are the sheet's; refetches of ones holding data (live updates elsewhere) don't hold it up.
      const loading = qc.isFetching({ predicate: (q) => q.state.data === undefined });
      const busy = !el || loading > 0 || !!el.querySelector("[aria-busy=true]") || images.some((img) => !img.complete);
      quiet = busy ? 0 : quiet + 1;
      if (quiet >= 4 || Date.now() - started > SETTLE_MAX_MS) {
        await document.fonts.ready;
        if (!stopped) setSettled(true);
        return;
      }
      timer = window.setTimeout(tick, 200);
    };
    timer = window.setTimeout(tick, 300);
    return () => { stopped = true; window.clearTimeout(timer); };
  }, [enabled, qc, ref]);
  return settled;
}
