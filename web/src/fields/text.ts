/** A cell's value as plain text, the way the table shows it (labels, names, titles, formatted numbers and dates). */
import type { Board, Field, User } from "../lib/types";
import { formatBytes, formatDate, formatNumber } from "../lib/util";
import { formatDateValue } from "./dates";
import { formatDuration, timerOf } from "./durations";
import { isEmptyValue, isMultiValued, numberFormatFor, referenceElement } from "./types";

const optionLabel = (field: Field, id: unknown) => (field.config.options ?? []).find((o: { id: string }) => o.id === id)?.label ?? "";
const isDate = (v: unknown) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}(T.*)?$/.test(v);
const join = (items: string[]) => items.filter(Boolean).join(", ");

type Lookup = Pick<Board, "fields" | "linked_boards">;
// Boards from the cache are replaced, never changed, when they refetch, so an index per board object stays right.
const indexes = new WeakMap<Lookup, Map<string, Field>>();

/** `cellText`'s lookup on one board: its columns, then its linked boards' (which reference columns read). Cells ask it
 *  per render, so it's a map built once per board. */
export const boardLookup = (board: Lookup) => {
  let index = indexes.get(board);
  if (!index) {
    index = new Map();
    for (const f of [...board.fields, ...board.linked_boards.flatMap((b) => b.fields)]) if (!index.has(f.id)) index.set(f.id, f);
    indexes.set(board, index);
  }
  const found = index;
  return (id: string): Field | undefined => found.get(id);
};

export function cellText(field: Field, value: any, members: User[], lookup: (id: string) => Field | undefined): string {
  if (isEmptyValue(value)) return "";
  const name = (id: string) => members.find((m) => m.id === id)?.name ?? "";
  switch (field.type) {
    case "single_select": return optionLabel(field, value);
    case "multi_select": return join((value as string[]).map((id) => optionLabel(field, id)));
    case "people": return join((value as string[]).map(name));
    case "created_by":
    case "updated_by": return name(value);
    case "file": return join((value as { name: string }[]).map((f) => f.name));
    case "record": return typeof value === "object" ? String(value.name ?? "") : String(value);
    case "record_field":
      if (typeof value === "number") return field.config.value_type === "bytes" ? formatBytes(value) : formatNumber(value, numberFormatFor(field));
      if (typeof value === "boolean") return value ? "✓" : "";
      return field.config.value_type === "date" ? formatDate(String(value)) : String(value);
    case "connection": return join((value as { title: string }[]).map((r) => r.title));
    case "checkbox": return value ? "✓" : "";
    case "rating": return `${value}/${field.config.max ?? 5}`;
    case "time_tracking": {
      const t = timerOf(value);
      return t ? formatDuration(t.seconds) + (t.startedAt != null ? " (running)" : "") : "";
    }
    case "number": return typeof value === "number" ? formatNumber(value, field.config) : String(value);
    case "date": return formatDateValue(value);
    case "created_at":
    case "updated_at": return formatDate(String(value), true);
    case "button": return "";
    case "reference": {
      const target = referenceElement(field, lookup);
      const agg = field.config.aggregate ?? "list";
      if (["count", "sum", "avg", "min", "max"].includes(agg)) return formatNumber(Number(value), numberFormatFor(field, target));
      if (agg === "join" || !target) return Array.isArray(value) ? join(value.map(String)) : String(value);
      const items = agg === "first" ? [value] : (value as unknown[]);
      return join(items.flat().map((v) => cellText(target, isMultiValued(target.type) ? [v] : v, members, lookup)));
    }
    case "subitem_math": {
      const target = lookup(field.config.target_field_id);
      const agg = field.config.aggregate ?? "sum";
      if (agg === "first" || agg === "last") return target ? cellText(target, value, members, lookup) : String(value);
      if (agg === "earliest" || agg === "latest") return formatDate(String(value), String(value).length > 10);
      if (agg === "concat" || agg === "concat_unique") return String(value);
      return formatNumber(Number(value), numberFormatFor(field, target));
    }
    case "formula":
      if (typeof value === "object" && !Array.isArray(value) && "error" in value) return "#ERROR";
      if (typeof value === "number") return formatNumber(value, field.config);
      if (typeof value === "boolean") return value ? "✓" : "✗";
      if (Array.isArray(value)) return join(value.map(String));
      return isDate(value) ? formatDate(value, value.length > 10) : String(value);
    default:
      return typeof value === "object" ? JSON.stringify(value) : String(value);
  }
}
