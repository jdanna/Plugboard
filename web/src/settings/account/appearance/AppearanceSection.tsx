import { CheckIcon, CopyIcon, DesktopIcon, DotsHorizontalIcon, MoonIcon, Pencil1Icon, PlusIcon, SunIcon, TrashIcon } from "@radix-ui/react-icons";
import { useState } from "react";
import { useConfirm } from "../../../components/ui/confirm";
import { ActionMenu } from "../../../components/ui/menu";
import { Segmented, SwitchRow } from "../../../components/ui/primitives";
import { usePrompt } from "../../../components/ui/prompt";
import { useMe, useSaveAppearance } from "../../../lib/hooks";
import { cx } from "../../../lib/util";
import { currentMode, legacyLight } from "../../../theme/engine";
import { DEFAULT_SCHEME, newSchemeId, PRESETS, resolveAppearance, schemeFor, type Appearance, type Mode, type Scheme } from "../../../theme/schemes";
import { SettingsCard, SettingsSection } from "../../Section";
import { SchemeEditor } from "./SchemeEditor";
import { SchemePreview } from "./SchemePreview";

const MAX_CUSTOM = 50;
const MODES: { value: Appearance["mode"]; label: string; icon: React.ReactNode }[] = [
  { value: "system", label: "System", icon: <DesktopIcon /> },
  { value: "light", label: "Light", icon: <SunIcon /> },
  { value: "dark", label: "Dark", icon: <MoonIcon /> },
];

export function AppearanceSection() {
  const me = useMe();
  const save = useSaveAppearance();
  const confirm = useConfirm();
  const prompt = usePrompt();
  const a = resolveAppearance(me.data?.appearance, legacyLight());
  const [editing, setEditing] = useState<{ scheme: Scheme; isNew: boolean } | null>(null);

  const duplicate = (s: Scheme) => {
    const taken = new Set([...PRESETS, ...a.custom].map((x) => x.id));
    const name = `${s.name} copy`.slice(0, 60);
    setEditing({ isNew: true, scheme: { id: newSchemeId(s.name, taken), name, mode: s.mode, colors: { ...s.colors }, labels: { ...s.labels }, custom: true } });
  };
  const upsert = (s: Scheme) => {
    const old = a.custom.find((x) => x.id === s.id);
    const custom = old ? a.custom.map((x) => (x.id === s.id ? s : x)) : [...a.custom, s];
    const next: Appearance = { ...a, custom };
    // A new scheme is chosen for its mode; one moved to the other mode stops being chosen for the old one.
    if (!old) next[s.mode] = s.id;
    else if (old.mode !== s.mode && a[old.mode] === s.id) { next[old.mode] = DEFAULT_SCHEME[old.mode]; next[s.mode] = s.id; }
    save(next);
  };
  const remove = async (s: Scheme) => {
    if (!(await confirm({ title: `Delete “${s.name}”?`, confirm: "Delete", danger: true }))) return;
    const next: Appearance = { ...a, custom: a.custom.filter((x) => x.id !== s.id) };
    for (const m of ["light", "dark"] as Mode[]) if (next[m] === s.id) next[m] = DEFAULT_SCHEME[m];
    save(next);
  };
  const rename = async (s: Scheme) => {
    const name = await prompt({ title: "Rename scheme", value: s.name, confirm: "Rename" });
    if (name?.trim()) save({ ...a, custom: a.custom.map((x) => (x.id === s.id ? { ...x, name: name.trim().slice(0, 60) } : x)) });
  };
  const full = a.custom.length >= MAX_CUSTOM;

  const grid = (mode: Mode) => {
    const chosen = schemeFor(a, mode).id;
    const schemes = [...PRESETS.filter((s) => s.mode === mode), ...a.custom.filter((s) => s.mode === mode)];
    return (
      <div className="scheme-grid" role="radiogroup" aria-label={`${mode === "light" ? "Light" : "Dark"} scheme`}>
        {schemes.map((s) => (
          <div key={s.id} className={cx("scheme-card", s.id === chosen && "selected")}>
            <button className="scheme-pick" role="radio" aria-checked={s.id === chosen} onClick={() => s.id !== chosen && save({ ...a, [mode]: s.id })}>
              <SchemePreview scheme={s} />
              <span className="scheme-name truncate">{s.name}</span>
              {s.id === chosen && <span className="scheme-check"><CheckIcon /></span>}
            </button>
            <ActionMenu align="end" items={[
              { label: "Duplicate", icon: <CopyIcon />, onSelect: () => duplicate(s), disabled: full },
              s.custom && { label: "Edit", icon: <Pencil1Icon />, onSelect: () => setEditing({ scheme: s, isNew: false }) },
              s.custom && { label: "Rename", icon: <Pencil1Icon />, onSelect: () => rename(s) },
              s.custom && { kind: "separator" },
              s.custom && { label: "Delete", icon: <TrashIcon />, danger: true, onSelect: () => remove(s) },
            ]}>
              <button className="btn ghost icon sm scheme-menu" aria-label={`${s.name} options`}><DotsHorizontalIcon /></button>
            </ActionMenu>
          </div>
        ))}
      </div>
    );
  };

  return (
    <SettingsSection title="Appearance" description="Saved to your account, so every device you sign in on looks the same."
      actions={<button className="btn sm" disabled={full} title={full ? `Up to ${MAX_CUSTOM} custom schemes` : "Start from the scheme showing now"}
        onClick={() => duplicate(schemeFor(a, currentMode()))}><PlusIcon /> New scheme</button>}>
      <SettingsCard title="Mode" description={a.mode === "system" ? "Follows your device's light or dark setting." : undefined}>
        <Segmented label="Mode" value={a.mode} onChange={(mode) => save({ ...a, mode })}
          options={MODES.map((m) => ({ value: m.value, label: <>{m.icon} {m.label}</> }))} />
      </SettingsCard>
      <SettingsCard title="Scrolling">
        <SwitchRow label="Snap to grid" checked={a.snap} onChange={(snap) => save({ ...a, snap })}
          hint="Tables and Kanban boards scroll a row or column at a time, always resting with a row at the top and a column at the left edge." />
      </SettingsCard>
      <SettingsCard title="Light schemes" description="Used whenever the app is light.">{grid("light")}</SettingsCard>
      <SettingsCard title="Dark schemes" description="Used whenever the app is dark.">{grid("dark")}</SettingsCard>
      {editing && <SchemeEditor scheme={editing.scheme} isNew={editing.isNew} onClose={() => setEditing(null)}
        onSave={(s) => { upsert(s); setEditing(null); }} />}
    </SettingsSection>
  );
}
