/** Server → Backups on a self-hosted server (src/edition.selfhost.tsx): storage the owner adds, the nightly snapshot,
 *  what is kept, the snapshots and a download of everything. The API is app/src/selfhost/routes/backups.ts. */
import { DotsHorizontalIcon, DownloadIcon, Pencil1Icon, PlusIcon, TrashIcon, UpdateIcon } from "@radix-ui/react-icons";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useConfirm } from "../../components/ui/confirm";
import { ActionMenu } from "../../components/ui/menu";
import { Field, Modal, Select, Spinner, Switch, SwitchRow } from "../../components/ui/primitives";
import { useToast } from "../../components/ui/toast";
import { FileRetentionWarning } from "../../backups/FileRetentionWarning";
import { api, errorMessage } from "../../lib/api";
import { useApiAction } from "../../lib/hooks";
import type { BackupDestination, BackupKind, BackupOverview, BackupRun, BackupSettings, BackupTest } from "../../lib/types";
import { formatBytes, formatDate, isEnter, timeAgo, timeUntil } from "../../lib/util";
import { SettingsCard, SettingsSection } from "../Section";
import { SnapshotsCard } from "./BackupSnapshots";
import { BACKUPS_KEY, failedBoardsNote, PasswordDialog, RUN_KINDS, snapshotsKey, TRIGGERS, useBackups } from "./backupShared";

const active = (r: BackupRun) => r.status === "pending" || r.status === "running";

export function BackupsSection() {
  const overview = useBackups();
  const run = useApiAction();
  const d = overview.data;
  const backingUp = d?.runs.some((r) => r.kind === "backup" && active(r));
  return (
    <SettingsSection title="Backups"
      description="A snapshot of the whole server, its data and files, written every night to storage you add, away from this server. Restore a board, a workspace or the whole server from any snapshot."
      actions={
        <button className="btn sm primary" disabled={!d?.destinations.some((x) => x.enabled) || backingUp}
          onClick={() => run(() => api.post("/instance/backups/run"), { failed: "Couldn't start a backup", ok: "Backup started", invalidate: [BACKUPS_KEY] })}>
          <UpdateIcon /> Back up now
        </button>
      }>
      {overview.error && <div className="error-text">{errorMessage(overview.error)}</div>}
      {!d ? !overview.error && <Spinner /> : (
        <>
          {!!d.warnings.length && <div className="backup-warnings" role="status">{d.warnings.map((w) => <div key={w}>{w}</div>)}</div>}
          <StatusCard overview={d} />
          <DestinationsCard overview={d} />
          <SnapshotsCard overview={d} />
          <ScheduleCard settings={d.settings} email={d.email} fileDays={(d as BackupOverview & { file_retention_days?: number | null }).file_retention_days} />
          <DownloadsCard runs={d.runs} />
          <HistoryCard runs={d.runs} />
        </>
      )}
    </SettingsSection>
  );
}

function StatusCard({ overview: d }: { overview: BackupOverview }) {
  const current = d.runs.find((r) => r.status === "running") ?? d.runs.find((r) => r.status === "pending");
  const snapshots = d.destinations.reduce((n, x) => n + x.snapshots, 0);
  return (
    <SettingsCard>
      <div className="backup-stats">
        <Stat label="Last good backup" value={d.last_success_at ? timeAgo(d.last_success_at) : "None yet"} title={formatDate(d.last_success_at, true)} />
        <Stat label="Next nightly backup" value={!d.settings.enabled ? "Off" : d.next_run_at ? formatDate(d.next_run_at, true) : "—"} />
        <Stat label="Destinations" value={d.destinations.length ? `${d.destinations.filter((x) => x.enabled).length} of ${d.destinations.length} on` : "None"} />
        <Stat label="Snapshots" value={snapshots.toLocaleString()} />
      </div>
      {current && (
        <div className="row settings-subsection">
          <span className={`status-dot ${current.status}`} />
          <span className="strong">{RUN_KINDS[current.kind] ?? current.kind}</span>
          <span className="muted truncate">{current.status === "pending" ? "waiting for the worker…" : current.progress ?? "starting…"}</span>
        </div>
      )}
    </SettingsCard>
  );
}

function Stat({ label, value, title }: { label: string; value: string; title?: string }) {
  return (
    <div className="backup-stat" title={title}>
      <span className="tag">{label}</span>
      <span className="strong">{value}</span>
    </div>
  );
}

// ── destinations ──

function DestinationsCard({ overview: d }: { overview: BackupOverview }) {
  const [editing, setEditing] = useState<BackupDestination | "new" | null>(null);
  return (
    <SettingsCard title="Destinations"
      description="Each night's snapshot goes to every destination that is on. Keep at least one away from this server. Give a destination a passphrase to encrypt its snapshots; without one they are stored as they are."
      actions={<button className="btn sm" onClick={() => setEditing("new")}><PlusIcon /> Add destination</button>}>
      {!d.destinations.length && <p className="hint">No destinations yet.</p>}
      {d.destinations.map((x) => <DestinationRow key={x.id} dest={x} kinds={d.kinds} onEdit={() => setEditing(x)} />)}
      {editing && <DestinationDialog dest={editing === "new" ? null : editing} kinds={d.kinds} onClose={() => setEditing(null)} />}
    </SettingsCard>
  );
}

function DestinationRow({ dest, kinds, onEdit }: { dest: BackupDestination; kinds: BackupKind[]; onEdit: () => void }) {
  const run = useApiAction();
  const toast = useToast();
  const confirm = useConfirm();
  const [testing, setTesting] = useState(false);
  const test = async () => {
    setTesting(true);
    const r = await run(() => api.post<BackupTest>(`/instance/backups/destinations/${dest.id}/test`),
      { failed: `Couldn't test ${dest.name}`, invalidate: [BACKUPS_KEY, snapshotsKey(dest.id)] });
    setTesting(false);
    if (r?.ok) toast.info(`${dest.name} works`, `${r.destination.snapshots} ${r.destination.snapshots === 1 ? "snapshot" : "snapshots"} there.`);
    else if (r) toast.error(`${dest.name} didn't work`, r.error ?? undefined);
  };
  const remove = async () => {
    if (!(await confirm({ title: `Remove ${dest.name}?`, danger: true, confirm: "Remove",
      description: "Plugboard stops using it. Its snapshots stay where they are: add the destination again to use them." }))) return;
    run(() => api.del(`/instance/backups/destinations/${dest.id}`), { failed: "Couldn't remove it", invalidate: [BACKUPS_KEY] });
  };
  const kind = kinds.find((k) => k.key === dest.kind);
  return (
    <div className="list-row">
      <div className="grow stack tight">
        <div className="row">
          <span className="strong">{dest.name}</span>
          <span className="hint">{kind?.label ?? dest.kind}{(dest as BackupDestination & { encrypted?: boolean }).encrypted ? " · encrypted" : " · not encrypted"}</span>
        </div>
        <div className="mono hint backup-repo">{dest.repository}</div>
        {dest.last_error ? <div className="error-text backup-repo">{dest.last_error}</div>
          : <div className="hint">{dest.last_ok_at ? `Last backup ${timeAgo(dest.last_ok_at)}` : dest.initialized ? "Ready" : "Not tested yet"}
            {" · "}{dest.snapshots} {dest.snapshots === 1 ? "snapshot" : "snapshots"}</div>}
      </div>
      <div className="list-row-end">
        <button className="btn sm" disabled={testing} onClick={test}>{testing && <Spinner />} Test</button>
        <Switch checked={dest.enabled} label={`Back up to ${dest.name}`}
          onChange={(on) => run(() => api.patch(`/instance/backups/destinations/${dest.id}`, { enabled: on }), { failed: "Couldn't save", invalidate: [BACKUPS_KEY] })} />
        <ActionMenu align="end" items={[
          { label: "Edit…", icon: <Pencil1Icon />, onSelect: onEdit },
          { kind: "separator" },
          { label: "Remove…", icon: <TrashIcon />, danger: true, onSelect: remove },
        ]}>
          <button className="btn ghost icon sm" aria-label={`${dest.name} options`}><DotsHorizontalIcon /></button>
        </ActionMenu>
      </div>
    </div>
  );
}

/** Save a destination: a PATCH of `target`, else a POST. A new destination is tested at once, so a wrong key or bucket
 *  shows now, not at night. The test has its own `try`: when it fails to run (a timeout), the destination exists all the
 *  same, and the caller must not post it again. */
export async function saveDestination(target: BackupDestination | null, body: object, kind: string): Promise<{
  saved: BackupDestination; added: boolean; test?: BackupTest; testError?: unknown;
}> {
  if (target) return { saved: await api.patch<BackupDestination>(`/instance/backups/destinations/${target.id}`, body), added: false };
  const saved = await api.post<BackupDestination>("/instance/backups/destinations", { ...body, kind });
  try {
    return { saved, added: true, test: await api.post<BackupTest>(`/instance/backups/destinations/${saved.id}/test`) };
  } catch (e) {
    return { saved, added: true, testError: e };
  }
}

function DestinationDialog({ dest, kinds, onClose }: { dest: BackupDestination | null; kinds: BackupKind[]; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [kindKey, setKindKey] = useState(dest?.kind ?? kinds[0]?.key ?? "s3");
  const [name, setName] = useState(dest?.name ?? "");
  const [config, setConfig] = useState<Record<string, string>>(
    Object.fromEntries(Object.entries(dest?.config ?? {}).map(([k, v]) => [k, v == null ? "" : String(v)])));
  const [secrets, setSecrets] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const kind = kinds.find((k) => k.key === kindKey);
  // A destination that this dialog made already: the next Save changes it, never adds a second one.
  const [created, setCreated] = useState<BackupDestination | null>(null);
  const save = async () => {
    setError(null);
    setBusy(true);
    try {
      const body = { name, config, secrets: Object.fromEntries(Object.entries(secrets).filter(([, v]) => v.trim())) };
      const r = await saveDestination(dest ?? created, body, kindKey);
      if (r.added) setCreated(r.saved);
      if (r.test?.ok) toast.info(`${r.saved.name} is ready`, "Plugboard can write there.");
      else if (r.test) toast.error(`${r.saved.name} was added, but didn't work`, r.test.error ?? undefined);
      else if (r.added) toast.error(`${r.saved.name} was added, but the test didn't finish`, r.testError);
      qc.invalidateQueries({ queryKey: BACKUPS_KEY });
      onClose();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open onOpenChange={(o) => !o && onClose()} title={dest ? `Edit ${dest.name}` : "Add a destination"} description={kind?.help}
      footer={<>
        {error && <span className="error-text" style={{ marginRight: "auto" }}>{error}</span>}
        <button className="btn ghost" onClick={onClose}>Cancel</button>
        <button className="btn primary" disabled={busy} onClick={save}>{busy && <Spinner />} {dest ? "Save" : "Add"}</button>
      </>}>
      <div className="stack">
        {!dest && (
          <Field label="Kind">
            <Select value={kindKey} onChange={(k) => { setKindKey(k); setConfig({}); setSecrets({}); }} options={kinds.map((k) => ({ value: k.key, label: k.label }))} />
          </Field>
        )}
        <Field label="Name"><input className="input" value={name} placeholder={kind?.label} onChange={(e) => setName(e.target.value)} /></Field>
        {kind?.fields.filter((f) => !(dest && f.key === "passphrase")).map((f) => f.secret ? (
          <Field key={f.key} label={f.label + (f.required ? "" : " (optional)")} hint={f.help || undefined}>
            {(f.type as string) === "textarea" ? (
              <textarea className="input mono" rows={4} autoComplete="off" spellCheck={false} value={secrets[f.key] ?? ""}
                placeholder={dest?.secrets_set.includes(f.key) ? "Saved: paste another to replace it" : "-----BEGIN OPENSSH PRIVATE KEY-----"}
                onChange={(e) => setSecrets({ ...secrets, [f.key]: e.target.value })} />
            ) : (
              <input className="input" type="password" autoComplete="new-password" value={secrets[f.key] ?? ""}
                placeholder={dest?.secrets_set.includes(f.key) ? "Saved: type to replace it" : f.placeholder}
                onChange={(e) => setSecrets({ ...secrets, [f.key]: e.target.value })} />
            )}
          </Field>
        ) : (
          <Field key={f.key} label={f.label + (f.required ? "" : " (optional)")} hint={f.help || undefined}>
            <input className="input" type={f.type} value={config[f.key] ?? ""} placeholder={f.placeholder}
              onChange={(e) => setConfig({ ...config, [f.key]: e.target.value })} />
          </Field>
        ))}
      </div>
    </Modal>
  );
}

// ── schedule ──

let zones: string[] | undefined;
const timeZones = () => (zones ??= (() => { try { return Intl.supportedValuesOf("timeZone"); } catch { return []; } })());

function ScheduleCard({ settings: s, email, fileDays }: { settings: BackupSettings; email: boolean; fileDays?: number | null }) {
  const qc = useQueryClient();
  const run = useApiAction();
  const save = (patch: Partial<BackupSettings>) => {
    qc.setQueryData<BackupOverview>(BACKUPS_KEY, (o) => o && { ...o, settings: { ...o.settings, ...patch } });
    return run(() => api.patch("/instance/backups/settings", patch), { failed: "Couldn't save", invalidate: [BACKUPS_KEY] });
  };
  return (
    <SettingsCard title="Schedule and keeping"
      description="After each snapshot, the snapshots past these counts are removed from the destination.">
      <div className="stack">
        <SwitchRow checked={s.enabled} onChange={(enabled) => save({ enabled })} label="Back up every night"
          hint={email ? "Superadmins are emailed when a backup fails."
            : "Set up email to hear when a backup fails."} />
        <SwitchRow checked={s.include_files} onChange={(include_files) => save({ include_files })} label="Include files"
          hint="Uploads, pictures and attachments. Each snapshot is whole: with files, it is as large as all your files." />
        {!s.include_files && <FileRetentionWarning days={fileDays} />}
      </div>
      <div className="backup-grid">
        <Field label="At">
          <TextSetting type="time" value={s.time} onSave={(time) => save({ time })} />
        </Field>
        <Field label="Timezone">
          <TextSetting value={s.timezone} list="backup-zones" onSave={(timezone) => save({ timezone })} />
          <datalist id="backup-zones">{timeZones().map((z) => <option key={z} value={z} />)}</datalist>
        </Field>
        <Field label="Daily snapshots kept"><NumberSetting value={s.keep_daily} onSave={(keep_daily) => save({ keep_daily })} /></Field>
        <Field label="Weekly snapshots kept"><NumberSetting value={s.keep_weekly} onSave={(keep_weekly) => save({ keep_weekly })} /></Field>
        <Field label="Monthly snapshots kept"><NumberSetting value={s.keep_monthly} onSave={(keep_monthly) => save({ keep_monthly })} /></Field>
        <Field label="Days to keep copies made before a restore">
          <NumberSetting value={s.pre_restore_days} onSave={(pre_restore_days) => save({ pre_restore_days })} />
        </Field>
        <Field label="Warn after hours without one">
          <NumberSetting value={s.alert_hours} onSave={(alert_hours) => save({ alert_hours })} />
        </Field>
      </div>
    </SettingsCard>
  );
}

/** Saves on blur or Enter when changed; the server's answer (or its refusal, after a refetch) replaces it. */
function TextSetting({ value, onSave, type = "text", list }: { value: string; onSave: (v: string) => void; type?: string; list?: string }) {
  const [text, setText] = useState(value);
  const [prev, setPrev] = useState(value);
  if (prev !== value) { setPrev(value); setText(value); }
  return (
    <input className="input" type={type} list={list} value={text} onChange={(e) => setText(e.target.value)}
      onBlur={() => { const t = text.trim(); if (t && t !== value) onSave(t); else setText(value); }}
      onKeyDown={(e) => isEnter(e) && e.currentTarget.blur()} />
  );
}

function NumberSetting({ value, onSave }: { value: number; onSave: (v: number) => void }) {
  const [text, setText] = useState(String(value));
  const [prev, setPrev] = useState(value);
  if (prev !== value) { setPrev(value); setText(String(value)); }
  return (
    <input className="input" inputMode="numeric" value={text} onChange={(e) => setText(e.target.value)}
      onBlur={() => { const n = Number(text.trim()); if (text.trim() && Number.isInteger(n) && n !== value) onSave(n); else setText(String(value)); }}
      onKeyDown={(e) => isEnter(e) && e.currentTarget.blur()} />
  );
}

// ── downloads ──

function DownloadsCard({ runs }: { runs: BackupRun[] }) {
  const run = useApiAction();
  const [asking, setAsking] = useState(false);
  const downloads = runs.filter((r) => r.kind === "download" && (active(r) || (r.status === "done" && r.result.key)));
  return (
    <SettingsCard title="Download everything"
      description="One file (a .tar archive) with every workspace, board, item, comment and notebook as JSON, and the original files. Downloads are deleted after a day."
      actions={<button className="btn sm" onClick={() => setAsking(true)}><DownloadIcon /> Prepare a download…</button>}>
      {downloads.map((r) => (
        <div key={r.id} className="list-row">
          <span className={`status-dot ${r.status}`} />
          <div className="grow">
            <div className="strong">{formatDate(r.created_at, true)}</div>
            <div className="hint">{active(r) ? (r.progress ?? "Waiting for the worker…")
              : `${formatBytes(Number(r.result.size ?? 0))}${r.params.include_files === false ? ", without files" : ""} · deleted ${timeUntil(String(r.result.expires_at))}`}</div>
            {!active(r) && failedBoardsNote(r) && <div className="error-text">{failedBoardsNote(r)}</div>}
          </div>
          {!active(r) && (
            <div className="list-row-end">
              <a className="btn sm primary" href={`/api/v1/instance/backups/downloads/${r.id}/file`} download><DownloadIcon /> Download</a>
              <button className="btn ghost icon sm" aria-label="Delete this download"
                onClick={() => run(() => api.del(`/instance/backups/runs/${r.id}`), { failed: "Couldn't delete it", invalidate: [BACKUPS_KEY] })}><TrashIcon /></button>
            </div>
          )}
        </div>
      ))}
      {asking && <DownloadDialog onClose={() => setAsking(false)} />}
    </SettingsCard>
  );
}

function DownloadDialog({ onClose }: { onClose: () => void }) {
  const [files, setFiles] = useState(true);
  return (
    <PasswordDialog title="Prepare a download" confirm="Prepare" onClose={onClose}
      description="The file is not encrypted: keep it somewhere safe."
      ok="Preparing the download: it shows here when it's ready"
      onSubmit={(password) => api.post("/instance/backups/downloads", { password, include_files: files })}>
      <SwitchRow checked={files} onChange={setFiles} label="Include files" hint="Uploads and pictures. Without them the download holds the data and the list of files." />
    </PasswordDialog>
  );
}

// ── history ──

function HistoryCard({ runs }: { runs: BackupRun[] }) {
  const run = useApiAction();
  const [all, setAll] = useState(false);
  const shown = all ? runs : runs.slice(0, 8);
  if (!runs.length) return null;
  return (
    <SettingsCard title="History">
      {shown.map((r) => (
        <div key={r.id} className="list-row">
          <span className={`status-dot ${r.status}`} title={r.status} />
          <div className="grow">
            <div className="row">
              <span className="strong">{RUN_KINDS[r.kind] ?? r.kind}</span>
              <span className="hint">{[TRIGGERS[r.trigger], r.destination_name, r.requested_label].filter(Boolean).join(" · ")}</span>
            </div>
            <RunOutcome run={r} />
          </div>
          <div className="list-row-end">
            <span className="hint" title={formatDate(r.created_at, true)}>{timeAgo(r.finished_at ?? r.started_at ?? r.created_at)}</span>
            {r.status === "pending" && (
              <button className="btn sm ghost" onClick={() => run(() => api.del(`/instance/backups/runs/${r.id}`), { failed: "Couldn't cancel it", invalidate: [BACKUPS_KEY] })}>
                Cancel
              </button>
            )}
          </div>
        </div>
      ))}
      {runs.length > shown.length && <button className="btn ghost sm settings-subsection" onClick={() => setAll(true)}>Show all {runs.length}</button>}
    </SettingsCard>
  );
}

const count = (n: number, word: string) => `${Number(n).toLocaleString()} ${n === 1 ? word : `${word}s`}`;

interface Outcome { name?: string; ok?: boolean; added?: number; error?: string; checked?: boolean }

function RunOutcome({ run: r }: { run: BackupRun }) {
  if (active(r)) return <div className="hint">{r.status === "pending" ? "Waiting for the worker…" : r.progress ?? "Starting…"}</div>;
  const res = r.result as Record<string, any>;
  const parts: string[] = [];
  const failed: string[] = [];
  const outcomes = Object.values((res.destinations ?? res.backup_first?.destinations ?? {}) as Record<string, Outcome>);
  for (const o of outcomes) {
    if (o.ok) parts.push(`${o.name}: ${formatBytes(o.added ?? 0)} added${o.checked ? ", checked" : ""}`);
    else failed.push(`${o.name}: ${o.error ?? "failed"}`);
  }
  if (r.kind === "restore_board" && res.name) parts.unshift(res.copy ? `Copied as “${res.name}”` : `Restored “${res.name}”`);
  if (r.kind === "restore_workspace" && res.dropped) parts.push(`${count(res.dropped, "reference")} to things that are gone left out`);
  if (r.kind === "restore_workspace" && res.name) parts.unshift(res.copy ? `Copied as “${res.name}”` : `Restored “${res.name}”`);
  if (r.kind === "restore_server" && res.workspaces != null) parts.unshift(`${count(res.workspaces, "workspace")}, ${count(res.files_restored ?? 0, "file")} put back${res.files_missing ? `, ${count(res.files_missing, "file")} not in the snapshot` : ""}`);
  if (r.kind === "download" && res.size) parts.push(formatBytes(Number(res.size)) + (res.expired ? ", deleted since" : ""));
  if (res.verified) parts.push("database test-restored");
  if (res.skipped) parts.push(String(res.skipped));
  const warnings = (res.warnings ?? []) as string[];
  return (
    <>
      {!!parts.length && <div className="hint backup-run-meta">{parts.join(" · ")}</div>}
      {r.error && <div className="error-text backup-run-meta">{r.error}</div>}
      {!r.error && failed.map((f) => <div key={f} className="error-text backup-run-meta">{f}</div>)}
      {warnings.map((w) => <div key={w} className="hint backup-run-meta">{w}</div>)}
    </>
  );
}
