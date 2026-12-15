/** Opening the export dialog (CSV, Excel, PDF or HTML) from any board menu (the board page, the sidebar, the Pages widget).
 *  Light: actions.ts and AppShell import it; the dialog (board/ExportDialog.tsx) loads when first opened, mounted by
 *  AppShell. */
import { useSyncExternalStore } from "react";
import type { ViewConfig } from "../lib/types";

export type DialogFormat = "csv" | "xlsx" | "pdf" | "html";

export interface ExportRequest {
  format: DialogFormat;
  boardId: string;
  name: string;
  /** The view whose columns and items are "visible": the open view on the board's page, else the board's default view. */
  viewId?: string;
  /** The board page's own config of that view (a change that a viewer made but did not save), and its search text. */
  config?: ViewConfig;
  search?: string;
}

let current: ExportRequest | null = null;
const listeners = new Set<() => void>();
const set = (v: ExportRequest | null) => { current = v; listeners.forEach((l) => l()); };

export const openBoardExport = (r: ExportRequest) => set(r);
export const closeBoardExport = () => set(null);
export const useExportRequest = () => useSyncExternalStore((l) => { listeners.add(l); return () => listeners.delete(l); }, () => current);
