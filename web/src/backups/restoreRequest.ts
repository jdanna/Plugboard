/** Opening the "Restore a board" dialog from a board's menu or from a backups page. Light: actions.ts and AppShell import
 *  it; the dialog (backups/RestoreBoardDialog.tsx) loads when first opened, mounted by AppShell. */
import { useSyncExternalStore } from "react";

export interface RestoreRequest {
  workspaceId: string;
  boardId: string;
  name: string;
  /** The snapshot picked on a backups page. From a board's menu there is none: the dialog asks. */
  snapshotId?: string;
}

let current: RestoreRequest | null = null;
const listeners = new Set<() => void>();
const set = (v: RestoreRequest | null) => { current = v; listeners.forEach((l) => l()); };

export const openRestoreBoard = (request: RestoreRequest) => set(request);
export const closeRestoreBoard = () => set(null);
export const useRestoreRequest = () => useSyncExternalStore((l) => { listeners.add(l); return () => listeners.delete(l); }, () => current);
