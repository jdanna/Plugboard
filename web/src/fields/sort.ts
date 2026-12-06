/** Ordering rows by columns in the browser: lists the server doesn't sort (a combine widget's rows across boards, an item's
 *  subitems in a table view's subitem sort). Dates by when, options in their order, numbers, then text; empty values last. */
import { numberOf } from "./categories";
import { dateSpan, holdsDates } from "./dates";
import { cellText } from "./text";
import { filterInput, isEmptyValue } from "./types";
import type { Board, Field, Row, User, ViewConfig } from "../lib/types";

type Opt = { id: string; label: string };

/** A value's place in a sort: dates by when, options by the combined list's order, numbers, then text; null when empty. */
function sortValue(field: Field, value: unknown, members: User[], lookup: (id: string) => Field | undefined): number | string | null {
  if (isEmptyValue(value)) return null;
  if (holdsDates(field)) return dateSpan(field, value)?.start.getTime() ?? null;
  if (filterInput(field.type) === "options") {
    const options = (field.config.options ?? []) as Opt[];
    const at = options.findIndex((o) => o.id === (Array.isArray(value) ? value[0] : value));
    return at < 0 ? options.length : at;
  }
  if (typeof value === "boolean") return value ? 1 : 0;
  return numberOf(value) ?? (cellText(field, value, members, lookup).trim().toLowerCase() || null);
}

/** The items in the view's order across every board (each board's own order where it ties); empty values last. */
export function sortRows(rows: Row[], sort: ViewConfig["sort"], board: Board, members: User[], lookup: (id: string) => Field | undefined): Row[] {
  const keys = (sort ?? []).flatMap((s) => {
    const f = board.fields.find((x) => x.id === s.field_id);
    return f ? [{ f, dir: s.dir === "desc" ? -1 : 1 }] : [];
  });
  if (!keys.length) return rows;
  const values = new Map(rows.map((r) => [r, keys.map(({ f }) => sortValue(f, r.values[f.id], members, lookup))]));
  return [...rows].sort((a, b) => {
    const va = values.get(a)!, vb = values.get(b)!;
    for (let i = 0; i < keys.length; i++) {
      const x = va[i], y = vb[i];
      if (x === null || y === null) {
        if (x !== y) return x === null ? 1 : -1;
        continue;
      }
      const c = typeof x === typeof y ? (typeof x === "number" ? x - (y as number) : String(x).localeCompare(String(y)))
        : typeof x === "number" ? -1 : 1;
      if (c) return c * keys[i].dir;
    }
    return 0;
  });
}
