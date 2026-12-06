/** What a calendar shows besides its items' date columns, the same for a calendar view (`config.calendar`) and each source of a
 *  calendar widget: subitems on the subitems board's date columns, and columns shown under each entry's name. Resolving it,
 *  loading the subitems (one row query per board, dated ones only; never on public links, which serve no subitems) and the
 *  settings that edit it. */
import { useQueries } from "@tanstack/react-query";
import { useMemo } from "react";
import { holdsDates } from "../fields/dates";
import { hasValue } from "../fields/types";
import { isPublic } from "../lib/api";
import { rowsQuery, useMeta } from "../lib/hooks";
import type { Board, Field, Filter, Row, User } from "../lib/types";
import { boardItems, subitemItems, type Details } from "./Calendar";
import type { CalItem } from "./calendarLayout";
import { ColumnList } from "./sources";

/** Stored with a calendar view's config and with each calendar widget source. `subitem_item_details` unset: the subitems show
 *  their item's columns chosen for items (`details`), so a calendar of subitems alone shows them too. */
export interface CalendarShowConfig {
  subitem_fields?: string[];
  details?: string[];
  subitem_details?: string[];
  subitem_item_details?: string[] | null;
}

/** One board on a calendar: its rows, the date columns its items show on, and what else it shows. */
export interface CalendarEntry { board: Board; rows: Row[]; fields: Field[]; show: CalendarShowConfig }

const pick = (ids: string[] | undefined, from: Field[]) => (ids ?? []).flatMap((id) => from.find((f) => f.id === id) ?? []);

/** The subitems board's date columns a calendar shows subitems on (none unless chosen; deleted ones left out). */
export const subitemDateFields = (board: Board, show: CalendarShowConfig): Field[] =>
  pick(show.subitem_fields, (board.subitems_board?.fields ?? []).filter(holdsDates));

/** The item columns shown with subitems: those chosen for them, else the ones shown with items. */
export const subitemItemDetails = (show: CalendarShowConfig) => show.subitem_item_details ?? show.details ?? [];

/** Every board's items and subitems as calendar entries. `members` name people in details. */
export function useCalendarItems(entries: CalendarEntry[], members: User[]): CalItem[] {
  const limit = useMeta().data?.limits.rows_per_board;
  const wanted = entries.map((e) => subitemDateFields(e.board, e.show));
  const subs = useQueries({
    queries: entries.map((e, i) => ({
      ...rowsQuery(e.board.subitems_board?.id, {
        limit, filters: wanted[i].map((f, j): Filter => ({ field_id: f.id, op: "not_empty", join: j ? "or" : "and" })),
      }),
      enabled: !!e.board.subitems_board && wanted[i].length > 0 && !isPublic(),
    })),
  });
  const stamp = subs.map((s) => s.dataUpdatedAt).join();
  return useMemo(() => entries.flatMap((e, i) => {
    const { board, show } = e;
    const lookup = (id: string) => board.fields.find((f) => f.id === id) ?? board.subitems_board?.fields.find((f) => f.id === id)
      ?? board.linked_boards.flatMap((b) => b.fields).find((f) => f.id === id);
    const details = (ids: string[] | undefined, from: Field[]): Details | undefined => {
      const fields = pick(ids, from);
      return fields.length ? { fields, members, lookup } : undefined;
    };
    const own = boardItems(board, e.rows, e.fields, details(show.details, board.fields));
    const page = subs[i]?.data;
    if (!wanted[i].length || !page) return own;
    return [...own, ...subitemItems(board, page.rows, wanted[i], new Map(e.rows.map((r) => [r.id, r])),
      details(show.subitem_details, board.subitems_board?.fields ?? []), details(subitemItemDetails(show), board.fields))];
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [entries, members, stamp]);
}

/** A column an entry can show under its name: any with a value but the name (subitems always show their item's). */
const detail = (f: Field) => hasValue(f.type) && !f.is_primary;

/** Settings for what a calendar shows of one board besides its date columns: subitems, and columns with items and subitems. */
export function CalendarShowSettings({ board, show, onChange }: { board: Board; show: CalendarShowConfig; onChange: (patch: CalendarShowConfig) => void }) {
  const sub = board.subitems_board;
  const subBoard = sub ? { ...board, fields: sub.fields } : null;
  const inherited = show.subitem_item_details == null;
  return (
    <>
      <div className="tag" style={{ margin: "12px 0 6px" }}>Subitem date columns</div>
      {subBoard && sub!.fields.some(holdsDates) ? (
        <ColumnList board={subBoard} value={subitemDateFields(board, show).map((f) => f.id)} filter={holdsDates} addLabel="Add a subitem date column"
          onChange={(subitem_fields) => onChange({ subitem_fields })} />
      ) : <p className="hint">{sub ? "Add a date column to the subitems to show them here too." : "Subitems with a date column can show here too."}</p>}
      <div className="tag" style={{ margin: "12px 0 6px" }}>Show with items</div>
      <ColumnList board={board} value={show.details ?? []} filter={detail} addLabel="Add a column" onChange={(details) => onChange({ details })} />
      {subBoard && !!show.subitem_fields?.length && (
        <>
          <div className="tag" style={{ margin: "12px 0 6px" }}>Show with subitems</div>
          <ColumnList board={subBoard} value={show.subitem_details ?? []} filter={detail} addLabel="Add a subitem column"
            onChange={(subitem_details) => onChange({ subitem_details })} />
          <div className="tag" style={{ margin: "12px 0 6px" }}>Show with subitems, from their item</div>
          <ColumnList board={board} value={subitemItemDetails(show)} filter={detail} addLabel="Add a column of the item"
            onChange={(subitem_item_details) => onChange({ subitem_item_details })} />
          {inherited
            ? <p className="hint">The columns shown with items, until you change these.</p>
            : <button className="btn ghost sm" style={{ alignSelf: "flex-start" }} onClick={() => onChange({ subitem_item_details: null })}>Same as items</button>}
        </>
      )}
    </>
  );
}
