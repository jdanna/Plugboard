import { ArrowLeftIcon, ArrowRightIcon, ChatBubbleIcon, DotsHorizontalIcon, DragHandleDots2Icon, ListBulletIcon, MixerVerticalIcon, PlusIcon } from "@radix-ui/react-icons";
import { defaultRangeExtractor, useVirtualizer } from "@tanstack/react-virtual";
import { Popover } from "radix-ui";
import { memo, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { BOARD_FULL_HINT, useBoardCtx } from "../board/context";
import { CellEditProvider, CellEditor } from "../board/CellEditor";
import { useStableFn } from "../board/gridShared";
import { isSearching, noMatchText } from "../board/searchGroups";
import { visibleGroups } from "../board/Toolbar";
import { HoverScroll, PopoverBox } from "../components/ui/HoverScroll";
import { ActionMenu, WithContextMenu, type MenuEntry } from "../components/ui/menu";
import { Checkbox, Select, SwitchRow } from "../components/ui/primitives";
import { TypeIcon } from "../fields/icons";
import { textWidth } from "../fields/measure";
import { fieldUI } from "../fields/registry";
import { isClickable, isEmptyValue, isMultiValued } from "../fields/types";
import { viewFor } from "../fields/views";
import { useUpdateRow } from "../lib/hooks";
import { GROUPS_COLUMN, NONE_COLUMN, type Board, type Field, type KanbanConfig, type Row, type ViewConfig } from "../lib/types";
import { colorStyle, cx } from "../lib/util";
import { NewItemDialog } from "../widgets/draft";
import { afterLast, groupCards, kanbanColumns, kanbanGroupFields, kanbanSettings } from "./kanbanFields";

/** Move `id` next to `target` in an ordered list. */
function moveBeside(list: string[], id: string, target: string, after: boolean): string[] {
  const rest = list.filter((x) => x !== id);
  const at = rest.indexOf(target);
  if (at < 0) return list;
  rest.splice(after ? at + 1 : at, 0, id);
  return rest;
}

/** The column order after a column's menu moves `col` one place left (-1) or right (1), as a drag beside its neighbor
 *  does. null at an end. */
export function stepColumn(columns: string[], col: string, dir: -1 | 1): string[] | null {
  const i = columns.indexOf(col);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= columns.length) return null;
  return moveBeside(columns, col, columns[j], dir > 0);
}

/** `search`: the search text that `rows` already match. The columns stay during a search (they are where a card can
 *  move to, also when they are the board's groups); only a search without a match shows a note in their place.
 *  With the board's groups as columns (`byGroups`), a drag moves the card to the end of the other group, a column's
 *  New item goes into its group, and a filter on the group leaves only its groups' columns.
 *  With an integration status field as the column (`readOnly`), the service owns the value: no card moves between the
 *  columns, and only "No value" has a New item (a new item has no linked record yet). */
export function KanbanView({ board, rows, config, setConfig, search }: { board: Board; rows: Row[]; config: ViewConfig; setConfig: (c: ViewConfig) => void; search?: string }) {
  const ctx = useBoardCtx();
  const update = useUpdateRow();
  // A column's New item starts with that column's value, filled in first and created on confirm.
  const [creating, setCreating] = useState<string | null>(null);
  const { k, field, byGroups, readOnly, options, columns, cardFields, showLabels } = useMemo(() => kanbanSettings(board, config), [board, config]);
  // The columns on screen: a filter on the group leaves out the other groups' columns, as it does their sections in a table.
  const shown = useMemo(() => {
    const visible = byGroups ? visibleGroups(board, config.filters) : null;
    return visible ? columns.filter((c) => visible.includes(c)) : columns;
  }, [board, config.filters, byGroups, columns]);
  const [dragId, setDragId] = useState<string | null>(null);
  const [overCol, setOverCol] = useState<string | null>(null);
  // Column reordering only changes this view's layout (kanban.columns), never item data or the order of the board's groups.
  const [colDrag, setColDrag] = useState<string | null>(null);
  const [colOver, setColOver] = useState<{ col: string; after: boolean } | null>(null);
  const endColDrag = () => { setColDrag(null); setColOver(null); };
  // One name column width for every card, so values line up across the whole board (icon + gap + text).
  const labelWidth = useMemo(() => Math.ceil(Math.max(0, ...cardFields.map((f) => textWidth(f.name, 400, 13.5))) + 22), [cardFields]);
  const dropColumn = (target: string) => {
    const after = colOver?.col === target ? colOver.after : false;
    if (colDrag && colDrag !== target) setConfig({ ...config, kanban: { ...k, columns: moveBeside(columns, colDrag, target, after) } });
    endColDrag();
  };
  /** The column menu's Move left and Move right: the keyboard's way to do what the drag of a column head does. */
  const columnMenu = (col: string): MenuEntry[] => {
    const to = (dir: -1 | 1) => {
      // Past its neighbor on screen: a column that a filter leaves out is not a step.
      if (stepColumn(shown, col, dir)) setConfig({ ...config, kanban: { ...k, columns: moveBeside(columns, col, shown[shown.indexOf(col) + dir], dir > 0) } });
    };
    const i = shown.indexOf(col);
    return [
      { label: "Move left", icon: <ArrowLeftIcon />, disabled: i <= 0, onSelect: () => to(-1) },
      { label: "Move right", icon: <ArrowRightIcon />, disabled: i < 0 || i >= shown.length - 1, onSelect: () => to(1) },
    ];
  };

  const buckets = useMemo(() => {
    const m = new Map<string, Row[]>(columns.map((c) => [c, []]));
    if (byGroups) {
      for (const r of rows) if (r.group_id) m.get(r.group_id)?.push(r);
      for (const [c, list] of m) m.set(c, groupCards(list, !!config.sort?.length));
      return m;
    }
    if (!field) return m;
    const ids = new Set(options.map((o) => o.id));
    for (const r of rows) {
      // A status the service's list does not hold goes to "No value", as an option that the column lost does.
      const v = r.values[field.id];
      const key = typeof v === "string" && ids.has(v) ? v : NONE_COLUMN;
      m.get(key)?.push(r);
    }
    return m;
  }, [rows, field, byGroups, options, columns, config.sort]);
  const startCardDrag = useStableFn((id: string) => setDragId(id));
  const endCardDrag = useStableFn(() => { setDragId(null); setOverCol(null); });
  const openCard = useStableFn((id: string) => ctx.openRow(id));

  if (!field && !options.length) {
    return (
      <div className="empty" style={{ margin: 24 }}>
        Kanban groups items by a single-select column (like Status) or by the board's groups.{" "}
        {ctx.canEdit ? "Add such a column to this board, then pick it under Customize." : "This board doesn't have either yet."}
      </div>
    );
  }

  if (isSearching(search) && !rows.length) return <div className="empty" role="status" style={{ margin: 24 }}>{noMatchText(search!)}</div>;

  const drop = (col: string) => {
    const id = dragId;
    setDragId(null);
    setOverCol(null);
    if (!id) return;
    const row = rows.find((r) => r.id === id);
    if (!row || readOnly) return;
    if (!field) {
      // Last in the other group, as an item that a table's Move to group sends there.
      if (row.group_id !== col) update.mutate({ rowId: id, group_id: col, position: afterLast(buckets.get(col) ?? []) });
      return;
    }
    const value = col === NONE_COLUMN ? null : col;
    if ((row.values[field.id] ?? null) === value) return;
    update.mutate({ rowId: id, values: { [field.id]: value } });
  };

  // Cards are memoized: a drag over a column, a new search or a column's count changing re-renders only cards that changed.
  const renderCard = (r: Row) => (
    <KanbanCard key={r.id} row={r} dragging={dragId === r.id} draggable={ctx.canEdit && !readOnly} hasSubitems={board.kind === "board"}
      cardFields={cardFields} showLabels={showLabels} onDragStart={startCardDrag} onDragEnd={endCardDrag} onOpen={openCard} />
  );

  return (
    <CellEditProvider><div className="kanban" style={{ "--kanban-label-w": `${labelWidth}px` } as React.CSSProperties}>
      {shown.map((col) => {
        const opt = options.find((o) => o.id === col);
        const list = buckets.get(col) ?? [];
        return (
          <section key={col} style={colorStyle(opt?.color ?? "slate")}
            className={cx("kanban-col", overCol === col && dragId && "drop-target", colDrag === col && "dragging",
              colOver?.col === col && colDrag && colDrag !== col && (colOver.after ? "col-drop-after" : "col-drop-before"))}
            onDragOver={(e) => {
              if (colDrag) {
                e.preventDefault();
                const r = e.currentTarget.getBoundingClientRect();
                const after = e.clientX > r.left + r.width / 2;
                if (colOver?.col !== col || colOver.after !== after) setColOver({ col, after });
                return;
              }
              if (!dragId) return;
              e.preventDefault();
              if (overCol !== col) setOverCol(col);
            }}
            onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setOverCol(null); }}
            onDrop={(e) => { e.preventDefault(); if (colDrag) dropColumn(col); else drop(col); }}>
            <WithContextMenu items={() => columnMenu(col)}>
              <header className="kanban-col-head" draggable title="Drag to reorder columns"
                onDragStart={(e) => { e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/x-kanban-column", col); setColDrag(col); }}
                onDragEnd={endColDrag}>
                <DragHandleDots2Icon className="kanban-col-grip" />
                <span className="kanban-col-dot" />
                <span className="truncate">{opt?.label ?? "No value"}</span>
                <span className="count">{list.length}</span>
                <ActionMenu items={columnMenu(col)} align="end">
                  <button className="btn ghost icon sm kanban-col-more" aria-label={`Options for ${opt?.label ?? "No value"}`}><DotsHorizontalIcon /></button>
                </ActionMenu>
              </header>
            </WithContextMenu>
            <KanbanCards list={list} renderCard={renderCard} dragId={dragId} estimate={44 + cardFields.length * 30}>
              {ctx.canEdit && (!readOnly || col === NONE_COLUMN) && (
                <button className="btn ghost sm kanban-add" disabled={ctx.full} title={ctx.full ? BOARD_FULL_HINT : undefined} onClick={() => setCreating(col)}><PlusIcon /> New item</button>
              )}
            </KanbanCards>
          </section>
        );
      })}
    </div>
    {creating !== null && (
      <NewItemDialog ctx={ctx} groupId={field ? board.groups[0]?.id ?? null : creating} onClose={() => setCreating(null)}
        initial={!field || creating === NONE_COLUMN ? {} : { [field.id]: { raw: creating, shown: creating } }}
        first={kanbanColumns(board, config)} />
    )}
    </CellEditProvider>
  );
}

const KanbanCard = memo(function KanbanCard({ row: r, dragging, draggable, hasSubitems, cardFields, showLabels, onDragStart, onDragEnd, onOpen }: {
  row: Row; dragging: boolean; draggable: boolean; hasSubitems: boolean; cardFields: Field[]; showLabels: boolean;
  onDragStart: (id: string) => void; onDragEnd: () => void; onOpen: (id: string) => void;
}) {
  // The same item can show in two boards of one page (widgets): ids come from useId, not from the row.
  const uid = useId();
  return (
    <article className={cx("kanban-card", dragging && "dragging")} draggable={draggable}
      // Not role="button": a button's content is flattened, and the card holds its columns' values. The card is named by
      // its title, and its description says how to open it.
      tabIndex={0} aria-labelledby={`${uid}-title`} aria-describedby={`${uid}-help`}
      onDragStart={(e) => { e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/x-row", r.id); onDragStart(r.id); }}
      onDragEnd={onDragEnd}
      onClick={() => onOpen(r.id)}
      onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onOpen(r.id); } }}>
      <div className="kanban-card-top">
        <div className="kanban-card-title" id={`${uid}-title`}>{r.title || <span className="subtle">Untitled</span>}</div>
        <span id={`${uid}-help`} className="sr-only">Press Enter to open the item.</span>
        <CardCounts row={r} hasSubitems={hasSubitems} />
      </div>
      {cardFields.length > 0 && (
        <div className={cx("kanban-card-fields", !showLabels && "no-labels")}>
          {cardFields.map((f) => <CardField key={f.id} field={f} row={r} showLabel={showLabels} />)}
        </div>
      )}
    </article>
  );
});

const VIRTUALIZE_AT = 50;

/** A column's cards, virtualized against the column's own scroll once there are many. The dragged card always
 *  stays mounted, so its drag events still fire after it scrolls out of view. */
function KanbanCards({ list, renderCard, dragId, estimate, children }: {
  list: Row[]; renderCard: (r: Row) => ReactNode; dragId: string | null; estimate: number; children?: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const virtual = list.length > VIRTUALIZE_AT;
  const dragIndex = dragId ? list.findIndex((r) => r.id === dragId) : -1;
  const v = useVirtualizer({
    count: virtual ? list.length : 0,
    getScrollElement: () => ref.current,
    estimateSize: () => estimate,
    getItemKey: (i) => list[i].id,
    overscan: 6,
    rangeExtractor: (range) => {
      const out = defaultRangeExtractor(range);
      return dragIndex < 0 || out.includes(dragIndex) ? out : [...out, dragIndex].sort((a, b) => a - b);
    },
  });
  return (
    <div className="kanban-cards" ref={ref}>
      {virtual ? (
        <div className="kanban-virtual" style={{ height: v.getTotalSize() }}>
          {v.getVirtualItems().map((it) => (
            <div key={it.key} data-index={it.index} ref={v.measureElement} style={{ transform: `translateY(${it.start}px)` }}>
              {renderCard(list[it.index])}
            </div>
          ))}
        </div>
      ) : list.map(renderCard)}
      {children}
    </div>
  );
}

/** Subitem and comment counts; each opens the item on that tab. */
export function CardCounts({ row, hasSubitems }: { row: Row; hasSubitems: boolean }) {
  const ctx = useBoardCtx();
  const subs = hasSubitems ? row.subitem_count : 0;
  const comments = row.comment_count ?? 0;
  if (!subs && !comments) return null;
  const open = (tab: "subitems" | "comments") => (e: React.MouseEvent) => { e.stopPropagation(); ctx.openRow(row.id, tab); };
  return (
    <span className="kanban-card-counts" onKeyDown={(e) => e.stopPropagation()}>
      {/* Same order as the table: comments, then subitems. */}
      {comments > 0 && (
        <button className="row-count" onClick={open("comments")} title={`${comments} comment${comments === 1 ? "" : "s"}`} aria-label={`Open ${comments} comments`}>
          <ChatBubbleIcon width={12} height={12} />{comments}
        </button>
      )}
      {subs > 0 && (
        <button className="row-count" onClick={open("subitems")} title={`${subs} subitem${subs === 1 ? "" : "s"}`} aria-label={`Open ${subs} subitems`}>
          <ListBulletIcon width={12} height={12} />{subs}
        </button>
      )}
    </span>
  );
}

/** Column types edited in place on cards, through their dropdown. */
const editableOnCard = (type: string) => !!fieldUI(type).onCard || isMultiValued(type);

/** A card's line for one column: its name (unless labels are off), then the value. An interactive value (an editor,
 *  a button) keeps its clicks and keys from also opening the card. */
function CardFieldShell({ field, showLabel, interactive, children }: { field: Field; showLabel: boolean; interactive?: boolean; children: ReactNode }) {
  const stop = interactive ? { onClick: (e: React.SyntheticEvent) => e.stopPropagation(), onKeyDown: (e: React.SyntheticEvent) => e.stopPropagation() } : {};
  return (
    <div className="kanban-card-field">
      {showLabel && <span className="kanban-card-label" title={field.name}><TypeIcon type={field.type} icon={field.icon} /><span className="truncate">{field.name}</span></span>}
      <span className="kanban-card-value" {...stop}>{children}</span>
    </div>
  );
}

export function CardField({ field, row, showLabel }: { field: Field; row: Row; showLabel: boolean }) {
  const ctx = useBoardCtx();
  const View = viewFor(field.type);
  const value = row.values[field.id];
  // Same dropdown editor as the table. Buttons run their automation.
  if (editableOnCard(field.type) && (ctx.canEdit || !isEmptyValue(value))) {
    return <CardFieldShell field={field} showLabel={showLabel} interactive><CellEditor field={field} row={row} mode="grid" /></CardFieldShell>;
  }
  if (isClickable(field.type)) {
    return <CardFieldShell field={field} showLabel={showLabel} interactive><CellEditor field={field} row={row} mode="panel" /></CardFieldShell>;
  }
  if (isEmptyValue(value)) return null;
  return <CardFieldShell field={field} showLabel={showLabel}><View field={field} value={value} rowId={row.id} /></CardFieldShell>;
}

/** Toolbar control: group-by column, which columns show, and which fields appear on cards. */
export function KanbanCustomize({ board, config, setConfig }: { board: Board; config: ViewConfig; setConfig: (c: ViewConfig) => void }) {
  const { k, field, byGroups, readOnly, options, allColumns, columns, cardable, cardFields, showLabels } = kanbanSettings(board, config);
  const set = (patch: Partial<KanbanConfig>) => setConfig({ ...config, kanban: { ...k, ...patch } });
  const toggle = (list: string[], id: string, on: boolean, order: string[]) =>
    order.filter((x) => (x === id ? on : list.includes(x)));
  /** Show or hide a column, keeping the dragged order: a re-shown column returns beside its natural neighbor. */
  const toggleColumn = (id: string, on: boolean): Partial<KanbanConfig> => {
    // Groups show unless hidden (kanbanSettings), so their hidden ones are kept too.
    const hidden = byGroups ? { hidden_columns: [...(k.hidden_columns ?? []).filter((c) => c !== id && allColumns.includes(c)), ...(on ? [] : [id])] } : {};
    if (!on) return { columns: columns.filter((c) => c !== id), ...hidden };
    const next = allColumns.slice(allColumns.indexOf(id) + 1).find((c) => columns.includes(c));
    return { columns: next ? moveBeside([...columns, id], id, next, false) : [...columns, id], ...hidden };
  };
  const groupable = kanbanGroupFields(board);
  return (
    <Popover.Root>
      <Popover.Trigger asChild>
        <button className="btn sm"><MixerVerticalIcon /> Customize</button>
      </Popover.Trigger>
      <Popover.Portal>
        <PopoverBox collisionPadding={8} className="popover wide" sideOffset={6} align="start">
          <div className="stack" style={{ gap: 12 }}>
            <div>
              <div className="tag" style={{ marginBottom: 6 }}>Group by</div>
              <Select value={byGroups ? GROUPS_COLUMN : field?.id} onChange={(id) => set({ field_id: id, columns: undefined, hidden_columns: undefined })}
                options={[...groupable.map((f) => ({ value: f.id, label: f.name })), { value: GROUPS_COLUMN, label: "Board groups" }]} style={{ width: "100%" }} />
              {!groupable.length && <p className="hint">Add a single-select column (like Status) to group by it instead.</p>}
              {readOnly && <p className="hint">The connected service sets this status. A card does not move between the columns.</p>}
            </div>
            {(field || byGroups) && (
              <div>
                <div className="tag" style={{ marginBottom: 6 }}>Columns</div>
                <HoverScroll className="option-list" style={{ marginTop: 0 }}>
                  {[...columns, ...allColumns.filter((c) => !columns.includes(c))].map((c) => {
                    const opt = options.find((o) => o.id === c);
                    return (
                      <label key={c} className="option-btn" style={{ cursor: "pointer" }}>
                        <Checkbox checked={columns.includes(c)} onChange={(on) => set(toggleColumn(c, on))} />
                        <span className="kanban-col-dot" style={colorStyle(opt?.color ?? "slate")} /> {opt?.label ?? "No value"}
                      </label>
                    );
                  })}
                </HoverScroll>
              </div>
            )}
            <div>
              <div className="tag" style={{ marginBottom: 6 }}>Shown on cards</div>
              <SwitchRow label="Show field names" hint="Off shows just the values." checked={showLabels} onChange={(v) => set({ show_labels: v })} />
              <HoverScroll className="option-list" style={{ marginTop: 0 }}>
                {cardable.map((f) => (
                  <label key={f.id} className="option-btn" style={{ cursor: "pointer" }}>
                    <Checkbox checked={cardFields.some((x) => x.id === f.id)}
                      onChange={(on) => set({ card_fields: toggle(cardFields.map((x) => x.id), f.id, on, cardable.map((x) => x.id)) })} />
                    <TypeIcon type={f.type} icon={f.icon} /> {f.name}
                  </label>
                ))}
              </HoverScroll>
            </div>
          </div>
        </PopoverBox>
      </Popover.Portal>
    </Popover.Root>
  );
}
