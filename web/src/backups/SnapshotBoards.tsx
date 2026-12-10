/** A card for a backups page: pick a backup, see the boards in it, and restore one (the dialog of
 *  RestoreBoardDialog.tsx, opened through restoreRequest.ts). With `workspaceId` it is that workspace's card (the
 *  workspace settings); without it, the person picks one of their workspaces. */
import { useState } from "react";
import { Field, Pill, Select, Spinner } from "../components/ui/primitives";
import { errorMessage } from "../lib/api";
import { useMe } from "../lib/hooks";
import { formatBytes, formatDate } from "../lib/util";
import { SettingsCard } from "../settings/Section";
import { FileRetentionWarning } from "./FileRetentionWarning";
import { openRestoreBoard } from "./restoreRequest";
import { firstSnapshot, snapshotKind, useSnapshotBoards, useSnapshots } from "./snapshots";

const STATE: Record<string, string> = { trashed: "In the trash now", gone: "Deleted since" };

export function SnapshotBoardsCard({ title = "Restore a board", description, workspaceId: only }: { title?: string; description: string; workspaceId?: string }) {
  const me = useMe();
  const workspaces = only ? [] : me.data?.workspaces ?? [];
  const [ws, setWs] = useState<string | null>(null);
  const workspaceId = only ?? ws ?? workspaces[0]?.id ?? null;
  const list = useSnapshots(workspaceId);
  const [picked, setPicked] = useState<string | null>(null);
  const snapshots = list.data?.snapshots ?? [];
  const snapshotId = snapshots.some((s) => s.id === picked) ? picked : firstSnapshot(snapshots)?.id ?? null;
  const snapshot = snapshots.find((s) => s.id === snapshotId);
  const content = useSnapshotBoards(workspaceId, snapshotId);
  return (
    <SettingsCard title={title} description={description}>
      {list.error && <div className="error-text">{errorMessage(list.error)}</div>}
      {list.isLoading ? <Spinner /> : !snapshots.length ? (
        <p className="muted">There is no backup yet. The first one is made within a day.</p>
      ) : (
        <div className="stack">
          <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
            {workspaces.length > 1 && (
              <Field label="Workspace">
                <Select value={workspaceId} onChange={setWs} ariaLabel="Workspace" options={workspaces.map((w) => ({ value: w.id, label: w.name }))} />
              </Field>
            )}
            <Field label="Backup">
              <Select value={snapshotId} onChange={setPicked} ariaLabel="Backup"
                options={snapshots.map((s) => ({ value: s.id, label: `${formatDate(s.time, true)} · ${snapshotKind(s)}` }))} />
            </Field>
          </div>
          {snapshot && <div className="hint">{snapshots.length.toLocaleString()} {snapshots.length === 1 ? "backup" : "backups"} · this one is {formatBytes(snapshot.size)}</div>}
          {content.isLoading ? <Spinner /> : content.error ? <div className="error-text">{errorMessage(content.error)}</div>
            : !content.data?.boards.length ? <p className="muted">This backup holds no board of this workspace.</p>
            : content.data.boards.map((b) => (
              <div key={b.id} className="list-row">
                <div className="grow">
                  <div className="strong">{b.name} {b.state !== "live" && <Pill color="orange">{STATE[b.state]}</Pill>}</div>
                  <div className="hint">{b.items.toLocaleString()} {b.items === 1 ? "item" : "items"}
                    {b.subitems ? ` · ${b.subitems.toLocaleString()} ${b.subitems === 1 ? "subitem" : "subitems"}` : ""}
                    {b.current_name && b.current_name !== b.name ? ` · named “${b.current_name}” now` : ""}</div>
                </div>
                <div className="list-row-end">
                  <button className="btn sm" onClick={() => openRestoreBoard({ workspaceId: workspaceId!, boardId: b.id, name: b.name, snapshotId: snapshotId! })}>Restore…</button>
                </div>
              </div>
            ))}
          <FileRetentionWarning days={list.data?.file_retention_days} filesIncluded={content.data?.include_files} />
        </div>
      )}
    </SettingsCard>
  );
}
