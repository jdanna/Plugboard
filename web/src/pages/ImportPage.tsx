/** Import (from the user menu): a CSV, XLSX or XLS file into a new board or an existing one. The server reads the file
 *  (`/import/preview`, nothing stored), the page shows its rows and where each column goes (importMapping.ts), and the
 *  import sends the rows back with that mapping. Values a column won't take are left out and listed. The monday.com tab
 *  (`?from=monday`, MondayImport.tsx) brings whole boards over instead. "Another workspace" (`?from=workspace`,
 *  WorkspaceImport.tsx) copies pages from another workspace of the organization; it shows only when the person is a member
 *  of one. */
import { ArrowRightIcon, UploadIcon } from "@radix-ui/react-icons";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { useFolders } from "../board/actions";
import { BoardGroupFields } from "../board/BoardGroupFields";
import { nativeContextMenu } from "../components/ui/menu";
import { Segmented, Select, Spinner } from "../components/ui/primitives";
import { TypeIcon } from "../fields/icons";
import { isImportable, linksBoards } from "../fields/types";
import { useWorkspace } from "../layout/workspace";
import { api, errorMessage } from "../lib/api";
import { refetchBoardLists, useApiAction, useBoard, useConnections, useMeta } from "../lib/hooks";
import { providerOf } from "../lib/integrations";
import { canEditRole, type Board, type ImportPreview, type ImportResult } from "../lib/types";
import { cx, latestRun } from "../lib/util";
import { SettingsCard } from "../settings/Section";
import { defaultMapping, mappingProblems, type Target } from "./importMapping";
import { IntegrationImport } from "./IntegrationImport";
import { MondayImport } from "./MondayImport";
import { WorkspaceImport, useImportSources } from "./WorkspaceImport";

const ACCEPT = ".csv,.tsv,.txt,.xlsx,.xlsm,.xls";
const PREVIEW_ROWS = 8;
const NO_FOLDER = "__none";
const DESTINATIONS = [{ value: "new", label: "A new board" }, { value: "existing", label: "An existing board" }] as const;
const SOURCES = [{ value: "file", label: "Spreadsheet" }, { value: "monday", label: "monday.com" }];
const WORKSPACE = { value: "workspace", label: "Another workspace" };
const INTEGRATION = "integration:";
const MAX_TABS = 4; // more sources than this pick from a list

export function ImportPage() {
  const ws = useWorkspace();
  const [params, setParams] = useSearchParams();
  const meta = useMeta();
  const connections = useConnections(ws?.id);
  // Connections the person may build on whose provider offers imports.
  const importable = (connections.data ?? []).filter((c) => c.usable && !!providerOf(meta.data, c.provider)?.imports.length);
  // The other workspaces the person is a member of: none, and this source is not offered.
  const others = useImportSources(ws?.id, canEditRole(ws?.role));
  const hasOthers = (others.data ?? []).length > 0;
  const sources = [...SOURCES, ...(hasOthers ? [WORKSPACE] : []), ...importable.map((c) => ({ value: INTEGRATION + c.id, label: c.name }))];
  const from = params.get("from") ?? "file";
  const source = from === "monday" || from.startsWith(INTEGRATION) || (from === WORKSPACE.value && hasOthers) ? from : "file";
  const connection = source.startsWith(INTEGRATION) ? importable.find((c) => c.id === source.slice(INTEGRATION.length)) : undefined;
  const provider = providerOf(meta.data, connection?.provider);
  const setSource = (v: string) => setParams((p) => { if (v !== "file") p.set("from", v); else p.delete("from"); return p; }, { replace: true });
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [reading, setReading] = useState(false);
  const [readError, setReadError] = useState("");
  const [result, setResult] = useState<(ImportResult & { name: string }) | null>(null);

  // A second file chosen while the first one is read: only the answer for the latest file counts.
  const reads = useRef(latestRun()).current;
  const read = async (f: File) => {
    if (!ws) return;
    const ticket = reads.start();
    setFile(f);
    setPreview(null);
    setResult(null);
    setReadError("");
    setReading(true);
    const form = new FormData();
    form.append("file", f);
    try {
      const res = await api.upload<ImportPreview>(`/workspaces/${ws.id}/import/preview`, form);
      if (reads.current(ticket)) setPreview(res);
    } catch (e) {
      if (reads.current(ticket)) setReadError(errorMessage(e));
    } finally {
      if (reads.current(ticket)) setReading(false);
    }
  };
  const reset = () => { reads.start(); setFile(null); setPreview(null); setResult(null); setReadError(""); setReading(false); };

  return (
    <div className="page">
      <div className="page-inner transfer-page">
        <div className="page-header"><h1>Import</h1></div>
        <div className="transfer-tabs">{sources.length > MAX_TABS
          ? <Select value={source} onChange={setSource} options={sources} ariaLabel="Import from" className="transfer-select" />
          : <Segmented label="Import from" value={source} onChange={setSource} options={sources} />}</div>
        <p className="muted transfer-lead">{source === "monday"
          ? "Bring boards over from monday.com: each one comes in as a new board, with its groups, items, subitems, columns, files and updates."
          : source === WORKSPACE.value ? "Copy boards, notebooks and panes from another workspace that you are a member of. The copies come into this workspace; the pages there do not change."
          : connection ? `Make a board from ${provider?.label ?? "the service"}'s records in “${connection.name}”: an item per record, linked to it, so its columns stay current. Nothing in ${provider?.label ?? "the service"} changes.`
          : source !== "file" ? ""
          : "Bring rows from a spreadsheet (CSV, Excel .xlsx or .xls) into a new board or one you already have. The first row holds the column names."}</p>
        {!canEditRole(ws?.role) ? <div className="empty">Viewers can't import. Ask a workspace admin to make you a member.</div> : source === "monday" ? (
          ws && <MondayImport workspaceId={ws.id} />
        ) : source === WORKSPACE.value ? (
          ws && <WorkspaceImport key={ws.id} workspaceId={ws.id} sources={others.data ?? []} />
        ) : source !== "file" ? (
          connection && ws ? <IntegrationImport key={connection.id} workspaceId={ws.id} connection={connection} />
            : connections.isLoading ? <Spinner />
            : <div className="empty">This connection isn't there any more, or it's for workspace admins only. Choose another source above.</div>
        ) : result ? (
          <ImportDone result={result} onAgain={reset} />
        ) : (
          <div className="stack" style={{ gap: 16 }}>
            <SettingsCard title="File">
              <DropZone file={file} busy={reading} onFile={read} />
              {readError && <p className="error-text">{readError}</p>}
            </SettingsCard>
            {preview && ws && <ImportSetup key={`${preview.filename}:${file?.lastModified}`} preview={preview} workspaceId={ws.id} onDone={setResult} />}
          </div>
        )}
      </div>
    </div>
  );
}

function DropZone({ file, busy, onFile }: { file: File | null; busy: boolean; onFile: (f: File) => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);
  return (
    <label className={cx("transfer-drop", over && "over")}
      onDragOver={(e) => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)}
      onDrop={(e) => { e.preventDefault(); setOver(false); const f = e.dataTransfer.files[0]; if (f) onFile(f); }}>
      <input ref={input} type="file" accept={ACCEPT} hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) onFile(f); e.target.value = ""; }} />
      {busy ? <Spinner /> : <UploadIcon width={20} height={20} />}
      <span className="strong">{file ? file.name : "Choose a file"}</span>
      <span className="hint">{busy ? "Reading…" : file ? "Drop another file here, or click to choose one" : "or drop it here · CSV, XLSX, XLS"}</span>
    </label>
  );
}

function ImportSetup({ preview, workspaceId, onDone }: { preview: ImportPreview; workspaceId: string; onDone: (r: ImportResult & { name: string }) => void }) {
  const qc = useQueryClient();
  const run = useApiAction();
  const folders = useFolders(workspaceId);
  const meta = useMeta();
  const [sheetIdx, setSheetIdx] = useState(0);
  const sheet = preview.sheets[sheetIdx] ?? preview.sheets[0];
  const [dest, setDest] = useState<"new" | "existing">("new");
  const baseName = preview.filename.replace(/\.[^.]+$/, "") || "Imported";
  // The board's name follows the sheet chosen until it's typed.
  const [typedName, setName] = useState<string | null>(null);
  const name = typedName ?? (preview.sheets.length > 1 ? `${baseName} - ${sheet.name}` : baseName);
  const [folder, setFolder] = useState(NO_FOLDER);
  const [boardId, setBoardId] = useState<string | null>(null);
  const board = useBoard(dest === "existing" ? boardId ?? undefined : undefined);
  const target = dest === "existing" ? board.data ?? null : null;
  const [groupId, setGroupId] = useState<string | null>(null);
  const [mapping, setMapping] = useState<Target[]>(() => defaultMapping(sheet.columns, null, isImportable));
  const [busy, setBusy] = useState(false);

  // A fresh mapping whenever what it maps from or to changes.
  const ready = dest === "new" || !!target;
  useEffect(() => {
    if (ready) setMapping(defaultMapping(sheet.columns, target, isImportable));
  }, [sheet, target?.id, ready]); // eslint-disable-line react-hooks/exhaustive-deps

  const newTypes = useMemo(() => (meta.data?.field_types ?? []).filter((t) => isImportable(t.key) && !linksBoards(t.key))
    .map((t) => ({ value: t.key, label: <span className="row"><TypeIcon type={t.key} /> {t.label}</span> })), [meta.data]);
  const problems = useMemo(() => mappingProblems(mapping, sheet.rows), [mapping, sheet]);
  const grouped = mapping.some((t) => t.target === "group");
  const set = (i: number, t: Target) => setMapping((m) => m.map((x, j) => (j === i ? t : x)));
  const canImport = ready && !Object.keys(problems).length && (dest === "existing" || !!name.trim()) && !busy;

  const submit = async () => {
    setBusy(true);
    const body = {
      ...(dest === "new" ? { board: { name: name.trim(), folder_id: folder === NO_FOLDER ? null : folder } } : { board_id: boardId, group_id: groupId }),
      columns: mapping, rows: sheet.rows,
    };
    const res = await run(() => api.post<ImportResult>(`/workspaces/${workspaceId}/import`, body), { failed: "Couldn't import" });
    setBusy(false);
    if (!res) return;
    void qc.invalidateQueries({ queryKey: ["boards", workspaceId] });
    void qc.invalidateQueries({ queryKey: ["board", res.board_id] });
    refetchBoardLists(qc, res.board_id);
    onDone({ ...res, name: dest === "new" ? name.trim() : target?.name ?? "the board" });
  };

  return (
    <>
      {preview.sheets.length > 1 && (
        <SettingsCard title="Sheet">
          <Select value={String(sheetIdx)} onChange={(v) => setSheetIdx(Number(v))} ariaLabel="Sheet" className="transfer-select"
            options={preview.sheets.map((s, i) => ({ value: String(i), label: `${s.name} · ${s.total.toLocaleString()} rows` }))} />
        </SettingsCard>
      )}
      <SettingsCard title="Into">
        <div className="stack tight">
          <Segmented label="Destination" value={dest} onChange={setDest} options={DESTINATIONS} />
          {dest === "new" ? (
            <div className="transfer-fields">
              <label className="field"><span>Board name</span>
                <input className="input" value={name} onChange={(e) => setName(e.target.value)} {...nativeContextMenu} /></label>
              <label className="field"><span>Folder</span>
                <Select value={folder} onChange={setFolder} ariaLabel="Folder"
                  options={[{ value: NO_FOLDER, label: "No folder" }, ...(folders.data ?? []).map((f) => ({ value: f.id, label: f.name }))]} /></label>
            </div>
          ) : (
            <div className="transfer-fields">
              <BoardGroupFields workspaceId={workspaceId} boardId={boardId} groupId={groupId} onBoard={setBoardId} onGroup={setGroupId}
                groupLabel={grouped ? "Items without a group go to" : "Add items to group"} />
            </div>
          )}
        </div>
      </SettingsCard>
      {ready && (
        <SettingsCard title="Columns" description={`${sheet.columns.length} in the file. Choose where each one goes; new columns can be any type.`}>
          <div className="transfer-map">
            {sheet.columns.map((c, i) => (
              <MapRow key={`${sheet.name}:${i}`} index={i} source={c.name} samples={samples(sheet.rows, i)} target={mapping[i] ?? { target: "skip" }}
                board={target} newTypes={newTypes} problem={problems[i]} onChange={(t) => set(i, t)} />
            ))}
          </div>
        </SettingsCard>
      )}
      {ready && <PreviewTable sheet={sheet} mapping={mapping} board={target} />}
      <div className="row transfer-actions">
        <button className="btn primary" onClick={submit} disabled={!canImport}>
          {busy ? <Spinner /> : null} Import {sheet.rows.length.toLocaleString()} {sheet.rows.length === 1 ? "item" : "items"}
        </button>
        {problems[""] && <span className="hint">{problems[""]}</span>}
        {sheet.total > sheet.rows.length && (
          <span className="hint">The sheet has {sheet.total.toLocaleString()} rows; a board holds up to {sheet.rows.length.toLocaleString()} items, so only the first ones come in.</span>
        )}
      </div>
    </>
  );
}

function samples(rows: unknown[][], i: number): string {
  const out: string[] = [];
  for (const r of rows) {
    const v = r[i];
    if (v !== null && v !== undefined && v !== "") out.push(String(v));
    if (out.length === 3) break;
  }
  return out.join(" · ");
}

function MapRow({ index, source, samples, target, board, newTypes, problem, onChange }: {
  index: number; source: string; samples: string; target: Target; board: Board | null;
  newTypes: { value: string; label: React.ReactNode }[]; problem?: string; onChange: (t: Target) => void;
}) {
  const primary = board?.fields.find((f) => f.is_primary);
  const value = target.target === "field" ? `field:${target.field_id}` : target.target;
  const options = [
    { value: "primary", label: <span className="row"><TypeIcon type="text" /> {board ? primary?.name ?? "Name" : "Item name"}</span> },
    ...(board?.fields ?? []).filter((f) => !f.is_primary && isImportable(f.type))
      .map((f) => ({ value: `field:${f.id}`, label: <span className="row"><TypeIcon type={f.type} icon={f.icon} /> {f.name}</span> })),
    { value: "new", label: "New column…" },
    ...(!board || board.kind === "board" ? [{ value: "group", label: "Group" }] : []),
    { value: "skip", label: <span className="subtle">Don't import</span> },
  ];
  const pick = (v: string) => {
    if (v.startsWith("field:")) onChange({ target: "field", field_id: v.slice(6) });
    else if (v === "new") onChange({ target: "new", name: source, type: newTypes.some((t) => t.value === target.type) ? target.type : "text" });
    else if (v === "primary") onChange({ target: "primary", name: board ? undefined : source });
    else onChange({ target: v as Target["target"] });
  };
  return (
    <div className={cx("transfer-map-row", target.target === "skip" && "skipped")}>
      <div className="transfer-source">
        <div className="strong truncate" title={source}>{source}</div>
        <div className="hint truncate" title={samples}>{samples || "No values"}</div>
      </div>
      <ArrowRightIcon className="transfer-arrow" aria-hidden />
      <div className="transfer-target">
        <Select value={value} onChange={pick} ariaLabel={`Where ${source} goes`} options={options} />
        {target.target === "new" && (
          <>
            <Select value={target.type} onChange={(type) => onChange({ ...target, type })} ariaLabel={`Type of the new column for ${source}`} options={newTypes} />
            <input className="input" value={target.name ?? ""} placeholder="Column name" aria-label={`Name of the new column for ${source}`}
              {...nativeContextMenu} onChange={(e) => onChange({ ...target, name: e.target.value })} />
          </>
        )}
        {target.target === "primary" && !board && (
          <input className="input" value={target.name ?? ""} placeholder="Column name" aria-label="Name of the primary column"
            {...nativeContextMenu} onChange={(e) => onChange({ ...target, name: e.target.value })} />
        )}
        {problem && <span className="error-text transfer-problem" data-index={index}>{problem}</span>}
      </div>
    </div>
  );
}

/** The first rows as they'll come in: only the columns that are imported, under the names they'll have. */
function PreviewTable({ sheet, mapping, board }: { sheet: ImportPreview["sheets"][number]; mapping: Target[]; board: Board | null }) {
  const shown = mapping.map((t, i) => ({ t, i })).filter(({ t }) => t.target !== "skip");
  if (!shown.length) return null;
  const title = (t: Target, i: number) => {
    if (t.target === "group") return "Group";
    if (t.target === "new") return t.name || sheet.columns[i].name;
    if (t.target === "primary") return board ? board.fields.find((f) => f.is_primary)?.name ?? "Name" : t.name || "Name";
    return board?.fields.find((f) => f.id === t.field_id)?.name ?? sheet.columns[i].name;
  };
  return (
    <SettingsCard title="Preview" description={sheet.rows.length > PREVIEW_ROWS ? `The first ${PREVIEW_ROWS} of ${sheet.rows.length.toLocaleString()} items.` : undefined}>
      <div className="transfer-preview">
        <table>
          <thead><tr>{shown.map(({ t, i }) => <th key={i}>{title(t, i)}</th>)}</tr></thead>
          <tbody>
            {sheet.rows.slice(0, PREVIEW_ROWS).map((r, ri) => (
              <tr key={ri}>{shown.map(({ i }) => <td key={i}>{r[i] === null || r[i] === undefined ? "" : String(r[i])}</td>)}</tr>
            ))}
          </tbody>
        </table>
      </div>
    </SettingsCard>
  );
}

function ImportDone({ result, onAgain }: { result: ImportResult & { name: string }; onAgain: () => void }) {
  return (
    <div className="stack" style={{ gap: 16 }}>
      <SettingsCard title={`Imported ${result.created.toLocaleString()} ${result.created === 1 ? "item" : "items"} into ${result.name}`}
        description={result.problem_count ? `${result.problem_count.toLocaleString()} ${result.problem_count === 1 ? "value was" : "values were"} left out because the column couldn't take ${result.problem_count === 1 ? "it" : "them"}.` : "Every value came in."}>
        <div className="row">
          <Link className="btn primary" to={`/boards/${result.board_id}`}>Open board</Link>
          <button className="btn" onClick={onAgain}>Import another file</button>
        </div>
      </SettingsCard>
      {result.problems.length > 0 && (
        <SettingsCard title="Left out" description={result.problem_count > result.problems.length ? `The first ${result.problems.length} of ${result.problem_count.toLocaleString()}.` : undefined}>
          <div className="transfer-preview">
            <table>
              <thead><tr><th>Row</th><th>Column</th><th>Why</th></tr></thead>
              <tbody>{result.problems.map((p, i) => <tr key={i}><td>{p.row + 1}</td><td>{p.column}</td><td>{p.message}</td></tr>)}</tbody>
            </table>
          </div>
          <p className="hint">Rows are numbered as in the file, the header being row 1.</p>
        </SettingsCard>
      )}
    </div>
  );
}
