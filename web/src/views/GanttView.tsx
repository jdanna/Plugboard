import { MixerVerticalIcon } from "@radix-ui/react-icons";
import { Popover } from "radix-ui";
import { useMemo, useState } from "react";
import { useBoardCtx } from "../board/context";
import { isSearching, noMatchText, searchedGroups } from "../board/searchGroups";
import { boardLookup, valueGroupFields, valueGrouping } from "../board/valueGroups";
import { PopoverBox } from "../components/ui/HoverScroll";
import { Field as FormField, Select } from "../components/ui/primitives";
import { holdsDates } from "../fields/dates";
import { isEditableType } from "../fields/types";
import type { Board, Field, GanttConfig, GanttScale, GanttShift, Row, ViewConfig } from "../lib/types";
import { Gantt } from "../widgets/Gantt";
import { GanttColumnForm } from "../widgets/GanttColumnForm";
import { byGroup, colorLegend, ganttItem, type GanttColumns, type GanttSection } from "../widgets/ganttLayout";
import { ColumnSelect } from "../widgets/sources";
import { ganttColumns } from "./ganttFields";

const writable = (f: Field) => isEditableType(f.type);
const UNSET: GanttConfig = {};

/** Rows by the board's groups, or by a column's values. */
function viewSections(board: Board, rows: Row[], columns: GanttColumns, groupBy: Field | undefined, members: Parameters<typeof valueGrouping>[2], canEdit: boolean): GanttSection[] {
  const section = (id: string, name: string, color: string | null, list: Row[]): GanttSection =>
    ({ id, name, color, items: list.map((r) => ganttItem(board, r, columns, color, canEdit, writable)) });
  if (groupBy) {
    const { groups, rows: byGroup } = valueGrouping(groupBy, rows, members, boardLookup(board));
    return groups.map((g) => section(g.id, g.name, g.color ?? null, byGroup.get(g.id) ?? []));
  }
  const grouped = byGroup(rows);
  return board.groups.map((g) => section(g.id, g.name, g.color ?? null, grouped.get(g.id) ?? []));
}

/** A board's items as bars over time. Search, filters and sort come from the toolbar (sort orders items within a group).
 *  `search`: the search text that `rows` already match. While it is set, a group without a matching item hides. */
export function GanttView({ board, rows, config, setConfig, search }: { board: Board; rows: Row[]; config: ViewConfig; setConfig: (c: ViewConfig) => void; search?: string }) {
  const ctx = useBoardCtx();
  const g = config.gantt ?? UNSET;
  const columns = useMemo(() => ganttColumns(board, g), [board, g]);
  const groupBy = valueGroupFields(board).find((f) => f.id === g.group_by);
  const sections = useMemo(() => {
    const all = columns ? viewSections(board, rows, columns, groupBy, ctx.members, ctx.canEdit) : [];
    const by = new Map(all.map((x) => [x.id, x]));
    return searchedGroups(all, (id) => by.get(id ?? "")?.items.length ?? 0, search);
  }, [board, rows, columns, groupBy, ctx.members, ctx.canEdit, search]);
  const legend = useMemo(() => (columns ? colorLegend([columns], [rows]) : []), [columns, rows]);
  // Saved with the view by those who can (setConfig); kept here too, for places that don't save (a board view widget).
  const [own, setOwn] = useState<GanttScale | null>(null);
  const [folded, setFolded] = useState<string[] | null>(null);
  if (!columns) {
    return (
      <div className="empty" style={{ margin: 24 }}>
        A Gantt chart shows items as bars over time, read from a date column.{" "}
        {!ctx.canEdit ? "This board doesn't have one yet." : board.fields.some(holdsDates) ? "Pick one under Customize." : "Add one to this board, then pick it under Customize."}
      </div>
    );
  }
  if (isSearching(search) && !sections.length) return <div className="empty" role="status" style={{ margin: 24 }}>{noMatchText(search!)}</div>;
  return (
    <div className="gantt-view">
      <Gantt sections={sections} scale={own ?? g.scale ?? "week"} shift={g.shift ?? "push"} openRow={ctx.openRow} legend={legend}
        collapsed={folded ?? config.collapsed ?? []}
        onCollapsed={(ids) => { setFolded(ids); setConfig({ ...config, collapsed: ids }); }}
        onScale={(s) => { setOwn(s); setConfig({ ...config, gantt: { ...g, scale: s } }); }} />
    </div>
  );
}

export const SHIFTS: { value: GanttShift; label: string }[] = [
  { value: "push", label: "Push them later if they'd overlap" },
  { value: "keep", label: "Move them too, keeping the gap" },
  { value: "none", label: "Leave them where they are" },
];

/** Toolbar control: the columns the chart reads, and how it behaves. */
export function GanttCustomize({ board, config, setConfig }: { board: Board; config: ViewConfig; setConfig: (c: ViewConfig) => void }) {
  const ctx = useBoardCtx();
  const g = config.gantt ?? UNSET;
  const set = (patch: Partial<GanttConfig>) => setConfig({ ...config, gantt: { ...g, ...patch } });
  return (
    <Popover.Root>
      <Popover.Trigger asChild>
        <button className="btn sm"><MixerVerticalIcon /> Customize</button>
      </Popover.Trigger>
      <Popover.Portal>
        <PopoverBox collisionPadding={8} className="popover wide gantt-customize" sideOffset={6} align="start">
          {board.fields.some(holdsDates) ? (
            <div className="stack">
              <GanttColumnForm board={board} value={g} onChange={set} canEdit={ctx.canEdit} />
              <FormField label="Group by">
                <ColumnSelect board={board} value={g.group_by} filter={(f) => valueGroupFields(board).includes(f)} none="The board's groups" onChange={(id) => set({ group_by: id })} />
              </FormField>
              <FormField label="When an item moves, those waiting for it">
                <Select value={g.shift ?? "push"} options={SHIFTS} onChange={(v) => set({ shift: v as GanttShift })} />
              </FormField>
            </div>
          ) : <p className="hint">Add a date column to show items on a Gantt chart.</p>}
        </PopoverBox>
      </Popover.Portal>
    </Popover.Root>
  );
}
