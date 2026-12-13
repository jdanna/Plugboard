import { ChevronRightIcon, DotsHorizontalIcon, DragHandleDots2Icon, EnterFullScreenIcon, PlusIcon } from "@radix-ui/react-icons";
import { memo, Suspense, useMemo, useState, type ReactNode } from "react";
import { ActionMenu, nativeContextMenu, WithContextMenu, type MenuEntry } from "../components/ui/menu";
import { Spinner } from "../components/ui/primitives";
import { fieldUI } from "../fields/registry";
import { useCreateRow, useSubitems, useUpdateRow } from "../lib/hooks";
import { useOpenedOnce } from "../lib/lazy";
import { writeLocal } from "../lib/storage";
import type { Board, Field, Row } from "../lib/types";
import { cx, isEnter } from "../lib/util";
import { useRowActions } from "./actions";
import { CellEditProvider } from "./CellEditor";
import { BoardContext, useBoardCtx } from "./context";
import { FirstSubitem } from "./Grid";
import { orderedFields, placeBetween, Store, storedCollapsed, takeAddFocus, useStableFn, useStore } from "./gridShared";
import { FieldDialog } from "./lazy";
import { propListTab } from "./cellTab";
import { FieldProps, PropRow, useTitleEdit } from "./PropList";
import { summaryTitle, useSummary, useSummaryToggle } from "./summary";

/** The item panel's subitems: each one a heading with its fields listed under it, since the panel is too narrow for a table.
 *  The board's inline subitem tables stay tables (SubitemsSection). */
export function SubitemTree({ row, parentBoard }: { row: Row; parentBoard: Board }) {
  const ctx = useBoardCtx();
  const subs = useSubitems(row.id);
  const sub = subs.data?.board;
  const subCtx = useMemo(() => (sub ? { ...ctx, board: sub, full: false } : null), [ctx, sub]);
  if (subs.isLoading) return <Spinner />;
  if (!sub || !subCtx) return <FirstSubitem row={row} parentBoard={parentBoard} />;
  return (
    <BoardContext.Provider value={subCtx}>
      <Tree board={sub} parentRowId={row.id} rows={subs.data?.rows ?? []} />
    </BoardContext.Provider>
  );
}

/** The subitem being dragged and where it would land. A store, not state, so the drop line follows during the drag (which
 *  defers ordinary renders) and only the nodes it concerns re-render. */
type TreeDrag = { id: string | null; over: { id: string; after: boolean } | null };
const NO_DRAG: TreeDrag = { id: null, over: null };
const collapseKey = (id: string) => `sub:${id}`;

function Tree({ board, parentRowId, rows }: { board: Board; parentRowId: string; rows: Row[] }) {
  const ctx = useBoardCtx();
  const update = useUpdateRow();
  const fields = useMemo(() => orderedFields(board), [board]);
  const sorted = useMemo(() => [...rows].sort((a, b) => a.position - b.position || a.number - b.number), [rows]);
  // Expanded unless collapsed in this browser, remembered under the same keys as collapsed subitem tables.
  const [collapsed, setCollapsed] = useState(() => new Set(rows.filter((r) => storedCollapsed(collapseKey(r.id))).map((r) => r.id)));
  const setFolded = (ids: string[], fold: boolean) => {
    setCollapsed((s) => {
      const n = new Set(s);
      for (const id of ids) fold ? n.add(id) : n.delete(id);
      return n;
    });
    for (const id of ids) writeLocal(`collapsed:${collapseKey(id)}`, fold ? "1" : "0");
  };
  const toggle = useStableFn((id: string) => setFolded([id], !collapsed.has(id)));
  const allFolded = sorted.length > 0 && sorted.every((r) => collapsed.has(r.id));

  const [fieldDialog, setFieldDialog] = useState<{ open: boolean; field: Field | null }>({ open: false, field: null });
  const fieldDialogUsed = useOpenedOnce(fieldDialog.open);
  const summary = useSummary(board, sorted, fields);
  // With the field's summary choices and the summary toggle, as in the table's column menus: the summary node leaves out
  // fields summarized as "None" (and can be hidden), so this is how they come back.
  const summaryToggle = useSummaryToggle(board);
  const editFieldMenu = useStableFn((f: Field): MenuEntry[] => {
    const cell = summary.cells.find((c) => c.field.id === f.id);
    return [
      { label: "Edit field…", onSelect: () => setFieldDialog({ open: true, field: f }) },
      { kind: "separator" },
      cell?.menu && { kind: "sub", label: "Summary", items: cell.menu().slice(1) }, // without its "Summary · name" label
      summaryToggle,
    ];
  });
  const fieldMenu = ctx.canEdit ? editFieldMenu : undefined;

  const [drag] = useState(() => new Store<TreeDrag>(NO_DRAG));
  const onDrop = useStableFn(async () => {
    const { id, over: target } = drag.state;
    drag.set(NO_DRAG);
    if (!id || !target || target.id === id) return;
    const list = sorted.filter((r) => r.id !== id);
    const idx = list.findIndex((r) => r.id === target.id);
    if (idx < 0) return;
    const prev = target.after ? list[idx] : list[idx - 1], next = target.after ? list[idx + 1] : list[idx];
    update.mutate({ rowId: id, position: await placeBetween(board.id, "rows", prev, next) });
  });

  return (
    <div className="sub-tree">
      <div className="sub-tree-head">
        <span className="sub-tree-count">{sorted.length} {sorted.length === 1 ? "subitem" : "subitems"}</span>
        <span className="spacer" />
        {sorted.length > 0 && (
          <button className="btn ghost sm" onClick={() => setFolded(sorted.map((r) => r.id), !allFolded)}>{allFolded ? "Expand all" : "Collapse all"}</button>
        )}
      </div>
      <CellEditProvider>
        {sorted.map((r) => (
          <ItemNode key={r.id} row={r} fields={fields} folded={collapsed.has(r.id)} onToggle={toggle} fieldMenu={fieldMenu}
            drag={drag} onDrop={onDrop} />
        ))}
      </CellEditProvider>
      <div className="sub-tree-foot">
        {ctx.canEdit && <AddSubitem board={board} parentRowId={parentRowId} primary={fields[0]} />}
        <span className="spacer" />
        {ctx.canEdit && (
          <button className="btn ghost sm" onClick={() => setFieldDialog({ open: true, field: null })}><PlusIcon /> Add field</button>
        )}
      </div>
      {sorted.length > 0 && <SubitemSummary summary={summary} count={sorted.length} />}
      {fieldDialogUsed && (
        <Suspense fallback={null}>
          <FieldDialog board={board} field={fieldDialog.field} open={fieldDialog.open} onOpenChange={(o) => setFieldDialog((s) => ({ ...s, open: o }))} sampleRowId={sorted[0]?.id} />
        </Suspense>
      )}
    </div>
  );
}

const IDLE = new Store<TreeDrag>(NO_DRAG);

/** One item as a node: its name (a heading that folds), its other fields listed under it, then `children` (the phone
 *  table's subitems). `extra` goes in the heading before Open. Reordered by dragging when given `drag` and `onDrop`. */
export const ItemNode = memo(function ItemNode({ row, fields, folded, onToggle, fieldMenu, drag = IDLE, onDrop, extra, children }: {
  row: Row; fields: Field[]; folded: boolean; onToggle: (id: string) => void; fieldMenu?: (f: Field) => MenuEntry[];
  drag?: Store<TreeDrag>; onDrop?: () => void; extra?: ReactNode; children?: ReactNode;
}) {
  const ctx = useBoardCtx();
  const dragging = useStore(drag, (s) => s.id === row.id);
  const drop = useStore(drag, (s) => (s.id && s.over?.id === row.id ? (s.over.after ? "after" : "before") : null));
  const rowActions = useRowActions(ctx.board, { openRow: ctx.openRow });
  const primary = fields[0];
  const titleEdit = useTitleEdit(row, primary);
  const menu = () => rowActions.menu(row, ctx.canEdit);
  return (
    <div className={cx("sub-node", dragging && "dragging", drop && `drop-${drop}`)}
      onDragOver={(e) => {
        if (!drag.state.id || !onDrop) return;
        e.preventDefault();
        const box = e.currentTarget.getBoundingClientRect();
        const after = e.clientY > box.top + Math.min(box.height / 2, 24);
        drag.set((s) => (s.id && (s.over?.id !== row.id || s.over.after !== after) ? { ...s, over: { id: row.id, after } } : s));
      }}
      onDrop={(e) => { if (!onDrop) return; e.preventDefault(); onDrop(); }}>
      <WithContextMenu items={menu}>
        <div className="sub-node-head">
          {ctx.canEdit && onDrop && (
            <span className="grip" draggable aria-label="Drag to reorder"
              onDragStart={(e) => { e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/x-subitem", row.id); drag.set({ id: row.id, over: null }); }}
              onDragEnd={() => drag.set(NO_DRAG)}>
              <DragHandleDots2Icon />
            </span>
          )}
          <button className={cx("sub-node-chevron", !folded && "open")} onClick={() => onToggle(row.id)} aria-expanded={!folded}
            aria-label={folded ? `Show fields of ${row.title}` : `Hide fields of ${row.title}`}>
            <ChevronRightIcon />
          </button>
          {fieldUI(primary.type).titleInput && ctx.canEdit
            ? <input className="sub-node-title" aria-label="Subitem name" {...titleEdit} />
            : <span className="sub-node-title truncate">{row.title}</span>}
          {extra}
          <button className="open-btn" onClick={() => ctx.openRow(row.id)} aria-label={`Open ${row.title}`}><EnterFullScreenIcon width={12} height={12} /> Open</button>
          <ActionMenu align="end" items={menu()}>
            <button className="btn ghost icon sm" aria-label="Subitem actions"><DotsHorizontalIcon /></button>
          </ActionMenu>
        </div>
      </WithContextMenu>
      {!folded && fields.length > 1 && (
        <div className="sub-node-body">
          <div className="prop-list compact" onKeyDownCapture={propListTab}><FieldProps fields={fields.slice(1)} row={row} fieldMenu={fieldMenu} /></div>
        </div>
      )}
      {children}
    </div>
  );
});

function AddSubitem({ board, parentRowId, primary }: { board: Board; parentRowId: string; primary: Field }) {
  const [value, setValue] = useState("");
  const [autoFocus] = useState(() => takeAddFocus(parentRowId));
  const create = useCreateRow(board.id, parentRowId);
  const submit = () => {
    const title = value.trim();
    if (!title) return;
    setValue("");
    // A refused create gives the typed name back, unless something new was typed meanwhile.
    create.mutate({ values: { [primary.id]: title } }, { onError: () => setValue((v) => v || title) });
  };
  return (
    <label className="sub-tree-add">
      {create.isPending ? <Spinner /> : <PlusIcon />}
      <input value={value} autoFocus={autoFocus} placeholder="Add subitem" onChange={(e) => setValue(e.target.value)} onKeyDown={(e) => isEnter(e) && submit()}
        onBlur={submit} aria-label="New subitem name" {...nativeContextMenu} />
    </label>
  );
}

/** The table's summary row, as one more node: a value per field that has a summary (not "None"), right-click (on the name
 *  or the value) to pick it. */
function SubitemSummary({ summary, count }: { summary: ReturnType<typeof useSummary>; count: number }) {
  const { hidden, rowMenu } = summary;
  const cells = summary.cells.slice(1).filter((c) => c.op !== "none");
  if (hidden || !cells.length) return null;
  return (
    <div className="sub-node sub-summary">
      <WithContextMenu items={rowMenu ?? []} disabled={!rowMenu}>
        <div className="sub-node-head">
          <span className="sub-summary-sigma" aria-hidden>Σ</span>
          <span className="sub-node-title">Summary</span>
          <span className="tag">{count} {count === 1 ? "item" : "items"}</span>
        </div>
      </WithContextMenu>
      <div className="sub-node-body">
        <div className="prop-list compact">
          {cells.map((c) => (
            <PropRow key={c.field.id} name={c.field.name} type={c.field.type} icon={c.field.icon} menu={c.menu}>
              <WithContextMenu items={c.menu ?? []} disabled={!c.menu}>
                <div className={cx("cell", c.menu && "summary-cell")} style={{ width: "100%" }} title={summaryTitle(c)}>{c.node}</div>
              </WithContextMenu>
            </PropRow>
          ))}
        </div>
      </div>
    </div>
  );
}
