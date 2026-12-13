/** What the restore routes answer (app/src/api/routes/restores.ts), and the queries that read them. */
import { useQuery } from "@tanstack/react-query";
import { api } from "../lib/api";
import type { BackupRun } from "../lib/types";

export interface Snapshot {
  id: string;
  source: string;
  time: string;
  /** `nightly`, `manual`, or `restore` (the board as it was before an earlier restore). */
  tags: string[];
  size: number;
}

export interface SnapshotList {
  snapshots: Snapshot[];
  /** How long a file that no item uses is kept. Null: no limit. */
  file_retention_days: number | null;
}

export interface SnapshotBoard {
  id: string;
  name: string;
  items: number;
  subitems: number;
  /** What the board is now: there, in the trash, or deleted for good. */
  state: "live" | "trashed" | "gone";
  current_name: string | null;
}

export interface SnapshotContent {
  time: string;
  include_files: boolean;
  boards: SnapshotBoard[];
}

export interface RestoreResult {
  board_id: string;
  name: string;
  copy: boolean;
  counts: { items: number; subitems: number; columns: number; comments: number; links: number };
  items_trashed: number;
  /** In place: items of the backup that were moved to another board since. They stay there. (Older servers: absent.) */
  items_elsewhere?: number;
  links_dropped: number;
  columns_dropped: number;
  files_missing: number;
}

export const snapshotsKey = (workspaceId: string) => ["snapshots", workspaceId] as const;
export const restoresKey = (workspaceId: string) => ["restores", workspaceId] as const;

export function useSnapshots(workspaceId: string | null | undefined) {
  return useQuery({ queryKey: snapshotsKey(workspaceId ?? ""), queryFn: () => api.get<SnapshotList>(`/workspaces/${workspaceId}/snapshots`), enabled: !!workspaceId });
}

export function useSnapshotBoards(workspaceId: string | null | undefined, snapshotId: string | null | undefined) {
  return useQuery({
    queryKey: ["snapshot-boards", workspaceId, snapshotId],
    queryFn: () => api.get<SnapshotContent>(`/workspaces/${workspaceId}/snapshots/${snapshotId}/boards`),
    enabled: !!workspaceId && !!snapshotId,
    staleTime: 60_000,
  });
}

const active = (r: BackupRun) => r.status === "pending" || r.status === "running";

/** The board restores of a workspace, read every 2 seconds while one runs. */
export function useRestores(workspaceId: string | null | undefined, enabled = true) {
  return useQuery({
    queryKey: restoresKey(workspaceId ?? ""),
    queryFn: () => api.get<BackupRun[]>(`/workspaces/${workspaceId}/restores`),
    enabled: !!workspaceId && enabled,
    refetchInterval: (q) => (q.state.data?.some(active) ? 2000 : false),
  });
}

const TAG_LABEL: Record<string, string> = { nightly: "Nightly backup", manual: "Backup made by hand", restore: "Before a restore" };

/** The backup a page offers first: the newest that is a whole one. A "before a restore" copy holds one board only. */
export const firstSnapshot = (list: Snapshot[]): Snapshot | undefined => list.find((s) => !s.tags.includes("restore")) ?? list[0];

export const snapshotKind = (s: Snapshot) => TAG_LABEL[s.tags[0]] ?? "Backup";

/** What a finished restore did, in a sentence or two. */
export function restoreSummary(r: RestoreResult): string {
  const n = (count: number, word: string) => `${count.toLocaleString()} ${count === 1 ? word : `${word}s`}`;
  const parts = [`${n(r.counts.items, "item")}${r.counts.subitems ? ` and ${n(r.counts.subitems, "subitem")}` : ""} ${r.copy ? "copied" : "restored"}.`];
  if (r.items_trashed) parts.push(`${n(r.items_trashed, "item")} made since the backup ${r.items_trashed === 1 ? "is" : "are"} in the trash.`);
  if (r.items_elsewhere) parts.push(`${n(r.items_elsewhere, "item")} of the backup ${r.items_elsewhere === 1 ? "was" : "were"} moved to another board since, and ${r.items_elsewhere === 1 ? "stays" : "stay"} there.`);
  if (r.columns_dropped) parts.push(`${n(r.columns_dropped, "column")} left out: ${r.columns_dropped === 1 ? "its" : "their"} connected board no longer exists.`);
  if (r.links_dropped) parts.push(`${n(r.links_dropped, "link")} left out: the linked ${r.links_dropped === 1 ? "item no longer exists" : "items no longer exist"}.`);
  if (r.files_missing) parts.push(`${n(r.files_missing, "file")} could not be restored: ${r.files_missing === 1 ? "it was" : "they were"} deleted for good.`);
  return parts.join(" ");
}
