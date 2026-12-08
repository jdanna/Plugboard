/** Export Excel (a board's ⋯ menu): the board as an .xlsx file, with the columns and items that the view shows, or all of
 *  them. "Visible" is the open view on the board's page (with its unsaved change and its search text), else the board's
 *  default view. The server makes the file (`POST /boards/{id}/export`, format `xlsx`), in the view's sort. */
import { useState } from "react";
import { Modal, Segmented, Spinner } from "../components/ui/primitives";
import { hasValue } from "../fields/types";
import { download } from "../lib/api";
import { useApiAction, useBoard, useRows } from "../lib/hooks";
import type { Board, ViewConfig } from "../lib/types";
import { timeZone } from "../lib/util";
import { GROUP_COLUMN } from "../pages/exportOptions";
import { resolveView, viewType } from "../views/registry";
import { closeExcelExport, useExcelRequest, type ExcelRequest } from "./excelRequest";
import { activeFilters } from "./Toolbar";

type Scope = "visible" | "all";

/** The columns an export can hold, in board order, then the item's group. */
const allColumns = (b: Board): string[] => [...b.fields.filter((f) => hasValue(f.type)).map((f) => f.id), ...(b.kind === "board" ? [GROUP_COLUMN] : [])];

/** The columns the view shows, in its order, then the item's group. */
const shownColumns = (b: Board, type: string | undefined, config: ViewConfig): string[] =>
  [...viewType(type).columns(b, config).filter((f) => hasValue(f.type)).map((f) => f.id), ...(b.kind === "board" ? [GROUP_COLUMN] : [])];

const items = (n: number | undefined) => (n === undefined ? "" : ` (${n.toLocaleString()} ${n === 1 ? "item" : "items"})`);
const columns = (n: number) => ` (${n.toLocaleString()} ${n === 1 ? "column" : "columns"})`;

export function ExcelDialog() {
  const request = useExcelRequest();
  if (!request) return null;
  return <ExcelDialogInner key={`${request.boardId}:${request.viewId ?? ""}`} request={request} />;
}

function ExcelDialogInner({ request }: { request: ExcelRequest }) {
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
    const done = await run(async () => { await download(`/boards/${b.id}/export`, {
      format: "xlsx",
      ...(cols === "visible" ? { columns: shown } : {}),
      filters: visible ? filters : [],
      sort: config.sort ?? [],
      q: visible ? search ?? null : null,
      tz: timeZone(),
    }, `${b.name}.xlsx`); return true; }, { failed: "Couldn't export" });
    setBusy(false);
    if (done) closeExcelExport();
  };

  const where = view && b && b.views.length > 1 ? `the view “${view.name}”` : "the board";
  return (
    <Modal open onOpenChange={(o) => !o && closeExcelExport()} title={`Export “${request.name}” to Excel`}
      description="An .xlsx workbook: numbers, dates and checkboxes stay numbers, dates and true/false. Subitems aren't included."
      footer={<>
        <button className="btn ghost" onClick={closeExcelExport}>Cancel</button>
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
