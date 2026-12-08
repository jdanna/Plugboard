/** Several boards in one table, like a board's table view (combine.ts matches their columns and stands a board in for them
 *  all, a group per board or per group name). Cells edit each item on its own board; filters, sorts, grouping and hidden columns are the
 *  widget's, saved with it. */
import { CaretSortIcon, Cross2Icon, EyeNoneIcon, MixerHorizontalIcon, MixerVerticalIcon, PlusIcon } from "@radix-ui/react-icons";
import { useQueries } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { BoardContext, findField, useRowParam, type BoardCtx } from "../board/context";
import { BoardGrid } from "../board/Grid";
import { activeFilters, FilterEditor, SortEditor } from "../board/Toolbar";
import { valueGroupFields } from "../board/valueGroups";
import { HoverScroll } from "../components/ui/HoverScroll";
import type { MenuEntry } from "../components/ui/menu";
import { Checkbox, Field as FormField, Segmented, Select, Skeleton } from "../components/ui/primitives";
import { TypeIcon } from "../fields/icons";
import { hasValue } from "../fields/types";
import { useWorkspace } from "../layout/workspace";
import { boardQuery, useMembers } from "../lib/hooks";
import { canEditRole, type Board, type Field, type Row } from "../lib/types";
import { BY_GROUPS, combineColumns, combinedBoard, combinedRows, matchColumns, nameKey, rekeyView, sortRows, toManual, toNamed, withSources, writeTarget } from "./combine";
import { NewItemDialog } from "./draft";
import { useFrame, useWidgetSearch, WidgetFrame } from "./frame";
import { boardsTitle, MenuPopover, SourceList, useSources, useWidgetSettings, type SetupProps } from "./sources";
import { newWidgetId, type CombineView, type CombineWidget } from "./types";

const BOARDS = "$boards";

export function CombineWidgetView({ widget }: { widget: CombineWidget }) {
  const ws = useWorkspace();
  const members = useMembers(ws?.id);
  const { openRow } = useRowParam();
  const { onChange, editable } = useFrame();
  const search = useWidgetSearch("Search items");
  const { data, loading, missing } = useSources(widget.sources, search.q);
  const settings = useWidgetSettings(widget, CombineSetup);
  const view: CombineView = widget.view ?? {};
  const boards = useMemo(() => data.map((d) => d.board), [data]);
  const id = `combine-${widget.id}`;
  const columns = useMemo(() => combineColumns(boards, widget, id), [boards, widget.match, widget.columns, id]);  // eslint-disable-line react-hooks/exhaustive-deps
  const table = view.table ?? {};
  const byGroups = table.group_by === BY_GROUPS;
  // Filters on "Board" are on the boards whichever way the table groups.
  const byBoard = useMemo(() => (boards.length ? combinedBoard(id, boards, columns) : undefined), [id, boards, columns]);
  const grouped = useMemo(() => (byGroups && boards.length ? combinedBoard(id, boards, columns, true) : byBoard), [byGroups, byBoard, id, boards, columns]);
  // The widget's own widths stand in for the columns' (the first board's, else the type's default).
  const board = useMemo(() => (grouped && view.widths ? { ...grouped, fields: grouped.fields.map((f) => {
    const w = view.widths?.[f.id];
    return w ? { ...f, width: w, fit_width: false } : f;
  }) } : grouped), [grouped, view.widths]);
  const canEdit = canEditRole(ws?.role);
  // The latest save, for the context's `setWidth` (kept stable, so the grid doesn't re-render on every save).
  const setWidthRef = useRef<(fieldId: string, width: number) => void>(() => {});
  const ctx = useMemo((): BoardCtx | null => {
    if (!board || !ws) return null;
    const at = new Map(boards.map((b, i) => [b.id, i]));
    const byKey = new Map(columns.map((c) => [c.key, c]));
    return {
      board, rootBoard: board, workspaceId: ws.id, members: members.data ?? [], canEdit: false, openRow,
      writeAs: (row, field) => {
        const i = at.get(row.board_id), c = byKey.get(field.id);
        return canEdit && i !== undefined && c ? writeTarget(c, i) : null;
      },
      // Subitems (open under their items) are on boards of their own, and edit as they do there.
      own: { board: (row) => boards[at.get(row.board_id) ?? -1], canEdit },
      // A width is saved with the widget by those who can change it; for others it lasts while the table is shown.
      setWidth: (fieldId, width) => { if (editable) setWidthRef.current(fieldId, width); },
    };
  }, [board, boards, columns, ws, members.data, openRow, canEdit, editable]);
  const cache = useMemo(() => new WeakMap<Row, Row>(), [columns, byGroups]);
  const rows = useMemo(() => (ctx ? sortRows(combinedRows(data, columns, cache, byGroups), view.sort, ctx.board, ctx.members, (fid) => findField(ctx, fid)) : []),
    [ctx, data, columns, cache, byGroups, view.sort]);
  const [collapsed, setCollapsed] = useState<string[] | undefined>();
  const [open, setOpen] = useState<"filter" | "sort" | null>(null);
  const [creating, setCreating] = useState<Board | null>(null);

  // Every save writes each board's filters and columns afresh (what its row query and public links read).
  const all = data.length === widget.sources.length;
  const save = (patch: Partial<CombineWidget>) => onChange(all ? withSources({ ...widget, ...patch }, boards) : patch, true);
  const setView = (patch: Partial<CombineView>) => save({ view: { ...view, ...patch } });
  setWidthRef.current = (fieldId, width) => setView({ widths: { ...view.widths, [fieldId]: Math.round(width) } });
  const filters = activeFilters(view.filters).length, sorts = view.sort?.length ?? 0;
  const groupable = board ? valueGroupFields(board) : [];
  const groupBy = byGroups || groupable.some((f) => f.id === table.group_by) ? table.group_by! : BOARDS;
  const shownColumns = (b: Board) => {
    const i = boards.indexOf(b);
    return columns.filter((c) => !view.hidden?.includes(c.key)).flatMap((c) => (c.fields[i] ? [c.fields[i]!] : []));
  };
  const menu: MenuEntry[] = [
    canEdit && boards.length > 0 && (boards.length === 1
      ? { label: "New item", icon: <PlusIcon />, onSelect: () => setCreating(boards[0]) }
      : { kind: "sub", label: "New item in", icon: <PlusIcon />, items: boards.map((b) => ({ label: b.name, onSelect: () => setCreating(b) })) }),
    editable && !!board && { label: `Filter…${filters ? ` (${filters})` : ""}`, icon: <MixerHorizontalIcon />, onSelect: () => setOpen("filter") },
    editable && !!board && { label: `Sort…${sorts ? ` (${sorts})` : ""}`, icon: <CaretSortIcon />, onSelect: () => setOpen("sort") },
    editable && !!board && {
      kind: "sub", label: "Group by", icon: <MixerVerticalIcon />, disabled: !!table.flat,
      items: [{ label: `Board${groupBy === BOARDS ? " ✓" : ""}`, onSelect: () => setView({ table: { ...table, group_by: undefined } }) },
        { label: `Board groups${byGroups ? " ✓" : ""}`, onSelect: () => setView({ table: { ...table, group_by: BY_GROUPS } }) },
        groupable.length > 0 && { kind: "separator" },
        ...groupable.map((f) => ({ label: `${f.name}${groupBy === f.id ? " ✓" : ""}`, onSelect: () => setView({ table: { ...table, group_by: f.id } }) }))],
    },
    editable && !!board && { kind: "check", label: "One list", checked: !!table.flat, onChange: (v) => setView({ table: { ...table, flat: v || undefined } }) },
    editable && !!board && { kind: "check", label: "Alternate row shading", checked: !!table.striped, onChange: (v) => setView({ table: { ...table, striped: v || undefined } }) },
    editable && !!board && columns.length > 1 && {
      kind: "sub", label: "Columns", icon: <EyeNoneIcon />,
      items: columns.slice(1).map((c) => ({ kind: "check", label: c.field.name, checked: !view.hidden?.includes(c.key),
        onChange: (v: boolean) => setView({ hidden: v ? view.hidden?.filter((k) => k !== c.key) : [...(view.hidden ?? []), c.key] }) })),
    },
    settings.entry,
    { kind: "separator" },
  ];

  return (
    <WidgetFrame search={search} title={boardsTitle(boards, "Combined boards")} hint={board ? rows.length : undefined} menu={menu}
      actions={canEdit && boards.length === 1 && (
        <button className="btn ghost icon sm" title="New item" aria-label={`New item in ${boards[0].name}`} onClick={() => setCreating(boards[0])}><PlusIcon /></button>
      )}>
      {loading || (!ctx && !missing) ? <Skeleton rows={Math.max(2, widget.h - 4)} /> : !ctx ? (
        <p className="hint">The boards this widget reads couldn't be loaded.</p>
      ) : (
        <BoardContext.Provider value={ctx}>
          <BoardGrid board={ctx.board} rows={rows} hidden={view.hidden} manualOrder={false} collapsedGroups={collapsed} onCollapsedGroupsChange={setCollapsed}
            groupHeights={view.heights} onGroupHeightsChange={editable ? (heights) => setView({ heights }) : undefined} layout={view.table}
            onSort={editable ? (fid, dir) => setView({ sort: [{ field_id: fid, dir }] }) : undefined}
            onHide={editable ? (fid) => setView({ hidden: [...(view.hidden ?? []), fid] }) : undefined} />
        </BoardContext.Provider>
      )}
      {open && board && (
        <MenuPopover filters={open === "filter"} onClose={() => setOpen(null)}>
          {open === "filter"
            ? <FilterEditor board={byBoard!} filters={view.filters ?? []} groupLabel="Board" onChange={(f) => setView({ filters: f })} />
            : <SortEditor board={board} sort={view.sort ?? []} onChange={(s) => setView({ sort: s })} hint="Items from every board, in one order." meta={false} />}
        </MenuPopover>
      )}
      {settings.dialog}
      {creating && ws && (
        <NewItemDialog ctx={{ board: creating, rootBoard: creating, workspaceId: ws.id, members: members.data ?? [], canEdit, openRow }}
          groupId={creating.groups[0]?.id ?? null} first={shownColumns(creating)} onClose={() => setCreating(null)} />
      )}
    </WidgetFrame>
  );
}

// ── settings ─────────────────────────────────────────────────────────────

const MATCHES = [{ value: "name", label: "Same name" }, { value: "manual", label: "Chosen" }] as const;

export function CombineSetup({ widget, onChange }: SetupProps<CombineWidget>) {
  const queries = useQueries({ queries: widget.sources.map((s) => boardQuery(s.board_id)) });
  const loaded = queries.map((q) => q.data);
  const boards = loaded.every(Boolean) ? (loaded as Board[]) : null;
  const stamp = queries.map((q) => q.dataUpdatedAt).join();
  // Each board's columns and filters follow from the rest once the boards have loaded.
  useEffect(() => {
    if (!boards) return;
    const next = withSources(widget, boards);
    if (JSON.stringify(next.sources) !== JSON.stringify(widget.sources)) onChange(next);
  }, [widget, stamp]);  // eslint-disable-line react-hooks/exhaustive-deps
  const set = (patch: Partial<CombineWidget>) => onChange({ ...widget, ...patch });
  const match = widget.match ?? "name";
  const switchTo = (to: "name" | "manual") => {
    if (!boards) return set({ match: to });
    if (to === "manual") {
      const { columns, keys } = toManual(boards, widget.view, newWidgetId);
      set({ match: to, columns, view: rekeyView(widget.view, keys) });
    } else set({ match: to, view: rekeyView(widget.view, toNamed(boards, widget.columns)) });
  };
  return (
    <div className="stack">
      <SourceList sources={widget.sources} distinct onChange={(sources) => set({ sources })}>{() => null}</SourceList>
      {widget.sources.length > 0 && (
        <FormField label="Columns that match" hint={match === "name"
          ? "Columns with the same name and type show as one. Columns only one board has show too, empty for the others."
          : "Choose each column, and which column of each board shows in it (of the same type)."}>
          <Segmented label="Columns that match" value={match} options={MATCHES} onChange={switchTo} />
        </FormField>
      )}
      {boards && (match === "name" ? <NamedColumns widget={widget} boards={boards} onChange={onChange} />
        : <ChosenColumns widget={widget} boards={boards} onChange={onChange} />)}
    </div>
  );
}

const typed = (f: Field, label = f.name) => <span className="row" style={{ gap: 6 }}><TypeIcon type={f.type} icon={f.icon} /> {label}</span>;
const onBoards = (fields: (Field | undefined)[], boards: Board[]) =>
  fields.flatMap((f, i) => (f ? [boards[i].name] : [])).join(", ");

/** Matching by name: each column it makes, shown or hidden. */
function NamedColumns({ widget, boards, onChange }: { widget: CombineWidget; boards: Board[]; onChange: (w: CombineWidget) => void }) {
  const columns = matchColumns(boards, widget).slice(1);
  const hidden = widget.view?.hidden ?? [];
  if (!columns.length) return <p className="hint">These boards have no columns besides their names.</p>;
  return (
    <HoverScroll className="option-list combine-columns">
      {columns.map((c) => (
        <label key={c.key} className="option-btn" style={{ cursor: "pointer" }}>
          <Checkbox checked={!hidden.includes(c.key)}
            onChange={(v) => onChange({ ...widget, view: { ...widget.view, hidden: v ? hidden.filter((k) => k !== c.key) : [...hidden, c.key] } })} />
          {typed(c.fields.find(Boolean)!, c.name)}
          <span className="subtle truncate">{onBoards(c.fields, boards)}</span>
        </label>
      ))}
    </HoverScroll>
  );
}

const NONE = "-";

/** Matching by hand: each column's name and, per board, which of its columns (of the column's type) shows there. */
function ChosenColumns({ widget, boards, onChange }: { widget: CombineWidget; boards: Board[]; onChange: (w: CombineWidget) => void }) {
  const columns = widget.columns ?? [];
  const setColumns = (next: typeof columns) => onChange({ ...widget, columns: next });
  const used = new Set(columns.flatMap((c) => c.fields));
  const free = boards.flatMap((b) => b.fields.filter((f) => !f.is_primary && hasValue(f.type) && !used.has(f.id)).map((f) => ({ b, f })));
  const add = (id: string) => {
    const { f } = free.find((x) => x.f.id === id)!;
    // The other boards' columns of the same name and type come along; any can be changed.
    const fields = boards.flatMap((b) => [b.fields.find((x) => x.id === f.id) ?? b.fields.find((x) => !used.has(x.id) && !x.is_primary && nameKey(x) === nameKey(f))])
      .flatMap((x) => (x ? [x.id] : []));
    setColumns([...columns, { key: `c:${newWidgetId()}`, name: f.name, fields }]);
  };
  return (
    <div className="stack" style={{ gap: 10 }}>
      {columns.map((c, ci) => {
        const all = boards.flatMap((b) => b.fields);
        const first = all.find((f) => c.fields.includes(f.id));
        const setColumn = (patch: Partial<typeof c>) => setColumns(columns.map((x, j) => (j === ci ? { ...x, ...patch } : x)));
        return (
          <div key={c.key} className="source-card">
            <div className="source-card-head">
              <FormField label="Column">
                <input className="input" value={c.name} maxLength={200} onChange={(e) => setColumn({ name: e.target.value })}
                  onBlur={() => !c.name.trim() && first && setColumn({ name: first.name })} />
              </FormField>
              <button className="btn ghost icon sm source-remove" aria-label={`Remove ${c.name}`} title="Remove column"
                onClick={() => setColumns(columns.filter((_, j) => j !== ci))}><Cross2Icon /></button>
            </div>
            <div className="source-fields">
              {boards.map((b) => {
                const own = b.fields.find((f) => c.fields.includes(f.id));
                const options = [
                  { value: NONE, label: <span className="subtle">None</span> },
                  ...b.fields.filter((f) => !f.is_primary && (!first || f.type === first.type) && (f === own || !used.has(f.id)))
                    .map((f) => ({ value: f.id, label: typed(f) })),
                ];
                return (
                  <FormField key={b.id} label={b.name}>
                    <Select value={own?.id ?? NONE} options={options} onChange={(v) => {
                      const rest = c.fields.filter((id) => id !== own?.id);
                      const fields = v === NONE ? rest : [...rest, v];
                      if (fields.length) setColumn({ fields });
                    }} />
                  </FormField>
                );
              })}
            </div>
          </div>
        );
      })}
      {free.length > 0 && (
        <div className="widget-setup-pick">
          <Select key={columns.length} value={undefined} placeholder="Add a column" onChange={add}
            options={free.map(({ b, f }) => ({ value: f.id, label: typed(f, boards.length > 1 ? `${f.name} · ${b.name}` : f.name) }))} />
        </div>
      )}
      {!columns.length && <p className="hint" style={{ margin: 0 }}>Only the items' names show until you add a column.</p>}
    </div>
  );
}
