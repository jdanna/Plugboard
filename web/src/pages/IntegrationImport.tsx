/** Import → a connection (Paddle, QuickBooks…): one of its provider's imports (`ProviderMeta.imports` from /meta) as a new
 *  board, or as more items on a board that links the same kind of record. The person picks which records (statuses, a
 *  start day, leaving archived ones out), what names each item (a text field, "name" when there is one), the lookup columns, subitems, related record columns, groups, and the automations
 *  that keep the board current; a preview shows about how many come in. The server only reads the service (backend
 *  app/integrations/imports.py) and answers as it goes, like the monday.com tab. */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Link } from "react-router";
import { useFolders } from "../board/actions";
import { nativeContextMenu } from "../components/ui/menu";
import { Checkbox, Pill, Segmented, Select, Spinner } from "../components/ui/primitives";
import { linksRecords } from "../fields/types";
import { api, errorMessage } from "../lib/api";
import { useApiAction, useBoard, useBoards, useDebounced, useMeta } from "../lib/hooks";
import { useFilePicker } from "../integrations/GooglePicker";
import { MAX_IMPORT_PICK, type PickedFile, addPicked, fileCount } from "../integrations/picker";
import { ImportChoiceFilter } from "../integrations/ImportChoiceFilter";
import { canPick, chosenFilters, filterContext, importFilters, limitedAccess, limitedFolderHint, providerOf, readableFields, sinceFilter, statusColor } from "../lib/integrations";
import type {
  Connection, EntityMeta, ImportSpecMeta, IntegrationImportEvent, IntegrationImportPreview, IntegrationImportResult, ProviderMeta, RemoteFieldMeta,
} from "../lib/types";
import { SettingsCard } from "../settings/Section";
import { countOf, ImportProgress, ProblemsTable, streamImport } from "./importRun";

const NO_FOLDER = "__none";
const ONE_GROUP = "__one";
const NO_CHILD = "__none";
const LISTED = "__listed"; // items named as the service lists the record (`name_field` null)
const NAME_KINDS: string[] = ["text", "email", "url"]; // fields that can name items (backend imports.NAME_KINDS)
const DESTINATIONS = [{ value: "new", label: "A new board" }, { value: "existing", label: "An existing board" }] as const;

export function IntegrationImport({ workspaceId, connection }: { workspaceId: string; connection: Connection }) {
  const meta = useMeta();
  const provider = providerOf(meta.data, connection.provider);
  const specs = provider?.imports ?? [];
  const [kind, setKind] = useState(specs[0]?.key ?? "");
  const [result, setResult] = useState<IntegrationImportResult | null>(null);
  const spec = specs.find((s) => s.key === kind) ?? specs[0];
  if (!provider || !spec) return <div className="empty">{connection.name} has nothing to import.</div>;
  if (connection.status !== "connected") {
    return <div className="empty">“{connection.name}” needs reconnecting before anything can be imported: a workspace admin can do that in Settings → Integrations.</div>;
  }
  if (result) return <IntegrationDone result={result} onAgain={() => setResult(null)} />;
  return (
    <div className="stack" style={{ gap: 16 }}>
      <SettingsCard title="What to import">
        <div className="import-kinds" role="radiogroup" aria-label="What to import">
          {specs.map((s) => (
            <button key={s.key} type="button" role="radio" aria-checked={s.key === spec.key} className="option-btn import-kind"
              data-active={s.key === spec.key} onClick={() => setKind(s.key)}>
              <span className="strong">{s.label}</span>
              <span className="hint">{s.description}</span>
            </button>
          ))}
        </div>
      </SettingsCard>
      <IntegrationSetup key={spec.key} workspaceId={workspaceId} connection={connection} provider={provider} spec={spec} onDone={setResult} />
    </div>
  );
}

const entityOf = (provider: ProviderMeta, key: string) => provider.entities.find((e) => e.key === key);

function IntegrationSetup({ workspaceId, connection, provider, spec, onDone }: {
  workspaceId: string; connection: Connection; provider: ProviderMeta; spec: ImportSpecMeta; onDone: (r: IntegrationImportResult) => void;
}) {
  const qc = useQueryClient();
  const run = useApiAction();
  const folders = useFolders(workspaceId);
  const entity = entityOf(provider, spec.entity)!;
  const has = (f: ImportSpecMeta["filters"][number]) => spec.filters.includes(f);
  const [statuses, setStatuses] = useState<Set<string>>(() => new Set(spec.default_statuses.length ? spec.default_statuses : entity.statuses.map((s) => s.label)));
  const [since, setSince] = useState("");
  const [active, setActive] = useState(true);
  // A folder of a file service (Dropbox, Google Drive): its upload folder to start with, when the admin's view shows it.
  const [dir, setDir] = useState(() => connection.credentials?.upload_folder ?? "");
  const [recursive, setRecursive] = useState(true);
  // Files chosen in the service's own picker, in place of a folder (an import with the `ids` filter, a connection with a
  // picker). A connection with limited access starts there: it finds no folder that Plugboard did not make.
  const canChoose = has("ids") && canPick(connection);
  const [which, setWhich] = useState<"folder" | "chosen">(() => (canChoose && limitedAccess(connection) ? "chosen" : "folder"));
  const [chosen, setChosen] = useState<PickedFile[]>([]);
  const pick = useFilePicker();
  const byIds = canChoose && which === "chosen";
  const chooseFiles = async () => {
    const files = await pick(connection.id, { multi: true, max: MAX_IMPORT_PICK, title: `Choose files to import from ${provider.label}` });
    if (files) setChosen((have) => addPicked(have, files));
  };
  // The provider's own filters (a GitHub import's repositories): key → what is chosen.
  const extraFilters = importFilters(spec);
  const [extra, setExtra] = useState<Record<string, string[]>>({});
  const [fields, setFields] = useState<Set<string>>(() => new Set(spec.fields));
  const nameable = readableFields(entity).filter((f) => NAME_KINDS.includes(f.kind));
  const [nameField, setNameField] = useState(() => nameable.find((f) => f.key === "name")?.key ?? LISTED);
  const [groupBy, setGroupBy] = useState(spec.group_by[0] ?? ONE_GROUP);
  const [keepGroups, setKeepGroups] = useState(true);
  const [child, setChild] = useState(NO_CHILD);
  const kid = spec.children.find((c) => c.key === child);
  const kidEntity = kid ? entityOf(provider, kid.entity) : undefined;
  const [childFields, setChildFields] = useState<Set<string>>(new Set());
  const [related, setRelated] = useState<Set<string>>(() => new Set(spec.related.map((r) => r.field)));
  const [addNew, setAddNew] = useState(false);
  const [dest, setDest] = useState<"new" | "existing">("new");
  const [name, setName] = useState(spec.label);
  const [folder, setFolder] = useState(NO_FOLDER);
  const [boardId, setBoardId] = useState<string | null>(null);
  const boards = useBoards(workspaceId);
  const board = useBoard(dest === "existing" ? boardId ?? undefined : undefined);
  const [busy, setBusy] = useState(false);
  const [step, setStep] = useState<IntegrationImportEvent | null>(null);

  const grouped = entity.fields.find((f) => f.key === groupBy);
  const byStatus = grouped?.kind === "status";
  const where = useMemo(() => ({
    import: spec.key,
    ...(has("statuses") ? { statuses: entity.statuses.map((s) => s.label).filter((s) => statuses.has(s)) } : {}),
    ...(has("since") && since ? sinceFilter(since) : {}),
    ...(has("active") ? { active } : {}),
    ...(byIds ? { ids: chosen.map((f) => f.id) } : has("folder") ? { folder: dir.trim(), recursive } : {}),
    ...(chosenFilters(extraFilters, extra) ? { extra_filters: chosenFilters(extraFilters, extra) } : {}),
  }), [spec, statuses, since, active, dir, recursive, byIds, chosen, extra]); // eslint-disable-line react-hooks/exhaustive-deps
  const settled = useDebounced(where, 400);
  const preview = useQuery({
    queryKey: ["integration-import-preview", connection.id, settled],
    queryFn: () => api.post<IntegrationImportPreview>(`/workspaces/${workspaceId}/import/integrations/${connection.id}/preview`, settled),
    enabled: (!has("statuses") || !!settled.statuses?.length) && (!("ids" in settled) || !!settled.ids?.length),
    staleTime: 60_000, retry: false,
  });
  // An existing board takes these records only through a column linking them from this connection.
  const linked = board.data?.fields.some((f) => linksRecords(f.type) && f.config.connection_id === connection.id && f.config.entity === spec.entity);
  const statusesOk = !has("statuses") || statuses.size > 0;
  const destOk = dest === "new" ? !!name.trim() : !!linked;
  const canImport = statusesOk && destOk && !busy && preview.data?.count !== 0 && (!byIds || chosen.length > 0);

  const submit = async () => {
    setBusy(true);
    setStep(null);
    const body = {
      ...where, name_field: nameField === LISTED ? null : nameField, fields: [...fields], group_by: groupBy === ONE_GROUP ? null : groupBy, keep_groups: byStatus && keepGroups,
      child: kid?.key ?? null, child_fields: kid ? [...childFields] : [], related: [...related], add_new: addNew && !byIds,
      ...(dest === "new" ? { board: { name: name.trim(), folder_id: folder === NO_FOLDER ? null : folder } } : { board_id: boardId }),
    };
    const res = await run(() => streamImport<IntegrationImportEvent, IntegrationImportResult>(
      `/workspaces/${workspaceId}/import/integrations/${connection.id}`, body, setStep, (e) => e.result!),
    { failed: `Couldn't import from ${connection.name}` });
    setBusy(false);
    setStep(null);
    if (!res) return;
    for (const key of [["boards", workspaceId], ["folders", workspaceId], ["board", res.board_id], ["rows", res.board_id], ["automations", res.board_id]]) {
      void qc.invalidateQueries({ queryKey: key });
    }
    onDone(res);
  };

  const toggle = (set: React.Dispatch<React.SetStateAction<Set<string>>>) => (key: string, on: boolean) =>
    set((s) => { const n = new Set(s); if (on) n.add(key); else n.delete(key); return n; });
  const pickChild = (key: string) => {
    setChild(key);
    setChildFields(new Set(spec.children.find((c) => c.key === key)?.fields ?? []));
  };
  const shown = entity.fields.filter((f) => fields.has(f.key));
  const what = spec.label.toLowerCase();

  return (
    <>
      {(has("statuses") || has("since") || has("active") || has("folder") || canChoose || extraFilters.length > 0) && (
        <SettingsCard title="Which ones">
          <div className="stack tight">
            {has("statuses") && (
              <div className="import-checks" role="group" aria-label="Statuses">
                {entity.statuses.map((s) => (
                  <label key={s.label} className="option-btn import-check">
                    <Checkbox checked={statuses.has(s.label)} onChange={(on) => toggle(setStatuses)(s.label, on)} label={s.label} />
                    <Pill color={s.color}>{s.label}</Pill>
                  </label>
                ))}
              </div>
            )}
            {!statusesOk && <p className="error-text">Choose at least one status.</p>}
            {has("since") && (
              <label className="field import-since"><span>{spec.since_label}</span>
                <input className="input" type="date" value={since} onChange={(e) => setSince(e.target.value)} aria-label={spec.since_label} /></label>
            )}
            {canChoose && (
              <Segmented label="Which files" value={which} onChange={setWhich}
                options={[{ value: "chosen", label: "Files I choose" }, { value: "folder", label: "A folder" }]} />
            )}
            {byIds && (
              <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
                <button className="btn" onClick={() => void chooseFiles()} disabled={busy || chosen.length >= MAX_IMPORT_PICK}>
                  {chosen.length ? "Choose more files" : "Choose files"}
                </button>
                {chosen.length > 0 && <span>{fileCount(chosen.length)} chosen</span>}
                {chosen.length > 0 && <button className="btn ghost sm" onClick={() => setChosen([])} disabled={busy}>Clear</button>}
                <span className="hint">Up to {MAX_IMPORT_PICK} at a time. Each file becomes one item.</span>
              </div>
            )}
            {has("folder") && !byIds && (
              <>
                <label className="field import-since"><span>Folder</span>
                  <input className="input" value={dir} onChange={(e) => setDir(e.target.value)} placeholder="/Clients/Acme (empty: every folder)" maxLength={1000}
                    aria-label="Folder" {...nativeContextMenu} /></label>
                {limitedAccess(connection) && (
                  <p className="hint">{limitedFolderHint(connection, provider.label)} Empty: every file that Plugboard can read there.</p>
                )}
                <label className="row import-toggle">
                  <Checkbox checked={recursive} onChange={setRecursive} label="And its subfolders" />
                  <span>And its subfolders <span className="hint">· new files there come in too when new items are added</span></span>
                </label>
              </>
            )}
            {!byIds && extraFilters.map((f) => (
              <ImportChoiceFilter key={f.key} connectionId={connection.id} filter={f} value={extra[f.key] ?? []} disabled={busy}
                context={filterContext(f, extra)}
                onChange={(v) => setExtra((have) => ({ ...have, [f.key]: v }))} />
            ))}
            {has("active") && (
              <label className="row import-toggle">
                <Checkbox checked={active} onChange={setActive} label={`Only active ${what}`} />
                <span>Only active ones <span className="hint">· leaves out archived or inactive {what}</span></span>
              </label>
            )}
          </div>
        </SettingsCard>
      )}
      <SettingsCard title="Columns" description={`Each item links its ${entity.label.toLowerCase()}; these columns show its details and stay current.`}>
        <label className="field import-name"><span>Name items by</span>
          <Select value={nameField} onChange={setNameField} ariaLabel="Name items by"
            options={[...nameable.map((f) => ({ value: f.key, label: f.label })), { value: LISTED, label: `As ${provider.label} lists them` }]} /></label>
        <FieldChecks fields={readableFields(entity)} chosen={fields} onToggle={toggle(setFields)} />
        {spec.related.length > 0 && (
          <div className="import-related">
            {spec.related.map((r) => (
              <label key={r.field} className="row import-toggle">
                <Checkbox checked={related.has(r.field)} onChange={(on) => toggle(setRelated)(r.field, on)} label={`${r.label} column`} />
                <span>{r.label} column <span className="hint">· links each one's {r.label.toLowerCase()}</span></span>
              </label>
            ))}
          </div>
        )}
      </SettingsCard>
      {spec.children.length > 0 && (
        <SettingsCard title="Subitems">
          <div className="stack tight">
            <Select value={child} onChange={pickChild} ariaLabel="Subitems" className="transfer-select"
              options={[{ value: NO_CHILD, label: "No subitems" }, ...spec.children.map((c) => ({ value: c.key, label: c.label }))]} />
            {kidEntity && <FieldChecks fields={readableFields(kidEntity)} chosen={childFields} onToggle={toggle(setChildFields)} />}
          </div>
        </SettingsCard>
      )}
      <SettingsCard title="Groups">
        <div className="stack tight">
          <Select value={groupBy} onChange={setGroupBy} ariaLabel="Group by" className="transfer-select"
            options={[{ value: ONE_GROUP, label: "One group" },
              ...spec.group_by.map((k) => ({ value: k, label: `By ${entity.fields.find((f) => f.key === k)?.label.toLowerCase() ?? k}` }))]} />
          {byStatus && (
            <label className="row import-toggle">
              <Checkbox checked={keepGroups} onChange={setKeepGroups} label="Keep items in their status's group" />
              <span>Keep items in their status's group <span className="hint">· an automation moves an item when its {entity.label.toLowerCase()}'s status changes</span></span>
            </label>
          )}
        </div>
      </SettingsCard>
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
              <label className="field"><span>Board</span>
                <Select value={boardId} onChange={setBoardId} ariaLabel="Board" placeholder="Choose a board"
                  options={(boards.data ?? []).map((b) => ({ value: b.id, label: b.name }))} /></label>
              {board.data && !linked && (
                <p className="error-text import-dest-hint">{board.data.name} has no column linking {entity.label.toLowerCase()} records from {connection.name}.</p>
              )}
              {board.data && linked && <p className="hint import-dest-hint">Only {what} no item there links yet come in.</p>}
            </div>
          )}
          {!byIds && (
            <label className="row import-toggle">
              <Checkbox checked={addNew} onChange={setAddNew} label={`Add new ${what} as they appear`} />
              <span>Add new {what} as they appear <span className="hint">· an automation adds an item for each new {entity.label.toLowerCase()} in {provider.label}</span></span>
            </label>
          )}
        </div>
      </SettingsCard>
      {(!byIds || chosen.length > 0) && (
        <PreviewCard preview={preview.data} loading={preview.isFetching} error={preview.error} fields={shown} entity={entity} what={what}
          nameField={nameField === LISTED ? null : nameField} />
      )}
      <div className="row transfer-actions">
        <button className="btn primary" onClick={submit} disabled={!canImport}>
          {busy && <Spinner />} Import {preview.data?.count != null ? countOf(preview.data.count, entity.label.toLowerCase()) : what}
        </button>
        {busy && !step && <span className="hint">Starting…</span>}
        {!busy && <span className="hint">Nothing changes in {provider.label}.</span>}
      </div>
      {busy && step && <ImportProgress step={step} note="It keeps going if you leave this page; the board appears when it's done." />}
    </>
  );
}

function FieldChecks({ fields, chosen, onToggle }: { fields: RemoteFieldMeta[]; chosen: Set<string>; onToggle: (key: string, on: boolean) => void }) {
  return (
    <div className="transfer-columns">
      {fields.map((f) => (
        <label key={f.key} className="option-btn transfer-column">
          <Checkbox checked={chosen.has(f.key)} onChange={(on) => onToggle(f.key, on)} label={f.label} /> {f.label}
        </label>
      ))}
    </div>
  );
}

function shownValue(f: RemoteFieldMeta, v: unknown): string {
  if (v === null || v === undefined || v === "") return "";
  if (f.kind === "bool") return v ? "Yes" : "No";
  if (f.kind === "money" && typeof v === "number") return v.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (f.kind === "number" && typeof v === "number") return v.toLocaleString(undefined, { maximumFractionDigits: 2 });
  return String(v);
}

function PreviewCard({ preview, loading, error, fields, entity, what, nameField }: {
  preview?: IntegrationImportPreview; loading: boolean; error: unknown; fields: RemoteFieldMeta[]; entity: EntityMeta; what: string; nameField: string | null;
}) {
  // As the server names items: the field, or the listed name where it's empty.
  const nameOf = (r: IntegrationImportPreview["sample"][number]) => {
    const v = nameField ? r.fields[nameField] : null;
    return v === null || v === undefined || String(v).trim() === "" ? r.name : String(v).trim();
  };
  const count = preview?.count;
  const description = error ? undefined : !preview ? "Reading…"
    : count == null ? `The first ${preview.sample.length} ${what}.`
    : count === 0 ? `No ${what} match.` : `About ${countOf(count, entity.label.toLowerCase())} match${count === 1 ? "es" : ""}${count > preview.sample.length ? `; the first ${preview.sample.length}` : ""}.`;
  return (
    <SettingsCard title="Preview" description={description} actions={loading ? <Spinner /> : undefined}>
      {!!error && <p className="error-text">{errorMessage(error)}</p>}
      {preview && preview.sample.length > 0 && (
        <div className="transfer-preview">
          <table>
            <thead><tr><th>Name</th>{fields.map((f) => <th key={f.key}>{f.label}</th>)}</tr></thead>
            <tbody>
              {preview.sample.map((r) => (
                <tr key={r.id}>
                  <td>{nameOf(r)}</td>
                  {fields.map((f) => (
                    <td key={f.key}>{f.kind === "status"
                      ? r.status && <Pill color={statusColor(entity, r.status)}>{r.status}</Pill>
                      : shownValue(f, r.fields[f.key])}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </SettingsCard>
  );
}

function IntegrationDone({ result, onAgain }: { result: IntegrationImportResult; onAgain: () => void }) {
  return (
    <div className="stack" style={{ gap: 16 }}>
      <SettingsCard title={result.name}
        description={[countOf(result.items, "item"), result.subitems && countOf(result.subitems, "subitem")].filter(Boolean).join(" · ") + " added"}
        actions={<Link className="btn primary" to={`/boards/${result.board_id}`}>Open board</Link>}>
        {result.notes.length > 0 && <ul className="monday-notes">{result.notes.map((n, i) => <li key={i}>{n}</li>)}</ul>}
        <ProblemsTable problems={result.problems} count={result.problem_count} />
      </SettingsCard>
      <div className="row"><button className="btn" onClick={onAgain}>Import more</button></div>
    </div>
  );
}
