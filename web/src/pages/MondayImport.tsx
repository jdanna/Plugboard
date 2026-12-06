/** Import → monday.com: a monday API key lists the boards it can see; the boards ticked come in as new boards, all at once
 *  (groups, items, subitems, columns, files if wanted, updates as comments; connections between them connect the new
 *  boards). The server only reads from monday (backend services/monday/client.py) and never keeps the key; neither does
 *  this page, beyond its own state. */
import { MagnifyingGlassIcon } from "@radix-ui/react-icons";
import { useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Link } from "react-router";
import { useFolders } from "../board/actions";
import { nativeContextMenu } from "../components/ui/menu";
import { Checkbox, Select, Spinner } from "../components/ui/primitives";
import { api, errorMessage } from "../lib/api";
import { useApiAction } from "../lib/hooks";
import type { MondayBoard, MondayImportEvent, MondayImportResult } from "../lib/types";
import { SettingsCard } from "../settings/Section";
import { countOf, ImportProgress, ProblemsTable, streamImport } from "./importRun";

const NO_FOLDER = "__none";
const MAX_BOARDS = 50; // per import (backend MondayImportIn)
const TOKENS_HELP = "https://developer.monday.com/api-reference/docs/authentication";

export function MondayImport({ workspaceId }: { workspaceId: string }) {
  const [key, setKey] = useState("");
  const [boards, setBoards] = useState<MondayBoard[] | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [keyError, setKeyError] = useState("");
  const [results, setResults] = useState<MondayImportResult[] | null>(null);
  const [importing, setImporting] = useState(false); // the key can't change under a running import (it would drop its progress)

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
  const again = () => { setResults(null); };

  if (results) return <MondayDone results={results} onAgain={again} />;
  return (
    <div className="stack" style={{ gap: 16 }}>
      <SettingsCard title="monday.com API key"
        description={<>In monday.com, open your avatar → <b>Developers</b> → <b>My access tokens</b>, and copy your token. Plugboard only reads from monday.com: nothing there is changed, and the key isn't saved. <a href={TOKENS_HELP} target="_blank" rel="noreferrer">More about tokens</a></>}>
        <form className="row monday-key" onSubmit={(e) => { e.preventDefault(); if (key.trim()) void connect(); }}>
          <input className="input" type="password" autoComplete="off" spellCheck={false} placeholder="Paste your API token" aria-label="monday.com API key"
            disabled={importing} value={key} onChange={(e) => { setKey(e.target.value); setBoards(null); }} {...nativeContextMenu} />
          <button className="btn primary" type="submit" disabled={!key.trim() || connecting || importing}>{connecting && <Spinner />} {boards ? "Reload boards" : "Connect"}</button>
        </form>
        {keyError && <p className="error-text">{keyError}</p>}
      </SettingsCard>
      {boards && <MondaySetup apiKey={key.trim()} boards={boards} workspaceId={workspaceId} onBusy={setImporting} onDone={setResults} />}
    </div>
  );
}

function MondaySetup({ apiKey, boards, workspaceId, onBusy, onDone }: {
  apiKey: string; boards: MondayBoard[]; workspaceId: string; onBusy: (busy: boolean) => void; onDone: (r: MondayImportResult[]) => void;
}) {
  const qc = useQueryClient();
  const run = useApiAction();
  const folders = useFolders(workspaceId);
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [q, setQ] = useState("");
  const [folder, setFolder] = useState(NO_FOLDER);
  const [files, setFiles] = useState(true);
  const [busy, setBusy] = useState(false);
  const [step, setStep] = useState<MondayImportEvent | null>(null);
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
    onBusy(true);
    setStep(null);
    // The server answers as it goes: progress lines, then the results or an error (nothing was added).
    const res = await run(() => streamImport<MondayImportEvent, MondayImportResult[]>(`/workspaces/${workspaceId}/import/monday`, {
      api_key: apiKey, board_ids: boards.filter((b) => chosen.has(b.id)).map((b) => b.id), include_files: files,
      folder_id: folder === NO_FOLDER ? null : folder,
    }, setStep, (e) => e.results ?? []), { failed: "Couldn't import from monday.com" });
    setBusy(false);
    onBusy(false);
    setStep(null);
    if (!res) return;
    void qc.invalidateQueries({ queryKey: ["boards", workspaceId] });
    void qc.invalidateQueries({ queryKey: ["folders", workspaceId] });
    onDone(res);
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
        <button className="btn primary" onClick={submit} disabled={!n || busy}>
          {busy && <Spinner />} Import {n || ""} {n === 1 ? "board" : "boards"}
        </button>
        {busy && !step && <span className="hint">Starting…</span>}
      </div>
      {busy && step && <ImportProgress step={step} note="This can take a few minutes for large boards. It keeps going if you leave this page; the boards appear when it's done." />}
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
