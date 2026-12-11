/** The text box of a formula with its helpers: the columns and the functions as chips that add their text. A Formula
 *  column's settings (board/FieldDialog.tsx) and a summary widget's formula tiles (widgets/SummaryWidget.tsx) use it. */
import { useState, type ReactNode } from "react";
import { Field as FormField } from "../components/ui/primitives";

export interface FormulaColumn { key: string; label: string; token: string; title?: string }
export interface FormulaFunctions { title?: string; functions: { name: string; doc: string }[] }

export function FormulaInput({ value, onChange, label = "Formula", hint, placeholder, rows = 4, status, columns, groups }: {
  value: string; onChange: (text: string) => void; label?: string; hint?: string; placeholder?: string; rows?: number;
  /** Under the text box: whether the formula is valid, a preview, or the error. */
  status?: ReactNode;
  columns: FormulaColumn[];
  /** The functions, in groups (a group's `title` shows only when there are several). */
  groups: FormulaFunctions[];
}) {
  const [showFns, setShowFns] = useState(false);
  const insert = (text: string) => onChange(value + (value && !value.endsWith(" ") ? " " : "") + text);
  const shown = groups.filter((g) => g.functions.length);
  return (
    <>
      <FormField label={label} hint={hint}>
        <textarea className="textarea code" rows={rows} value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} />
      </FormField>
      <div className="row" style={{ minHeight: 24 }}>{status}</div>
      <div>
        <span className="tag">Columns</span>
        <div className="token-grid" style={{ marginTop: 6 }}>
          {columns.map((c) => (
            <button key={c.key} type="button" className="token-chip" title={c.title} onClick={() => insert(c.token)}>{c.label}</button>
          ))}
        </div>
      </div>
      <div>
        <button type="button" className="btn ghost sm" onClick={() => setShowFns(!showFns)}>{showFns ? "Hide" : "Show"} functions</button>
        {showFns && <FunctionTable groups={shown} onPick={(name) => insert(`${name}()`)} />}
      </div>
    </>
  );
}

/** "NAME(arguments) – what it does" in two parts. A doc without a description is only the call. */
export function splitDoc(doc: string): { call: string; about: string } {
  const at = doc.indexOf(" – ");
  return at < 0 ? { call: doc, about: "" } : { call: doc.slice(0, at), about: doc.slice(at + 3) };
}

/** The functions whose name or description holds every word of the search. */
export function searchFunctions(groups: FormulaFunctions[], search: string): FormulaFunctions[] {
  const words = search.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return groups;
  return groups
    .map((g) => ({ ...g, functions: g.functions.filter((f) => words.every((w) => f.doc.toLowerCase().includes(w) || f.name.toLowerCase().includes(w))) }))
    .filter((g) => g.functions.length);
}

/** One line for each function: the call and its description, cut to the width (the whole text is the tooltip). */
function FunctionTable({ groups, onPick }: { groups: FormulaFunctions[]; onPick: (name: string) => void }) {
  const [search, setSearch] = useState("");
  const found = searchFunctions(groups, search);
  const titled = groups.length > 1;
  return (
    <div className="fn-table">
      <input className="input" type="search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search functions" aria-label="Search functions" />
      <div className="fn-table-list" role="list">
        {found.map((g, i) => (
          <div key={i} role="presentation">
            {titled && g.title && <div className="fn-table-title tag">{g.title}</div>}
            {g.functions.map((f) => {
              const { call, about } = splitDoc(f.doc);
              return (
                <button key={f.name} type="button" role="listitem" className="fn-row" title={f.doc} onClick={() => onPick(f.name)}>
                  <span className="fn-call mono">{call}</span>
                  <span className="fn-about">{about}</span>
                </button>
              );
            })}
          </div>
        ))}
        {!found.length && <div className="fn-table-empty muted">No function matches</div>}
      </div>
    </div>
  );
}
