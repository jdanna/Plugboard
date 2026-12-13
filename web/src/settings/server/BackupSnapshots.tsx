import { ChevronDownIcon, ReloadIcon } from "@radix-ui/react-icons";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { openRestoreBoard } from "../../backups/restoreRequest";
import { useSnapshotBoards } from "../../backups/snapshots";
import { Field, Pill, Segmented, Select, Spinner, SwitchRow } from "../../components/ui/primitives";
import { api, errorMessage } from "../../lib/api";
import { useApiAction } from "../../lib/hooks";
import type { BackupDestination, BackupOverview, BackupSnapshot, BackupWorkspace } from "../../lib/types";
import { formatBytes, formatDate } from "../../lib/util";
import { SettingsCard } from "../Section";
import { BACKUPS_KEY, PasswordDialog, snapshotsKey, TAGS } from "./backupShared";
import { useInstanceWorkspaces } from "./shared";

/** A new list of snapshots, with what each snapshot holds kept from the list before: the list comes without it, and an
 *  open snapshot would else read it from the destination again. */
export function keepManifests(next: BackupSnapshot[], old: BackupSnapshot[] | undefined): BackupSnapshot[] {
  if (!old?.length) return next;
  const known = new Map(old.filter((s) => s.manifest).map((s) => [s.id, s.manifest]));
  return next.map((s) => (s.manifest || !known.has(s.id) ? s : { ...s, manifest: known.get(s.id)! }));
}

const TAG_COLORS: Record<string, string> = { nightly: "blue", manual: "violet", restore: "orange" };

/** Browse a destination's snapshots, newest first; open one to see its workspaces and restore a board of one. */
export function SnapshotsCard({ overview }: { overview: BackupOverview }) {
  const qc = useQueryClient();
  const run = useApiAction();
  const dests = overview.destinations;
  const [chosen, setChosen] = useState<string | undefined>();
  const dest = dests.find((x) => x.id === chosen) ?? dests.find((x) => x.snapshots) ?? dests[0];
  // Each read lists the destination (an S3 bucket, an SFTP folder): never on a tab focus. Refresh reads it again.
  const snapshots = useQuery({
    queryKey: snapshotsKey(dest?.id ?? ""), enabled: !!dest, staleTime: Infinity, refetchOnWindowFocus: false,
    queryFn: async () => keepManifests(await api.get<BackupSnapshot[]>(`/instance/backups/destinations/${dest!.id}/snapshots`),
      qc.getQueryData<BackupSnapshot[]>(snapshotsKey(dest!.id))),
  });
  const [refreshing, setRefreshing] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  if (!dest) return null;
  const refresh = async () => {
    setRefreshing(true);
    const list = await run(() => api.post<BackupSnapshot[]>(`/instance/backups/destinations/${dest.id}/snapshots/refresh`),
      { failed: `Couldn't read ${dest.name}` });
    if (list) qc.setQueryData<BackupSnapshot[]>(snapshotsKey(dest.id), (old) => keepManifests(list, old));
    // Only the overview (the counts): BACKUPS_KEY is also the start of every snapshot list's key, which would read the
    // destination a second time.
    qc.invalidateQueries({ queryKey: BACKUPS_KEY, exact: true });
    setRefreshing(false);
  };
  return (
    <SettingsCard title="Snapshots"
      description="Every snapshot holds the whole server. Open one to restore a board or a workspace from it (in place, or as a copy), or to restore the whole server."
      actions={<>
        {dests.length > 1 && (
          <Select value={dest.id} onChange={(v) => { setChosen(v); setOpen(null); }} className="select-wide" ariaLabel="Destination"
            options={dests.map((x) => ({ value: x.id, label: x.name }))} />
        )}
        <button className="btn sm" disabled={refreshing} onClick={refresh} title="Read the list again from the destination">
          {refreshing ? <Spinner /> : <ReloadIcon />} Refresh
        </button>
      </>}>
      {snapshots.isLoading && <Spinner />}
      {snapshots.error && <div className="error-text">{errorMessage(snapshots.error)}</div>}
      {snapshots.data && !snapshots.data.length && <p className="hint">No snapshots in {dest.name} yet.</p>}
      {snapshots.data?.map((s) => (
        <SnapshotRow key={s.id} dest={dest} snap={s} open={open === s.id} onToggle={() => setOpen(open === s.id ? null : s.id)} />
      ))}
    </SettingsCard>
  );
}

function SnapshotRow({ dest, snap, open, onToggle }: { dest: BackupDestination; snap: BackupSnapshot; open: boolean; onToggle: () => void }) {
  const workspaces = (snap.manifest?.workspaces ?? null) as BackupWorkspace[] | null;
  const tags = snap.tags;
  return (
    <div className="backup-snap">
      <button className="list-row ws-row" onClick={onToggle} aria-expanded={open}>
        <div className="grow text-left">
          <div className="strong">{formatDate(snap.time, true)}</div>
          <div className="hint">
            {snap.short_id}
            {workspaces ? ` · ${workspaces.length} ${workspaces.length === 1 ? "workspace" : "workspaces"}` : ""}
            {snap.size ? ` · ${formatBytes(snap.size)}` : ""}
          </div>
        </div>
        <div className="list-row-end">
          {tags.map((t) => <Pill key={t} color={TAG_COLORS[t] ?? "slate"}>{TAGS[t] ?? t}</Pill>)}
          <ChevronDownIcon className="ws-caret" data-open={open} />
        </div>
      </button>
      {open && <SnapshotBody dest={dest} snap={snap} />}
    </div>
  );
}

function SnapshotBody({ dest, snap }: { dest: BackupDestination; snap: BackupSnapshot }) {
  const qc = useQueryClient();
  // The list comes without what each snapshot holds: read it when one is opened.
  const manifest = useQuery({
    queryKey: [...snapshotsKey(dest.id), snap.id, "manifest"], enabled: !snap.manifest, gcTime: 0, staleTime: Infinity, refetchOnWindowFocus: false,
    queryFn: async () => {
      const read = await api.post<BackupSnapshot>(`/instance/backups/destinations/${dest.id}/snapshots/${snap.id}/manifest`);
      qc.setQueryData<BackupSnapshot[]>(snapshotsKey(dest.id), (list) => list?.map((s) => (s.id === read.id ? read : s)));
      return read;
    },
  });
  const [open, setOpen] = useState<string | null>(null);
  const [server, setServer] = useState(false);
  const [restoring, setRestoring] = useState<BackupWorkspace | null>(null);
  // A workspace of the snapshot that the server no longer has: its boards can't be restored one by one (the board
  // restore needs the workspace), only the whole workspace.
  const live = useInstanceWorkspaces();
  const onServer = (id: string) => !live.data || live.data.some((w) => w.id === id);
  const m = snap.manifest ?? manifest.data?.manifest;
  const workspaces = (m?.workspaces ?? []) as BackupWorkspace[];
  return (
    <div className="backup-snap-body">
      {!m && (manifest.error ? <div className="error-text">{errorMessage(manifest.error)}</div> : <Spinner />)}
      {m && !m.include_files && <p className="hint">Files weren't included in this snapshot: a restore leaves the files that are here as they are.</p>}
      {!dest.enabled && <p className="hint">Turn {dest.name} on to restore a single board from it.</p>}
      {workspaces.map((w) => (
        <div key={w.id}>
          <div className="list-row">
            <div className="grow">
              <div className="strong">{w.name}</div>
              <div className="hint">
                {plural(w.boards, "board")} · {plural(w.items, "item")} · {plural(w.members, "member")}
                {w.files ? ` · ${plural(w.files, "file")} (${formatBytes(w.file_bytes)})` : ""}
              </div>
              {!onServer(w.id) && <div className="hint">Not on this server any more: restore the workspace to bring it back.</div>}
            </div>
            <div className="list-row-end">
              {dest.enabled && onServer(w.id) && <button className="btn sm" aria-expanded={open === w.id} onClick={() => setOpen(open === w.id ? null : w.id)}>Boards</button>}
              {!!m?.database && <button className="btn sm" onClick={() => setRestoring(w)}>Restore the workspace…</button>}
            </div>
          </div>
          {open === w.id && <WorkspaceBoards workspaceId={w.id} snapshotId={snap.id} />}
        </div>
      ))}
      {m && (
        <div className="row settings-subsection">
          <span className="hint">Created {formatDate(String(m.created_at ?? snap.time), true)}</span>
          <span className="spacer" />
          {!!m.database && <button className="btn sm ghost danger" onClick={() => setServer(true)}>Restore the whole server…</button>}
        </div>
      )}
      {server && <RestoreServer dest={dest} snap={snap} onClose={() => setServer(false)} />}
      {restoring && <RestoreWorkspace dest={dest} snap={snap} workspace={restoring} onClose={() => setRestoring(null)} />}
    </div>
  );
}

function RestoreWorkspace({ dest, snap, workspace, onClose }: { dest: BackupDestination; snap: BackupSnapshot; workspace: BackupWorkspace; onClose: () => void }) {
  const live = useInstanceWorkspaces();
  const exists = live.data ? live.data.some((w) => w.id === workspace.id) : true;
  const [mode, setMode] = useState<"replace" | "copy">("copy");
  const [name, setName] = useState("");
  const [backupFirst, setBackupFirst] = useState(dest.enabled);
  const when = formatDate(snap.time, true);
  return (
    <PasswordDialog wide title={`Restore “${workspace.name}”`} confirm={mode === "copy" ? "Restore as a copy" : exists ? "Replace the workspace" : "Bring it back"}
      danger={mode === "replace" && exists} ok="Restore started: it shows under History" onClose={onClose}
      onSubmit={(password) => api.post("/instance/backups/restore/workspace", {
        password, destination_id: dest.id, snapshot_id: snap.id, workspace_id: workspace.id, mode,
        name: mode === "copy" ? name.trim() || null : null, backup_first: mode === "replace" && exists && backupFirst,
      })}>
      <Segmented label="How" value={mode} onChange={setMode}
        options={[{ value: "copy", label: "As a copy" }, { value: "replace", label: exists ? "In place" : "Bring it back" }]} />
      {mode === "copy" ? (
        <>
          <p className="muted">A new workspace with everything “{workspace.name}” had on {when}, beside {exists ? "the current one, which stays as it is" : "the others"}.
            You are made its admin. Its automations and outgoing webhooks start off. Public links, forms' inbound hooks, API keys, invites
            and connections to other services are not copied.</p>
          <Field label="Name" hint="Optional.">
            <input className="input" value={name} placeholder={`${workspace.name} (restored ${formatDate(snap.time)})`} onChange={(e) => setName(e.target.value)} />
          </Field>
        </>
      ) : exists ? (
        <>
          <p className="muted">Everything in “{workspace.name}” goes back to how it was on {when}: its pages, items, comments, file records, members and
            settings. Whatever was done in it since is lost. Other workspaces are not touched.</p>
          <SwitchRow checked={backupFirst} onChange={setBackupFirst} label="Back up first" hint="A snapshot of the server as it is now: the way back from this restore." />
        </>
      ) : (
        <p className="muted">“{workspace.name}” is not on this server any more. It comes back as it was on {when}, with the same addresses.</p>
      )}
    </PasswordDialog>
  );
}

function RestoreServer({ dest, snap, onClose }: { dest: BackupDestination; snap: BackupSnapshot; onClose: () => void }) {
  const [backupFirst, setBackupFirst] = useState(dest.enabled);
  const [typed, setTyped] = useState("");
  return (
    <PasswordDialog wide title="Restore the whole server?" confirm="Restore everything" danger ready={typed.trim().toUpperCase() === "RESTORE"}
      onClose={onClose} ok="Restore started: it shows under History. You are asked to sign in again when it is done."
      description={<>Every workspace, account and server setting goes back to {formatDate(snap.time, true)}. Whatever happened since is lost.
        Everyone is signed out at the end. The backup destinations, their history and this page's settings stay as they are now.
        The database changes in one step: a restore that fails changes nothing.</>}
      onSubmit={(password) => api.post("/instance/backups/restore/server", { password, destination_id: dest.id, snapshot_id: snap.id, backup_first: backupFirst })}>
      <SwitchRow checked={backupFirst} onChange={setBackupFirst} label="Back up first"
        hint="A snapshot of the server as it is now, in every destination that is on: the way back from this restore. If it fails, nothing is restored." />
      <Field label="Type RESTORE to confirm">
        <input className="input" value={typed} autoComplete="off" onChange={(e) => setTyped(e.target.value)} />
      </Field>
    </PasswordDialog>
  );
}

/** The boards of one workspace in a snapshot, each with "Restore…" (the dialog of backups/RestoreBoardDialog.tsx). */
function WorkspaceBoards({ workspaceId, snapshotId }: { workspaceId: string; snapshotId: string }) {
  const content = useSnapshotBoards(workspaceId, snapshotId);
  if (content.isLoading) return <Spinner />;
  if (content.error) return <div className="error-text">{errorMessage(content.error)}</div>;
  if (!content.data?.boards.length) return <p className="hint">This snapshot holds no board of this workspace.</p>;
  return (
    <div style={{ paddingLeft: 16 }}>
      {content.data.boards.map((b) => (
        <div key={b.id} className="list-row">
          <div className="grow">
            <div>{b.name}</div>
            <div className="hint">{plural(b.items, "item")}{b.subitems ? ` · ${plural(b.subitems, "subitem")}` : ""}
              {b.state === "trashed" ? " · in the trash now" : b.state === "gone" ? " · deleted since" : ""}</div>
          </div>
          <button className="btn sm" onClick={() => openRestoreBoard({ workspaceId, boardId: b.id, name: b.name, snapshotId })}>Restore…</button>
        </div>
      ))}
    </div>
  );
}

const plural = (n: number, word: string) => `${n.toLocaleString()} ${n === 1 ? word : `${word}s`}`;
