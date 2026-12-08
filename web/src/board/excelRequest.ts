/** Opening the Export Excel dialog from any board menu (the board page, the sidebar, the Pages widget). Light:
 *  actions.ts and AppShell import it; the dialog (board/ExcelDialog.tsx) loads when first opened, mounted by AppShell. */
import { useSyncExternalStore } from "react";
import type { ViewConfig } from "../lib/types";

export interface ExcelRequest {
  boardId: string;
  name: string;
  /** The view whose columns and items are "visible": the open view on the board's page, else the board's default view. */
  viewId?: string;
  /** The board page's own config of that view (a change that a viewer made but did not save), and its search text. */
  config?: ViewConfig;
  search?: string;
}

let current: ExcelRequest | null = null;
const listeners = new Set<() => void>();
const set = (v: ExcelRequest | null) => { current = v; listeners.forEach((l) => l()); };

export const openExcelExport = (r: ExcelRequest) => set(r);
export const closeExcelExport = () => set(null);
export const useExcelRequest = () => useSyncExternalStore((l) => { listeners.add(l); return () => listeners.delete(l); }, () => current);
