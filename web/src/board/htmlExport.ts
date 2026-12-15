/** Downloads a board as one HTML file (boardHtml.ts) in the reader's color scheme. The server gives the texts
 *  (`POST /boards/{id}/export`, format `table`), with the same choice of items and columns as CSV and Excel. */
import { api, saveFile } from "../lib/api";
import type { ExportTable } from "../lib/types";
import { currentMode, currentVars } from "../theme/engine";
import { boardHtml, type HtmlColumn } from "./boardHtml";

/** `selection`: the request body's choice of items and columns (a view, or columns, filters, sort and search). */
export async function downloadBoardHtml(boardId: string, selection: Record<string, unknown>, fields: HtmlColumn[]): Promise<void> {
  const table = await api.post<ExportTable>(`/boards/${boardId}/export`, { ...selection, format: "table" });
  const today = new Date().toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" });
  const html = boardHtml({ table, fields, vars: currentVars(), mode: currentMode(), exported: `exported ${today}` });
  saveFile(new Blob([html], { type: "text/html" }), `${table.title}.html`);
}
