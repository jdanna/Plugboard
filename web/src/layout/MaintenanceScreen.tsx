import { useEffect, useState } from "react";
import { BrandMark } from "../components/ui/BrandMark";
import { Spinner } from "../components/ui/primitives";
import { setRestoreToken, useMaintenance } from "../lib/maintenance";
import type { BackupRestoreStatus } from "../lib/types";

/** Over the whole app while the server is being restored: the tab that started the restore follows its progress by token
 *  (sessions end with it, so it says to sign in again); any other tab waits for maintenance to end, then reloads. */
export function MaintenanceScreen() {
  const { active, label, token } = useMaintenance();
  if (token) return <RestoreProgress token={token} />;
  if (active) return <Waiting label={label} />;
  return null;
}

/** Plain fetches: these two endpoints answer without a session and during maintenance. */
async function getJson<T>(path: string): Promise<{ status: number; data: T | null }> {
  const res = await fetch(`/api/v1${path}`, { credentials: "same-origin" });
  return { status: res.status, data: res.ok ? ((await res.json()) as T) : null };
}

function usePoll(fn: () => Promise<void>, ms: number, enabled = true) {
  useEffect(() => {
    if (!enabled) return;
    let stop = false;
    let timer = 0;
    const tick = async () => {
      try { await fn(); } catch { /* the server is restarting or swapping databases: try again */ }
      if (!stop) timer = window.setTimeout(tick, ms);
    };
    tick();
    return () => { stop = true; clearTimeout(timer); };
  }, [fn, ms, enabled]);
}

function Waiting({ label }: { label: string | null }) {
  const [poll] = useState(() => async () => {
    const { data } = await getJson<{ active: boolean }>("/maintenance");
    if (data && !data.active) location.reload();
  });
  usePoll(poll, 3000);
  return (
    <Screen title={label ? "Plugboard is back in a moment" : "Plugboard is being restored"}>
      {/* A text that says the page reloads (the move between servers) stands alone. */}
      <p className="muted">{label || "A superadmin is restoring this server from a backup."}{label && /reload/i.test(label) ? "" : " This page reloads when it's done."}</p>
      <Spinner />
    </Screen>
  );
}

const TITLES: Record<string, string> = { restore_server: "Restoring the server", rollback: "Going back to the earlier database" };

function RestoreProgress({ token }: { token: string }) {
  const [status, setStatus] = useState<BackupRestoreStatus | null>(null);
  const [poll] = useState(() => async () => {
    const r = await getJson<BackupRestoreStatus>(`/backups/status/${encodeURIComponent(token)}`);
    if (r.status === 404) return setRestoreToken(null);
    if (r.data) setStatus(r.data);
  });
  const done = status?.status === "done" || status?.status === "failed";
  usePoll(poll, 2000, !done);
  const title = TITLES[status?.kind ?? "restore_server"] ?? TITLES.restore_server;
  if (status?.status === "done") {
    return (
      <Screen title={status.kind === "rollback" ? "Back to the earlier database" : "The server is restored"}>
        <p className="muted">Everyone has been signed out. Sign in again with an account as it was in the backup.</p>
        <button className="btn primary" onClick={() => { setRestoreToken(null); location.href = "/signin?next=/settings/server/backups"; }}>Sign in</button>
      </Screen>
    );
  }
  if (status?.status === "failed") {
    return (
      <Screen title={`${title} failed`}>
        <p className="error-text" style={{ overflowWrap: "anywhere" }}>{status.error || "It stopped with an error."}</p>
        <p className="muted">Nothing was replaced: the server carries on as it was.</p>
        <button className="btn" onClick={() => { setRestoreToken(null); location.reload(); }}>Close</button>
      </Screen>
    );
  }
  return (
    <Screen title={title}>
      <p className="muted">{status?.status === "pending" ? "Waiting for the worker…" : status?.progress || "Starting…"}</p>
      <Spinner />
      <p className="hint">Keep this tab open to see how it ends. Everyone else sees a notice until it's done.</p>
    </Screen>
  );
}

function Screen({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="maintenance-screen" role="alertdialog" aria-modal aria-label={title}>
      <div className="card maintenance-card stack">
        <BrandMark />
        <h2>{title}</h2>
        {children}
      </div>
    </div>
  );
}
