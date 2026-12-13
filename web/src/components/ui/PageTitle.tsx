import { useState } from "react";
import { isEnter } from "../../lib/util";

/** A page's name as its heading; click to rename when `canEdit`. */
export function PageTitle({ value, onSave, canEdit }: { value: string; onSave: (v: string) => void; canEdit: boolean }) {
  const [editing, setEditing] = useState(false);
  if (editing) {
    return (
      <input className="input bare board-title-input" autoFocus defaultValue={value}
        onBlur={(e) => { setEditing(false); if (e.target.value.trim() && e.target.value.trim() !== value) onSave(e.target.value.trim()); }}
        onKeyDown={(e) => { if (isEnter(e)) (e.target as HTMLInputElement).blur(); if (e.key === "Escape") setEditing(false); }} />
    );
  }
  return <h1 className="board-title gradient-text" onClick={() => canEdit && setEditing(true)} style={{ cursor: canEdit ? "text" : undefined }}>{value}</h1>;
}
