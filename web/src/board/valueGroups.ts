/** A table view's "Group by": rows shown in groups by one column's values instead of the board's own groups. It's only a
 *  view: the board's groups are untouched, and moving a row between these groups changes that column's value. */
import { asList, canGroupBy, groupKey, groupsFor, type ValueGroup } from "../fields/groups";
import { boardLookup } from "../fields/text";
import type { Board, Field, Row, User } from "../lib/types";

export type { ValueGroup };

/** A board's columns and those of the boards it links, by id: what References read. */
export { boardLookup };

/** Columns a table view can group by: groupable types, and References and integration lookups showing one status each. */
export const valueGroupFields = (board: Board) => { const lookup = boardLookup(board); return board.fields.filter((f) => canGroupBy(f, lookup)); };

export interface Grouping {
  field: Field;
  /** Groups that have rows, in the column's order (options, most stars first, people by name), "no value" last. */
  groups: ValueGroup[];
  /** Rows by group id. A row with several values (tags, people) shows in each of their groups. */
  rows: Map<string, Row[]>;
  /** The column's new value for a row moved from one group to another; undefined when there's nothing to change. */
  moveValue: (row: Row, from: string | null, to: string) => unknown;
  /** The column's values come from elsewhere (a Reference, an integration lookup): moving a row changes nothing. */
  readOnly: boolean;
}

/** `lookup`: the columns a Reference may read (the board's and its linked boards'). */
export function valueGrouping(field: Field, rows: Row[], members: User[], lookup?: (id: string) => Field | undefined): Grouping {
  const { all, keysOf, multi, readOnly = false } = groupsFor(field, rows, members, lookup);
  const byId = new Map(all.map((g) => [g.id, g]));
  const out = new Map<string, Row[]>(all.map((g) => [g.id, []]));
  for (const r of rows) for (const k of keysOf(r)) out.get(k)?.push(r);
  return {
    field,
    groups: all.filter((g) => out.get(g.id)!.length),
    rows: out,
    readOnly,
    moveValue: (row, from, to) => {
      const target = byId.get(to);
      if (readOnly || !target || from === to) return undefined;
      if (!multi || target.value === null) return target.value;
      // Tags and people: swap the value the row was dragged out of for the target's, keeping its others.
      const [added] = target.value as string[];
      const list = asList(row.values?.[field.id]).filter((id) => groupKey(id) !== from && id !== added);
      return [...list, added];
    },
  };
}
