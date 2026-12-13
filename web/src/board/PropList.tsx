import { useEffect, useRef, useState } from "react";
import { nativeContextMenu, WithContextMenu, type MenuEntry } from "../components/ui/menu";
import { TypeIcon } from "../fields/icons";
import { fieldUI } from "../fields/registry";
import { useUpdateRow } from "../lib/hooks";
import type { Field, Row } from "../lib/types";
import { cx, isEnter } from "../lib/util";
import { CellEditor } from "./CellEditor";

/** A name/value pair in a `.prop-list` grid. `menu` adds a right-click menu on the name. */
export function PropRow({ name, type, icon, menu, children }: {
  name: string; type: string; icon?: string | null; menu?: () => MenuEntry[]; children: React.ReactNode;
}) {
  const label = <div className="prop-name"><TypeIcon type={type} icon={icon} /> <span className="truncate">{name}</span></div>;
  return (
    <>
      {menu ? <WithContextMenu items={menu}>{label}</WithContextMenu> : label}
      <div className="prop-value">{children}</div>
    </>
  );
}

/** A row's fields as editable properties (the item panel's details, each subitem in its tree). Inside a CellEditProvider. */
export function FieldProps({ fields, row, fieldMenu }: { fields: Field[]; row: Row; fieldMenu?: (f: Field) => MenuEntry[] }) {
  return fields.map((f) => (
    <PropRow key={f.id} name={f.name} type={f.type} icon={f.icon} menu={fieldMenu && (() => fieldMenu(f))}>
      <div className={cx("cell", fieldUI(f.type).panelCenter && "center")} style={{ width: "100%" }}>
        <CellEditor field={f} row={row} mode="panel" />
      </div>
    </PropRow>
  ));
}

/** Props for an input that edits a row's title (its primary field), saved on blur or Enter. */
export function useTitleEdit(row: Row, primary: Field) {
  const update = useUpdateRow();
  const savedTitle = row.values[primary.id] ?? "";
  const [title, setTitle] = useState(row.title);
  // The title as it was when the input got focus; while set, live updates don't overwrite what's being typed.
  const editingFrom = useRef<string | null>(null);
  useEffect(() => { if (editingFrom.current === null) setTitle(savedTitle); }, [savedTitle]);
  const save = () => {
    const from = editingFrom.current;
    editingFrom.current = null;
    if (title !== from && title !== savedTitle) update.mutate({ rowId: row.id, values: { [primary.id]: title } });
    else setTitle(savedTitle); // untouched: show whatever arrived meanwhile
  };
  return {
    value: title,
    onChange: (e: React.ChangeEvent<HTMLInputElement>) => setTitle(e.target.value),
    onFocus: () => { editingFrom.current = title; },
    onBlur: save,
    onKeyDown: (e: React.KeyboardEvent<HTMLInputElement>) => isEnter(e) && (e.target as HTMLInputElement).blur(),
    ...nativeContextMenu,
  };
}
