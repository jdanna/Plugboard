/** Two or more ways to show the same content, one pressed: Editor/Markdown on notebooks and long text, HTML/Text on
 *  HTML long text. Styled by `.notebook-mode` (styles/notebook.css). */
import { MdiIcon } from "../../fields/icons";
import { cx } from "../../lib/util";

export interface ViewOption<T extends string> { value: T; label: string; icon: string; title: string }

export function ViewSwitch<T extends string>({ options, value, onChange }: { options: ViewOption<T>[]; value: T; onChange: (v: T) => void }) {
  return (
    <div className="notebook-mode" role="group" aria-label="View">
      {options.map((o) => (
        <button key={o.value} type="button" className={cx("btn ghost sm", value === o.value && "active")} aria-pressed={value === o.value}
          onClick={() => onChange(o.value)} title={o.title}><MdiIcon name={o.icon} /> {o.label}</button>
      ))}
    </div>
  );
}
