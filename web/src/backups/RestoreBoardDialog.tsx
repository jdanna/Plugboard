/** Restore one board from a backup: as a copy beside it, or in place. Opened through restoreRequest.ts (a board's menu, a
 *  backups page) and mounted by AppShell. The server does the work in a job; the dialog shows its progress and result. */
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useNavigate } from "react-router";
import { Field, Modal, Segmented, Select, Spinner } from "../components/ui/primitives";
import { useToast } from "../components/ui/toast";
import { ApiError, api, errorMessage } from "../lib/api";
import type { BackupRun } from "../lib/types";
import { formatDate } from "../lib/util";
import { PasswordField } from "../settings/server/backupShared";
import { FileRetentionWarning } from "./FileRetentionWarning";
import { closeRestoreBoard, useRestoreRequest } from "./restoreRequest";
import { type RestoreResult, firstSnapshot, restoreSummary, restoresKey, snapshotKind, useRestores, useSnapshotBoards, useSnapshots } from "./snapshots";

/** A restore whose dialog was closed while it ran: its end shows as a toast. */
interface Watched { workspaceId: string; runId: number; name: string }

export function RestoreBoardDialog() {
  const request = useRestoreRequest();
  const [watched, setWatched] = useState<Watched[]>([]);
  return (
    <>
      {/* A new request starts the dialog afresh. */}
      {request && <Dialog key={`${request.boardId}:${request.snapshotId ?? ""}`} {...request}
        onLeave={(w) => setWatched((xs) => [...xs.filter((x) => x.runId !== w.runId), w])} />}
      {watched.map((w) => <Watch key={w.runId} {...w} onEnd={() => setWatched((xs) => xs.filter((x) => x.runId !== w.runId))} />)}
    </>
  );
}

/** Polls a restore that runs after its dialog closed, and names its end in a toast. */
function Watch({ workspaceId, runId, name, onEnd }: Watched & { onEnd: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const runs = useRestores(workspaceId, true);
  const run = runs.data?.find((r) => r.id === runId);
  const status = run?.status;
  useEffect(() => {
    if (!run || (status !== "done" && status !== "failed")) return;
    if (status === "done") {
      const done = run.result as unknown as RestoreResult;
      toast.info(done.copy ? `“${done.name}” is ready` : `“${done.name}” is restored`, restoreSummary(done));
      qc.invalidateQueries({ queryKey: ["boards", workspaceId] });
      qc.invalidateQueries({ queryKey: ["board", done.board_id] });
      qc.invalidateQueries({ queryKey: ["rows", done.board_id] });
    } else toast.error(`The restore of “${name}” failed, and the board is as it was`, run.error ?? undefined);
    onEnd();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status]);
  return null;
}

function Dialog({ workspaceId, boardId, name, snapshotId: fixed, onLeave }: {
  workspaceId: string; boardId: string; name: string; snapshotId?: string; onLeave: (w: Watched) => void;
}) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const list = useSnapshots(workspaceId);
  const [picked, setPicked] = useState<string | null>(fixed ?? null);
  const snapshots = list.data?.snapshots ?? [];
  const snapshotId = picked ?? firstSnapshot(snapshots)?.id ?? null;
  const snapshot = snapshots.find((s) => s.id === snapshotId);
  const content = useSnapshotBoards(workspaceId, snapshotId);
  const board = content.data?.boards.find((b) => b.id === boardId);
  const [mode, setMode] = useState<"copy" | "replace">("copy");
  const [copyName, setCopyName] = useState("");
  const [password, setPassword] = useState("");
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [runId, setRunId] = useState<number | null>(null);
  const runs = useRestores(workspaceId, runId !== null);
  const run: BackupRun | undefined = runs.data?.find((r) => r.id === runId);
  const done = run?.status === "done" ? (run.result as unknown as RestoreResult) : null;
  const when = snapshot ? formatDate(snapshot.time, true) : "";
  const exists = board?.state === "live";

  useEffect(() => {
    if (!done) return;
    // The live feed tells every open page; this covers a page whose socket is down.
    qc.invalidateQueries({ queryKey: ["boards", workspaceId] });
    qc.invalidateQueries({ queryKey: ["board", done.board_id] });
    qc.invalidateQueries({ queryKey: ["rows", done.board_id] });
    qc.invalidateQueries({ queryKey: ["snapshots", workspaceId] });
  }, [done, qc, workspaceId]);

  const submit = async () => {
    if (!snapshotId) return;
    setError(null);
    setPasswordError(null);
    setBusy(true);
    try {
      const started = await api.post<BackupRun>(`/workspaces/${workspaceId}/snapshots/${snapshotId}/restore`,
        { board_id: boardId, mode, name: mode === "copy" ? copyName.trim() || null : null, password });
      qc.setQueryData<BackupRun[]>(restoresKey(workspaceId), (old) => [started, ...(old ?? []).filter((r) => r.id !== started.id)]);
      setRunId(started.id);
    } catch (e) {
      if (e instanceof ApiError && e.fieldErrors.password) setPasswordError(e.fieldErrors.password);
      else setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const title = `Restore “${name}”`;
  if (runId !== null) {
    const failed = run?.status === "failed";
    // While the run goes on, Close leaves it running: a toast names its end. A poll that keeps failing then no longer
    // holds the dialog open.
    const leave = () => { onLeave({ workspaceId, runId, name }); closeRestoreBoard(); };
    return (
      <Modal open onOpenChange={(o) => { if (!o) { if (done || failed) closeRestoreBoard(); else leave(); } }} title={title}
        footer={done ? <>
          <button className="btn ghost" onClick={closeRestoreBoard}>Close</button>
          <button className="btn primary" onClick={() => { closeRestoreBoard(); navigate(`/boards/${done.board_id}`); }}>{done.copy ? "Open the copy" : "Open the board"}</button>
        </> : failed ? <button className="btn" onClick={closeRestoreBoard}>Close</button>
          : <button className="btn" onClick={leave}>Close; the restore goes on</button>}>
        {done ? (
          <div className="stack">
            <p><strong>{done.copy ? `“${done.name}” is ready.` : `“${done.name}” is back to how it was on ${when}.`}</strong></p>
            <p className="muted">{restoreSummary(done)}</p>
            {!done.copy && <p className="muted">The board as it was a moment ago is kept as a backup named “Before a restore”.</p>}
          </div>
        ) : failed ? (
          <p className="error-text" style={{ overflowWrap: "anywhere" }}>The restore failed, and the board is as it was: {run?.error}</p>
        ) : (
          <p className="muted"><Spinner /> {run?.progress ?? "Starting"}…</p>
        )}
      </Modal>
    );
  }

  const ready = !!snapshotId && !!board && !busy;
  return (
    <Modal open onOpenChange={(o) => !o && closeRestoreBoard()} title={title}
      footer={<>
        {error && <span className="error-text" style={{ marginRight: "auto", overflowWrap: "anywhere" }}>{error}</span>}
        <button className="btn ghost" onClick={closeRestoreBoard}>Cancel</button>
        <button className={mode === "replace" && exists ? "btn danger solid" : "btn primary"} disabled={!ready} onClick={submit}>
          {busy && <Spinner />} {mode === "copy" ? "Restore as a copy" : exists ? "Replace the board" : "Bring it back"}
        </button>
      </>}>
      <form className="stack" onSubmit={(e) => { e.preventDefault(); if (ready) submit(); }}>
        {list.error && <p className="error-text">{errorMessage(list.error)}</p>}
        {list.isLoading ? <Spinner /> : !snapshots.length ? (
          <p className="muted">There is no backup to restore from yet. The first one is made within a day.</p>
        ) : (
          <>
            {!fixed && (
              <Field label="From the backup of">
                <Select value={snapshotId} onChange={setPicked} ariaLabel="Backup"
                  options={snapshots.map((s) => ({ value: s.id, label: `${formatDate(s.time, true)} · ${snapshotKind(s)}` }))} />
              </Field>
            )}
            {content.isLoading ? <Spinner /> : content.error ? <p className="error-text">{errorMessage(content.error)}</p> : !board ? (
              <p className="muted">This board is not in the backup of {when}. Pick another backup.</p>
            ) : (
              <>
                <p className="hint">In that backup: {board.items.toLocaleString()} {board.items === 1 ? "item" : "items"}
                  {board.subitems ? ` and ${board.subitems.toLocaleString()} ${board.subitems === 1 ? "subitem" : "subitems"}` : ""}.</p>
                <Segmented label="How" value={mode} onChange={setMode}
                  options={[{ value: "copy", label: "As a copy" }, { value: "replace", label: exists ? "In place" : "Bring it back" }]} />
                {mode === "copy" ? (
                  <>
                    <p className="muted">A new board with everything “{board.name}” had on {when}{exists ? ", beside the current one, which stays as it is" : ""}.
                      Its automations start off. Links to items of other boards are kept when those items still exist.</p>
                    <Field label="Name" hint="Optional.">
                      <input className="input" value={copyName} maxLength={200} placeholder={`${board.name} (restored ${snapshot ? snapshot.time.slice(0, 10) : ""})`}
                        onChange={(e) => setCopyName(e.target.value)} />
                    </Field>
                  </>
                ) : exists ? (
                  <p className="muted">“{board.name}” goes back to how it was on {when}: its columns, groups, views, automations, items, subitems
                    and comments. Items made since then go to the trash. Columns, views and comments made since then are deleted. The board as it is
                    now is kept as a backup first, so you can come back to it.</p>
                ) : (
                  <p className="muted">“{board.name}” {board.state === "trashed" ? "is in the trash" : "was deleted"}: it comes back as it was on {when},
                    at the same address.{board.state === "gone"
                      ? " Its items' history, its forms and incoming hooks, and its public links come back too, when the backup holds them. Its outgoing webhooks do not."
                      : ""}</p>
                )}
                <FileRetentionWarning days={list.data?.file_retention_days} filesIncluded={content.data?.include_files} />
                {mode === "replace" && <PasswordField value={password} onChange={setPassword} error={passwordError} />}
              </>
            )}
          </>
        )}
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}
