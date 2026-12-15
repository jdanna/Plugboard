/** Downloads a board as one HTML file (boardHtml.ts) in the reader's color scheme. The server gives the texts
 *  (`POST /boards/{id}/export`, format `table`), with the same choice of items and columns as CSV and Excel. The summary
 *  row of each group is worked out here as the board works it out, from the same items' values (the row query). */
import { fieldUI } from "../fields/registry";
import { api, saveFile } from "../lib/api";
import type { Board, ExportTable, Field, Filter, Row, RowsPage, ViewConfig } from "../lib/types";
import { GROUP_COLUMN } from "../pages/exportOptions";
import { currentMode, currentVars } from "../theme/engine";
import { boardHtml } from "./boardHtml";
import { shownOp, summaryData, type SummaryData } from "./summaryData";
import { activeFilters } from "./Toolbar";

/** The choice of items and columns as the export route reads it: a view, or columns, filters, sort and search. */
export interface HtmlSelection { view_id?: string; columns?: string[]; filters?: Filter[]; sort?: ViewConfig["sort"] | null; q?: string | null; tz?: string }

/** The summary row of each group ("" when the table has no groups): an entry for each column of the table. */
export function groupSummaries(board: Board, table: ExportTable, rows: Row[]): Record<string, (SummaryData | null)[]> {
  const byId = new Map(board.fields.map((f) => [f.id, f]));
  const lookup = (id: string): Field | undefined => byId.get(id);
  const chosen = board.summary?.fields ?? {};
  const grouped = table.columns.some((c) => c.id === GROUP_COLUMN);
  const cells = (list: Row[]) => table.columns.map((c) => {
    const f = byId.get(c.id);
    return f ? summaryData(shownOp(f, list, chosen[f.id]), f, list, lookup) : null;
  });
  if (!grouped) return { "": cells(rows) };
  return Object.fromEntries(table.groups.map((g) => [g.id, cells(rows.filter((r) => r.group_id === g.id))]));
}

export async function downloadBoardHtml(board: Board, selection: HtmlSelection): Promise<void> {
  // The items of the summary rows: the ones that the export route picks for the same selection.
  const view = selection.view_id ? board.views.find((v) => v.id === selection.view_id) : undefined;
  const query = view
    ? { filters: activeFilters(view.config.filters), sort: view.config.sort ?? [] }
    : { filters: selection.filters ?? [], sort: selection.sort ?? [], ...(selection.q ? { q: selection.q } : {}) };
  const summed = !board.summary?.hidden;
  const [table, page] = await Promise.all([
    api.post<ExportTable>(`/boards/${board.id}/export`, { ...selection, format: "table" }),
    summed ? api.post<RowsPage>(`/boards/${board.id}/rows/query`, { ...query, tz: selection.tz }) : null,
  ]);
  const today = new Date().toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" });
  // A column that fits its content on the board has no fixed width here either.
  const fields = board.fields.map((f) => ({ id: f.id, config: f.config, width: f.fit_width ? null : f.width ?? fieldUI(f.type).defaultWidth }));
  // The two answers are of the same moment unless an item changed between them: then the file has no summary rows.
  const summaries = page && page.rows.length === table.rows.length ? groupSummaries(board, table, page.rows) : undefined;
  const html = boardHtml({ table, fields, vars: currentVars(), mode: currentMode(), exported: `exported ${today}`, summaries });
  saveFile(new Blob([html], { type: "text/html" }), `${table.title}.html`);
}
