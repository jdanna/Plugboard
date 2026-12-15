/** Export board → CSV, Excel, PDF or HTML (a board's ⋯ menu): the board as a file, with the columns and items that the
 *  view shows, or all of them. "Visible" is the open view on the board's page (with its unsaved change and its search
 *  text), else the board's default view. The server makes the CSV and Excel files (`POST /boards/{id}/export`), in the
 *  view's sort; the HTML file (htmlExport.ts) and the PDF (pdf/request.ts) are made here from the server's texts. */
import { useState } from "react";
import { Modal, Segmented, Spinner } from "../components/ui/primitives";
import { hasValue } from "../fields/types";
import { download } from "../lib/api";
import { useApiAction, useBoard, useRows } from "../lib/hooks";
import type { Board, ViewConfig } from "../lib/types";
import { timeZone } from "../lib/util";
import { GROUP_COLUMN } from "../pages/exportOptions";
import { exportPdf } from "../pdf/request";
import { resolveView, viewType } from "../views/registry";
import { closeBoardExport, useExportRequest, type DialogFormat, type ExportRequest } from "./exportRequest";
import { downloadBoardHtml } from "./htmlExport";
import { activeFilters } from "./Toolbar";

type Scope = "visible" | "all";

const FORMATS: Record<DialogFormat, { name: string; description: string }> = {
  csv: { name: "CSV", description: "Plain text, as each column shows it. Opens in any spreadsheet app. Subitems aren't included." },
  xlsx: { name: "Excel", description: "An .xlsx workbook: numbers, dates and checkboxes stay numbers, dates and true/false. Subitems aren't included." },
  pdf: { name: "PDF", description: "Laid out on pages in plain black on white, whatever your color scheme. Subitems aren't included." },
  html: { name: "HTML", description: "One .html file that shows the board with its groups and labels in your color scheme. It opens in any browser, also offline. Subitems aren't included." },
};

/** The columns an export can hold, in board order, then the item's group. */
const allColumns = (b: Board): string[] => [...b.fields.filter((f) => hasValue(f.type)).map((f) => f.id), ...(b.kind === "board" ? [GROUP_COLUMN] : [])];

/** The columns the view shows, in its order, then the item's group. */
const shownColumns = (b: Board, type: string | undefined, config: ViewConfig): string[] =>
  [...viewType(type).columns(b, config).filter((f) => hasValue(f.type)).map((f) => f.id), ...(b.kind === "board" ? [GROUP_COLUMN] : [])];

const items = (n: number | undefined) => (n === undefined ? "" : ` (${n.toLocaleString()} ${n === 1 ? "item" : "items"})`);
const columns = (n: number) => ` (${n.toLocaleString()} ${n === 1 ? "column" : "columns"})`;

export function ExportDialog() {
  const request = useExportRequest();
  if (!request) return null;
  return <ExportDialogInner key={`${request.format}:${request.boardId}:${request.viewId ?? ""}`} request={request} />;
}

function ExportDialogInner({ request }: { request: ExportRequest }) {
  const board = useBoard(request.boardId);
  const run = useApiAction();
  const [cols, setCols] = useState<Scope>("visible");
  const [rows, setRows] = useState<Scope>("visible");
  const [busy, setBusy] = useState(false);
  const b = board.data;
  const view = resolveView(b, request.viewId);
  const config: ViewConfig = request.config ?? view?.config ?? {};
  const filters = activeFilters(config.filters);
  const search = request.search?.trim() || undefined;
  const narrowed = !!search || filters.length > 0;
  const shownCount = useRows(b && narrowed ? b.id : undefined, { q: search, filters, limit: 0 });
  const allCount = useRows(b ? b.id : undefined, { limit: 0 });
  const shown = b ? shownColumns(b, view?.type, config) : [];
  const all = b ? allColumns(b) : [];

  const go = async () => {
    if (!b) return;
    setBusy(true);
    const visible = rows === "visible";
    const selection = {
      ...(cols === "visible" ? { columns: shown } : {}),
      filters: visible ? filters : [],
      sort: config.sort ?? [],
      q: visible ? search ?? null : null,
      tz: timeZone(),
    };
    if (request.format === "pdf") {
      // The PDF host makes it after the dialog closes, and shows how far it is.
      exportPdf({ kind: "board", id: b.id, name: b.name, selection: {
        columns: cols === "visible" ? shown : all, filters: selection.filters, sort: selection.sort, q: selection.q ?? undefined,
      } });
      closeBoardExport();
      return;
    }
    const done = await run(async () => {
      if (request.format === "html") await downloadBoardHtml(b.id, selection, b.fields);
      else await download(`/boards/${b.id}/export`, { format: request.format, ...selection }, `${b.name}.${request.format}`);
      return true;
    }, { failed: "Couldn't export" });
    setBusy(false);
    if (done) closeBoardExport();
  };

  const where = view && b && b.views.length > 1 ? `the view “${view.name}”` : "the board";
  return (
    <Modal open onOpenChange={(o) => !o && closeBoardExport()} title={`Export “${request.name}” as ${FORMATS[request.format].name}`}
      description={FORMATS[request.format].description}
      footer={<>
        <button className="btn ghost" onClick={closeBoardExport}>Cancel</button>
        <button className="btn primary" disabled={!b || busy || (cols === "visible" && !shown.length)} onClick={go}>{busy ? <Spinner /> : "Export"}</button>
      </>}>
      {!b ? <Spinner /> : (
        <div className="stack">
          <div className="field" role="group" aria-label="Columns">
            <span>Columns</span>
            <Segmented label="Columns" value={cols} onChange={setCols} options={[
              { value: "visible", label: `Visible${columns(shown.length)}` },
              { value: "all", label: `All${columns(all.length)}` },
            ]} />
            <span className="hint">{cols === "visible" ? `The columns that ${where} shows, in its order.` : "Every column of the board, in board order."}</span>
          </div>
          <div className="field" role="group" aria-label="Items">
            <span>Items</span>
            <Segmented label="Items" value={rows} onChange={setRows} options={[
              { value: "visible", label: `Visible${items(narrowed ? shownCount.data?.total : allCount.data?.total)}` },
              { value: "all", label: `All${items(allCount.data?.total)}` },
            ]} />
            <span className="hint">{rows === "visible"
              ? `The items that ${where} shows${search ? ", with your search" : ""}, in its order.`
              : "Every item of the board, in the view's order."}</span>
          </div>
        </div>
      )}
    </Modal>
  );
}
