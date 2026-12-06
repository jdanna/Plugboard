/** Filters in words, in the board's names ("Status is Done"): the automation editor's conditions and the notice about a new
 *  item a view's filters hide. */
import { filterOperators, holdsDates, relativeDay, relativeDayLabel } from "../fields/dates";
import { filterFields, filterInput } from "../fields/types";
import { useMeta } from "../lib/hooks";
import type { Board, Field, Filter } from "../lib/types";
import { activeFilters, GROUP } from "./Toolbar";

/** `fields`: the columns filters may name (the board's and its row meta by default; automations add linked boards'). */
export function useFilterText(board: Board, fields: Field[] = filterFields(board, true)) {
  const meta = useMeta();
  const field = (id: unknown) => fields.find((f) => f.id === id);
  const opLabel = (fid: string, op: string) => {
    if (fid === GROUP) return op === "neq" ? "is not" : "is";
    const f = field(fid);
    return filterOperators(f, meta.data?.field_types.find((t) => t.key === f?.type)?.operators ?? []).find((o) => o.key === op)?.label ?? op;
  };
  const valueText = (c: Filter) => {
    if (["empty", "not_empty"].includes(c.op)) return "";
    if (c.field_id === GROUP) return board.groups.find((g) => g.id === c.value)?.name ?? "?";
    const f = field(c.field_id);
    if (f && filterInput(f.type) === "options") return (f.config.options ?? []).find((o: any) => o.id === c.value)?.label ?? String(c.value);
    if (f && filterInput(f.type) === "checkbox") return c.value === false || c.value === "false" ? "unchecked" : "checked";
    const days = f && holdsDates(f) ? relativeDay(c.value) : null;
    if (days !== null) return relativeDayLabel(days);
    return /^-?\d+(\.\d+)?$/.test(String(c.value)) ? String(c.value) : `“${c.value}”`;
  };
  /** One filter: "Status is Done". */
  const one = (c: Filter) => `${c.field_id === GROUP ? "Group" : field(c.field_id)?.name ?? "Deleted column"} ${opLabel(c.field_id, c.op)} ${valueText(c)}`.trimEnd();
  return {
    field,
    one,
    /** "Status is Done and Owner is not empty or …"; "" when nothing applies. */
    all: (list: Filter[] = []) => activeFilters(list).map((c, i) => `${i ? ` ${c.join ?? "and"} ` : ""}${one(c)}`).join(""),
  };
}
