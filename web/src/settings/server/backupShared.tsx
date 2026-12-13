/** What the Backups section's parts share: the overview query, labels, and the password re-check restores and downloads ask for. */
import { useQuery, useQueryClient, type QueryKey } from "@tanstack/react-query";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Field, Modal, Spinner } from "../../components/ui/primitives";
import { useToast } from "../../components/ui/toast";
import { api, ApiError, errorMessage } from "../../lib/api";
import { authClient } from "../../lib/auth";
import type { BackupOverview, BackupRun } from "../../lib/types";

export const BACKUPS_KEY: QueryKey = ["instance", "backups"];
export const snapshotsKey = (destinationId: string): QueryKey => ["instance", "backups", "snapshots", destinationId];

const busy = (runs: BackupRun[] | undefined) => !!runs?.some((r) => r.status === "pending" || r.status === "running");

/** Polled every 2 s while any run is waiting or running, so progress shows as it goes. A workspace restore that finishes
 *  refreshes the workspace lists: a copy is a workspace no live update reaches this tab about yet. */
export function useBackups() {
  const qc = useQueryClient();
  const overview = useQuery({
    queryKey: BACKUPS_KEY, queryFn: () => api.get<BackupOverview>("/instance/backups"),
    refetchInterval: (q) => (busy(q.state.data?.runs) ? 2000 : 30_000),
  });
  const restored = overview.data?.runs.filter((r) => r.kind === "restore_workspace" && r.status === "done").map((r) => r.id).join();
  const seen = useRef(restored);
  useEffect(() => {
    if (restored === undefined) return;
    if (seen.current !== undefined && seen.current !== restored) for (const queryKey of [["me"], ["instance"]]) qc.invalidateQueries({ queryKey });
    seen.current = restored;
  }, [restored, qc]);
  return overview;
}

/** The boards that a download lacks, because the server could not write them (`result.failed_boards`), as a sentence. */
export function failedBoardsNote(r: BackupRun): string | null {
  const list = Array.isArray(r.result?.failed_boards) ? (r.result.failed_boards as { name?: string }[]) : [];
  if (!list.length) return null;
  const names = list.slice(0, 5).map((b) => `“${b.name ?? "?"}”`).join(", ") + (list.length > 5 ? ` and ${list.length - 5} more` : "");
  return `${list.length === 1 ? "One board" : `${list.length} boards`} could not be written, so this download lacks ${list.length === 1 ? "it" : "them"}: ${names}.`;
}

export const RUN_KINDS: Record<string, string> = {
  backup: "Backup", download: "Download", restore_board: "Board restore", restore_workspace: "Workspace restore", restore_server: "Server restore",
  rollback: "Going back", discard_previous: "Discarding the earlier database",
};
export const TRIGGERS: Record<string, string> = { nightly: "nightly", manual: "started by hand", restore: "before a restore", schedule: "scheduled" };
export const TAGS: Record<string, string> = { nightly: "Nightly", manual: "By hand", restore: "Before a restore" };

/** Whether this account signs in with a password (accounts with none aren't asked for one). */
export function useHasPassword() {
  const accounts = useQuery({
    queryKey: ["auth-accounts"],
    queryFn: async () => {
      const r = await authClient.listAccounts();
      if (r.error) throw new Error(r.error.message ?? "Couldn't load sign-in methods");
      return r.data ?? [];
    },
  });
  return accounts.data ? accounts.data.some((a) => a.providerId === "credential") : true;
}

export function PasswordField({ value, onChange, error }: { value: string; onChange: (v: string) => void; error?: string | null }) {
  const has = useHasPassword();
  if (!has) return error ? <p className="error-text">{error}</p> : null;
  return (
    <Field label="Your password" hint="Asked again before anything is replaced or handed out." error={error}>
      <input className="input" type="password" autoComplete="current-password" value={value} onChange={(e) => onChange(e.target.value)} />
    </Field>
  );
}

/** A confirmation that asks for the superadmin's password (restores, downloads, the recovery sheet) above any `children`.
 *  `onSubmit` throws to keep the dialog open with the error; otherwise it closes, toasting `ok`, and the overview refetches. */
export function PasswordDialog({ title, description, confirm, danger, ready = true, ok, onSubmit, onClose, children, wide }: {
  title: string; description?: ReactNode; confirm: string; danger?: boolean; ready?: boolean; ok?: string; wide?: boolean;
  onSubmit: (password: string) => Promise<unknown>; onClose: () => void; children?: ReactNode;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setError(null);
    setPasswordError(null);
    setBusy(true);
    try {
      await onSubmit(password);
      if (ok) toast.info(ok);
      onClose();
    } catch (e) {
      if (e instanceof ApiError && e.fieldErrors.password) setPasswordError(e.fieldErrors.password);
      else setError(errorMessage(e));
    } finally {
      setBusy(false);
      qc.invalidateQueries({ queryKey: BACKUPS_KEY });
    }
  };
  return (
    <Modal open onOpenChange={(o) => !o && onClose()} title={title} description={description} wide={wide}
      footer={<>
        {error && <span className="error-text" style={{ marginRight: "auto", overflowWrap: "anywhere" }}>{error}</span>}
        <button className="btn ghost" onClick={onClose}>Cancel</button>
        <button className={danger ? "btn danger solid" : "btn primary"} disabled={busy || !ready} onClick={submit}>{busy && <Spinner />} {confirm}</button>
      </>}>
      <form className="stack" onSubmit={(e) => { e.preventDefault(); if (ready && !busy) submit(); }}>
        {children}
        <PasswordField value={password} onChange={setPassword} error={passwordError} />
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}
