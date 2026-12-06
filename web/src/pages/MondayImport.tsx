/** Import → monday.com: a monday API key lists the boards it can see; the boards ticked come in as new boards, all at once
 *  (groups, items, subitems, columns, files if wanted, updates as comments; connections between them connect the new
 *  boards). The server only reads from monday (backend services/monday/client.ts). The import is a job on the server
 *  (services/monday/importer.ts): this page starts a run and polls it every 2 seconds. The run carries on without the
 *  page, and the page finds it again after a reload. The server keeps the key sealed while the import runs and deletes
 *  it at the end; this page keeps it only in its own state. */
import { MagnifyingGlassIcon } from "@radix-ui/react-icons";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router";
import { useFolders } from "../board/actions";
import { nativeContextMenu } from "../components/ui/menu";
import { Checkbox, Select, Spinner } from "../components/ui/primitives";
import { api, errorMessage } from "../lib/api";
import type { components } from "../lib/api-types";
import { useApiAction } from "../lib/hooks";
import { readLocal, writeLocal } from "../lib/storage";
import type { MondayBoard, MondayImportResult } from "../lib/types";
import { SettingsCard } from "../settings/Section";
import { countOf, ImportProgress, ProblemsTable } from "./importRun";

type MondayImportRun = components["schemas"]["MondayImportRun"];

const NO_FOLDER = "__none";
const MAX_BOARDS = 50; // per import (backend MondayImportIn)
const TOKENS_HELP = "https://developer.monday.com/api-reference/docs/authentication";
/** The limits of one import (backend importer.ts: MAX_ITEMS, MAX_FILE_BYTES, MAX_UPDATES). */
const LIMITS = "One import brings up to 10,000 items and subitems. A file can be up to 25 MB; a larger file is left out and listed. Up to 5,000 updates come in per board.";
/** The run whose result or error the person closed, per browser: the server keeps a run until the person's next import. */
const CLOSED_KEY = "plugboard:monday-import-closed";

const runsKey = (workspaceId: string) => ["monday-imports", workspaceId];
/** The import runs, or the server still removes what a failed import made. */
const busy = (r: MondayImportRun | undefined) => !!r && (r.status === "running" || (r.status === "failed" && !r.undone));

export function MondayImport({ workspaceId }: { workspaceId: string }) {
  const qc = useQueryClient();
  const [key, setKey] = useState("");
  const [boards, setBoards] = useState<MondayBoard[] | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [keyError, setKeyError] = useState("");
  const [closed, setClosed] = useState(() => readLocal(CLOSED_KEY));
  // The caller's runs, the newest first, read every 2 seconds while one has work.
  const runs = useQuery({
    queryKey: runsKey(workspaceId),
    queryFn: () => api.get<MondayImportRun[]>(`/workspaces/${workspaceId}/import/monday/runs`),
    refetchInterval: (q) => (busy(q.state.data?.[0]) ? 2000 : false),
  });
  const latest = runs.data?.[0];
  const run = latest && latest.id !== closed ? latest : undefined;
  const running = run?.status === "running";

  // The new boards appear in the sidebar when the run ends.
  const status = run?.status;
  const before = useRef(status);
  useEffect(() => {
    if (before.current === "running" && status !== "running") {
      void qc.invalidateQueries({ queryKey: ["boards", workspaceId] });
      void qc.invalidateQueries({ queryKey: ["folders", workspaceId] });
    }
    before.current = status;
  }, [status, qc, workspaceId]);

  const connect = async () => {
    setConnecting(true);
    setKeyError("");
    try {
      setBoards(await api.post<MondayBoard[]>(`/workspaces/${workspaceId}/import/monday/boards`, { api_key: key.trim() }));
    } catch (e) {
      setKeyError(errorMessage(e));
    } finally {
      setConnecting(false);
    }
  };
  const close = () => {
    if (!run) return;
    writeLocal(CLOSED_KEY, run.id);
    setClosed(run.id);
  };
  const started = (r: MondayImportRun) => qc.setQueryData<MondayImportRun[]>(runsKey(workspaceId), [r]);

  if (run?.status === "done") return <MondayDone results={run.results ?? []} onAgain={close} />;
  if (running) {
    return (
      <ImportProgress step={{ type: "progress", message: run.message ?? "Starting", done: run.done, total: run.total }}
        note="This can take a few minutes for large boards. It keeps going if you leave this page; the boards appear when it's done." />
    );
  }
  return (
    <div className="stack" style={{ gap: 16 }}>
      {run?.status === "failed" && <MondayFailed run={run} onClose={close} />}
      <SettingsCard title="monday.com API key"
        description={<>In monday.com, open your avatar → <b>Developers</b> → <b>My access tokens</b>, and copy your token. Plugboard only reads from monday.com: nothing there is changed. Plugboard keeps the key encrypted while an import runs and deletes it when the import ends. <a href={TOKENS_HELP} target="_blank" rel="noreferrer">More about tokens</a></>}>
        <form className="row monday-key" onSubmit={(e) => { e.preventDefault(); if (key.trim()) void connect(); }}>
          <input className="input" type="password" autoComplete="off" spellCheck={false} placeholder="Paste your API token" aria-label="monday.com API key"
            value={key} onChange={(e) => { setKey(e.target.value); setBoards(null); }} {...nativeContextMenu} />
          <button className="btn primary" type="submit" disabled={!key.trim() || connecting}>{connecting && <Spinner />} {boards ? "Reload boards" : "Connect"}</button>
        </form>
        {keyError && <p className="error-text">{keyError}</p>}
        <p className="hint">{LIMITS}</p>
      </SettingsCard>
      {boards && <MondaySetup apiKey={key.trim()} boards={boards} workspaceId={workspaceId} waiting={busy(latest)} onStarted={started} />}
    </div>
  );
}

/** A failed import. The server removes what the import made; until that is complete (`undone`), a new import must wait. */
function MondayFailed({ run, onClose }: { run: MondayImportRun; onClose: () => void }) {
  return (
    <SettingsCard title="The last import failed" actions={run.undone ? <button className="btn" onClick={onClose}>Close</button> : undefined}>
      <p className="error-text" role="alert">{run.error ?? "The import failed."}</p>
      <p className="hint">{run.undone
        ? "Nothing was added. You can try again."
        : <><Spinner /> Plugboard is removing what the import made. Until that is complete, a board whose name ends with “(import not finished)” can show.</>}</p>
    </SettingsCard>
  );
}

function MondaySetup({ apiKey, boards, workspaceId, waiting, onStarted }: {
  apiKey: string; boards: MondayBoard[]; workspaceId: string; waiting: boolean; onStarted: (r: MondayImportRun) => void;
}) {
  const run = useApiAction();
  const folders = useFolders(workspaceId);
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [q, setQ] = useState("");
  const [folder, setFolder] = useState(NO_FOLDER);
  const [files, setFiles] = useState(true);
  const [busy, setBusy] = useState(false);
  const shown = useMemo(() => {
    const t = q.trim().toLowerCase();
    return t ? boards.filter((b) => b.name.toLowerCase().includes(t) || b.workspace.toLowerCase().includes(t)) : boards;
  }, [boards, q]);
  const toggle = (id: string, on: boolean) => setChosen((s) => { const n = new Set(s); if (on) n.add(id); else n.delete(id); return n; });
  const setAll = (on: boolean) => setChosen((s) => {
    const n = new Set(s);
    for (const b of shown) if (!on) n.delete(b.id); else if (n.size < MAX_BOARDS) n.add(b.id);
    return n;
  });

  const submit = async () => {
    setBusy(true);
    // The server answers with the run. The page above then shows the run's progress in place of this form.
    const res = await run(() => api.post<MondayImportRun>(`/workspaces/${workspaceId}/import/monday`, {
      api_key: apiKey, board_ids: boards.filter((b) => chosen.has(b.id)).map((b) => b.id), include_files: files,
      folder_id: folder === NO_FOLDER ? null : folder,
    }), { failed: "Couldn't start the import from monday.com" });
    setBusy(false);
    if (res) onStarted(res);
  };

  if (!boards.length) return <SettingsCard title="Boards"><p className="hint">This key can't see any boards on monday.com.</p></SettingsCard>;
  const n = chosen.size;
  return (
    <>
      <SettingsCard title="Boards" description="Each board you tick comes in as a new board, with its groups, items, subitems, columns and updates. Connections between boards you import together connect the new boards."
        actions={<span className="hint">{n >= MAX_BOARDS ? `${n} chosen, the most at once` : `${n} of ${boards.length} chosen`}</span>}>
        <div className="row monday-tools">
          {boards.length > 8 && (
            <label className="page-search monday-search">
              <MagnifyingGlassIcon />
              <input value={q} placeholder="Find boards" aria-label="Find boards" onChange={(e) => setQ(e.target.value)} {...nativeContextMenu} />
            </label>
          )}
          <button className="btn ghost sm" onClick={() => setAll(true)}>Select all</button>
          <button className="btn ghost sm" onClick={() => setAll(false)}>Select none</button>
        </div>
        <div className="monday-boards">
          {shown.map((b) => (
            <label key={b.id} className="option-btn monday-board">
              <Checkbox checked={chosen.has(b.id)} onChange={(on) => toggle(b.id, on)} label={`Import ${b.name}`}
                disabled={!chosen.has(b.id) && n >= MAX_BOARDS} />
              <span className="strong truncate" title={b.name}>{b.name}</span>
              <span className="hint truncate">{b.workspace} · {b.items.toLocaleString()} {b.items === 1 ? "item" : "items"}</span>
            </label>
          ))}
          {!shown.length && <p className="hint">No boards match.</p>}
        </div>
      </SettingsCard>
      <SettingsCard title="Into">
        <div className="transfer-fields monday-folder">
          <label className="field"><span>Folder</span>
            <Select value={folder} onChange={setFolder} ariaLabel="Folder"
              options={[{ value: NO_FOLDER, label: "No folder" }, ...(folders.data ?? []).map((f) => ({ value: f.id, label: f.name }))]} /></label>
        </div>
        <label className="row monday-files">
          <Checkbox checked={files} onChange={setFiles} label="Include files" />
          <span>Include files <span className="hint">· copies the files in File columns into Plugboard (slower for boards with many)</span></span>
        </label>
      </SettingsCard>
      <div className="row transfer-actions">
        <button className="btn primary" onClick={submit} disabled={!n || busy || waiting}>
          {busy && <Spinner />} Import {n || ""} {n === 1 ? "board" : "boards"}
        </button>
        {busy && <span className="hint">Starting…</span>}
      </div>
    </>
  );
}

function MondayDone({ results, onAgain }: { results: MondayImportResult[]; onAgain: () => void }) {
  return (
    <div className="stack" style={{ gap: 16 }}>
      {results.map((r) => (
        <SettingsCard key={r.board_id} title={r.name}
          description={[countOf(r.items, "item"), r.subitems && countOf(r.subitems, "subitem"), r.comments && countOf(r.comments, "comment"),
            r.files && countOf(r.files, "file")].filter(Boolean).join(" · ")}
          actions={<Link className="btn" to={`/boards/${r.board_id}`}>Open board</Link>}>
          {r.notes.length > 0 && <ul className="monday-notes">{r.notes.map((n, i) => <li key={i}>{n}</li>)}</ul>}
          <ProblemsTable problems={r.problems} count={r.problem_count} />
        </SettingsCard>
      ))}
      <div className="row"><button className="btn" onClick={onAgain}>Import more boards</button></div>
    </div>
  );
}
