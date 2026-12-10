/** Import → Another workspace: copy boards, notebooks and panes from another workspace of the organization into this
 *  one. The person chooses a workspace that they are a member of (ImportPage shows this source only when there is one),
 *  then the pages to copy, grouped by folder as they are there. The server lists only the pages the person can see there
 *  and checks that again for each page (app/src/services/workspaceImport/). The import is a job on the server: this page
 *  starts a run and polls it every 2 seconds, as the monday.com import does (MondayImport.tsx). */
import { MagnifyingGlassIcon } from "@radix-ui/react-icons";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router";
import { nativeContextMenu } from "../components/ui/menu";
import { Checkbox, Select, Spinner } from "../components/ui/primitives";
import { api, errorMessage } from "../lib/api";
import { useApiAction } from "../lib/hooks";
import { readLocal, writeLocal } from "../lib/storage";
import { SettingsCard } from "../settings/Section";
import { ImportProgress } from "./importRun";
import {
  MAX_PAGES, type SourcePages, type SourceWorkspace, type WorkspaceImportRun, choiceGroups, groupState, importBody, pagePath, resultLine, runBusy, toggled,
} from "./workspaceImport";

/** The run whose result or error the person closed, per browser: the server keeps a run until the person's next import. */
const CLOSED_KEY = "plugboard:workspace-import-closed";

export const sourcesKey = (workspaceId: string) => ["workspace-import-sources", workspaceId];
const pagesKey = (workspaceId: string, sourceId: string) => ["workspace-import-pages", workspaceId, sourceId];
const runsKey = (workspaceId: string) => ["workspace-imports", workspaceId];

/** The other workspaces the person can import from. Empty: the page does not offer this source. */
export function useImportSources(workspaceId: string | undefined, enabled: boolean) {
  return useQuery({
    queryKey: sourcesKey(workspaceId ?? ""),
    queryFn: () => api.get<SourceWorkspace[]>(`/workspaces/${workspaceId}/import/workspace/sources`),
    enabled: !!workspaceId && enabled,
  });
}

export function WorkspaceImport({ workspaceId, sources }: { workspaceId: string; sources: SourceWorkspace[] }) {
  const qc = useQueryClient();
  const [closed, setClosed] = useState(() => readLocal(CLOSED_KEY));
  const runs = useQuery({
    queryKey: runsKey(workspaceId),
    queryFn: () => api.get<WorkspaceImportRun[]>(`/workspaces/${workspaceId}/import/workspace/runs`),
    refetchInterval: (q) => (runBusy(q.state.data?.[0]) ? 2000 : false),
  });
  const latest = runs.data?.[0];
  const run = latest && latest.id !== closed ? latest : undefined;

  // The new pages appear in the sidebar when the run ends.
  const status = run?.status;
  const before = useRef(status);
  useEffect(() => {
    if (before.current === "running" && status !== "running") {
      for (const key of ["boards", "folders", "notebooks", "panes"]) void qc.invalidateQueries({ queryKey: [key, workspaceId] });
    }
    before.current = status;
  }, [status, qc, workspaceId]);

  const close = () => {
    if (!run) return;
    writeLocal(CLOSED_KEY, run.id);
    setClosed(run.id);
  };
  const started = (r: WorkspaceImportRun) => qc.setQueryData<WorkspaceImportRun[]>(runsKey(workspaceId), [r]);

  if (run?.status === "done") return <ImportDone run={run} onAgain={close} />;
  if (run?.status === "running") {
    return (
      <ImportProgress step={{ type: "progress", message: run.message ?? "Starting", done: run.done, total: run.total }}
        note="This can take a few minutes for large boards. It keeps going if you leave this page; the pages appear when it's done." />
    );
  }
  return (
    <div className="stack" style={{ gap: 16 }}>
      {run?.status === "failed" && <ImportFailed run={run} onClose={close} />}
      <ImportSetup workspaceId={workspaceId} sources={sources} waiting={runBusy(latest)} onStarted={started} />
    </div>
  );
}

/** A failed import. The server removes what the import made; until that is complete (`undone`), a new import must wait. */
function ImportFailed({ run, onClose }: { run: WorkspaceImportRun; onClose: () => void }) {
  return (
    <SettingsCard title="The last import failed" actions={run.undone ? <button className="btn" onClick={onClose}>Close</button> : undefined}>
      <p className="error-text" role="alert">{run.error ?? "The import failed."}</p>
      <p className="hint">{run.undone
        ? "Nothing was added. You can try again."
        : <><Spinner /> Plugboard is removing what the import made. Until that is complete, a page whose name ends with “(import not finished)” can show.</>}</p>
    </SettingsCard>
  );
}

function ImportSetup({ workspaceId, sources, waiting, onStarted }: {
  workspaceId: string; sources: SourceWorkspace[]; waiting: boolean; onStarted: (r: WorkspaceImportRun) => void;
}) {
  const run = useApiAction();
  const [sourceId, setSourceId] = useState(sources[0]?.id ?? "");
  const source = sources.find((s) => s.id === sourceId) ?? sources[0];
  const pages = useQuery({
    queryKey: pagesKey(workspaceId, source?.id ?? ""),
    queryFn: () => api.get<SourcePages>(`/workspaces/${workspaceId}/import/workspace/sources/${source!.id}/pages`),
    enabled: !!source,
  });
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [q, setQ] = useState("");
  const [comments, setComments] = useState(true);
  const [files, setFiles] = useState(true);
  const [automations, setAutomations] = useState(true);
  const [busy, setBusy] = useState(false);
  const groups = useMemo(() => (pages.data ? choiceGroups(pages.data, q) : []), [pages.data, q]);
  const shownKeys = groups.flatMap((g) => g.choices.map((c) => c.key));
  const total = pages.data ? pages.data.boards.length + pages.data.notebooks.length + pages.data.panes.length : 0;
  const n = chosen.size;
  const pick = (id: string) => {
    setSourceId(id);
    setChosen(new Set());
    setQ("");
  };

  const submit = async () => {
    if (!pages.data || !source) return;
    setBusy(true);
    // The server answers with the run. The page above then shows the run's progress in place of this form.
    const res = await run(() => api.post<WorkspaceImportRun>(`/workspaces/${workspaceId}/import/workspace`,
      importBody(source.id, pages.data!, chosen, { comments, files, automations })), { failed: "Couldn't start the import" });
    setBusy(false);
    if (res) onStarted(res);
  };

  return (
    <>
      <SettingsCard title="From workspace" description="The workspaces you are a member of. Nothing there changes.">
        <div className="transfer-fields monday-folder">
          <Select value={source?.id ?? ""} onChange={pick} ariaLabel="Workspace to import from" options={sources.map((s) => ({ value: s.id, label: s.name }))} />
        </div>
      </SettingsCard>
      {pages.isLoading ? <Spinner /> : pages.error ? <p className="error-text">{errorMessage(pages.error)}</p> : pages.data && (
        <SettingsCard title="Pages"
          description="Each page you tick comes in as a copy. A board brings its groups, columns, items, subitems and views. Connections between boards you copy together connect the copies. You see only the pages you can open there."
          actions={<span className="hint">{n >= MAX_PAGES ? `${n} chosen, the most at once` : `${n} of ${total} chosen`}</span>}>
          {!total ? <p className="hint">There are no pages you can copy in this workspace.</p> : (
            <>
              <div className="row monday-tools">
                {total > 8 && (
                  <label className="page-search monday-search">
                    <MagnifyingGlassIcon />
                    <input value={q} placeholder="Find pages" aria-label="Find pages" onChange={(e) => setQ(e.target.value)} {...nativeContextMenu} />
                  </label>
                )}
                <button className="btn ghost sm" onClick={() => setChosen((s) => toggled(s, shownKeys, true))}>Select all</button>
                <button className="btn ghost sm" onClick={() => setChosen((s) => toggled(s, shownKeys, false))}>Select none</button>
              </div>
              <div className="ws-import-groups">
                {groups.map((g) => (
                  <div key={g.folder?.id ?? "none"} className="ws-import-group">
                    <label className="row ws-import-folder">
                      <Checkbox checked={groupState(chosen, g)} label={`Select all in ${g.folder?.name ?? "Not in a folder"}`}
                        onChange={(on) => setChosen((s) => toggled(s, g.choices.map((c) => c.key), on))} />
                      <span className="strong">{g.folder?.name ?? "Not in a folder"}</span>
                    </label>
                    <div className="monday-boards">
                      {g.choices.map((c) => (
                        <label key={c.key} className="option-btn monday-board">
                          <Checkbox checked={chosen.has(c.key)} onChange={(on) => setChosen((s) => toggled(s, [c.key], on))} label={`Import ${c.name}`}
                            disabled={!chosen.has(c.key) && n >= MAX_PAGES} />
                          <span className="strong truncate" title={c.name}>{c.name}</span>
                          <span className="hint truncate">{c.detail}{c.private ? " · private" : ""}</span>
                        </label>
                      ))}
                    </div>
                  </div>
                ))}
                {!groups.length && <p className="hint">No pages match.</p>}
              </div>
            </>
          )}
        </SettingsCard>
      )}
      {pages.data && total > 0 && (
        <SettingsCard title="Include">
          <div className="stack tight">
            <label className="row monday-files">
              <Checkbox checked={comments} onChange={setComments} label="Include comments" />
              <span>Comments <span className="hint">· the updates on items</span></span>
            </label>
            <label className="row monday-files">
              <Checkbox checked={files} onChange={setFiles} label="Include files" />
              <span>Files <span className="hint">· copies of the files in Files columns and notebooks; they count toward your storage</span></span>
            </label>
            <label className="row monday-files">
              <Checkbox checked={automations} onChange={setAutomations} label="Include automations" />
              <span>Automations <span className="hint">· copies start off; only of boards whose automations you can manage</span></span>
            </label>
          </div>
          <p className="hint">Not copied: items in the trash, item history, public links and forms, webhooks and connected services. People columns keep only members of this workspace.</p>
        </SettingsCard>
      )}
      {pages.data && total > 0 && (
        <div className="row transfer-actions">
          <button className="btn primary" onClick={submit} disabled={!n || busy || waiting}>
            {busy && <Spinner />} Import {n || ""} {n === 1 ? "page" : "pages"}
          </button>
          {busy && <span className="hint">Starting…</span>}
          {waiting && !busy && <span className="hint">Wait for your last import to finish.</span>}
        </div>
      )}
    </>
  );
}

function ImportDone({ run, onAgain }: { run: WorkspaceImportRun; onAgain: () => void }) {
  const results = run.results ?? [];
  return (
    <div className="stack" style={{ gap: 16 }}>
      <p className="muted">Copied from “{run.source.name}”.</p>
      {results.map((r) => (
        <SettingsCard key={r.id} title={r.name} description={resultLine(r)}
          actions={<Link className="btn" to={pagePath(r)}>Open {r.kind}</Link>}>
          {r.notes.length > 0 && <ul className="monday-notes">{r.notes.map((note, i) => <li key={i}>{note}</li>)}</ul>}
        </SettingsCard>
      ))}
      <div className="row"><button className="btn" onClick={onAgain}>Import more pages</button></div>
    </div>
  );
}
