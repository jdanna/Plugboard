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
        {showFns && shown.map((g, i) => (
          <div key={i} style={{ marginTop: 6 }}>
            {shown.length > 1 && g.title && <span className="tag">{g.title}</span>}
            <div className="token-grid" style={{ marginTop: shown.length > 1 && g.title ? 6 : 0 }}>
              {g.functions.map((f) => (
                <button key={f.name} type="button" className="token-chip" title={f.doc} onClick={() => insert(`${f.name}()`)}>{f.doc}</button>
              ))}
            </div>
          </div>
        ))}
      </div>
    </>
  );
}
