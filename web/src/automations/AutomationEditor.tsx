import { ArrowDownIcon, ArrowLeftIcon, ArrowRightIcon, ArrowUpIcon, CopyIcon, PlusIcon, TrashIcon } from "@radix-ui/react-icons";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { FilterEditor, GROUP } from "../board/Toolbar";
import { useConfirm } from "../components/ui/confirm";
import type { MenuEntry } from "../components/ui/menu";
import { Field as FormField, Modal, Select } from "../components/ui/primitives";
import { useToast } from "../components/ui/toast";
import { MdiIcon } from "../fields/icons";
import { filterFields, filterInput } from "../fields/types";
import { api, errorMessage } from "../lib/api";
import { useConnections, useMeta } from "../lib/hooks";
import { stepAvailable } from "../lib/integrations";
import type { Automation, Board, Filter } from "../lib/types";
import { colorStyle } from "../lib/util";
import {
  afterRemoving, BRANCH, canMove, draftKey, flowIssues, insertStep, isBranch, isPathAddr, laneAt, MAX_PATHS, moveStep, removeStep, stepAt, stepsBefore, updateStep,
  walkSteps, type Addr, type BranchPath, type Step,
} from "./flow";
import { FlowCanvas, pathColor, selectionKey, useDescribe, type AddKind, type Selection } from "./FlowCanvas";
import { onBoard, SettingInput } from "./StepSettings";
import { EarlierStepsContext, RecordTokensContext, SubitemTokensContext, recordTriggers } from "./TokenInput";

const NEW_ACTION: Step = { type: "set_field" };
const newPath = (): BranchPath => ({ name: "", conditions: [], actions: [] });

export function AutomationEditor({ board, automation, open, onOpenChange }: {
  board: Board; automation: Automation | null; open: boolean; onOpenChange: (o: boolean) => void;
}) {
  const confirm = useConfirm();
  // The editor's state lives in the dialog's content, which closing discards: EditorBody says here when it holds changes.
  const edited = useRef(false);
  /** Escape, a click outside and Cancel close the dialog only after a confirm when there are unsaved changes. */
  const close = async () => {
    if (edited.current && !(await confirm({ title: "Discard your changes?", confirm: "Discard", danger: true,
      description: "The changes to this automation are not saved." }))) return;
    edited.current = false;
    onOpenChange(false);
  };
  const saved = () => {
    edited.current = false;
    onOpenChange(false);
  };
  return (
    <Modal open={open} onOpenChange={(o) => (o ? onOpenChange(true) : void close())} className="flow-dialog" title={automation ? "Edit automation" : "New automation"}
      description="Runs top to bottom, from the trigger. A branch sends each item down the first path it matches. Text accepts {Column} tokens.">
      <EditorBody board={board} automation={automation} onCancel={() => void close()} onSaved={saved} onEdited={(v) => { edited.current = v; }} />
    </Modal>
  );
}

function EditorBody({ board, automation, onCancel, onSaved, onEdited }: {
  board: Board; automation: Automation | null; onCancel: () => void; onSaved: () => void; onEdited: (edited: boolean) => void;
}) {
  const meta = useMeta();
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const describe = useDescribe(board);
  const [name, setName] = useState(automation?.name ?? "");
  // A new automation starts blank: no trigger chosen, no steps.
  const [trigger, setTrigger] = useState<Step>(automation?.trigger ?? { type: "" });
  const [conditions, setConditions] = useState<Filter[]>(automation?.conditions ?? []);
  const [steps, setSteps] = useState<Step[]>(automation?.actions ?? []);
  const [selected, setSelected] = useState<Selection | null>("trigger");
  const [error, setError] = useState<string | null>(null);

  const autoName = (() => {
    const first = walkSteps(steps).next().value;
    if (!first) return "Untitled automation";
    const d = describe.step(first);
    return d.detail ? `${d.label} · ${d.detail}` : d.label;
  })();
  const issueList = useMemo(() => flowIssues(meta.data, trigger, steps), [meta.data, trigger, steps]);
  const issues = useMemo(() => new Set(issueList.map((i) => i.key)), [issueList]);
  // What it held when it opened, to tell the dialog whether closing would lose changes.
  const draft = draftKey({ name, trigger, conditions, steps });
  const [opened] = useState(draft);
  const isEdited = draft !== opened;
  useEffect(() => { onEdited(isEdited); }, [isEdited]); // eslint-disable-line react-hooks/exhaustive-deps
  // A trigger firing on subitems: text may name the subitem's columns, and the subitem steps are offered.
  const onSubitems = !!meta.data?.triggers.find((t) => t.key === trigger.type)?.subitems;
  const earlier = useMemo(() => new Set(Array.isArray(selected) ? stepsBefore(steps, selected).map((s) => s.type) : []), [steps, selected]);
  const subitemTokens = useMemo(() => (onSubitems ? board.subitems_board?.fields ?? [] : null), [onSubitems, board.subitems_board]);
  // A trigger whose runs a record of a service starts: text may name the record ({$record.id}).
  const onRecord = useMemo(() => recordTriggers(meta.data).has(trigger.type), [meta.data, trigger.type]);

  const save = useMutation({
    mutationFn: () => {
      const body = { name: name.trim() || autoName, trigger, conditions, actions: steps };
      return automation ? api.patch(`/automations/${automation.id}`, body) : api.post(`/boards/${board.id}/automations`, { ...body, enabled: true });
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["automations", board.id] });
      qc.invalidateQueries({ queryKey: ["board", board.id] });
      toast.info(automation ? "Automation saved" : "Automation created");
      onSaved();
    },
    onError: (e) => setError(errorMessage(e)),
  });

  /** Save, unless a node misses a required setting: then select the first such node (the canvas scrolls to it) and say so. */
  const submit = () => {
    const first = issueList[0];
    if (first) {
      setSelected(first.at);
      setError(issueList.length > 1 ? `${issueList.length} marked parts need a setting. Complete them before you save.`
        : first.at !== "trigger" ? "The marked step needs a setting. Complete it before you save."
        : trigger.type ? "The trigger needs a setting. Complete it before you save." : "Choose a trigger before you save.");
      return;
    }
    setError(null);
    save.mutate();
  };

  const add = (lane: Addr, index: number, kind: AddKind) => {
    const step: Step = kind === "branch" ? { type: BRANCH, paths: [newPath()], otherwise: [] } : { ...NEW_ACTION };
    setSteps((s) => insertStep(s, lane, index, step));
    setSelected(kind === "branch" ? [...lane, index, 0] : [...lane, index]);
  };
  const remove = async (at: Addr) => {
    const step = stepAt(steps, at);
    const inside = step && isBranch(step) ? [...walkSteps([step])].length : 0;
    if (inside && !(await confirm({ title: "Delete this branch?", confirm: "Delete", danger: true,
      description: `Its paths and the ${inside} step${inside === 1 ? "" : "s"} on them go too.` }))) return;
    setSteps((s) => removeStep(s, at));
    setSelected(afterRemoving(at) ?? "conditions");
  };
  const editBranch = (at: Addr, fn: (paths: BranchPath[]) => BranchPath[]) => setSteps((s) => updateStep(s, at, (b) => ({ ...b, paths: fn(b.paths ?? []) })));
  const addPath = (at: Addr) => {
    const count = (stepAt(steps, at)?.paths ?? []).length;
    editBranch(at, (paths) => [...paths, newPath()]);
    setSelected([...at, count]);
  };
  const removePath = async (pathAt: Addr) => {
    const branchAt = pathAt.slice(0, -1);
    const p = pathAt[pathAt.length - 1];
    const inside = [...walkSteps(laneAt(steps, pathAt) ?? [])].length;
    if (inside && !(await confirm({ title: "Delete this path?", confirm: "Delete", danger: true,
      description: `The ${inside} step${inside === 1 ? "" : "s"} on it go too.` }))) return;
    editBranch(branchAt, (paths) => paths.filter((_, q) => q !== p));
    setSelected(branchAt);
  };
  const movePath = (pathAt: Addr, d: -1 | 1) => {
    const branchAt = pathAt.slice(0, -1);
    const p = pathAt[pathAt.length - 1];
    editBranch(branchAt, (paths) => {
      const next = [...paths];
      [next[p], next[p + d]] = [next[p + d], next[p]];
      return next;
    });
    setSelected([...branchAt, p + d]);
  };
  const pathCount = (pathAt: Addr) => (stepAt(steps, pathAt.slice(0, -1))?.paths ?? []).length;

  const menuFor = (at: Addr): MenuEntry[] => {
    if (isPathAddr(at)) {
      const p = at[at.length - 1];
      const n = pathCount(at);
      return [
        { label: "Move left", icon: <ArrowLeftIcon />, disabled: p === 0, onSelect: () => movePath(at, -1) },
        { label: "Move right", icon: <ArrowRightIcon />, disabled: p >= n - 1, onSelect: () => movePath(at, 1) },
        { kind: "separator" },
        { label: "Delete path", icon: <TrashIcon />, danger: true, disabled: n <= 1, onSelect: () => removePath(at) },
      ];
    }
    const step = stepAt(steps, at);
    const lane = at.slice(0, -1);
    const i = at[at.length - 1];
    return [
      !isBranch(step) && { label: "Move up", icon: <ArrowUpIcon />, disabled: !canMove(steps, at, -1), onSelect: () => { setSteps((s) => moveStep(s, at, -1)); setSelected([...lane, i - 1]); } },
      !isBranch(step) && { label: "Move down", icon: <ArrowDownIcon />, disabled: !canMove(steps, at, 1), onSelect: () => { setSteps((s) => moveStep(s, at, 1)); setSelected([...lane, i + 1]); } },
      !isBranch(step) && { label: "Duplicate", icon: <CopyIcon />, onSelect: () => { setSteps((s) => insertStep(s, lane, i + 1, structuredClone(step!))); setSelected([...lane, i + 1]); } },
      { kind: "separator" },
      { label: isBranch(step) ? "Delete branch" : "Delete step", icon: <TrashIcon />, danger: true, onSelect: () => remove(at) },
    ];
  };

  return (
    <>
      <div className="flow-editor">
        <div className="flow-main">
          <label className="flow-name">
            <span className="tag">Name</span>
            <input className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder={autoName} />
          </label>
          <FlowCanvas board={board} trigger={trigger} conditions={conditions} steps={steps} selected={selected} onSelect={setSelected}
            onAdd={add} onAddPath={addPath} menuFor={menuFor} issues={issues} />
        </div>
        <aside className="flow-inspector" key={selectionKey(selected)}>
          <SubitemTokensContext.Provider value={subitemTokens}>
            <EarlierStepsContext.Provider value={earlier}>
              <RecordTokensContext.Provider value={onRecord}>
                <Inspector board={board} selected={selected} trigger={trigger} setTrigger={setTrigger} conditions={conditions} setConditions={setConditions}
                  steps={steps} setSteps={setSteps} menuFor={menuFor} onAddPath={addPath} editBranch={editBranch} onSelect={setSelected} />
              </RecordTokensContext.Provider>
            </EarlierStepsContext.Provider>
          </SubitemTokensContext.Provider>
        </aside>
      </div>
      <div className="dialog-footer">
        {error && <span className="error-text" style={{ marginRight: "auto", whiteSpace: "pre-wrap" }}>{error}</span>}
        <button className="btn ghost" onClick={onCancel}>Cancel</button>
        <button className="btn primary" onClick={submit} disabled={save.isPending}>Save automation</button>
      </div>
    </>
  );
}

function Inspector({ board, selected, trigger, setTrigger, conditions, setConditions, steps, setSteps, menuFor, onAddPath, editBranch, onSelect }: {
  board: Board; selected: Selection | null; trigger: Step; setTrigger: (t: Step) => void; conditions: Filter[]; setConditions: (c: Filter[]) => void;
  steps: Step[]; setSteps: (fn: (s: Step[]) => Step[]) => void; menuFor: (at: Addr) => MenuEntry[]; onAddPath: (at: Addr) => void;
  editBranch: (at: Addr, fn: (paths: BranchPath[]) => BranchPath[]) => void; onSelect: (s: Selection) => void;
}) {
  const meta = useMeta();
  const connections = useConnections(board.workspace_id);
  if (selected === "trigger") {
    const tm = meta.data?.triggers.find((t) => t.key === trigger.type);
    return (
      <InspectorBody kind="When" title="Trigger" hint={tm?.manual ? "Starts when someone clicks “Run now” on the automation, then runs on each item that matches the filter, one after another."
        : tm?.for_each_row ? "Starts on its own, then runs on each item that matches the filter, one after another."
        : "What starts the automation, for one item at a time."}>
        <Select value={trigger.type || undefined} onChange={(v) => setTrigger({ type: v })} placeholder="Choose a trigger"
          options={(meta.data?.triggers ?? []).filter((t) => t.key === trigger.type || stepAvailable(t, connections.data)).map((t) => ({ value: t.key, label: t.label }))} />
        {tm?.description && <p className="hint" style={{ margin: 0 }}>{tm.description}</p>}
        {tm?.settings.map((s) => (
          <SettingInput key={s.key} setting={s} board={board} step={trigger} value={trigger[s.key]} onChange={(v) => setTrigger({ ...trigger, [s.key]: v })} />
        ))}
        {tm?.for_each_row && <FilterEditor board={board} filters={conditions} onChange={setConditions} title="Run on items where" noun="filter" />}
        {tm?.acts && !steps.length && <p className="hint" style={{ margin: 0 }}>No steps needed: this trigger adds the items itself.</p>}
      </InspectorBody>
    );
  }
  if (selected === "conditions") {
    const tm = meta.data?.triggers.find((t) => t.key === trigger.type);
    const eachRow = tm?.for_each_row;
    return eachRow ? (
      <InspectorBody kind="For each item" title="Items" hint={tm?.manual ? "Each time it runs, the steps run on every item that matches, one after another. Days such as “today” are read in UTC."
        : "Each time it runs, the steps run on every item that matches, one after another. Days such as “today” are read in the schedule's time zone."}>
        <FilterEditor board={board} filters={conditions} onChange={setConditions} title={null} noun="filter" />
      </InspectorBody>
    ) : (
      <InspectorBody kind="Only if" title="Conditions" hint={tm?.acts
        ? "Optional: a new record gets an item only when it matches. A record that does not match gets its item when it first matches. Combine them with and / or, as a view's filters."
        : "Optional: the automation runs only for items that match. Combine them with and / or, as a view's filters."}>
        <FilterEditor board={board} filters={conditions} onChange={setConditions} title={null} noun="condition" />
      </InspectorBody>
    );
  }
  if (!selected) return <p className="hint">Select a step to edit it.</p>;
  if (isPathAddr(selected)) {
    const branchAt = selected.slice(0, -1);
    const p = selected[selected.length - 1];
    const branch = stepAt(steps, branchAt);
    const paths = (branch?.paths ?? []) as BranchPath[];
    if (!branch || p > paths.length) return <p className="hint">Select a step to edit it.</p>;
    if (p === paths.length) {
      return (
        <InspectorBody kind="Otherwise" title="None of the above" color={pathColor(p, true)}
          hint="Runs for items that match none of the paths above. Leave it without steps to do nothing for them." />
      );
    }
    const path = paths[p];
    const set = (patch: Partial<BranchPath>) => editBranch(branchAt, (list) => list.map((x, q) => (q === p ? { ...x, ...patch } : x)));
    const always = !(path.conditions ?? []).some((c) => c.field_id);
    return (
      <InspectorBody kind={`Path ${p + 1}`} title={path.name || "Untitled path"} color={pathColor(p, false)} menu={menuFor(selected)}
        hint="Items that match these conditions, and no path above, take this path.">
        <FormField label="Name"><input className="input" value={path.name ?? ""} onChange={(e) => set({ name: e.target.value })} placeholder={`Path ${p + 1}`} maxLength={100} /></FormField>
        <FilterEditor board={board} filters={path.conditions ?? []} onChange={(c) => set({ conditions: c })} title="Take this path when" noun="condition" />
        {always && <p className="hint">With no conditions this path takes every item{p < paths.length - 1 ? ", so the paths below it never run" : ""}.</p>}
      </InspectorBody>
    );
  }
  const step = stepAt(steps, selected);
  if (!step) return <p className="hint">Select a step to edit it.</p>;
  const at = selected;
  if (isBranch(step)) return <BranchInspector board={board} at={at} step={step} menu={menuFor(at)} onAddPath={onAddPath} editBranch={editBranch} onSelect={onSelect} />;
  const am = meta.data?.actions.find((x) => x.key === step.type);
  const set = (next: Step) => setSteps((s) => updateStep(s, at, () => next));
  // Steps of services without a usable signed-in connection, or that would change a service only read-only connections
  // reach, aren't offered (one already chosen stays listed).
  // Subitem steps only with a trigger firing on subitems.
  const onSubitems = !!meta.data?.triggers.find((t) => t.key === trigger.type)?.subitems;
  const offered = (meta.data?.actions ?? []).filter((x) => x.key === step.type || (stepAvailable(x, connections.data) && (!x.subitem || onSubitems)));
  return (
    <InspectorBody kind="Then" title={am?.label ?? step.type} menu={menuFor(at)}>
      <Select value={step.type} onChange={(v) => set({ type: v })} options={offered.map((x) => ({ value: x.key, label: x.label }))} />
      {am?.description && <p className="hint">{am.description}</p>}
      {am?.settings.map((s) => (
        <SettingInput key={s.key} setting={s} board={board} step={step} value={step[s.key]} subitems={onSubitems}
          onChange={(v) => set({ ...step, ...(v !== step[s.key] ? onBoard(am.settings, s) : {}), [s.key]: v })} />
      ))}
    </InspectorBody>
  );
}

function BranchInspector({ board, at, step, menu, onAddPath, editBranch, onSelect }: {
  board: Board; at: Addr; step: Step; menu: MenuEntry[]; onAddPath: (at: Addr) => void;
  editBranch: (at: Addr, fn: (paths: BranchPath[]) => BranchPath[]) => void; onSelect: (s: Selection) => void;
}) {
  const meta = useMeta();
  const describe = useDescribe(board);
  const paths = (step.paths ?? []) as BranchPath[];
  // Splitting by a column, like a select: a path per option (or group), each matching that value.
  const splittable = [
    ...(board.groups.length > 1 ? [{ value: GROUP, label: "Group" }] : []),
    ...filterFields(board).filter((f) => filterInput(f.type) === "options" && f.config.options?.length).map((f) => ({ value: f.id, label: f.name })),
  ];
  const split = (fid: string) => {
    const f = board.fields.find((x) => x.id === fid);
    const ops = meta.data?.field_types.find((t) => t.key === f?.type)?.operators.map((o) => o.key) ?? [];
    const op = fid === GROUP || ops.includes("eq") ? "eq" : "contains";
    const values: { id: string; label: string }[] = fid === GROUP ? board.groups.map((g) => ({ id: g.id, label: g.name })) : f?.config.options ?? [];
    editBranch(at, (list) => {
      // A lone blank path (as a new branch starts) gives way to the split, its steps going to the first new path.
      const lone = list.length === 1 && !list[0].name && !list[0].conditions?.length;
      const added = values.map((v, i) => ({ name: v.label, conditions: [{ field_id: fid, op, value: v.id }], actions: lone && !i ? list[0].actions ?? [] : [] }));
      return [...(lone ? [] : list), ...added].slice(0, MAX_PATHS);
    });
  };
  const left = MAX_PATHS - paths.length;
  return (
    <InspectorBody kind="Branch" title="Split into paths" menu={menu}
      hint="Each item goes down the first path whose conditions it matches, checked top to bottom, or else Otherwise. Paths see the changes the steps before the branch made.">
      <div className="stack" style={{ gap: 6 }}>
        {paths.map((p, i) => (
          <button key={i} className="flow-path-row" style={colorStyle(pathColor(i, false))} onClick={() => onSelect([...at, i])}>
            <span className="flow-path-badge">{i + 1}</span>
            <span className="grow truncate">{p.name || describe.filters(p.conditions) || "Always"}</span>
            <span className="hint">{(p.actions ?? []).length} step{(p.actions ?? []).length === 1 ? "" : "s"}</span>
          </button>
        ))}
        <button className="flow-path-row" style={colorStyle(pathColor(paths.length, true))} onClick={() => onSelect([...at, paths.length])}>
          <span className="flow-path-badge"><MdiIcon name="dots-horizontal" size={14} /></span><span className="grow">Otherwise</span>
          <span className="hint">{(step.otherwise ?? []).length} step{(step.otherwise ?? []).length === 1 ? "" : "s"}</span>
        </button>
        <div><button className="btn sm" disabled={left <= 0} onClick={() => onAddPath(at)}><PlusIcon /> Add path</button></div>
      </div>
      {splittable.length > 0 && (
        <FormField label="Split by a column" hint={`Adds a path for each of its options${left < MAX_PATHS ? ` (${left} more fit)` : ""}.`}>
          <Select value={undefined} onChange={split} options={splittable} placeholder="Choose a column" disabled={left <= 0} />
        </FormField>
      )}
    </InspectorBody>
  );
}

function InspectorBody({ kind, title, hint, color, menu, children }: {
  kind: string; title: string; hint?: string; color?: string; menu?: MenuEntry[]; children?: ReactNode;
}) {
  const items = (menu ?? []).filter(Boolean) as Exclude<MenuEntry, false | null | undefined>[];
  return (
    <div className="stack" style={{ gap: 12 }}>
      <div className="flow-inspector-head" style={color ? colorStyle(color) : undefined}>
        <div className="grow" style={{ minWidth: 0 }}>
          <div className="tag">{kind}</div>
          <div className="strong truncate" title={title}>{title}</div>
        </div>
        {items.map((e, i) => e.kind === undefined || e.kind === "item" ? (
          <button key={i} className={`btn ghost icon sm${e.danger ? " danger" : ""}`} disabled={e.disabled} onClick={e.onSelect} aria-label={String(e.label)} title={String(e.label)}>
            {e.icon}
          </button>
        ) : null)}
      </div>
      {hint && <p className="hint" style={{ margin: 0 }}>{hint}</p>}
      {children}
    </div>
  );
}
