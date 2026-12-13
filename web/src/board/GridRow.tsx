import { ChatBubbleIcon, ChevronRightIcon, ClipboardCopyIcon, DragHandleDots2Icon, EnterFullScreenIcon, ListBulletIcon } from "@radix-ui/react-icons";
import { memo, useContext, useRef } from "react";
import { WithContextMenu, type MenuEntry } from "../components/ui/menu";
import { useToast } from "../components/ui/toast";
import { fieldUI } from "../fields/registry";
import { cellText } from "../fields/text";
import { isClickable } from "../fields/types";
import { CellWidth } from "../fields/views";
import type { Field, Row } from "../lib/types";
import { copy, cx } from "../lib/util";
import { CellEditor } from "./CellEditor";
import { findField, useBoardCtx } from "./context";
import { DndContext, GridActionsContext, HANDLE_W, intoKey, SelectionContext, setDragCount, SubitemDragContext, useIsSelected, useStore, type ColWindow } from "./gridShared";
import { useMoveSubitem } from "../lib/hooks";

/** One table row. Memoized: its props keep their identity while the row is unchanged, and selection and drag state come
 *  from stores it subscribes to, so an edit, a checkbox or a drag hover re-renders only the rows it concerns. */
export const GridRow = memo(function GridRow({ row, fields, widths, colWindow, canNest, expanded, groupId, alt }: {
  row: Row; fields: Field[]; widths: Record<string, number>; colWindow: ColWindow | null; canNest: boolean; expanded: boolean;
  groupId: string | null;
  /** Shaded (every other row, when the view alternates shading). */
  alt?: boolean;
}) {
  const ctx = useBoardCtx();
  const dnd = useContext(DndContext)!;
  const grid = useContext(GridActionsContext)!;
  const selection = useContext(SelectionContext)!;
  const selected = useIsSelected(selection, row.id);
  const dragClass = useStore(dnd.drag, (s) => (s.dragId === row.id || s.dragIds?.includes(row.id) ? "dragging"
    : s.dragId && s.over?.key === row.id ? (s.over.after ? "drop-after" : "drop-before") : ""));
  // A subitem dragged from another row's subitems can be dropped on this row: it moves to the end of this row's.
  const subDrag = useContext(SubitemDragContext) ?? dnd.drag;
  const takesSubitem = () => canNest && !!subDrag.state.dragId && subDrag !== dnd.drag && subDrag.state.dragParent !== row.id;
  const dropInto = useStore(subDrag, (s) => canNest && !!s.dragId && s.over?.key === intoKey(row.id));
  const moveSubitem = useMoveSubitem();
  const toast = useToast();
  // The cell that was right-clicked, so the row's menu can offer to copy it.
  const menuCell = useRef<Field | undefined>(undefined);
  const menu = (): MenuEntry[] => {
    const f = menuCell.current;
    if (!f) return grid.rowMenu(row, ctx.canEdit);
    const text = cellText(f, row.values?.[f.id], ctx.members, (id) => findField(ctx, id));
    return [
      { label: "Copy", icon: <ClipboardCopyIcon />, disabled: !text, onSelect: () => copy(text).then(() => toast.info("Copied"), (e) => toast.error("Couldn't copy", e)) },
      { kind: "separator" },
      ...grid.rowMenu(row, ctx.canEdit),
    ];
  };
  const toggle = () => grid.toggleExpanded(row);
  const primary = fields[0];
  const rest = colWindow ? fields.slice(colWindow.from, colWindow.to + 1) : fields.slice(1);
  return (
    <WithContextMenu items={menu}>
      <div
        onContextMenuCapture={(e) => {
          const id = (e.target as HTMLElement).closest<HTMLElement>("[data-field-id]")?.dataset.fieldId;
          menuCell.current = fields.find((f) => f.id === id);
        }}
        data-row-id={row.id}
        className={cx("grid-row body", dragClass, dropInto && "drop-into", selected && "row-selected", alt && "alt")}
        onDragOver={(e) => {
          if (takesSubitem()) {
            e.preventDefault();
            e.stopPropagation();
            const key = intoKey(row.id);
            subDrag.set((s) => (s.over?.key === key ? s : { ...s, over: { key, after: true } }));
            return;
          }
          if (!dnd.drag.state.dragId) return;
          e.preventDefault();
          e.stopPropagation();
          const rect = e.currentTarget.getBoundingClientRect();
          dnd.hover(row.id, e.clientY > rect.top + rect.height / 2);
        }}
        onDragLeave={(e) => {
          if (dropInto && !e.currentTarget.contains(e.relatedTarget as Node)) subDrag.set((s) => ({ ...s, over: null }));
        }}
        onDrop={(e) => {
          if (takesSubitem()) {
            e.preventDefault();
            e.stopPropagation();
            const { dragId, dragIds, dragParent } = subDrag.state;
            subDrag.set((s) => ({ ...s, dragId: null, dragIds: undefined, over: null }));
            // One at a time, so each lands after the last and they keep their order.
            void (async () => { for (const id of dragIds ?? (dragId ? [dragId] : [])) await moveSubitem(id, dragParent, row.id); })();
            return;
          }
          if (!dnd.drag.state.dragId) return;
          e.preventDefault();
          e.stopPropagation();
          dnd.dropOnRow(row, dnd.drag.state.over?.after ?? false, groupId);
        }}
      >
        <div className="cell sticky handle" style={{ width: HANDLE_W }}>
          {ctx.canEdit && (
            <span className="grip" draggable aria-label="Drag to reorder or move to another group (with the other selected items, when this one is selected)"
              onDragStart={(e) => {
                e.dataTransfer.effectAllowed = "move";
                e.dataTransfer.setData("text/x-row", row.id);
                dnd.start(row.id, groupId);
                const n = dnd.drag.state.dragIds?.length ?? 1;
                if (n > 1) setDragCount(e, n);
              }}
              onDragEnd={dnd.end}>
              <DragHandleDots2Icon />
            </span>
          )}
          {ctx.canEdit && (
            <input type="checkbox" className="row-check" checked={selected} aria-label={`Select ${row.title}`}
              onChange={(e) => selection.toggle(row, (e.nativeEvent as MouseEvent).shiftKey, grid.rowsIn(groupId))} />
          )}
        </div>
        {primary && (
          <div className={cx("cell sticky primary", ctx.canEdit && "editable")} style={{ width: widths[primary.id], left: HANDLE_W }} data-field-id={primary.id}>
            <div className="title-cell">
              {canNest ? (
                <button className="sub-toggle" data-open={expanded} onClick={toggle} aria-label={expanded ? "Hide subitems" : "Show subitems"}>
                  <ChevronRightIcon />
                </button>
              ) : null}
              <CellEditor field={primary} row={row} mode="grid" />
              <button className="open-btn" onClick={() => ctx.openRow(row.id)} aria-label="Open item"><EnterFullScreenIcon width={12} height={12} /> Open</button>
              {row.comment_count ? (
                <button className="row-count" onClick={() => ctx.openRow(row.id, "comments")} title={`${row.comment_count} comment${row.comment_count === 1 ? "" : "s"}`}
                  aria-label={`Open ${row.comment_count} comments`}>
                  <ChatBubbleIcon width={12} height={12} />{row.comment_count}
                </button>
              ) : null}
              {canNest && row.subitem_count ? (
                <button className="row-count" data-open={expanded} onClick={toggle} title={`${row.subitem_count} subitem${row.subitem_count === 1 ? "" : "s"}`}
                  aria-label={`${expanded ? "Hide" : "Show"} ${row.subitem_count} subitems`}>
                  <ListBulletIcon width={12} height={12} />{row.subitem_count}
                </button>
              ) : null}
            </div>
          </div>
        )}
        {colWindow && colWindow.before > 0 && <div className="col-gap" style={{ width: colWindow.before }} />}
        {rest.map((f) => <GridCell key={f.id} field={f} row={row} width={widths[f.id]} />)}
        {colWindow && colWindow.after > 0 && <div className="col-gap" style={{ width: colWindow.after }} />}
        <div className="cell filler" />
      </div>
    </WithContextMenu>
  );
});

const GridCell = memo(function GridCell({ field, row, width }: { field: Field; row: Row; width: number }) {
  const ui = fieldUI(field.type);
  const { canEdit, writeAs } = useBoardCtx();
  const editable = ui.editable && (writeAs ? !!writeAs(row, field) : canEdit);
  return (
    <div className={cx("cell", editable && !isClickable(field.type) && "editable", !ui.editable && "readonly", ui.align === "center" && "center")} style={{ width }} data-field-id={field.id}>
      <CellWidth.Provider value={width}><CellEditor field={field} row={row} mode="grid" /></CellWidth.Provider>
    </div>
  );
});
