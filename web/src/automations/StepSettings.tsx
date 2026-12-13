/** The inputs for a trigger's or action's settings, driven by their declarations in `/meta` (`SettingMeta.type`). */
import { Cross2Icon, PlusIcon } from "@radix-ui/react-icons";
import { useEffect, useState, type ReactNode } from "react";
import { Checkbox, Field as FormField, Select } from "../components/ui/primitives";
import { fieldUI } from "../fields/registry";
import { acceptsUploads, filterInput, hasValue, isClickable, isEditableType, linksBoards, linksRecords } from "../fields/types";
import { useBoard, useBoards, useConnections, useMeta, useNotebooks } from "../lib/hooks";
import { entityOfColumn, limitedFolderHint, providerOf, readableFields, writableConnection } from "../lib/integrations";
import type { Board, Field, SettingMeta } from "../lib/types";
import type { Step } from "./flow";
import { isStructured, pairsOf, pairsValue, pairText, repeatedKeys, samePairs, type Pair } from "./pairs";
import { type ColumnOption, groupedColumns, namedRecordColumn, readsSubitemColumns, takesSubitemRecords } from "./recordColumns";
import { RemoteChoice, choiceContext } from "./RemoteChoice";
import { ScheduleInput } from "./ScheduleInput";
import { TokenInput } from "./TokenInput";
import { optionValueText } from "./valueText";

/** A value for this column can hold line breaks (Long text): its token input is a text box, so Enter adds a line. */
const multiline = (f: Field | undefined) => !!f && !!fieldUI(f.type).formInput?.multiline;

const NONE = "__none__";

/** A key and value list (webhook headers, "Set a column", "Set a field"). The lines are kept as a list (`pairs.ts`), so a
 *  key that another line uses does not merge the two lines; the later line is marked. `used` names the keys of the
 *  other lines, for a select to leave out. */
function PairList({ value, onChange, addLabel, removeLabel, newKey, canAdd = true, keyInput, valueInput }: {
  value: unknown; onChange: (v: Record<string, unknown>) => void; addLabel: string; removeLabel: string;
  newKey: (used: Set<string>) => string; canAdd?: boolean;
  keyInput: (key: string, set: (k: string) => void, used: Set<string>) => ReactNode;
  valueInput: (key: string, value: string, set: (v: string) => void) => ReactNode;
}) {
  const [pairs, setPairs] = useState<Pair[]>(() => pairsOf(value));
  // The step changed elsewhere (another step, an undo): the lines start again from it.
  useEffect(() => { setPairs((p) => (samePairs(p, value) ? p : pairsOf(value))); }, [value]);
  const put = (next: Pair[]) => { setPairs(next); onChange(pairsValue(next)); };
  const twice = repeatedKeys(pairs);
  return (
    <div className="stack" style={{ gap: 6 }}>
      {pairs.map(([k, v], i) => {
        const used = new Set(pairs.filter((_, j) => j !== i).map(([x]) => x).filter(Boolean));
        return (
          <div key={i} className="stack" style={{ gap: 2 }}>
            <div className="row">
              {keyInput(k, (nk) => put(pairs.map((x, j) => (j === i ? [nk, x[1]] : x))), used)}
              {isStructured(v)
                ? <input className="input" style={{ width: 170, flex: 1 }} value={pairText(v)} readOnly title="Set through the API. Remove the line to set it here." />
                : valueInput(k, pairText(v), (nv) => put(pairs.map((x, j) => (j === i ? [x[0], nv] : x))))}
              <button className="btn ghost icon sm" onClick={() => put(pairs.filter((_, j) => j !== i))} aria-label={removeLabel}><Cross2Icon /></button>
            </div>
            {twice.has(i) && <span className="hint" role="status">Used twice: only this last one counts.</span>}
          </div>
        );
      })}
      <div><button className="btn sm" type="button" disabled={!canAdd}
        onClick={() => put([...pairs, [newKey(new Set(pairs.map(([x]) => x))), ""]])}><PlusIcon /> {addLabel}</button></div>
    </div>
  );
}

function ValueInput({ field, value, onChange }: { field?: Field; value: any; onChange: (v: any) => void }) {
  if (field && filterInput(field.type) === "options") {
    return <Select value={value} onChange={onChange} options={(field.config.options ?? []).map((o: any) => ({ value: o.id, label: o.label }))} style={{ width: 170 }} />;
  }
  if (field && filterInput(field.type) === "checkbox") {
    return <Select value={String(value ?? "true")} onChange={(v) => onChange(v === "true")} options={[{ value: "true", label: "Checked" }, { value: "false", label: "Unchecked" }]} style={{ width: 150 }} />;
  }
  return <input className="input" style={{ width: 170, flex: 1 }} value={value ?? ""} onChange={(e) => onChange(e.target.value)} placeholder="Value"
    type={field && filterInput(field.type) === "date" ? "date" : "text"} />;
}

/** What changing `setting` clears when it picks a board: the settings that name things on that board (its group, its columns). */
export function onBoard(settings: SettingMeta[], setting: SettingMeta): Step {
  if (setting.type !== "board") return {} as Step;
  return Object.fromEntries(settings.filter((s) => s.board_key === setting.key || (s.type === "group" && setting.key === "board_id"))
    .map((s) => [s.key, undefined])) as Step;
}

/** The texts a filter value holds (one, or a list). */
const filterTexts = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : typeof v === "string" && v ? [v] : []);

/** `record_filters`: a record-created trigger's own filters of the provider (`filters`: a GitHub import's repositories
 *  and label), each as text (several values separated by commas). An empty filter is left out; no filter: any record. */
export function filtersValue(filters: { key: string; multiple?: boolean }[], texts: Record<string, string>): Record<string, string | string[]> | undefined {
  const out: Record<string, string | string[]> = {};
  for (const f of filters) {
    const values = [...new Set((texts[f.key] ?? "").split(f.multiple ? "," : /\n/).map((x) => x.trim()).filter(Boolean))];
    if (values.length) out[f.key] = f.multiple ? values : values[0];
  }
  return Object.keys(out).length ? out : undefined;
}

function RecordFilters({ setting, value, onChange }: { setting: SettingMeta; value: any; onChange: (v: any) => void }) {
  const filters = (Array.isArray(setting.filters) ? setting.filters : []) as { key: string; label: string; multiple?: boolean }[];
  const current = (value ?? {}) as Record<string, unknown>;
  const texts = Object.fromEntries(filters.map((f) => [f.key, filterTexts(current[f.key]).join(", ")]));
  const put = (key: string, text: string) => onChange(filtersValue(filters, { ...texts, [key]: text }));
  return (
    <FormField label={setting.label} hint="Only new records that match each filter get an item. Empty: any.">
      <div className="stack" style={{ gap: 6 }}>
        {filters.map((f) => (
          <div key={f.key} className="row">
            <span className="hint truncate" style={{ width: 130, flexShrink: 0 }} title={f.label}>{f.label}</span>
            <input className="input" defaultValue={texts[f.key]} placeholder={f.multiple ? "Values, separated by commas" : "A value"}
              onBlur={(e) => { if (e.target.value !== texts[f.key]) put(f.key, e.target.value); }} />
          </div>
        ))}
      </div>
    </FormField>
  );
}

/** A record column picker's options for `Select`: a group heading shows as a tag. */
const columnOptions = (list: ColumnOption[]) => list.map((o) => (o.heading ? { ...o, label: <span className="tag">{o.label}</span> } : o));

/** `subitems`: the automation's trigger fires on subitems, so a remote step may name a record column of the subitems board. */
export function SettingInput({ setting, board, step, value, onChange, subitems = false }: {
  setting: SettingMeta; board: Board; step: Step; value: any; onChange: (v: any) => void; subitems?: boolean;
}) {
  const boards = useBoards(board.workspace_id);
  const notebooks = useNotebooks(setting.type === "notebook" ? board.workspace_id : undefined);
  const targetBoardId = setting.type === "group" ? step.board_id : setting.board_key && setting.board_key !== "$subitems" ? step[setting.board_key] : undefined;
  const target = useBoard(targetBoardId);
  const conn = board.fields.find((f) => f.id === step.connection_field_id);
  const linked = board.linked_boards.find((b) => b.id === conn?.config.target_board_id);
  const editable = (fs: Field[]) => fs.filter((f) => isEditableType(f.type));
  const label = setting.label + (setting.required ? "" : "");
  const meta = useMeta();
  const connections = useConnections(board.workspace_id);
  // Integration steps: the record column a setting names (`record_key`) and the kind of record it links. A subitem
  // trigger's column, and a remote step's in an automation that a subitem starts, can be on the subitems board.
  const recordColumn = namedRecordColumn(board, step[(setting.record_key as string | undefined) ?? "field_id"], readsSubitemColumns(meta.data, step.type, subitems));
  const entity = entityOfColumn(meta.data, recordColumn);
  /** A record column the setting may name: its provider, kinds and needs, and a connection that may change it (`writes`). */
  function fitsRecordSetting(f: Field): boolean {
    const entities = setting.entities as string[] | undefined;
    if (!linksRecords(f.type) || (setting.provider && f.config.provider !== setting.provider) || (entities && !entities.includes(f.config.entity))) return false;
    if (f.id !== value && !writableConnection(setting, connections.data?.find((c) => c.id === f.config.connection_id), f.config.entity)) return false;
    const e = entityOfColumn(meta.data, f);
    return setting.needs === "creatable" ? !!e?.creatable : setting.needs === "updatable" ? !!e?.updatable : true;
  }
  const columnLabel = (f: Field) => {
    const kind = entityOfColumn(meta.data, f)?.label ?? f.config.entity;
    return kind === f.name ? f.name : `${f.name} (${kind})`;
  };
  switch (setting.type) {
    case "field": {
      const all = setting.accepts === "uploads" ? board.fields.filter((f) => acceptsUploads(f.type))
        : step.type === "field_changed" ? board.fields.filter((f) => hasValue(f.type)) : editable(board.fields);
      // `field_types`: only columns of these types (a GitHub step's People column).
      const types = Array.isArray(setting.field_types) ? (setting.field_types as string[]) : null;
      const fields = types ? all.filter((f) => types.includes(f.type)) : all;
      return <FormField label={label}><Select value={value} onChange={onChange} options={fields.map((f) => ({ value: f.id, label: f.name }))} placeholder="Choose a column" /></FormField>;
    }
    case "subitem_field": {
      // A column of the subitems board: the trigger's (any with a value) or a step's to set (editable ones).
      const fs = board.subitems_board?.fields ?? [];
      const options = setting.editable ? editable(fs) : fs.filter((f) => hasValue(f.type));
      if (!board.subitems_board) return <p className="hint">Subitem columns appear once the board has subitems.</p>;
      return <FormField label={label}><Select value={value} onChange={onChange} options={options.map((f) => ({ value: f.id, label: f.name }))} placeholder="Choose a subitem column" /></FormField>;
    }
    case "record_column": {
      const options = board.fields.filter(fitsRecordSetting);
      // In an automation that a subitem starts, a remote step lists the subitems board's record columns too, in their own group.
      const subFits = takesSubitemRecords(meta.data?.actions.find((a) => a.key === step.type), subitems) ? (board.subitems_board?.fields ?? []).filter(fitsRecordSetting) : [];
      const subOptions = subFits.length ? subFits : null;
      const any = options.length + (subOptions?.length ?? 0) > 0;
      return (
        <FormField label={label} hint={any ? undefined : setting.writes && board.fields.some((f) => linksRecords(f.type) && (!setting.provider || f.config.provider === setting.provider))
          ? "This board's record columns of this kind come through connections that can't change them (read-only, or their credentials don't allow it)."
          : "Add an integration record column of the right kind to this board first."}>
          <Select value={value} onChange={onChange} options={columnOptions(groupedColumns(options, subOptions, columnLabel))} placeholder="Choose a record column" />
        </FormField>
      );
    }
    case "subitem_record_column": {
      // A record column of the subitems board: a subitem trigger's (its kind of record narrowed as `record_column`'s).
      if (!board.subitems_board) return <p className="hint">Subitem record columns appear once the board has subitems.</p>;
      const options = board.subitems_board.fields.filter(fitsRecordSetting);
      return (
        <FormField label={label} hint={options.length ? undefined : "Add an integration record column of the right kind to the subitems first."}>
          <Select value={value} onChange={onChange} options={options.map((f) => ({ value: f.id, label: columnLabel(f) }))} placeholder="Choose a subitem record column" />
        </FormField>
      );
    }
    case "record_event": {
      const exclude = (setting.exclude ?? []) as string[];
      return (
        <FormField label={label}>
          <Select value={value || "any"} onChange={onChange} disabled={!entity}
            options={[{ value: "any", label: "Changed in any way" },
              ...(entity?.events ?? []).filter((e) => !exclude.includes(e.key)).map((e) => ({ value: e.key, label: e.label }))]} />
        </FormField>
      );
    }
    case "remote_values": {
      if (!entity) return setting.mode === "create" ? <p className="hint">Choose a record column to see the fields to fill in.</p> : null;
      const writable = entity.fields.filter((f) => f.writable);
      const values = (value ?? {}) as Record<string, string>;
      const placeholder = (f?: { hint: string; kind: string }) => f?.hint || (f?.kind === "date" ? "YYYY-MM-DD, {Date} or {$today+30}" : undefined);
      if (setting.mode === "create") {
        // Creating: every field the step can set is listed to fill in, the ones a new record needs first; empty ones are left out.
        const listed = [...writable.filter((f) => f.required), ...writable.filter((f) => !f.required)];
        const empty = listed.filter((f) => f.required && !values[f.key]?.trim());
        const put = (key: string, v: string) => onChange(Object.fromEntries(listed.map((f) => [f.key, f.key === key ? v : values[f.key] ?? ""]).filter(([, x]) => x !== "")));
        return (
          <FormField label={label} hint={empty.length ? `Needs ${empty.map((f) => f.label).join(", ")}.` : "Fields left empty aren't sent."}>
            <div className="stack" style={{ gap: 6 }}>
              {listed.map((f) => (
                <div key={f.key} className="row">
                  <span className="truncate" style={{ width: 140, flexShrink: 0 }} title={f.label}>{f.label}{f.required && <span className="hint"> *</span>}</span>
                  <TokenInput value={values[f.key] ?? ""} onChange={(nv) => put(f.key, nv)} fields={board.fields} boards={board.linked_boards} placeholder={placeholder(f)} ariaLabel={f.label} />
                </div>
              ))}
            </div>
          </FormField>
        );
      }
      return (
        <FormField label={label}>
          <PairList value={values} onChange={onChange} addLabel="Set a field" removeLabel="Remove value"
            canAdd={Object.keys(values).length < writable.length}
            newKey={(used) => writable.find((f) => !used.has(f.key))?.key ?? ""}
            keyInput={(k, set, used) => <Select value={k} onChange={set} style={{ width: 180 }}
              options={writable.map((f) => ({ value: f.key, label: f.label, disabled: used.has(f.key) }))} />}
            valueInput={(k, v, set) => <TokenInput value={v} onChange={set} fields={board.fields} boards={board.linked_boards}
              placeholder={placeholder(writable.find((f) => f.key === k))} ariaLabel={writable.find((f) => f.key === k)?.label ?? "Value"} />} />
        </FormField>
      );
    }
    case "remote_lines": {
      if (!entity?.lines.length) return null;
      const cfg = (value ?? {}) as { source?: string; values?: Record<string, string> };
      const source = cfg.source ?? "single";
      const fields = source === "subitems" ? board.subitems_board?.fields ?? [] : board.fields;
      const put = (patch: Partial<typeof cfg>) => onChange({ source, values: cfg.values ?? {}, ...patch });
      return (
        <FormField label={label} hint={source === "subitems" ? "One line per subitem; {tokens} name the subitem's columns." : undefined}>
          <div className="stack" style={{ gap: 6 }}>
            <Select value={source} onChange={(v) => put({ source: v })}
              options={[{ value: "single", label: "One line" }, { value: "subitems", label: "One line per subitem", disabled: !board.subitems_board }]} style={{ width: 220 }} />
            {entity.lines.map((f) => (
              <div key={f.key} className="row">
                <span className="hint truncate" style={{ width: 130, flexShrink: 0 }} title={f.label}>{f.label}</span>
                <TokenInput value={cfg.values?.[f.key] ?? ""} fields={fields} boards={board.linked_boards} placeholder={f.hint || undefined} ariaLabel={f.label}
                  onChange={(nv) => put({ values: { ...(cfg.values ?? {}), [f.key]: nv } })} />
              </div>
            ))}
          </div>
        </FormField>
      );
    }
    case "remote_field": {
      const kinds = setting.kinds as string[] | undefined;
      const fields = readableFields(entity).filter((f) => !kinds || kinds.includes(f.kind));
      return (
        <FormField label={label}>
          <Select value={value || NONE} onChange={(v) => onChange(v === NONE ? null : v)} disabled={!entity}
            options={[{ value: NONE, label: (setting.empty as string | undefined) ?? "—" }, ...fields.map((f) => ({ value: f.key, label: f.label }))]} />
        </FormField>
      );
    }
    case "record_links": {
      // A record column on this board for each related record the entity names, through the same connection.
      if (!entity?.links.length) return null;
      const map = (value ?? {}) as Record<string, string>;
      const put = (key: string, v: string) => onChange(Object.fromEntries(Object.entries({ ...map, [key]: v }).filter(([, x]) => x !== NONE)));
      return (
        <FormField label={label}>
          <div className="stack" style={{ gap: 6 }}>
            {entity.links.map((l) => {
              const cols = board.fields.filter((f) => linksRecords(f.type) && f.config.entity === l.entity && f.config.connection_id === recordColumn?.config.connection_id);
              return (
                <div key={l.field} className="row">
                  <span className="hint truncate" style={{ width: 130, flexShrink: 0 }} title={l.label}>{l.label}</span>
                  <Select value={map[l.field] || NONE} onChange={(v) => put(l.field, v)} style={{ flex: 1, minWidth: 0 }}
                    options={[{ value: NONE, label: cols.length ? "Don't link" : `No ${l.label.toLowerCase()} column` }, ...cols.map((f) => ({ value: f.id, label: f.name }))]} />
                </div>
              );
            })}
          </div>
        </FormField>
      );
    }
    case "remote_choice": {
      // The connection is a setting of the step (Slack's), or the connection of the record column it names (GitHub's labels).
      const key = String(setting.connection_key ?? "connection_id");
      const column = [...board.fields, ...(board.subitems_board?.fields ?? [])].find((f) => f.id === step[key]);
      const connectionId = column ? (column.config?.connection_id as string | undefined) : step[key];
      return (
        <FormField label={label} hint={setting.help ?? undefined}>
          <RemoteChoice connectionId={connectionId} kind={setting.choices as string | undefined}
            value={value} onChange={onChange} placeholder={setting.placeholder ?? undefined} context={choiceContext(setting, step)} />
        </FormField>
      );
    }
    case "record_filters":
      return <RecordFilters setting={setting} value={value} onChange={onChange} />;
    case "integration": {
      // The chosen one stays listed when it needs reconnecting (or the reader can't build on it), so the step doesn't look empty.
      const options = (connections.data ?? []).filter((c) => (c.id === value || (c.usable && c.status === "connected" && writableConnection(setting, c)))
        && (!setting.provider || c.provider === setting.provider));
      const chosen = options.find((c) => c.id === value);
      const hint = !options.length ? "No usable connection: a workspace admin connects one in Settings → Integrations."
        : value && !chosen && connections.data ? "Its connection was removed: choose another."
        : chosen && chosen.status !== "connected" ? "This connection needs reconnecting (Settings → Integrations): the step fails until then." : undefined;
      return (
        <FormField label={label} hint={hint}>
          <Select value={value} onChange={onChange} placeholder="Choose a connection"
            options={options.map((c) => ({ value: c.id, label: `${providerOf(meta.data, c.provider)?.label ?? c.provider} · ${c.account_name ?? c.name}` }))} />
        </FormField>
      );
    }
    case "button_field":
      return <FormField label={label}><Select value={value} onChange={onChange} options={board.fields.filter((f) => isClickable(f.type)).map((f) => ({ value: f.id, label: f.name }))} placeholder={board.fields.some((f) => isClickable(f.type)) ? "Choose a button" : "Add a Button column first"} /></FormField>;
    case "value": {
      const f = board.fields.find((x) => x.id === step.field_id) ?? board.subitems_board?.fields.find((x) => x.id === step.field_id);
      return <FormField label={label} hint="Leave empty to match any change."><ValueInput field={f} value={value} onChange={onChange} /></FormField>;
    }
    case "board":
      return <FormField label={label}><Select value={value} onChange={onChange} placeholder="Choose a board"
        options={(boards.data ?? []).filter((b) => !(setting.exclude_self && b.id === board.id)).map((b) => ({ value: b.id, label: b.id === board.id ? `${b.name} (this board)` : b.name }))} /></FormField>;
    case "notebook":
      return <FormField label={label}><Select value={value} onChange={onChange} placeholder="Choose a notebook"
        options={(notebooks.data ?? []).map((n) => ({ value: n.id, label: n.name }))} /></FormField>;
    case "group":
      return <FormField label={label}><Select value={value || NONE} onChange={(v) => onChange(v === NONE ? null : v)} options={[{ value: NONE, label: "First group" }, ...(target.data?.groups ?? []).map((g) => ({ value: g.id, label: g.name }))]} /></FormField>;
    case "group_here":
      return (
        <FormField label={label}>
          <Select value={value || NONE} onChange={(v) => onChange(v === NONE ? null : v)}
            options={[...(setting.required ? [] : [{ value: NONE, label: "Any group" }]), ...board.groups.map((g) => ({ value: g.id, label: g.name }))]}
            placeholder="Choose a group" />
        </FormField>
      );
    case "schedule":
      return <FormField label={label}><ScheduleInput value={value} onChange={onChange} minMinutes={setting.min_minutes as number | undefined} /></FormField>;
    case "toggle":
      // A provider's toggle for some kinds of record only (`entities`: QuickBooks' new services, for invoices and estimates).
      if (setting.entities && !(setting.entities as string[]).includes(entity?.key ?? "")) return null;
      return (
        <label className="row check-row">
          <Checkbox checked={value ?? setting.default ?? false} onChange={onChange} />
          {setting.label}
        </label>
      );
    case "plain_text": { // read as typed (no tokens): a Dropbox or Google Drive folder
      // A connection with limited access (Google Drive's `drive.file`) sees only the folders Plugboard made.
      const limited = limitedFolderHint(connections.data?.find((c) => c.id === recordColumn?.config.connection_id),
        providerOf(meta.data, recordColumn?.config.provider)?.label ?? "the service");
      return (
        <FormField label={label} hint={[setting.help, limited].filter(Boolean).join(" ") || undefined}>
          <input className="input" value={value ?? ""} placeholder={setting.placeholder ?? undefined} maxLength={1000} onChange={(e) => onChange(e.target.value || undefined)} />
        </FormField>
      );
    }
    case "select": {
      const labels = (setting.labels ?? {}) as Record<string, string>;
      return <FormField label={label}><Select value={value ?? setting.options?.[0]} onChange={onChange} options={(setting.options ?? []).map((o) => ({ value: o, label: labels[o] ?? o }))} /></FormField>;
    }
    case "template":
    case "template_long": {
      if (setting.key === "body" && step.type === "send_webhook" && (step.body_mode ?? "row") === "row") return null;
      const f = setting.key === "value" ? (board.fields.find((x) => x.id === step.field_id) ?? linked?.fields.find((x) => x.id === step.field_id)
        ?? board.subitems_board?.fields.find((x) => x.id === step.field_id)) : undefined;
      return (
        <FormField label={label} hint={!f ? setting.help ?? undefined : filterInput(f.type) === "options" ? `Use an option label: ${(f.config.options ?? []).map((o: any) => o.label).join(", ")}` : filterInput(f.type) === "checkbox" ? "true or false" : linksBoards(f.type) ? "Row titles or ids, comma-separated" : undefined}>
          <TokenInput value={optionValueText(f, value ?? "")} onChange={onChange} fields={board.fields} boards={board.linked_boards} multiline={setting.type === "template_long" || multiline(f)} mentions={!!setting.mentions}
            placeholder={setting.key === "url" ? "https://n8n.example.com/webhook/…" : step.type === "send_webhook" ? '{"name": "{Name}", "status": "{Status}"}'
              : step.type === "add_to_notebook" ? "Markdown: - **{Name}** is {Status}" : setting.placeholder ?? undefined} />
        </FormField>
      );
    }
    case "keyvalue":
      return (
        <FormField label={label}>
          <PairList value={value} onChange={onChange} addLabel="Header" removeLabel="Remove header" newKey={() => ""}
            keyInput={(k, set) => <input className="input" style={{ width: 180 }} value={k} placeholder="Header" aria-label="Header name" onChange={(e) => set(e.target.value)} />}
            valueInput={(k, v, set) => <TokenInput value={v} placeholder="Value" fields={board.fields} boards={board.linked_boards} onChange={set}
              ariaLabel={k.trim() ? `Value of ${k.trim()}` : "Header value"} />} />
        </FormField>
      );
    case "values": {
      const fields = setting.board_key === "$subitems" ? board.subitems_board?.fields ?? [] : target.data?.fields ?? [];
      if (setting.board_key === "$subitems" && !board.subitems_board) return <p className="hint">Subitem columns appear once the board has subitems; the new subitem's name can be set via “Name”.</p>;
      return (
        <FormField label={label}>
          <PairList value={value} onChange={onChange} addLabel="Set a column" removeLabel="Remove value" canAdd={!!fields.length}
            newKey={(used) => editable(fields).find((f) => !used.has(f.id))?.id ?? ""}
            keyInput={(k, set, used) => <Select value={k} onChange={set} style={{ width: 180 }}
              options={editable(fields).map((f) => ({ value: f.id, label: f.name, disabled: used.has(f.id) }))} />}
            valueInput={(k, v, set) => <TokenInput value={v} onChange={set} fields={board.fields} boards={board.linked_boards}
              multiline={multiline(fields.find((f) => f.id === k))} rows={3} ariaLabel={fields.find((f) => f.id === k)?.name ?? "Value"} />} />
        </FormField>
      );
    }
    case "connection_field": {
      const options = board.fields.filter((f) => linksBoards(f.type) && (step.type !== "create_row" || !step.board_id || f.config.target_board_id === step.board_id));
      return <FormField label={label}><Select value={value || NONE} onChange={(v) => onChange(v === NONE ? null : v)} options={[...(setting.required ? [] : [{ value: NONE, label: "—" }]), ...options.map((f) => ({ value: f.id, label: f.name }))]} placeholder="Choose a Connection column" /></FormField>;
    }
    case "linked_field":
      return <FormField label={label}><Select value={value} onChange={onChange} options={editable(linked?.fields ?? []).map((f) => ({ value: f.id, label: f.name }))} placeholder={linked ? "Choose a column" : "Choose a connection first"} /></FormField>;
    default:
      return null;
  }
}
