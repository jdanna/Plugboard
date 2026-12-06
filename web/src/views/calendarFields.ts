import { holdsDates } from "../fields/dates";
import type { Board, Field, ViewConfig } from "../lib/types";

/** The date columns a calendar view shows items on: those chosen, else the board's first. Kept out of CalendarView.tsx so
 *  the view registry can use it without loading the calendar chunk. */
export function calendarFields(board: Board, config: ViewConfig): Field[] {
  const dated = board.fields.filter(holdsDates);
  const ids = config.calendar?.fields ?? dated.slice(0, 1).map((f) => f.id);
  return ids.flatMap((id) => dated.find((f) => f.id === id) ?? []);
}
