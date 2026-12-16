import { Cross2Icon, DragHandleDots2Icon, PlusIcon } from "@radix-ui/react-icons";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Popover } from "radix-ui";
import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { PopoverBox } from "../components/ui/HoverScroll";
import { Field as FormField, Modal, Pill, Select, SwitchRow } from "../components/ui/primitives";
import { useConfirm } from "../components/ui/confirm";
import { useToast } from "../components/ui/toast";
import { FormulaInput } from "./FormulaInput";
import { addOption, OptionDraft } from "./optionDraft";
import { confirmTypeChange } from "./typeChange";
import { IconPicker } from "../fields/IconPicker";
import { TypeIcon } from "../fields/icons";
import { filterInput, hasValue, isTypeLocked, linksBoards, linksRecords } from "../fields/types";
import { api, errorMessage } from "../lib/api";
import { invalidateBoardData, useBoards, useConnections, useMeta } from "../lib/hooks";
import { canWrite, entityOfColumn, holdsRecords, limitedAccess, limitedFolderHint, providerOf, readableFields } from "../lib/integrations";
import { HEADER_STYLES, type Board, type Field, type FieldTypeMeta, type HeaderStyle } from "../lib/types";
import { COLORS, colorStyle, cx, isEnter } from "../lib/util";

const CATEGORY_LABELS: Record<string, string> = {
  basic: "Basic", choice: "Choice", media: "Files", relational: "Relations", computed: "Computed", action: "Actions", system: "System",
  integrations: "Integrations",
};

interface Props {
  board: Board;
  field?: Field | null;
  open: boolean;
  onOpenChange: (o: boolean) => void;
  sampleRowId?: string;
}

export function FieldDialog({ board, field, open, onOpenChange, sampleRowId }: Props) {
  const meta = useMeta();
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const [name, setName] = useState("");
  const [type, setType] = useState("text");
  const [config, setConfig] = useState<Record<string, any>>({});
  const [error, setError] = useState<string | null>(null);
  const [fit, setFit] = useState(false);
  const [header, setHeader] = useState<HeaderStyle>("both");
  const [icon, setIcon] = useState<string | null>(null);
  // The last name the dialog filled in itself; a name the user typed is never replaced.
  const [autoName, setAutoName] = useState("");
  const boards = useBoards(board.workspace_id);
  const optionDraft = useRef("");

  useEffect(() => {
    if (!open) return;
    setError(null);
    setFit(!!field?.fit_width);
    setHeader(field?.header ?? "both");
    setIcon(field?.icon ?? null);
    setAutoName("");
    if (field) {
      setName(field.name);
      setType(field.type);
      const cfg = { ...field.config };
      if ("expression_display" in cfg) cfg.expression = cfg.expression_display ?? cfg.expression;  // formulas: names, not ids
      setConfig(cfg);
    } else {
      setName("");
      setType("text");
      setConfig({});
    }
  }, [open, field]);

  const types = meta.data?.field_types ?? [];
  const typeMeta = types.find((t) => t.key === type);
  const typeLabel = (key: string) => types.find((t) => t.key === key)?.label ?? key;
  const suggestName = (n: string) => {
    if (!name.trim() || name === autoName || types.some((x) => x.label === name)) {
      setName(n);
      setAutoName(n);
    }
  };
  const changeType = (t: string) => {
    const tm = types.find((x) => x.key === t);
    setType(t);
    // Switching between types with options (single and multi select) keeps them, as the server does (`carry_config`).
    if (filterInput(type) === "options" && filterInput(t) === "options") setConfig({ ...(tm?.default_config ?? {}), options: config.options ?? [], auto_create: config.auto_create ?? true });
    else setConfig({ ...(tm?.default_config ?? {}) });
    suggestName(tm?.label ?? "");
  };

  // A new connection is named after the board it points at.
  const targetName = !field && linksBoards(type) ? boards.data?.find((b) => b.id === config.target_board_id)?.name : undefined;
  useEffect(() => {
    if (targetName) suggestName(targetName);
  }, [targetName]); // eslint-disable-line react-hooks/exhaustive-deps

  const save = useMutation({
    mutationFn: async () => {
      const cfg = { ...config };
      delete cfg.expression_display;
      // An option typed into "New option" but not added yet goes in too.
      if (optionDraft.current.trim() && Array.isArray(cfg.options)) cfg.options = addOption(cfg.options, optionDraft.current);
      if (field) {
        if (type !== field.type && !(await confirmTypeChange({ field, type, config: cfg, label: typeLabel, confirm }))) return null;
        // Fitting is each person's own once a column exists (a new column's is everyone's default).
        if (fit !== !!field.fit_width) await api.put(`/fields/${field.id}/width`, { fit_width: fit });
        return api.patch<Field>(`/fields/${field.id}`, { name, config: cfg, header, icon: icon ?? "", ...(type !== field.type ? { type } : {}) });
      }
      return api.post<Field>(`/boards/${board.id}/fields`, { name, type, config: cfg, fit_width: fit, header, icon });
    },
    onSuccess: (f) => {
      // null: the person kept the column's type, so the dialog stays open.
      if (!f) return;
      invalidateBoardData(qc);
      onOpenChange(false);
      toast.info(field ? "Column updated" : `Added “${f.name}”`);
    },
    onError: (e) => setError(errorMessage(e)),
  });

  // Record columns need a connected service the person may use (Settings → Integrations); lookups need a record column.
  const connections = useConnections(board.workspace_id);
  const canLinkRecords = (connections.data ?? []).some((c) => c.usable && c.status === "connected");
  const hasRecordColumn = board.fields.some((f) => linksRecords(f.type));
  const grouped = useMemo(() => {
    const g: Record<string, FieldTypeMeta[]> = {};
    for (const t of types) {
      if (field?.is_primary && !t.can_be_primary) continue;
      if (t.key !== field?.type && ((linksRecords(t.key) && !canLinkRecords) || (t.key === "record_field" && !hasRecordColumn))) continue;
      (g[t.category] ??= []).push(t);
    }
    // A type that links boards (Connection) stands before the types that read through it (Reference).
    for (const list of Object.values(g)) list.sort((a, b) => Number(linksBoards(b.key)) - Number(linksBoards(a.key)));
    return g;
  }, [types, field, canLinkRecords, hasRecordColumn]);

  const lockedType = field && isTypeLocked(field.type);

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      wide
      title={field ? `Edit “${field.name}”` : "Add column"}
      description={typeMeta?.description}
      footer={
        <>
          {error && <span className="error-text" style={{ marginRight: "auto", whiteSpace: "pre-wrap" }}>{error}</span>}
          <button className="btn ghost" onClick={() => onOpenChange(false)}>Cancel</button>
          <button className="btn primary" disabled={!name.trim() || save.isPending} onClick={() => save.mutate()}>
            {field ? "Save" : "Add column"}
          </button>
        </>
      }
    >
      <div className="stack" style={{ gap: 18 }}>
        <FormField label="Name">
          <div className="row">
            <IconPicker type={type} value={icon} onChange={setIcon} />
            <input className="input" value={name} onChange={(e) => setName(e.target.value)} autoFocus placeholder="Column name" />
            <Select value={header} onChange={(v) => setHeader(v as HeaderStyle)} options={HEADER_STYLES} style={{ width: 150, flexShrink: 0 }}
              ariaLabel="Header: what the column's title shows in the table" />
          </div>
        </FormField>
        {!lockedType && (
          <div className="stack" style={{ gap: 8 }}>
            <span className="tag">Type</span>
            {Object.entries(grouped).map(([cat, list]) => (
              <div key={cat} className="row" style={{ flexWrap: "wrap", gap: 6, alignItems: "flex-start" }}>
                <span className="hint" style={{ width: 80, paddingTop: 5 }}>{CATEGORY_LABELS[cat] ?? cat}</span>
                <div className="row" style={{ flexWrap: "wrap", gap: 6, flex: 1 }}>
                  {list.map((t) => (
                    <button key={t.key} className={cx("btn sm", type === t.key && "active")} onClick={() => changeType(t.key)}
                      style={type === t.key ? { borderColor: "rgba(var(--accent-rgb),0.6)", color: "var(--accent)" } : undefined}>
                      <TypeIcon type={t.key} /> {t.label}
                    </button>
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}
        <OptionDraft.Provider value={optionDraft}>
          <ConfigEditor board={board} type={type} config={config} setConfig={setConfig} field={field ?? undefined} sampleRowId={sampleRowId}
            suggestName={suggestName} />
        </OptionDraft.Provider>
        <SwitchRow label="Fit width to content" hint="The column resizes itself to its widest value." checked={fit} onChange={setFit} />
      </div>
    </Modal>
  );
}

function ConfigEditor({ board, type, config, setConfig, field, sampleRowId, suggestName }: {
  board: Board; type: string; config: Record<string, any>; setConfig: (c: Record<string, any>) => void; field?: Field; sampleRowId?: string;
  suggestName: (name: string) => void;
}) {
  const set = (patch: Record<string, any>) => setConfig({ ...config, ...patch });
  switch (type) {
    case "number":
      return (
        <div className="row" style={{ gap: 12, flexWrap: "wrap" }}>
          <FormField label="Format">
            <Select value={config.format ?? "number"} onChange={(v) => set({ format: v, prefix: v === "currency" ? config.prefix || "$" : config.prefix })}
              options={[{ value: "number", label: "Number" }, { value: "currency", label: "Currency" }, { value: "percent", label: "Percent" }]} style={{ width: 160 }} />
          </FormField>
          <FormField label="Decimals">
            <Select value={config.decimals === null || config.decimals === undefined ? "auto" : String(config.decimals)}
              onChange={(v) => set({ decimals: v === "auto" ? null : Number(v) })}
              options={[{ value: "auto", label: "Auto" }, ...[0, 1, 2, 3, 4].map((n) => ({ value: String(n), label: String(n) }))]} style={{ width: 110 }} />
          </FormField>
          <FormField label="Prefix"><input className="input" style={{ width: 90 }} value={config.prefix ?? ""} onChange={(e) => set({ prefix: e.target.value })} /></FormField>
          <FormField label="Suffix"><input className="input" style={{ width: 90 }} value={config.suffix ?? ""} onChange={(e) => set({ suffix: e.target.value })} /></FormField>
        </div>
      );
    case "rating":
      return (
        <FormField label="Maximum">
          <Select value={String(config.max ?? 5)} onChange={(v) => set({ max: Number(v) })} options={[3, 4, 5, 6, 7, 8, 9, 10].map((n) => ({ value: String(n), label: `${n} stars` }))} style={{ width: 160 }} />
        </FormField>
      );
    case "long_text":
      return <SwitchRow label="Content is HTML" hint="The item panel and the large view show the HTML as a page. The large view switches between the page and its text. Text that is already in the column does not change."
        checked={config.html === true} onChange={(v) => set({ html: v })} />;
    case "date":
      return <SwitchRow label="Include time" checked={!!config.include_time} onChange={(v) => set({ include_time: v })} />;
    case "people":
      return (
        <div className="stack">
          <SwitchRow label="Allow multiple people" checked={config.multiple !== false} onChange={(v) => set({ multiple: v })} />
          <SwitchRow label="Show profile pictures only" hint="Hide names in the table; hover a picture to see who it is."
            checked={!!config.avatars_only} onChange={(v) => set({ avatars_only: v })} />
        </div>
      );
    case "single_select":
    case "multi_select":
      return (
        <div className="stack">
          <OptionsEditor options={config.options ?? []} onChange={(options) => set({ options })} />
          <SwitchRow label="Create options on the fly" hint="New values typed into a cell, or sent through the API, become options." checked={config.auto_create !== false} onChange={(v) => set({ auto_create: v })} />
        </div>
      );
    case "button":
      return (
        <div className="stack">
          <div className="row" style={{ gap: 12, flexWrap: "wrap", alignItems: "flex-end" }}>
            <FormField label="Button label"><input className="input" value={config.label ?? "Run"} onChange={(e) => set({ label: e.target.value })} style={{ width: 220 }} /></FormField>
            <ColorPicker value={config.color ?? "teal"} onChange={(color) => set({ color })} />
          </div>
          <SwitchRow label="Ask for confirmation" checked={!!config.confirm} onChange={(v) => set({ confirm: v })} />
          <p className="hint">Clicking emits a <span className="mono">button.clicked</span> event. Use it as an automation trigger, or subscribe a webhook to it (e.g. n8n).</p>
        </div>
      );
    case "connection":
      return <ConnectionConfig board={board} config={config} set={set} editing={!!field} />;
    case "reference":
      return <ReferenceConfig board={board} config={config} set={set} />;
    case "formula":
      return <FormulaConfig board={board} config={config} set={set} field={field} sampleRowId={sampleRowId} />;
    case "subitem_math":
      return <SubitemMathConfig board={board} config={config} set={set} />;
    case "record":
      return <RecordConfig board={board} config={config} set={set} editing={!!field} suggestName={suggestName} />;
    case "record_field":
      return <RecordFieldConfig board={board} config={config} set={set} suggestName={suggestName} />;
    case "file":
      return <FileStorageConfig board={board} config={config} set={set} />;
    default:
      return null;
  }
}

function ColorPicker({ value, onChange }: { value: string; onChange: (c: string) => void }) {
  return (
    <div className="stack" style={{ gap: 6 }}>
      <span className="hint">Color</span>
      <div className="swatches">
        {COLORS.map((c) => <button key={c} className="swatch" style={colorStyle(c)} data-active={value === c} onClick={() => onChange(c)} aria-label={c} />)}
      </div>
    </div>
  );
}

function OptionsEditor({ options, onChange }: { options: { id?: string; label: string; color: string }[]; onChange: (o: any[]) => void }) {
  const [draft, setDraft] = useState("");
  // The dialog's save reads the draft that is on screen.
  const shared = useContext(OptionDraft);
  useEffect(() => {
    if (!shared) return;
    shared.current = draft;
    return () => { shared.current = ""; };
  }, [draft, shared]);
  // Drag by the grip; `drop` is the insertion index (0..length) under the pointer.
  const [dragIdx, setDragIdx] = useState<number | null>(null);
  const [drop, setDrop] = useState<number | null>(null);
  const move = (from: number, to: number) => {
    if (to === from || to === from + 1) return;
    const next = [...options];
    const [o] = next.splice(from, 1);
    next.splice(to > from ? to - 1 : to, 0, o);
    onChange(next);
  };
  const endDrag = () => { setDragIdx(null); setDrop(null); };
  const add = () => {
    if (!draft.trim()) return;
    onChange(addOption(options, draft));
    setDraft("");
  };
  return (
    <div className="stack options-editor" style={{ gap: 6 }}>
      <span className="tag">Options</span>
      {options.map((o, i) => (
        <div key={o.id ?? i} className={cx("row option-edit", dragIdx === i && "dragging", drop === i && "drop-before", drop === i + 1 && i === options.length - 1 && "drop-after")}
          onDragOver={(e) => {
            if (dragIdx === null) return;
            e.preventDefault();
            const r = e.currentTarget.getBoundingClientRect();
            setDrop(e.clientY < r.top + r.height / 2 ? i : i + 1);
          }}
          onDrop={(e) => { e.preventDefault(); if (dragIdx !== null && drop !== null) move(dragIdx, drop); endDrag(); }}>
          {options.length > 1 && (
            <span className="option-grip" draggable title="Drag to reorder (or Alt+↑/↓)" aria-label="Reorder option" tabIndex={0}
              onDragStart={(e) => { e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/x-option", String(i)); e.dataTransfer.setDragImage(e.currentTarget.parentElement!, 12, 16); setDragIdx(i); }}
              onDragEnd={endDrag}
              onKeyDown={(e) => {
                if (!e.altKey || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
                e.preventDefault();
                const grip = e.currentTarget;
                move(i, e.key === "ArrowUp" ? i - 1 : i + 2);
                // Keep focus on the moved option's grip so repeated presses keep moving it.
                const to = Math.max(0, Math.min(options.length - 1, e.key === "ArrowUp" ? i - 1 : i + 1));
                requestAnimationFrame(() => (grip.closest(".options-editor")?.querySelectorAll<HTMLElement>(".option-grip")[to])?.focus());
              }}>
              <DragHandleDots2Icon />
            </span>
          )}
          <Popover.Root>
            <Popover.Trigger asChild>
              <button className="swatch" style={{ ...colorStyle(o.color), flexShrink: 0 }} aria-label="Color" />
            </Popover.Trigger>
            <Popover.Portal>
              <PopoverBox collisionPadding={8} className="popover" sideOffset={4} style={{ minWidth: 0 }}>
                <div className="swatches" style={{ gridTemplateColumns: "repeat(6, 1fr)" }}>
                  {COLORS.map((c) => (
                    <button key={c} className="swatch" style={colorStyle(c)} data-active={o.color === c}
                      onClick={() => onChange(options.map((x, j) => (j === i ? { ...x, color: c } : x)))} aria-label={c} />
                  ))}
                </div>
              </PopoverBox>
            </Popover.Portal>
          </Popover.Root>
          <input className="input" value={o.label} onChange={(e) => onChange(options.map((x, j) => (j === i ? { ...x, label: e.target.value } : x)))} />
          <span className="option-preview"><Pill color={o.color}>{o.label || "…"}</Pill></span>
          <button className="btn ghost icon sm" onClick={() => onChange(options.filter((_, j) => j !== i))} aria-label="Remove option"><Cross2Icon /></button>
        </div>
      ))}
      <div className="row">
        <input className="input" placeholder="New option" value={draft} onChange={(e) => setDraft(e.target.value)} onKeyDown={(e) => isEnter(e) && (e.preventDefault(), add())} />
        <button className="btn" onClick={add}><PlusIcon /> Add</button>
      </div>
    </div>
  );
}

function ConnectionConfig({ board, config, set, editing }: { board: Board; config: Record<string, any>; set: (p: Record<string, any>) => void; editing: boolean }) {
  const boards = useBoards(board.workspace_id);
  return (
    <div className="stack">
      <FormField label="Connect to board" hint={editing ? "The target board can't be changed after creation." : "Rows on this board can link to any rows on the target board."}>
        <Select
          value={config.target_board_id}
          onChange={(v) => !editing && set({ target_board_id: v })}
          options={(boards.data ?? []).map((b) => ({ value: b.id, label: b.id === board.id ? `${b.name} (this board)` : b.name, disabled: editing }))}
          placeholder="Choose a board"
        />
      </FormField>
      <SwitchRow label="Two-way sync" hint="Adds a matching column on the other board. Links show up on both sides and stay in sync."
        checked={config.two_way !== false} onChange={(v) => set({ two_way: v })} />
      <SwitchRow label="Allow multiple links" checked={config.multiple !== false} onChange={(v) => set({ multiple: v })} />
    </div>
  );
}

function RecordConfig({ board, config, set, editing, suggestName }: {
  board: Board; config: Record<string, any>; set: (p: Record<string, any>) => void; editing: boolean; suggestName: (n: string) => void;
}) {
  const meta = useMeta();
  const connections = useConnections(board.workspace_id);
  const usable = (connections.data ?? []).filter((c) => ((c.usable && c.status === "connected") || c.id === config.connection_id)
    && holdsRecords(providerOf(meta.data, c.provider)));
  const chosen = usable.find((c) => c.id === config.connection_id);
  const provider = providerOf(meta.data, chosen?.provider ?? config.provider);
  if (!editing && connections.data && !usable.length) {
    return <p className="hint">No service is connected yet: a workspace admin connects one in Settings → Integrations.</p>;
  }
  return (
    <>
    <div className="row" style={{ gap: 12, flexWrap: "wrap", alignItems: "flex-start" }}>
      <FormField label="Connection">
        <Select value={config.connection_id} disabled={editing} style={{ width: 260 }} placeholder="Choose a connection"
          onChange={(v) => set({ connection_id: v, provider: usable.find((c) => c.id === v)?.provider, entity: undefined })}
          options={usable.map((c) => ({ value: c.id, label: `${providerOf(meta.data, c.provider)?.label ?? c.provider} · ${c.account_name ?? c.name}` }))} />
      </FormField>
      <FormField label="Links a">
        <Select value={config.entity} disabled={editing || !provider} style={{ width: 200 }} placeholder="Choose a kind of record"
          onChange={(v) => { set({ entity: v }); suggestName(`${provider?.entities.find((e) => e.key === v)?.label ?? v}`); }}
          // A kind without a search (a workflow run) cannot start a new column, but an import can make such a column: it shows its kind.
          options={(provider?.entities ?? []).filter((e) => e.searchable || e.key === config.entity).map((e) => ({ value: e.key, label: e.label }))} />
      </FormField>
    </div>
    {/* Under both dropdowns: a hint inside one field made that field taller and pushed the other out of line. */}
    {editing && <p className="hint" style={{ margin: "6px 0 0" }}>The connection and the kind of record can't change after the column is made.</p>}
    </>
  );
}

/** Where a Files column keeps its files: Plugboard (no `storage`), or a connected service that takes files (Dropbox, Google
 *  Drive), in a folder under the connection's own upload folder. Shown only when such a connection can take them, or the
 *  column already uses one (whose connection may be gone since: it can be switched back). */
function FileStorageConfig({ board, config, set }: { board: Board; config: Record<string, any>; set: (p: Record<string, any>) => void }) {
  const meta = useMeta();
  const connections = useConnections(board.workspace_id);
  const storage = config.storage as { connection_id: string; provider?: string; folder?: string; delete_removed?: boolean } | null | undefined;
  const fileKind = (provider: string) => providerOf(meta.data, provider)?.entities.find((e) => e.files && e.uploads)?.key;
  const usable = (connections.data ?? []).filter((c) => {
    const kind = fileKind(c.provider);
    return !!kind && ((c.usable && c.status === "connected" && canWrite(c, kind)) || c.id === storage?.connection_id);
  });
  if (!storage && !usable.length) return null;
  const label = (provider: string | undefined) => providerOf(meta.data, provider)?.label ?? provider ?? "the service";
  const chosen = storage ? usable.find((c) => c.id === storage.connection_id) : undefined;
  const options = [{ value: "plugboard", label: "Plugboard" },
    ...usable.map((c) => ({ value: c.id, label: `${label(c.provider)} · ${c.account_name ?? c.name}` })),
    ...(storage && !chosen ? [{ value: storage.connection_id, label: `${label(storage.provider)} (its connection was removed)` }] : [])];
  const service = label(chosen?.provider ?? storage?.provider);
  return (
    <div className="stack" style={{ gap: 8 }}>
      <div className="row" style={{ gap: 12, flexWrap: "wrap", alignItems: "flex-end" }}>
        <FormField label="Keep files in">
          <Select value={storage?.connection_id ?? "plugboard"} style={{ width: 280 }} options={options}
            onChange={(v) => set({ storage: v === "plugboard" ? null : { connection_id: v, folder: storage?.folder ?? board.name.replace(/[\\/]/g, "-") } })} />
        </FormField>
        {storage && (
          <FormField label="Folder">
            <input className="input" style={{ width: 260 }} value={storage.folder ?? ""} placeholder="Clients/Acme"
              onChange={(e) => set({ storage: { ...storage, folder: e.target.value } })} />
          </FormField>
        )}
      </div>
      {storage && (
        <p className="hint">
          New uploads go to this folder in {service}, under the connection's folder for uploads. Files already in the column stay
          where they are. Plugboard's backups don't include files kept in {service}, and public links never show them.
        </p>
      )}
      {storage && limitedAccess(chosen) && (
        <p className="hint">{limitedFolderHint(chosen, service)} Plugboard makes this folder at the first upload, also when a folder of that name exists already.</p>
      )}
      {storage && (
        <SwitchRow label={`Delete files from ${service} when they're removed from the column`}
          hint={`A file no item holds goes to the ${service} trash after the waiting period for unused files (Server settings → Retention), `
            + `so undo and Plugboard's trash still work until then. Off: Plugboard never deletes anything in ${service}.`}
          checked={!!storage.delete_removed} onChange={(v) => set({ storage: { ...storage, delete_removed: v } })} />
      )}
    </div>
  );
}

function RecordFieldConfig({ board, config, set, suggestName }: {
  board: Board; config: Record<string, any>; set: (p: Record<string, any>) => void; suggestName: (n: string) => void;
}) {
  const meta = useMeta();
  const sources = board.fields.filter((f) => linksRecords(f.type));
  const source = sources.find((f) => f.id === config.record_field_id);
  const entity = entityOfColumn(meta.data, source);
  if (!sources.length) return <p className="hint">Add an integration record column first: this one shows a field of the record it links.</p>;
  return (
    <div className="row" style={{ gap: 12, flexWrap: "wrap" }}>
      <FormField label="Record column">
        <Select value={config.record_field_id} onChange={(v) => set({ record_field_id: v, field: undefined })} style={{ width: 220 }}
          options={sources.map((f) => ({ value: f.id, label: f.name }))} placeholder="Choose a column" />
      </FormField>
      <FormField label="Field">
        <Select value={config.field} disabled={!entity} style={{ width: 220 }} placeholder="Choose a field"
          onChange={(v) => { set({ field: v }); suggestName(`${source?.name ?? ""} ${(entity?.fields.find((x) => x.key === v)?.label ?? v).toLowerCase()}`.trim()); }}
          options={readableFields(entity).map((x) => ({ value: x.key, label: x.label }))} />
      </FormField>
    </div>
  );
}

function ReferenceConfig({ board, config, set }: { board: Board; config: Record<string, any>; set: (p: Record<string, any>) => void }) {
  const connections = board.fields.filter((f) => linksBoards(f.type));
  const conn = connections.find((f) => f.id === config.connection_field_id);
  const target = board.linked_boards.find((b) => b.id === conn?.config.target_board_id);
  if (!connections.length) return <div className="empty">Add a <strong>Connection</strong> column first — references pull values through it.</div>;
  return (
    <div className="stack">
      <FormField label="Through connection">
        <Select value={config.connection_field_id} onChange={(v) => set({ connection_field_id: v, target_field_id: null })}
          options={connections.map((f) => ({ value: f.id, label: f.name }))} placeholder="Choose a Connection column" />
      </FormField>
      {conn && (
        <FormField label={`Column on “${target?.name ?? "connected board"}”`}>
          <Select value={config.target_field_id} onChange={(v) => set({ target_field_id: v })}
            options={(target?.fields ?? []).filter((f) => hasValue(f.type)).map((f) => ({ value: f.id, label: <span className="row"><TypeIcon type={f.type} icon={f.icon} />{f.name}</span> }))}
            placeholder="Choose a column" />
        </FormField>
      )}
      <FormField label="Show" hint="Rollups combine values from all linked rows.">
        <Select value={config.aggregate ?? "list"} onChange={(v) => set({ aggregate: v })} options={[
          { value: "list", label: "All values" }, { value: "unique", label: "Unique values" }, { value: "first", label: "First value" },
          { value: "join", label: "Joined text" }, { value: "count", label: "Count" }, { value: "sum", label: "Sum" },
          { value: "avg", label: "Average" }, { value: "min", label: "Minimum" }, { value: "max", label: "Maximum" },
        ]} style={{ width: 220 }} />
      </FormField>
    </div>
  );
}

const SUBITEM_OPS: { value: string; label: string; kind: "number" | "count" | "text" | "pick" | "date" }[] = [
  { value: "sum", label: "Sum", kind: "number" },
  { value: "avg", label: "Average", kind: "number" },
  { value: "median", label: "Median", kind: "number" },
  { value: "min", label: "Minimum", kind: "number" },
  { value: "max", label: "Maximum", kind: "number" },
  { value: "range", label: "Range (max − min)", kind: "number" },
  { value: "count", label: "Count filled / checked", kind: "count" },
  { value: "count_empty", label: "Count empty / unchecked", kind: "count" },
  { value: "count_all", label: "Count all subitems", kind: "count" },
  { value: "percent", label: "% filled / checked", kind: "count" },
  { value: "concat", label: "Concatenate", kind: "text" },
  { value: "concat_unique", label: "Concatenate unique", kind: "text" },
  { value: "first", label: "First value", kind: "pick" },
  { value: "last", label: "Last value", kind: "pick" },
  { value: "earliest", label: "Earliest date", kind: "date" },
  { value: "latest", label: "Latest date", kind: "date" },
];

function SubitemMathConfig({ board, config, set }: { board: Board; config: Record<string, any>; set: (p: Record<string, any>) => void }) {
  const sub = board.subitems_board;
  if (!sub) return <div className="empty">This board has no subitems yet. Add a subitem to any row, then come back to roll its columns up here.</div>;
  const op = SUBITEM_OPS.find((o) => o.value === (config.aggregate ?? "sum")) ?? SUBITEM_OPS[0];
  return (
    <div className="stack">
      <div className="row" style={{ gap: 12, flexWrap: "wrap", alignItems: "flex-end" }}>
        <FormField label="Subitem column">
          <Select value={config.target_field_id} onChange={(v) => set({ target_field_id: v })} style={{ minWidth: 220 }}
            options={sub.fields.filter((f) => hasValue(f.type)).map((f) => ({ value: f.id, label: <span className="row"><TypeIcon type={f.type} icon={f.icon} />{f.name}</span> }))}
            placeholder="Choose a column" />
        </FormField>
        <FormField label="Operation">
          <Select value={op.value} onChange={(v) => set({ aggregate: v })} options={SUBITEM_OPS.map(({ value, label }) => ({ value, label }))} style={{ width: 240 }} />
        </FormField>
      </div>
      {op.kind === "text" && (
        <FormField label="Separator">
          <input className="input" style={{ width: 110 }} value={config.separator ?? ", "} onChange={(e) => set({ separator: e.target.value })} />
        </FormField>
      )}
      {(op.kind === "number" || op.kind === "count") && (
        <div className="row" style={{ gap: 12, flexWrap: "wrap" }}>
          <FormField label="Decimals">
            <Select value={config.decimals === null || config.decimals === undefined ? "auto" : String(config.decimals)}
              onChange={(v) => set({ decimals: v === "auto" ? null : Number(v) })}
              options={[{ value: "auto", label: "Auto" }, ...[0, 1, 2, 3, 4].map((n) => ({ value: String(n), label: String(n) }))]} style={{ width: 110 }} />
          </FormField>
          <FormField label="Prefix"><input className="input" style={{ width: 90 }} value={config.prefix ?? ""} onChange={(e) => set({ prefix: e.target.value })} /></FormField>
          <FormField label="Suffix"><input className="input" style={{ width: 90 }} value={config.suffix ?? ""} onChange={(e) => set({ suffix: e.target.value })} /></FormField>
        </div>
      )}
      <p className="hint">Recalculates whenever a subitem changes, and works in formulas like any other column.</p>
    </div>
  );
}

function FormulaConfig({ board, config, set, field, sampleRowId }: {
  board: Board; config: Record<string, any>; set: (p: Record<string, any>) => void; field?: Field; sampleRowId?: string;
}) {
  const meta = useMeta();
  const [check, setCheck] = useState<{ ok: boolean; error?: string; preview?: any } | null>(null);
  const expr: string = config.expression ?? "";
  useEffect(() => {
    if (!expr.trim()) {
      setCheck(null);
      return;
    }
    // A check of an older text that answers late must not replace the check of the newer one.
    let gone = false;
    const t = setTimeout(async () => {
      try {
        const res = await api.post<{ ok: boolean; error?: string; preview?: any }>(`/boards/${board.id}/formula/check`, { expression: expr, row_id: sampleRowId, field_id: field?.id });
        if (!gone) setCheck(res);
      } catch (e) {
        if (!gone) setCheck({ ok: false, error: errorMessage(e) });
      }
    }, 300);
    return () => { gone = true; clearTimeout(t); };
  }, [expr, board.id, sampleRowId, field?.id]);
  const status = (
    <>
        {check && (check.ok ? (
          <span className="hint" style={{ color: "var(--accent)" }}>✓ Valid{sampleRowId && check.preview !== undefined ? <> · first row → <strong className="mono">{JSON.stringify(check.preview)}</strong></> : null}</span>
        ) : (
          <span className="error-text">{check.error}</span>
        ))}
    </>
  );
  return (
    <div className="stack">
      <FormulaInput value={expr} onChange={(expression) => set({ expression })} status={status}
        hint="Reference columns with {Column name}. Operators: + - * / ^ %  & (join text)  = != < > and or not"
        placeholder='e.g. ROUND({Qty} * {Price}, 2)  or  IF({Status} = "Done", "✓", DAYS({Due date}, TODAY()) & " days left")'
        columns={board.fields.filter((f) => f.id !== field?.id && hasValue(f.type)).map((f) => ({ key: f.id, label: f.name, token: `{${f.name}}` }))}
        groups={[{ functions: meta.data?.formula_functions ?? [] }]} />
      <div className="row" style={{ gap: 12, flexWrap: "wrap" }}>
        <FormField label="Decimals">
          <Select value={config.decimals === null || config.decimals === undefined ? "auto" : String(config.decimals)}
            onChange={(v) => set({ decimals: v === "auto" ? null : Number(v) })}
            options={[{ value: "auto", label: "Auto" }, ...[0, 1, 2, 3, 4].map((n) => ({ value: String(n), label: String(n) }))]} style={{ width: 110 }} />
        </FormField>
        <FormField label="Prefix"><input className="input" style={{ width: 90 }} value={config.prefix ?? ""} onChange={(e) => set({ prefix: e.target.value })} /></FormField>
        <FormField label="Suffix"><input className="input" style={{ width: 90 }} value={config.suffix ?? ""} onChange={(e) => set({ suffix: e.target.value })} /></FormField>
      </div>
    </div>
  );
}
