/** Export (from the user menu): a board as CSV, Excel, PDF or HTML, or a notebook as PDF, each downloaded as a file.
 *  CSV and Excel come from the server (`POST /boards/{id}/export`); PDFs are made in the browser (pdf/request.ts, as from
 *  the pages' ⋯ menus), and so are HTML files (board/htmlExport.ts). What each kind offers is its `exports` in layout/pageTypes.tsx; kinds offering none aren't listed. */
import { DownloadIcon } from "@radix-ui/react-icons";
import { useMemo, useState } from "react";
import { useSearchParams } from "react-router";
import { FilterEditor } from "../board/Toolbar";
import { Checkbox, Segmented, Select, Skeleton, Spinner } from "../components/ui/primitives";
import { MdiIcon, TypeIcon } from "../fields/icons";
import { hasValue } from "../fields/types";
import { PageGlyph, pageType, usePages, type ExportFormat, type Page } from "../layout/pageTypes";
import { useWorkspace } from "../layout/workspace";
import { download } from "../lib/api";
import { useApiAction, useBoard, useRows } from "../lib/hooks";
import { exportPdf, usePdfQueue } from "../pdf/request";
import { downloadBoardHtml } from "../board/htmlExport";
import type { Board } from "../lib/types";
import { SettingsCard } from "../settings/Section";
import { GROUP_COLUMN, selectionBody, type BoardSelection } from "./exportOptions";

const FORMATS: Record<ExportFormat, { label: string; hint: string }> = {
  csv: { label: "CSV", hint: "Plain text, as each column shows it. Opens in any spreadsheet app." },
  xlsx: { label: "Excel", hint: "An .xlsx workbook: numbers, dates and checkboxes stay numbers, dates and true/false." },
  pdf: { label: "PDF", hint: "Laid out on pages in plain black on white, whatever your color scheme." },
  html: { label: "HTML", hint: "One .html file that shows the board with its groups and labels in your color scheme. It opens in any browser, also offline." },
};
const MAIN = "__main";
const CUSTOM = "__custom";
const pageKey = (p: Page) => `${p.kind}:${p.item.id}`;

export function ExportPage() {
  const ws = useWorkspace();
  const all = usePages(ws?.id);
  const ready = all.ready;
  const pages = useMemo(() => all.pages.filter((p) => pageType(p.kind).exports.length), [all.pages]);
  const [params] = useSearchParams();
  const [key, setKey] = useState(params.get("page") ?? "");
  const page = pages.find((p) => pageKey(p) === key);
  const formats = page ? pageType(page.kind).exports : [];
  const [format, setFormat] = useState<ExportFormat>("csv");
  const fmt = formats.includes(format) ? format : formats[0];
  const [selection, setSelection] = useState<BoardSelection>({});
  const [busy, setBusy] = useState(false);
  const run = useApiAction();
  const making = usePdfQueue().length > 0;
  // The HTML file takes its label colors from the board's columns.
  const board = useBoard(page?.kind === "board" && fmt === "html" ? page.item.id : undefined);

  const go = async () => {
    if (!page || !fmt) return;
    if (fmt === "pdf") {
      exportPdf({ kind: page.kind, id: page.item.id, name: page.item.name, selection: page.kind === "board" ? selection : undefined });
      return;
    }
    setBusy(true);
    await run(() => (fmt === "html"
      ? downloadBoardHtml(page.item.id, selectionBody(selection), board.data?.fields ?? [])
      : download(`/boards/${page.item.id}/export`, { format: fmt, ...selectionBody(selection) }, `${page.item.name}.${fmt}`)),
    { failed: "Couldn't export" });
    setBusy(false);
  };
  const noColumns = page?.kind === "board" && selection.columns?.length === 0;

  return (
    <div className="page">
      <div className="page-inner transfer-page">
        <div className="page-header"><h1>Export</h1></div>
        <p className="muted transfer-lead">Download a board as a spreadsheet or as an HTML file, or save a board or notebook as a PDF.</p>
        <div className="stack" style={{ gap: 16 }}>
          <SettingsCard title="What to export">
            {!ready ? <Skeleton rows={1} /> : (
              <Select value={page ? key : null} onChange={(v) => { setKey(v); setSelection({}); }} placeholder="Choose a board or notebook"
                ariaLabel="Page to export" className="transfer-select" options={pages.map((p) => ({
                  value: pageKey(p),
                  label: <span className="transfer-page-option"><PageGlyph page={p} /> {p.item.name} <span className="hint">{pageType(p.kind).label}</span></span>,
                }))} />
            )}
            {ready && !pages.length && <p className="hint">There's nothing in this workspace to export yet.</p>}
          </SettingsCard>
          {page && (
            <SettingsCard title="Format" description={fmt ? FORMATS[fmt].hint : undefined}>
              <Segmented label="Format" value={fmt} onChange={setFormat} options={formats.map((f) => ({ value: f, label: FORMATS[f].label }))} />
            </SettingsCard>
          )}
          {page?.kind === "board" && <BoardChoice boardId={page.item.id} selection={selection} onChange={setSelection} />}
          {page && (
            <div className="row transfer-actions">
              <button className="btn primary" onClick={go} disabled={busy || (fmt === "pdf" && making) || (fmt === "html" && !board.data) || noColumns}>
                {busy || (fmt === "pdf" && making) ? <Spinner /> : <DownloadIcon />} Download {fmt ? FORMATS[fmt].label : ""}
              </button>
              {noColumns && <span className="hint">Choose at least one column.</span>}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/** A board's items and columns: everything (the main table), a view's, or chosen columns with filters. */
function BoardChoice({ boardId, selection, onChange }: { boardId: string; selection: BoardSelection; onChange: (s: BoardSelection) => void }) {
  const board = useBoard(boardId);
  const mode = selection.view_id ?? (selection.columns ? CUSTOM : MAIN);
  const view = board.data?.views.find((v) => v.id === selection.view_id);
  const filters = view ? view.config.filters : selection.filters;
  const count = useRows(board.data ? boardId : undefined, { filters, limit: 0 });
  const columns = useMemo(() => (board.data ? exportColumns(board.data) : []), [board.data]);
  if (board.isLoading) return <SettingsCard title="Items"><Skeleton rows={2} /></SettingsCard>;
  if (!board.data) return null;
  const b = board.data;
  const pick = (v: string) => onChange(v === MAIN ? {} : v === CUSTOM ? { columns: columns.map((c) => c.id), filters: [] } : { view_id: v });
  const chosen = new Set(selection.columns ?? []);
  const toggle = (id: string, on: boolean) => onChange({ ...selection, columns: columns.map((c) => c.id).filter((c) => (c === id ? on : chosen.has(c))) });
  const total = count.data?.total;
  return (
    <SettingsCard title="Items" description={mode === MAIN ? "Every item and column on the board (subitems aren't included)."
      : mode === CUSTOM ? "The columns you tick, and the items your filters match." : "The view's items, sorted as it sorts them, with the columns it shows."}>
      <div className="stack tight">
        <Select value={mode} onChange={pick} ariaLabel="Items to export" className="transfer-select" options={[
          { value: MAIN, label: "Whole board: everything" },
          ...b.views.map((v) => ({ value: v.id, label: <>View: {v.name}</> })),
          { value: CUSTOM, label: "Custom: choose columns and filters" },
        ]} />
        {total !== undefined && <p className="hint">{total.toLocaleString()} {total === 1 ? "item" : "items"}</p>}
        {mode === CUSTOM && (
          <>
            <div className="tag" style={{ marginTop: 6 }}>Columns</div>
            <div className="transfer-columns">
              {columns.map((c) => (
                <label key={c.id} className="option-btn transfer-column">
                  <Checkbox checked={chosen.has(c.id)} onChange={(on) => toggle(c.id, on)} />
                  {c.id === GROUP_COLUMN ? <MdiIcon name="format-list-group" /> : <TypeIcon type={c.type} icon={c.icon} />} {c.name}
                </label>
              ))}
            </div>
            <div className="row">
              <button className="btn ghost sm" onClick={() => onChange({ ...selection, columns: columns.map((c) => c.id) })}>All</button>
              <button className="btn ghost sm" onClick={() => onChange({ ...selection, columns: [] })}>None</button>
            </div>
            <div className="transfer-filters"><FilterEditor board={b} filters={selection.filters ?? []} onChange={(f) => onChange({ ...selection, filters: f })} /></div>
          </>
        )}
      </div>
    </SettingsCard>
  );
}

/** Columns an export can hold, in board order, then the item's group. */
function exportColumns(b: Board): { id: string; name: string; type: string; icon?: string | null }[] {
  return [
    ...b.fields.filter((f) => hasValue(f.type)).map((f) => ({ id: f.id, name: f.name, type: f.type, icon: f.icon })),
    ...(b.kind === "board" ? [{ id: GROUP_COLUMN, name: "Group", type: "group" }] : []),
  ];
}
