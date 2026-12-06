/** What a board export holds (the Export page, and PDFs: pdf/PdfMaker.tsx): a view's items and shown columns, chosen
 *  columns and filters, or (neither) every item and column. The server applies it (`POST /boards/{id}/export`, backend
 *  routes/transfer.py). */
import { activeFilters } from "../board/Toolbar";
import type { Filter } from "../lib/types";
import { timeZone } from "../lib/util";

export const GROUP_COLUMN = "$group";

export interface BoardSelection { view_id?: string; columns?: string[]; filters?: Filter[] }

/** The request body's selection (half-built filters left out, as the row query does). */
export const selectionBody = (s: BoardSelection) => ({
  ...(s.view_id ? { view_id: s.view_id } : s.columns ? { columns: s.columns, filters: activeFilters(s.filters) } : {}),
  tz: timeZone(),
});
