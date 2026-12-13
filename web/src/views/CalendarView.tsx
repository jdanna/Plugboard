import { MixerVerticalIcon } from "@radix-ui/react-icons";
import { Popover } from "radix-ui";
import { useMemo, useState } from "react";
import { useBoardCtx } from "../board/context";
import { PopoverBox } from "../components/ui/HoverScroll";
import { dayValue, fromDateParts, holdsDates } from "../fields/dates";
import { isEditableType } from "../fields/types";
import type { Board, CalendarConfig, Row, ViewConfig } from "../lib/types";
import { Calendar } from "../widgets/Calendar";
import type { Period } from "../widgets/calendarLayout";
import { CalendarShowSettings, subitemDateFields, useCalendarItems } from "../widgets/calendarShow";
import { NewItemDialog } from "../widgets/draft";
import { ColumnList } from "../widgets/sources";
import { calendarFields } from "./calendarFields";

/** A board's items on the calendar widget's calendar, by the view's date columns. Search, filters and sort come from the
 *  toolbar (sort orders items within a day). A day's New item starts with that day in the first date column people can write.
 *  Subitems and the columns shown with entries are the view's (`widgets/calendarShow.tsx`, shared with the widget). */
export function CalendarView({ board, rows, config, setConfig }: { board: Board; rows: Row[]; config: ViewConfig; setConfig: (c: ViewConfig) => void }) {
  const ctx = useBoardCtx();
  const fields = useMemo(() => calendarFields(board, config), [board, config]);
  const entries = useMemo(() => [{ board, rows, fields, show: config.calendar ?? {} }], [board, rows, fields, config.calendar]);
  const items = useCalendarItems(entries, ctx.members);
  const subFields = subitemDateFields(board, config.calendar ?? {});
  // Saved with the view by those who can (setConfig); kept here too, for places that don't save (a board view widget).
  const [own, setOwn] = useState<Period | null>(null);
  const period: Period = own ?? config.calendar?.period ?? "month";
  const [creating, setCreating] = useState<Date | null>(null);
  const writable = fields.find((f) => isEditableType(f.type));
  if (!fields.length && !subFields.length) {
    return (
      <div className="empty" style={{ margin: 24 }}>
        A calendar shows items on the days a date column names.{" "}
        {!ctx.canEdit ? "This board doesn't have one yet." : board.fields.some(holdsDates) || board.subitems_board?.fields.some(holdsDates)
          ? "Pick one under Customize." : "Add one to this board, then pick it under Customize."}
      </div>
    );
  }
  return (
    <div className="calendar-view">
      <Calendar items={items} period={period} openRow={ctx.openRow}
        onPeriod={(p) => { setOwn(p); setConfig({ ...config, calendar: { ...config.calendar, period: p } }); }}
        onAdd={ctx.canEdit && !ctx.full && writable ? setCreating : undefined} />
      {creating && writable && (
        <NewItemDialog ctx={ctx} groupId={board.groups[0]?.id ?? null} onClose={() => setCreating(null)}
          initial={{ [writable.id]: { raw: fromDateParts({ date: dayValue(creating), time: "" }, !!writable.config.include_time), shown: dayValue(creating) } }} first={fields} />
      )}
    </div>
  );
}

/** Toolbar control: the date columns items show on, subitems, and the columns shown with them. */
export function CalendarCustomize({ board, config, setConfig }: { board: Board; config: ViewConfig; setConfig: (c: ViewConfig) => void }) {
  const set = (patch: Partial<CalendarConfig>) => setConfig({ ...config, calendar: { ...config.calendar, ...patch } });
  return (
    <Popover.Root>
      <Popover.Trigger asChild>
        <button className="btn sm"><MixerVerticalIcon /> Customize</button>
      </Popover.Trigger>
      <Popover.Portal>
        <PopoverBox collisionPadding={8} className="popover wide calendar-customize" sideOffset={6} align="start">
          <div className="tag" style={{ marginBottom: 6 }}>Date columns</div>
          {board.fields.some(holdsDates) ? (
            <ColumnList board={board} value={calendarFields(board, config).map((f) => f.id)} filter={holdsDates} addLabel="Add a date column"
              onChange={(fields) => set({ fields })} />
          ) : <p className="hint">Add a date column to show items on a calendar.</p>}
          <CalendarShowSettings board={board} show={config.calendar ?? {}} onChange={set} />
        </PopoverBox>
      </Popover.Portal>
    </Popover.Root>
  );
}
