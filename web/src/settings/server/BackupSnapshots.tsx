import { ChevronDownIcon, ReloadIcon } from "@radix-ui/react-icons";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Field, Pill, Segmented, Select, Spinner, SwitchRow } from "../../components/ui/primitives";
import { api, errorMessage } from "../../lib/api";
import { useApiAction } from "../../lib/hooks";
import { setRestoreToken } from "../../lib/maintenance";
import type { BackupDestination, BackupOverview, BackupRestoreStarted, BackupSnapshot, BackupWorkspace } from "../../lib/types";
import { formatBytes, formatDate } from "../../lib/util";
import { SettingsCard } from "../Section";
import { BACKUPS_KEY, PasswordDialog, snapshotsKey, TAGS } from "./backupShared";
import { useInstanceWorkspaces } from "./shared";

const TAG_COLORS: Record<string, string> = { nightly: "blue", manual: "violet", restore: "orange" };

/** Browse a destination's snapshots, newest first; open one to see its workspaces and restore one of them, or the server. */
export function SnapshotsCard({ overview }: { overview: BackupOverview }) {
  const qc = useQueryClient();
  const run = useApiAction();
  const dests = overview.destinations;
  const [chosen, setChosen] = useState<string | undefined>();
  const dest = dests.find((x) => x.id === chosen) ?? dests.find((x) => x.snapshots) ?? dests[0];
  const snapshots = useQuery({
    queryKey: snapshotsKey(dest?.id ?? ""), enabled: !!dest,
    queryFn: () => api.get<BackupSnapshot[]>(`/instance/backups/destinations/${dest!.id}/snapshots`),
  });
  const [refreshing, setRefreshing] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  if (!dest) return null;
  const refresh = async () => {
    setRefreshing(true);
    const list = await run(() => api.post<BackupSnapshot[]>(`/instance/backups/destinations/${dest.id}/snapshots/refresh`),
      { failed: `Couldn't read ${dest.name}`, invalidate: [BACKUPS_KEY] });
    if (list) qc.setQueryData(snapshotsKey(dest.id), list);
    setRefreshing(false);
  };
  return (
    <SettingsCard title="Snapshots"
      description="Every snapshot holds the whole server. Open one to restore a workspace from it, as it was then or as a copy beside the current one, or to restore everything."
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
  // Snapshots this server didn't make (another server's, or from before a restore) come without their manifest: read it.
  const manifest = useQuery({
    queryKey: [...snapshotsKey(dest.id), snap.id, "manifest"], enabled: !snap.manifest, gcTime: 0,
    queryFn: async () => {
      const read = await api.post<BackupSnapshot>(`/instance/backups/destinations/${dest.id}/snapshots/${snap.id}/manifest`);
      qc.setQueryData<BackupSnapshot[]>(snapshotsKey(dest.id), (list) => list?.map((s) => (s.id === read.id ? read : s)));
      return read;
    },
  });
  const [restoring, setRestoring] = useState<BackupWorkspace | "server" | null>(null);
  const m = snap.manifest ?? manifest.data?.manifest;
  const workspaces = (m?.workspaces ?? []) as BackupWorkspace[];
  return (
    <div className="backup-snap-body">
      {!m && (manifest.error ? <div className="error-text">{errorMessage(manifest.error)}</div> : <Spinner />)}
      {m && !m.include_files && <p className="hint">Files weren't included in this snapshot: restores leave the files that are here as they are.</p>}
      {workspaces.map((w) => (
        <div key={w.id} className="list-row">
          <div className="grow">
            <div className="strong">{w.name}</div>
            <div className="hint">
              {plural(w.boards, "board")} · {plural(w.items, "item")} · {plural(w.members, "member")}
              {w.files ? ` · ${plural(w.files, "file")} (${formatBytes(w.file_bytes)})` : ""}
            </div>
          </div>
          <button className="btn sm" onClick={() => setRestoring(w)}>Restore…</button>
        </div>
      ))}
      {m && (
        <div className="row settings-subsection">
          <span className="hint">Created {formatDate(String(m.created_at ?? snap.time), true)}{m.database_bytes ? ` · database ${formatBytes(Number(m.database_bytes))}` : ""}</span>
          <span className="spacer" />
          <button className="btn sm ghost danger" onClick={() => setRestoring("server")}>Restore the whole server…</button>
        </div>
      )}
      {restoring === "server" && <RestoreServer dest={dest} snap={snap} onClose={() => setRestoring(null)} />}
      {restoring && restoring !== "server" && <RestoreWorkspace dest={dest} snap={snap} workspace={restoring} onClose={() => setRestoring(null)} />}
    </div>
  );
}

const plural = (n: number, word: string) => `${n.toLocaleString()} ${n === 1 ? word : `${word}s`}`;

function RestoreWorkspace({ dest, snap, workspace, onClose }: { dest: BackupDestination; snap: BackupSnapshot; workspace: BackupWorkspace; onClose: () => void }) {
  const live = useInstanceWorkspaces();
  const exists = live.data ? live.data.some((w) => w.id === workspace.id) : true;
  const [mode, setMode] = useState<"replace" | "copy">("copy");
  const [name, setName] = useState("");
  const [backupFirst, setBackupFirst] = useState(true);
  const when = formatDate(snap.time, true);
  return (
    <PasswordDialog wide title={`Restore “${workspace.name}”`} confirm={mode === "copy" ? "Restore as a copy" : exists ? "Replace the workspace" : "Bring it back"}
      danger={mode === "replace" && exists} ok="Restore started: it shows under History"
      onClose={onClose}
      onSubmit={(password) => api.post("/instance/backups/restore/workspace", {
        password, destination_id: dest.id, snapshot_id: snap.id, workspace_id: workspace.id, mode,
        name: mode === "copy" ? name.trim() || null : null, backup_first: mode === "replace" && exists && backupFirst,
      })}>
      <Segmented label="How" value={mode} onChange={setMode}
        options={[{ value: "copy", label: "As a copy" }, { value: "replace", label: exists ? "In place" : "Bring it back" }]} />
      {mode === "copy" ? (
        <>
          <p className="muted">A new workspace with everything “{workspace.name}” had on {when}, beside {exists ? "the current one, which stays as it is" : "the others"}.
            You're made its admin. Its automations and outgoing webhooks start off, public links and inbound hooks get new addresses,
            and integrations need signing in again.</p>
          <Field label="Name" hint="Optional.">
            <input className="input" value={name} placeholder={`${workspace.name} (restored ${formatDate(snap.time)})`} onChange={(e) => setName(e.target.value)} />
          </Field>
        </>
      ) : exists ? (
        <>
          <p className="muted">Everything in “{workspace.name}” goes back to how it was on {when}: its pages, items, comments, files, members and
            settings. Whatever was done in it since is lost. Other workspaces aren't touched.</p>
          <SwitchRow checked={backupFirst} onChange={setBackupFirst} label="Back up first" hint="A snapshot of the server as it is now, to come back to." />
        </>
      ) : (
        <p className="muted">“{workspace.name}” isn't on this server any more: it comes back as it was on {when}, with the same addresses.</p>
      )}
    </PasswordDialog>
  );
}

function RestoreServer({ dest, snap, onClose }: { dest: BackupDestination; snap: BackupSnapshot; onClose: () => void }) {
  const [backupFirst, setBackupFirst] = useState(true);
  const [typed, setTyped] = useState("");
  return (
    <PasswordDialog wide title="Restore the whole server?" confirm="Restore everything" danger ready={typed.trim().toUpperCase() === "RESTORE"}
      onClose={onClose}
      description={<>Every workspace, account and server setting goes back to {formatDate(snap.time, true)}, and whatever happened since is lost.
        Plugboard is unavailable while it runs, and everyone is signed out at the end. Backup destinations, their history and this page's
        settings stay as they are now. The current database is kept for a week, so you can go back.</>}
      onSubmit={async (password) => {
        const r = await api.post<BackupRestoreStarted>("/instance/backups/restore/server",
          { password, destination_id: dest.id, snapshot_id: snap.id, backup_first: backupFirst });
        setRestoreToken(r.status_token);
      }}>
      <SwitchRow checked={backupFirst} onChange={setBackupFirst} label="Back up first" hint="A snapshot of the server as it is now, in every destination." />
      <Field label="Type RESTORE to confirm">
        <input className="input" value={typed} autoComplete="off" onChange={(e) => setTyped(e.target.value)} />
      </Field>
    </PasswordDialog>
  );
}
