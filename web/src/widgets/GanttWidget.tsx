/** Items from one or more boards on one Gantt chart (Gantt.tsx draws it). One board shows by its groups, several a section
 *  each. Arrows reach across boards wherever a board's dependency column links to another one shown. */
import { useMemo, useState } from "react";
import { useRowParam } from "../board/context";
import { Field as FormField, Segmented, Select, Skeleton } from "../components/ui/primitives";
import { isEditableType } from "../fields/types";
import { useWorkspace } from "../layout/workspace";
import { canEditRole, type Field, type GanttShift } from "../lib/types";
import { ganttColumns, guessGantt } from "../views/ganttFields";
import { SHIFTS } from "../views/GanttView";
import { useFrame, useWidgetSearch, WidgetFrame } from "./frame";
import { Gantt } from "./Gantt";
import { GanttColumnForm } from "./GanttColumnForm";
import { byGroup, colorLegend, ganttItem, SCALES, type GanttSection } from "./ganttLayout";
import { boardsTitle, MissingHint, SourceList, useSources, useSourceControls, useWidgetSettings, type SetupProps } from "./sources";
import type { GanttWidget } from "./types";

const writable = (f: Field) => isEditableType(f.type);

export function GanttWidgetView({ widget }: { widget: GanttWidget }) {
  const ws = useWorkspace();
  const search = useWidgetSearch("Search items");
  const { data, loading, missing, error: loadError, retry } = useSources(widget.sources, search.q);
  const settings = useWidgetSettings(widget, GanttSetup);
  const controls = useSourceControls(widget, data);
  const { openRow } = useRowParam();
  const { onChange, editable } = useFrame();
  const canEdit = canEditRole(ws?.role);
  // Editors save the scale with the widget; viewers can switch for themselves.
  const [own, setOwn] = useState<GanttWidget["scale"] | null>(null);
  const [collapsed, setCollapsed] = useState<string[]>([]);
  const read = useMemo(() => data.flatMap((d) => { const columns = ganttColumns(d.board, d.source); return columns ? [{ ...d, columns }] : []; }), [data]);
  const sections = useMemo(() => {
    if (read.length !== 1) {
      return read.map((d): GanttSection => ({ id: d.board.id, name: d.board.name, color: d.board.color ?? null,
        items: d.rows.map((r) => ganttItem(d.board, r, d.columns, d.board.color ?? null, canEdit, writable)) }));
    }
    const [{ board, rows, columns }] = read;
    const grouped = byGroup(rows);
    return board.groups.map((g): GanttSection => ({ id: g.id, name: g.name, color: g.color ?? null,
      items: (grouped.get(g.id) ?? []).map((r) => ganttItem(board, r, columns, g.color ?? null, canEdit, writable)) }));
  }, [read, canEdit]);
  const legend = useMemo(() => colorLegend(read.map((d) => d.columns), read.map((d) => d.rows)), [read]);
  return (
    <WidgetFrame search={search} title={boardsTitle(data.map((d) => d.board), "Gantt")} className="gantt-widget" menu={[...controls.entries, settings.entry, { kind: "separator" }]}>
      {loading ? <Skeleton rows={6} /> : (
        <Gantt sections={sections} scale={own ?? widget.scale ?? "week"} shift={widget.shift ?? "push"} openRow={openRow} legend={legend}
          collapsed={collapsed} onCollapsed={setCollapsed} onScale={(s) => (editable ? onChange({ scale: s }, true) : setOwn(s))}>
          <MissingHint count={missing} error={loadError} retry={retry} />
        </Gantt>
      )}
      {settings.dialog}
      {controls.popover}
    </WidgetFrame>
  );
}

export function GanttSetup({ widget, onChange }: SetupProps<GanttWidget>) {
  const ws = useWorkspace();
  return (
    <div className="stack">
      <Segmented label="Show" value={widget.scale ?? "week"} onChange={(v) => onChange({ ...widget, scale: v })} options={SCALES} />
      <FormField label="When an item moves, those waiting for it">
        <Select value={widget.shift ?? "push"} options={SHIFTS} onChange={(v) => onChange({ ...widget, shift: v as GanttShift })} />
      </FormField>
      <SourceList sources={widget.sources} distinct onChange={(sources) => onChange({ ...widget, sources })} start={guessGantt}>
        {(board, source, set) => (
          <GanttColumnForm board={board} value={source} onChange={set} anyBoard canEdit={canEditRole(ws?.role)} color={widget.sources.length > 1 ? "Board color" : "Group color"} />
        )}
      </SourceList>
    </div>
  );
}
