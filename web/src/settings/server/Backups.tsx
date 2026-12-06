import { CopyIcon, DotsHorizontalIcon, DownloadIcon, Pencil1Icon, PlusIcon, ReloadIcon, TrashIcon, UpdateIcon } from "@radix-ui/react-icons";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useConfirm } from "../../components/ui/confirm";
import { ActionMenu } from "../../components/ui/menu";
import { Field, Modal, Select, Spinner, Switch, SwitchRow } from "../../components/ui/primitives";
import { useToast } from "../../components/ui/toast";
import { api, download, errorMessage } from "../../lib/api";
import { useApiAction } from "../../lib/hooks";
import { setRestoreToken } from "../../lib/maintenance";
import type { BackupDestination, BackupKind, BackupOverview, BackupRestoreStarted, BackupRun, BackupSettings, BackupTest } from "../../lib/types";
import { formatBytes, formatDate, timeAgo, timeUntil } from "../../lib/util";
import { SettingsCard, SettingsSection } from "../Section";
import { SnapshotsCard } from "./BackupSnapshots";
import { BACKUPS_KEY, PasswordDialog, RUN_KINDS, snapshotsKey, TRIGGERS, useBackups } from "./backupShared";

const active = (r: BackupRun) => r.status === "pending" || r.status === "running";

export function BackupsSection() {
  const overview = useBackups();
  const run = useApiAction();
  const d = overview.data;
  const backingUp = d?.runs.some((r) => r.kind === "backup" && active(r));
  return (
    <SettingsSection title="Backups"
      description="Nightly backups of the whole server, its database and files, encrypted by restic and kept in one or more places away from this server. Restore one workspace (in place or as a copy) or the whole server from any snapshot."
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
          {d.previous && <PreviousCard previous={d.previous} />}
          <DestinationsCard overview={d} />
          <SnapshotsCard overview={d} />
          <ScheduleCard settings={d.settings} email={d.email} />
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

/** The database a full restore set aside: go back to it, or let it go before the week is up. */
function PreviousCard({ previous }: { previous: NonNullable<BackupOverview["previous"]> }) {
  const [asking, setAsking] = useState<"rollback" | "discard" | null>(null);
  return (
    <SettingsCard title="Before the last full restore"
      description={<>The server's database from before the restore of {formatDate(previous.at, true)} is kept, and discarded {timeUntil(previous.expires_at)}.
        Going back to it loses whatever was done since the restore, and signs everyone out again.</>}
      actions={<>
        <button className="btn sm" onClick={() => setAsking("rollback")}><ReloadIcon /> Go back to it…</button>
        <button className="btn sm ghost danger" onClick={() => setAsking("discard")}><TrashIcon /> Discard now…</button>
      </>}>
      {asking === "rollback" && (
        <PasswordDialog title="Go back to the earlier database?" confirm="Go back" danger onClose={() => setAsking(null)}
          description="Everything returns to how it was just before the restore. Plugboard is unavailable for a moment, and everyone is signed out."
          onSubmit={async (password) => {
            const r = await api.post<BackupRestoreStarted>("/instance/backups/previous/rollback", { password });
            setRestoreToken(r.status_token);
          }} />
      )}
      {asking === "discard" && (
        <PasswordDialog title="Discard the earlier database?" confirm="Discard" danger onClose={() => setAsking(null)}
          description="It's deleted for good, with the uploads that only it used. Snapshots in your destinations stay."
          ok="Discarding the earlier database" onSubmit={(password) => api.post("/instance/backups/previous/discard", { password })} />
      )}
    </SettingsCard>
  );
}

// ── destinations ──

function DestinationsCard({ overview: d }: { overview: BackupOverview }) {
  const [editing, setEditing] = useState<BackupDestination | "new" | null>(null);
  return (
    <SettingsCard title="Destinations"
      description="Each night's backup goes to every destination that's on. Keep at least one away from this server: another host over SFTP, a REST server, or S3-compatible storage."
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
  const [recovery, setRecovery] = useState(false);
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
      description: "Plugboard stops using it. The repository and its snapshots stay where they are: add it again with its repository password (on its recovery sheet) to use them." }))) return;
    run(() => api.del(`/instance/backups/destinations/${dest.id}`), { failed: "Couldn't remove it", invalidate: [BACKUPS_KEY] });
  };
  const kind = kinds.find((k) => k.key === dest.kind);
  return (
    <div className="list-row">
      <div className="grow stack tight">
        <div className="row">
          <span className="strong">{dest.name}</span>
          <span className="hint">{kind?.label ?? dest.kind}</span>
        </div>
        <div className="mono hint backup-repo">{dest.repository}</div>
        {dest.last_error ? <div className="error-text backup-repo">{dest.last_error}</div>
          : <div className="hint">{dest.last_ok_at ? `Last backup ${timeAgo(dest.last_ok_at)}` : dest.initialized ? "Ready" : "Not tested yet"}
            {" · "}{dest.snapshots} {dest.snapshots === 1 ? "snapshot" : "snapshots"}{dest.existing ? " · added for an existing repository" : ""}</div>}
        {dest.kind === "sftp" && dest.public_key && <SftpKey dest={dest} />}
      </div>
      <div className="list-row-end">
        <button className="btn sm" disabled={testing} onClick={test}>{testing && <Spinner />} Test</button>
        <Switch checked={dest.enabled} label={`Back up to ${dest.name}`}
          onChange={(on) => run(() => api.patch(`/instance/backups/destinations/${dest.id}`, { enabled: on }), { failed: "Couldn't save", invalidate: [BACKUPS_KEY] })} />
        <ActionMenu align="end" items={[
          { label: "Edit…", icon: <Pencil1Icon />, onSelect: onEdit },
          { label: "Recovery sheet…", icon: <DownloadIcon />, onSelect: () => setRecovery(true) },
          { kind: "separator" },
          { label: "Remove…", icon: <TrashIcon />, danger: true, onSelect: remove },
        ]}>
          <button className="btn ghost icon sm" aria-label={`${dest.name} options`}><DotsHorizontalIcon /></button>
        </ActionMenu>
      </div>
      {recovery && (
        <PasswordDialog title="Download the recovery sheet?" confirm="Download" onClose={() => setRecovery(false)}
          description={<>Everything needed to open this repository from a new server, its password and keys included. Keep it somewhere safe and
            away from this server (a password manager): without it, a lost server's backups can't be read.</>}
          onSubmit={(password) => download(`/instance/backups/destinations/${dest.id}/recovery`, { password }, "plugboard-recovery.txt")} />
      )}
    </div>
  );
}

function SftpKey({ dest }: { dest: BackupDestination }) {
  const toast = useToast();
  const line = dest.public_key ?? "";
  return (
    <details className="settings-subsection">
      <summary className="hint">Plugboard's SSH key{dest.host_key_fingerprints.length ? " and the server's fingerprints" : ""}</summary>
      <p className="hint">Add this line to <span className="mono">~/.ssh/authorized_keys</span> of {String(dest.config.username ?? "the user")} on {String(dest.config.host ?? "the server")}:</p>
      <div className="row" style={{ alignItems: "flex-start" }}>
        <div className="code-block backup-key grow">{line}</div>
        <button className="btn ghost icon sm" aria-label="Copy the key" onClick={() => navigator.clipboard.writeText(line).then(() => toast.info("Copied"))}>
          <CopyIcon />
        </button>
      </div>
      {!!dest.host_key_fingerprints.length && (
        <>
          <p className="hint">The server's host keys, pinned the first time Plugboard reached it:</p>
          <div className="code-block backup-key">{dest.host_key_fingerprints.join("\n")}</div>
        </>
      )}
    </details>
  );
}

function DestinationDialog({ dest, kinds, onClose }: { dest: BackupDestination | null; kinds: BackupKind[]; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [kindKey, setKindKey] = useState(dest?.kind ?? kinds[0]?.key ?? "s3");
  const [name, setName] = useState(dest?.name ?? "");
  const [config, setConfig] = useState<Record<string, string>>(
    Object.fromEntries(Object.entries(dest?.config ?? {}).map(([k, v]) => [k, v == null ? "" : String(v)])));
  const [secrets, setSecrets] = useState<Record<string, string>>({});
  const [existing, setExisting] = useState(false);
  const [repoPassword, setRepoPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const kind = kinds.find((k) => k.key === kindKey);
  const save = async () => {
    setError(null);
    setBusy(true);
    try {
      const body = { name, config, secrets: Object.fromEntries(Object.entries(secrets).filter(([, v]) => v.trim())) };
      let saved: BackupDestination;
      if (dest) {
        saved = await api.patch<BackupDestination>(`/instance/backups/destinations/${dest.id}`, body);
      } else {
        saved = await api.post<BackupDestination>("/instance/backups/destinations", { ...body, kind: kindKey, repo_password: existing ? repoPassword : null });
      }
      // Reach it straight away (creating the repository), except over SFTP before its key can have been authorized.
      if (!dest && saved.kind !== "sftp") {
        const t = await api.post<BackupTest>(`/instance/backups/destinations/${saved.id}/test`);
        if (t.ok) toast.info(`${saved.name} is ready`, t.destination.snapshots ? `${t.destination.snapshots} snapshots there.` : "Its repository was created.");
        else toast.error(`${saved.name} was added, but didn't work`, t.error ?? undefined);
      } else if (!dest) {
        toast.info(`${saved.name} was added`, "Authorize Plugboard's SSH key on that server, then Test.");
      }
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
        <button className="btn primary" disabled={busy || (existing && !repoPassword)} onClick={save}>{busy && <Spinner />} {dest ? "Save" : "Add"}</button>
      </>}>
      <div className="stack">
        {!dest && (
          <Field label="Kind">
            <Select value={kindKey} onChange={(k) => { setKindKey(k); setConfig({}); setSecrets({}); }} options={kinds.map((k) => ({ value: k.key, label: k.label }))} />
          </Field>
        )}
        <Field label="Name"><input className="input" value={name} placeholder={kind?.label} onChange={(e) => setName(e.target.value)} /></Field>
        {kind?.fields.map((f) => f.secret ? (
          <Field key={f.key} label={f.label} hint={f.help || undefined}>
            <input className="input" type="password" autoComplete="off" value={secrets[f.key] ?? ""}
              placeholder={dest?.secrets_set.includes(f.key) ? "Saved: type to replace it" : f.placeholder}
              onChange={(e) => setSecrets({ ...secrets, [f.key]: e.target.value })} />
          </Field>
        ) : (
          <Field key={f.key} label={f.label + (f.required ? "" : " (optional)")} hint={f.help || undefined}>
            <input className="input" type={f.type} value={config[f.key] ?? ""} placeholder={f.placeholder}
              onChange={(e) => setConfig({ ...config, [f.key]: e.target.value })} />
          </Field>
        ))}
        {!dest && (
          <>
            <SwitchRow checked={existing} onChange={setExisting} label="Use an existing repository"
              hint="One made by another Plugboard server (from its recovery sheet). Otherwise a new repository is created, with a password Plugboard makes." />
            {existing && (
              <Field label="Repository password">
                <input className="input" type="password" autoComplete="off" value={repoPassword} onChange={(e) => setRepoPassword(e.target.value)} />
              </Field>
            )}
          </>
        )}
      </div>
    </Modal>
  );
}

// ── schedule ──

const WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
let zones: string[] | undefined;
const timeZones = () => (zones ??= (() => { try { return Intl.supportedValuesOf("timeZone"); } catch { return []; } })());

function ScheduleCard({ settings: s, email }: { settings: BackupSettings; email: boolean }) {
  const qc = useQueryClient();
  const run = useApiAction();
  const save = (patch: Partial<BackupSettings>) => {
    qc.setQueryData<BackupOverview>(BACKUPS_KEY, (o) => o && { ...o, settings: { ...o.settings, ...patch } });
    return run(() => api.patch("/instance/backups/settings", patch), { failed: "Couldn't save", invalidate: [BACKUPS_KEY] });
  };
  return (
    <SettingsCard title="Schedule and keeping"
      description="Once a week, on the night you pick, snapshots past these counts are removed, a sample of each repository is read back, and the database is test-restored.">
      <div className="stack">
        <SwitchRow checked={s.enabled} onChange={(enabled) => save({ enabled })} label="Back up every night"
          hint={email ? `Superadmins are emailed when a backup fails, or when none has worked for ${s.alert_hours} hours.`
            : "Set up email to hear when a backup fails."} />
        <SwitchRow checked={s.include_files} onChange={(include_files) => save({ include_files })} label="Include files"
          hint="Uploads, pictures and attachments, kept as a copy on the backup volume so each night only sends what changed." />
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
        <Field label="Prune and check on">
          <Select value={String(s.check_weekday)} onChange={(v) => save({ check_weekday: Number(v) })}
            options={WEEKDAYS.map((w, i) => ({ value: String(i), label: w }))} />
        </Field>
        <Field label="Days to keep pre-restore backups">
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
      onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()} />
  );
}

function NumberSetting({ value, onSave }: { value: number; onSave: (v: number) => void }) {
  const [text, setText] = useState(String(value));
  const [prev, setPrev] = useState(value);
  if (prev !== value) { setPrev(value); setText(String(value)); }
  return (
    <input className="input" inputMode="numeric" value={text} onChange={(e) => setText(e.target.value)}
      onBlur={() => { const n = Number(text.trim()); if (text.trim() && Number.isInteger(n) && n !== value) onSave(n); else setText(String(value)); }}
      onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()} />
  );
}

// ── downloads ──

function DownloadsCard({ runs }: { runs: BackupRun[] }) {
  const run = useApiAction();
  const [asking, setAsking] = useState(false);
  const downloads = runs.filter((r) => r.kind === "download" && (active(r) || (r.status === "done" && r.result.key)));
  return (
    <SettingsCard title="Download everything"
      description={<>A copy of the whole server as one file, encrypted with a passphrase you choose rather than the server's keys. Restore it on
        any Plugboard server with <span className="mono">scripts/restore.sh</span>. Downloads are deleted after a day.</>}
      actions={<button className="btn sm" onClick={() => setAsking(true)}><DownloadIcon /> Prepare a download…</button>}>
      {downloads.map((r) => (
        <div key={r.id} className="list-row">
          <span className={`status-dot ${r.status}`} />
          <div className="grow">
            <div className="strong">{formatDate(r.created_at, true)}</div>
            <div className="hint">{active(r) ? (r.progress ?? "Waiting for the worker…")
              : `${formatBytes(Number(r.result.size ?? 0))}${r.params.include_files === false ? ", without files" : ""} · deleted ${timeUntil(String(r.result.expires_at))}`}</div>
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
  const [passphrase, setPassphrase] = useState("");
  const [again, setAgain] = useState("");
  const [files, setFiles] = useState(true);
  const mismatch = !!again && passphrase !== again;
  return (
    <PasswordDialog title="Prepare a download" confirm="Prepare" onClose={onClose}
      ready={passphrase.length >= 12 && passphrase === again}
      description="Keep the passphrase somewhere safe: the file can't be opened without it, and Plugboard doesn't keep it."
      ok="Preparing the download: it shows here when it's ready"
      onSubmit={(password) => api.post("/instance/backups/downloads", { password, passphrase, include_files: files })}>
      <Field label="Passphrase" hint="At least 12 characters.">
        <input className="input" type="password" autoComplete="new-password" value={passphrase} onChange={(e) => setPassphrase(e.target.value)} />
      </Field>
      <Field label="Passphrase again" error={mismatch ? "The passphrases don't match" : null}>
        <input className="input" type="password" autoComplete="new-password" value={again} onChange={(e) => setAgain(e.target.value)} />
      </Field>
      <SwitchRow checked={files} onChange={setFiles} label="Include files" hint="Uploads and pictures. Without them the download is the database alone." />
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
  if (r.kind === "restore_workspace" && res.name) parts.unshift(res.copy ? `Copied as “${res.name}”` : `Restored “${res.name}”`);
  if (r.kind === "restore_server" && res.workspaces != null) parts.unshift(`${count(res.workspaces, "workspace")}, ${count(res.files_restored ?? 0, "file")} put back`);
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
