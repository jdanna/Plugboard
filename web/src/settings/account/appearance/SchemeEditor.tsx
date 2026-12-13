import { ChevronRightIcon, ExclamationTriangleIcon, ResetIcon } from "@radix-ui/react-icons";
import { useEffect, useState } from "react";
import { Field, Modal, Select, SwitchRow } from "../../../components/ui/primitives";
import { COLORS, isEnter } from "../../../lib/util";
import { contrast, isHex } from "../../../theme/color";
import { previewScheme, schemeVars } from "../../../theme/engine";
import { CORE_COLORS, labelsFromScheme, type CoreColor, type Mode, type Scheme } from "../../../theme/schemes";
import { SchemePreview } from "./SchemePreview";

const CORE_LABELS: Record<CoreColor | "border", { label: string; hint: string }> = {
  bg: { label: "Background", hint: "Behind everything" },
  surface: { label: "Surface", hint: "Sidebar, cards, dialogs" },
  text: { label: "Text", hint: "" },
  muted: { label: "Muted text", hint: "Labels and secondary text" },
  accent: { label: "Accent", hint: "Buttons, links, focus" },
  danger: { label: "Danger", hint: "Errors and deletes" },
  warning: { label: "Warning", hint: "" },
  success: { label: "Success", hint: "" },
  border: { label: "Border", hint: "Auto: a tint of the text color" },
};

/** Problems worth a warning; they never block saving. */
function contrastWarnings(s: Scheme): string[] {
  const c = s.colors, vars = schemeVars(s), out: string[] = [];
  const check = (ratio: number, min: number, what: string) => ratio < min && out.push(`${what}: ${ratio.toFixed(1)}:1 (aim for ${min}:1)`);
  check(contrast(c.text, c.surface), 4.5, "Text on surface");
  check(contrast(c.muted, c.surface), 3, "Muted text on surface");
  check(contrast(c.accent, c.surface), 3, "Accent on surface");
  check(contrast(vars["--accent-ink"], c.accent), 4.5, "Button text on accent");
  const weak = COLORS.filter((n) => contrast(vars["--on-fill"], s.labels[n]) < 4.5);
  if (weak.length) out.push(`Dark text on label colors ${weak.join(", ")} is hard to read; lighten them`);
  return out;
}

/** Edit (or create) a custom scheme. `onSave` gets the result; canceling leaves everything as it was. */
export function SchemeEditor({ scheme, isNew, onSave, onClose }: {
  scheme: Scheme; isNew: boolean; onSave: (s: Scheme) => void; onClose: () => void;
}) {
  const [draft, setDraft] = useState<Scheme>(scheme);
  const [wholeApp, setWholeApp] = useState(false);
  useEffect(() => previewScheme(wholeApp ? draft : null), [wholeApp, draft]);
  useEffect(() => () => previewScheme(null), []);

  const setColor = (k: CoreColor | "border", v: string | undefined) => setDraft((d) => {
    const colors = { ...d.colors };
    if (v === undefined) delete colors.border;
    else colors[k] = v;
    return { ...d, colors };
  });
  const warnings = contrastWarnings(draft);
  const valid = !!draft.name.trim();
  return (
    <Modal open onOpenChange={(o) => !o && onClose()} wide title={isNew ? "New color scheme" : `Edit “${scheme.name}”`}
      footer={<>
        <button className="btn ghost" onClick={onClose}>Cancel</button>
        <button className="btn primary" disabled={!valid} onClick={() => onSave({ ...draft, name: draft.name.trim() })}>{isNew ? "Create scheme" : "Save"}</button>
      </>}>
      <div className="scheme-editor">
        <div className="stack">
          <div className="settings-form-row">
            <Field label="Name"><input className="input" maxLength={60} value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} /></Field>
            <Field label="For">
              <Select value={draft.mode} onChange={(m) => setDraft({ ...draft, mode: m as Mode })} className="role-select" ariaLabel="Mode"
                options={[{ value: "dark", label: "Dark mode" }, { value: "light", label: "Light mode" }]} />
            </Field>
          </div>
          <div className="color-rows">
            {[...CORE_COLORS, "border" as const].map((k) => (
              <ColorRow key={k} label={CORE_LABELS[k].label} hint={CORE_LABELS[k].hint} value={draft.colors[k]}
                onChange={(v) => setColor(k, v)} optional={k === "border"} />
            ))}
          </div>
          <details className="label-colors">
            <summary><ChevronRightIcon className="label-caret" /> Label colors</summary>
            <p className="hint">Status, dropdown and tag colors. Dark text sits on them, so keep them fairly light.</p>
            <div className="color-rows">
              {COLORS.map((n) => (
                <ColorRow key={n} label={n[0].toUpperCase() + n.slice(1)} value={draft.labels[n]}
                  onChange={(v) => v && setDraft((d) => ({ ...d, labels: { ...d.labels, [n]: v } }))} />
              ))}
            </div>
            <button className="btn sm" onClick={() => setDraft((d) => ({ ...d, labels: labelsFromScheme(d.colors, d.mode) }))}>
              <ResetIcon /> Reset from scheme colors
            </button>
          </details>
        </div>
        <div className="scheme-editor-side">
          <SchemePreview scheme={draft} large />
          <SwitchRow label="Preview on whole app" hint="Until you save or cancel." checked={wholeApp} onChange={setWholeApp} />
          {warnings.length > 0 && (
            <div className="contrast-warnings" role="status">
              {warnings.map((w) => <div key={w} className="row"><ExclamationTriangleIcon /> <span>{w}</span></div>)}
            </div>
          )}
        </div>
      </div>
    </Modal>
  );
}

/** A color picker beside a hex field. The field keeps what's typed until it's a full #rrggbb. */
function ColorRow({ label, hint, value, onChange, optional }: {
  label: string; hint?: string; value: string | undefined; onChange: (v: string | undefined) => void; optional?: boolean;
}) {
  const [text, setText] = useState(value ?? "");
  const [prev, setPrev] = useState(value);
  if (prev !== value) { setPrev(value); setText(value ?? ""); }
  const commit = (t: string) => {
    const v = t.trim().toLowerCase();
    const hex = v.startsWith("#") ? v : `#${v}`;
    if (optional && !v) onChange(undefined);
    else if (isHex(hex)) onChange(hex);
    else setText(value ?? "");
  };
  return (
    <div className="color-row">
      <input type="color" className="color-swatch" aria-label={label} value={value ?? "#808080"} onChange={(e) => onChange(e.target.value)} />
      <div className="grow">
        <div className="strong">{label}</div>
        {hint && <div className="hint">{hint}</div>}
      </div>
      <input className="input mono hex-input" aria-label={`${label} hex`} placeholder={optional ? "Auto" : "#000000"} value={text}
        onChange={(e) => setText(e.target.value)} onBlur={(e) => commit(e.target.value)} onKeyDown={(e) => isEnter(e) && e.currentTarget.blur()} />
    </div>
  );
}
