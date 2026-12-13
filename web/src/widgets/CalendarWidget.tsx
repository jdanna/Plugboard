/** Items from one or more boards on the days their date columns name (Calendar.tsx draws them). */
import { useMemo, useState } from "react";
import { useRowParam } from "../board/context";
import { Segmented, Skeleton } from "../components/ui/primitives";
import { holdsDates } from "../fields/dates";
import { isPublic } from "../lib/api";
import { useMembers } from "../lib/hooks";
import type { User } from "../lib/types";
import { Calendar, PERIODS } from "./Calendar";
import { CalendarShowSettings, useCalendarItems } from "./calendarShow";
import type { Period } from "./calendarLayout";
import { sourceColumns } from "./chartData";
import { useFrame, useWidgetSearch, WidgetFrame } from "./frame";
import { boardsTitle, ColumnList, MissingHint, SourceList, useSources, useSourceControls, useWidgetSettings, type SetupProps } from "./sources";
import type { CalendarWidget } from "./types";

const NO_MEMBERS: User[] = [];

export function CalendarWidgetView({ widget }: { widget: CalendarWidget }) {
  const search = useWidgetSearch("Search items");
  const { data, loading, missing, error: loadError, retry } = useSources(widget.sources, search.q);
  const settings = useWidgetSettings(widget, CalendarSetup);
  const controls = useSourceControls(widget, data);
  const { openRow } = useRowParam();
  const { onChange, editable } = useFrame();
  // Editors save the period with the widget; viewers can switch for themselves.
  const [own, setOwn] = useState<Period | null>(null);
  const period: Period = own ?? widget.period ?? "month";
  const entries = useMemo(() => data.map((d) => ({ board: d.board, rows: d.rows, fields: sourceColumns(d), show: d.source })), [data]);
  // People named in details; public links serve no members, so their people columns read as empty.
  const members = useMembers(isPublic() ? undefined : data[0]?.board.workspace_id).data ?? NO_MEMBERS;
  const items = useCalendarItems(entries, members);
  return (
    <WidgetFrame search={search} title={boardsTitle(data.map((d) => d.board), "Calendar")} className="calendar-widget" menu={[...controls.entries, settings.entry, { kind: "separator" }]}>
      {loading ? <Skeleton rows={6} /> : (
        <Calendar items={items} period={period} openRow={openRow} onPeriod={(p) => (editable ? onChange({ period: p }, true) : setOwn(p))}>
          <MissingHint count={missing} error={loadError} retry={retry} />
        </Calendar>
      )}
      {settings.dialog}
      {controls.popover}
    </WidgetFrame>
  );
}

export function CalendarSetup({ widget, onChange }: SetupProps<CalendarWidget>) {
  const period = widget.period ?? "month";
  return (
    <div className="stack">
      <Segmented label="Show" value={period} onChange={(v) => onChange({ ...widget, period: v })} options={PERIODS} />
      <SourceList sources={widget.sources} onChange={(sources) => onChange({ ...widget, sources })}
        start={(board) => ({ fields: board.fields.filter(holdsDates).slice(0, 1).map((f) => f.id) })}>
        {(board, source, set) => (
          <div className="stack" style={{ gap: 0 }}>
            {board.fields.some(holdsDates)
              ? <ColumnList board={board} value={source.fields ?? []} filter={holdsDates} addLabel="Add a date column" onChange={(fields) => set({ fields })} />
              : <p className="hint">This board has no date columns.</p>}
            <CalendarShowSettings board={board} show={source} onChange={set} />
          </div>
        )}
      </SourceList>
    </div>
  );
}
