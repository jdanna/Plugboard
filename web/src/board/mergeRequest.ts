/** Opening the Merge to board dialog from any board menu (the board page, the sidebar, the Pages widget). Light:
 *  actions.ts and AppShell import it; the dialog (board/MergeDialog.tsx) loads when first opened, mounted by AppShell. */
import { useSyncExternalStore } from "react";

export interface MergeRequest { boardId: string; name: string }

let current: MergeRequest | null = null;
const listeners = new Set<() => void>();
const set = (v: MergeRequest | null) => { current = v; listeners.forEach((l) => l()); };

export const openMergeToBoard = (boardId: string, name: string) => set({ boardId, name });
export const closeMergeToBoard = () => set(null);
export const useMergeRequest = () => useSyncExternalStore((l) => { listeners.add(l); return () => listeners.delete(l); }, () => current);