import { ArrowLeftIcon, ArrowRightIcon, ChevronDownIcon, EyeNoneIcon, Pencil1Icon, PlusIcon, ReloadIcon, TextIcon, TrashIcon, WidthIcon } from "@radix-ui/react-icons";
import { useContext, useRef, useState, useSyncExternalStore } from "react";
import { useConfirm } from "../components/ui/confirm";
import { Tip } from "../components/ui/primitives";
import { ActionMenu, nativeContextMenu, WithContextMenu, type MenuEntry } from "../components/ui/menu";
import { TypeIcon } from "../fields/icons";
import { fitWidth } from "../fields/measure";
import { fieldUI } from "../fields/registry";
import { linksBoards, linksRecords, typeLabel } from "../fields/types";
import { api, isPublic } from "../lib/api";
import { boardDataKeys, setOwnWidths, useApiAction, useMeta } from "../lib/hooks";
import { providerOf, refreshNote, type RecordRefresh } from "../lib/integrations";
import { HEADER_STYLES, type Field } from "../lib/types";
import { cx } from "../lib/util";
import { findField, useBoardCtx } from "./context";
import { HANDLE_W, SelectionContext, primaryChrome, type SectionProps } from "./gridShared";
import { useSummaryToggle } from "./summary";

/** `lite`: for a group far from view, the cells alone (their names and widths, so the group keeps its height) without
 *  the tooltips, menus and resize handles nobody can reach; GroupSection renders the full row once the group is near. */
/** `ids` with `fromId` put where `toId` is: before it when it comes from after it, else after it. null when either is
 *  missing. */
export function movedIds(ids: string[], fromId: string, toId: string): string[] | null {
  const from = ids.indexOf(fromId);
  const to = ids.indexOf(toId);
  if (from < 0 || to < 0) return null;
  const out = [...ids];
  out.splice(to, 0, ...out.splice(from, 1));
  return out;
}

export function HeaderRow({ board, allRows, groupRows, fields, width, setWidths, depth, sortable, onSort, sorted, onClearSort, onHide, openField, lite }: SectionProps & { lite?: boolean }) {
  const ctx = useBoardCtx();
  const selection = useContext(SelectionContext)!;
  const selected = useSyncExternalStore(selection.subscribe, () => {
    const n = groupRows.reduce((k, r) => k + (selection.has(r.id) ? 1 : 0), 0);
    return n && n === groupRows.length ? "all" : n ? "some" : "none";
  });
  const allSelected = selected === "all", someSelected = selected === "some";
  const { canEdit } = ctx;
  const run = useApiAction();
  const confirm = useConfirm();
  const [dragId, setDragId] = useState<string | null>(null);
  const [overId, setOverId] = useState<string | null>(null);
  const resizing = useRef<{ id: string; startX: number; startW: number } | null>(null);

  const patchField = (f: Field, body: Record<string, unknown>) =>
    run(() => api.patch(`/fields/${f.id}`, body), { failed: "Couldn't update column", invalidate: [["board"], ["subitems"]] });
  // Widths are each person's own (viewers' too): resizing and fitting change the column for the caller alone. A combine
  // widget's columns stand for several boards' columns: their widths are the widget's (`ctx.setWidth`), never the
  // boards'. Public pages have nobody to size them for.
  const ownWidth = ctx.setWidth;
  const resizable = !isPublic() && (!ctx.writeAs || !!ownWidth);
  const setWidth = (f: Field, body: { width?: number; fit_width?: boolean }) => {
    if (ownWidth) {
      if (body.width !== undefined) ownWidth(f.id, body.width);
      return;
    }
    return setOwnWidths(run, [[f.id, body]]);
  };

  const reorder = async (fromId: string, toId: string) => {
    const allIds = movedIds([...board.fields].sort((a, b) => a.position - b.position).map((f) => f.id), fromId, toId);
    if (!allIds || fields[0].id === fromId) return;
    await run(() => api.post(`/boards/${board.id}/fields/reorder`, { ids: allIds }),
      { failed: "Couldn't reorder", invalidate: [["board", board.id], ["subitems"]] });
  };
  /** The column menu's Move left and Move right: the keyboard's way to reorder columns (a drag needs a pointer). The
   *  first column stays first, as a drag keeps it. */
  const moveEntries = (f: Field): MenuEntry[] => {
    const i = fields.indexOf(f);
    if (!canEdit || i <= 0) return [];
    return [
      { label: "Move left", icon: <ArrowLeftIcon />, disabled: i <= 1, onSelect: () => reorder(f.id, fields[i - 1].id) },
      { label: "Move right", icon: <ArrowRightIcon />, disabled: i >= fields.length - 1, onSelect: () => reorder(f.id, fields[i + 1].id) },
    ];
  };

  const startResize = (e: React.PointerEvent, f: Field) => {
    e.preventDefault();
    e.stopPropagation();
    resizing.current = { id: f.id, startX: e.clientX, startW: width(f) };
    const move = (ev: PointerEvent) => {
      const r = resizing.current;
      if (r) setWidths((w) => ({ ...w, [r.id]: Math.max(70, Math.min(800, r.startW + ev.clientX - r.startX)) }));
    };
    const up = async (ev: PointerEvent) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      const r = resizing.current;
      resizing.current = null;
      if (!r || Math.abs(ev.clientX - r.startX) < 2) return;
      const w = Math.max(70, Math.min(800, r.startW + ev.clientX - r.startX));
      await setWidth(f, { width: Math.round(w), ...(f.fit_width ? { fit_width: false } : {}) });
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  const fitOnce = (f: Field) => {
    const nests = depth < 1 && board.kind === "board";
    const w = fitWidth(f, allRows(), ctx.members, (id) => findField(ctx, id), f.is_primary ? (r) => primaryChrome(r, nests) : 0);
    setWidths((s) => ({ ...s, [f.id]: w }));
    setWidth(f, { width: w });
  };

  const remove = async (f: Field) => {
    const extra = linksBoards(f.type) && f.config.inverse_field_id ? " The linked column on the other board keeps its links but becomes one-way." : "";
    if (!(await confirm({ title: `Delete column “${f.name}”?`, description: `All values in this column will be removed.${extra}`, confirm: "Delete column", danger: true }))) return;
    await run(() => api.del(`/fields/${f.id}`), { failed: "Couldn't delete column", invalidate: boardDataKeys() });
  };

  const { data: meta } = useMeta();
  const serviceOf = (f: Field) => providerOf(meta, f.config.provider as string | undefined)?.label ?? "the service";
  /** Reads every record that the column's cells link again (a job on the server): a record that changed long ago, or
   *  whose values were computed wrong, gets its values of now. */
  const refreshRecords = (f: Field) => run(() => api.post<RecordRefresh>(`/fields/${f.id}/records/refresh`, {}),
    { failed: "Couldn't start the refresh", ok: (r) => refreshNote(r, serviceOf(f)) });

  const summaryToggle = useSummaryToggle(board);
  const menu = (f: Field): MenuEntry[] => [
    canEdit && { label: "Edit column", icon: <Pencil1Icon />, onSelect: () => openField(f) },
    sortable && onSort && { label: sorted?.field_id === f.id && sorted.dir === "asc" ? "Sorted ascending" : "Sort ascending", icon: <span style={{ width: 15, textAlign: "center" }}>↑</span>, onSelect: () => onSort(f.id, "asc") },
    sortable && onSort && { label: sorted?.field_id === f.id && sorted.dir === "desc" ? "Sorted descending" : "Sort descending", icon: <span style={{ width: 15, textAlign: "center" }}>↓</span>, onSelect: () => onSort(f.id, "desc") },
    sortable && onClearSort && { label: sorted?.field_id === f.id ? "Clear sort" : "Clear subitem sort", icon: <span style={{ width: 15, textAlign: "center" }}>↕</span>, onSelect: onClearSort },
    (canEdit || resizable) && { kind: "separator" },
    resizable && !ownWidth && { kind: "check", label: "Fit width to content", checked: !!f.fit_width, onChange: (v) => { setWidths((s) => { const n = { ...s }; delete n[f.id]; return n; }); setWidth(f, { fit_width: v }); } },
    resizable && !f.fit_width && { label: "Fit width now", icon: <WidthIcon />, onSelect: () => fitOnce(f) },
    canEdit && {
      kind: "sub", label: "Header", icon: <TextIcon />,
      items: HEADER_STYLES.map((h): MenuEntry => ({ kind: "check", label: h.label, checked: (f.header ?? "both") === h.value, onChange: () => patchField(f, { header: h.value }) })),
    },
    canEdit && !isPublic() && linksRecords(f.type) && { label: `Refresh from ${serviceOf(f)}`, icon: <ReloadIcon />, onSelect: () => refreshRecords(f) },
    onHide && !f.is_primary && { label: "Hide", icon: <EyeNoneIcon />, onSelect: () => onHide(f.id) },
    canEdit && summaryToggle,
    ...moveEntries(f),
    canEdit && !f.is_primary && { kind: "separator" },
    canEdit && !f.is_primary && { label: "Delete column", icon: <TrashIcon />, danger: true, onSelect: () => remove(f) },
  ];

  const label = (f: Field) => (
    <span className="head-label">
      {(f.header ?? "both") !== "text" && <TypeIcon type={f.type} icon={f.icon} />}
      {(f.header ?? "both") !== "icon" && <span className="name">{f.name}</span>}
    </span>
  );
  // One right-click menu for the row (as GridRow has), for the column under the pointer: a menu per header cell, times
  // every group's header, mounted thousands of them on a board with many groups and columns.
  const menuField = useRef<Field | undefined>(undefined);
  return (
    <WithContextMenu items={() => (menuField.current ? menu(menuField.current) : [])}>
    <div className="grid-row header" onContextMenuCapture={(e) => {
      const id = (e.target as HTMLElement).closest<HTMLElement>("[data-field-id]")?.dataset.fieldId;
      menuField.current = fields.find((f) => f.id === id);
    }}>
      <div className="head-cell sticky handle" style={{ width: HANDLE_W, left: 0 }} {...nativeContextMenu}>
        {canEdit && (
          <input type="checkbox" className="row-check" checked={allSelected} disabled={!groupRows.length}
            ref={(el) => { if (el) el.indeterminate = someSelected; }}
            onChange={() => selection.setMany(groupRows, !allSelected)}
            aria-label="Select all items in this group" title="Select all" />
        )}
      </div>
      {fields.map((f, i) => (
          <div
            key={f.id}
            data-field-id={f.id}
            className={cx("head-cell", i === 0 && "sticky", overId === f.id && dragId !== f.id && "drag-over")}
            style={{ width: width(f), ...(i === 0 ? { left: HANDLE_W } : {}), justifyContent: fieldUI(f.type).align === "center" ? "center" : undefined }}
            draggable={canEdit && i > 0}
            onDragStart={(e) => { setDragId(f.id); e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/x-field", f.id); }}
            onDragOver={(e) => { if (dragId) { e.preventDefault(); setOverId(f.id); } }}
            onDragLeave={() => setOverId(null)}
            onDrop={(e) => { e.preventDefault(); if (dragId && i > 0) reorder(dragId, f.id); setDragId(null); setOverId(null); }}
            onDragEnd={() => { setDragId(null); setOverId(null); }}
            onDoubleClick={() => canEdit && openField(f)}
            title={f.header === "none" ? f.name : undefined}
          >
            {(f.header ?? "both") !== "none" && (lite ? label(f) : (
              <Tip content={<><strong>{f.name}</strong> <span className="subtle">· {typeLabel(f.type)}</span>
                {f.description && <div className="head-tip-desc">{f.description}</div>}</>}>
                {label(f)}
              </Tip>
            ))}
            {!lite && (
              <ActionMenu items={menu(f)}>
                <button className="btn ghost icon sm menu-btn" aria-label={`${f.name} options`}><ChevronDownIcon /></button>
              </ActionMenu>
            )}
            {resizable && !lite && (
              <span className="resize-handle" title="Drag to resize · double-click to fit"
                onPointerDown={(e) => startResize(e, f)} onClick={(e) => e.stopPropagation()}
                onDoubleClick={(e) => { e.stopPropagation(); fitOnce(f); }} />
            )}
          </div>
      ))}
      <div className="head-cell add-col" {...nativeContextMenu}>
        {canEdit && <button className="btn ghost icon sm" onClick={() => openField(null)} aria-label="Add column" title="Add column"><PlusIcon /></button>}
      </div>
      <div className="head-cell filler" {...nativeContextMenu} />
    </div>
    </WithContextMenu>
  );
}
