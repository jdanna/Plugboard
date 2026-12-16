/** How rows group by a column's values (a table view's Group by, board/valueGroups.ts), per groupable type. */
import type { Field, Group, Row, User } from "../lib/types";
import { isGroupable, isMultiValued, LISTING, referenceElement } from "./types";

/** A group of rows sharing a value; `value` is what a new or moved row gets written (null clears the column, or, in a
 *  read-only grouping, writes nothing). */
export interface ValueGroup extends Group { value: unknown }

type Lookup = (id: string) => Field | undefined;

/** An integration field that shows the status of the linked record: one of the service's statuses per item. */
export const isStatusLookup = (f: Field) => f.type === "record_field" && f.config.value_type === "status";

/** For a column whose values come from elsewhere and read as one choice each: the column whose choices it shows. An
 *  integration status lookup is its own; a Reference listing a single select's or a status lookup's values (list, unique,
 *  first) shows the far column's. Undefined for anything else. */
function derivedElement(field: Field, lookup: Lookup): Field | undefined {
  if (isStatusLookup(field)) return field;
  if (field.type !== "reference" || !LISTING.includes(field.config.aggregate ?? "list")) return undefined;
  const el = referenceElement(field, lookup);
  return el && (el.type === "single_select" || isStatusLookup(el)) ? el : undefined;
}

/** Whether a table view (or Gantt) can group rows by this column: groupable types, and the read-only ones above, which
 *  group without being written (dragging between their groups changes nothing). */
export const canGroupBy = (field: Field, lookup: Lookup) => isGroupable(field.type, "table") || !!derivedElement(field, lookup);

/** Whether grouping by this column only shows its values (they come from elsewhere), never writes them. */
export const groupsReadOnly = (field: Field, lookup: Lookup) => !isGroupable(field.type, "table") && !!derivedElement(field, lookup);

export const NONE = "value:none";
const PEOPLE_COLORS = ["blue", "violet", "amber", "pink", "green", "teal", "orange", "indigo"];

export const groupKey = (v: unknown) => `value:${String(v)}`;
export const asList = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : v == null || v === "" ? [] : [String(v)]);

/** Every group the field can show, in order, with each row's group ids; `multi`: a row can be in several (tags, people),
 *  and moving it swaps one value. */
export function groupsFor(field: Field, rows: Row[], members: User[], lookup: Lookup = () => undefined):
  { all: ValueGroup[]; keysOf: (r: Row) => string[]; multi: boolean; readOnly?: boolean } {
  const none = (name: string): ValueGroup => ({ id: NONE, name, color: "slate", position: 1e9, value: null });
  const v = (r: Row) => r.values?.[field.id];
  const element = isGroupable(field.type, "table") ? undefined : derivedElement(field, lookup);
  if (element && element !== field) {
    // A Reference: each row's listed values are items of the far column, grouped as it groups; a row with several (its
    // linked items' statuses) shows in each of their groups, and in "No value" only when none has one.
    const items = (r: Row): Row[] => {
      const x = v(r);
      const list = x === null || x === undefined ? [] : field.config.aggregate === "first" || !Array.isArray(x) ? [x] : x;
      return list.map((i) => ({ ...r, values: { [element.id]: isMultiValued(element.type) && !Array.isArray(i) ? [i] : i } }));
    };
    const inner = groupsFor(element, rows.flatMap(items), members, lookup);
    return {
      all: inner.all.map((g) => ({ ...g, value: null })),
      keysOf: (r) => {
        const keys = [...new Set(items(r).flatMap(inner.keysOf))].filter((k) => k !== NONE);
        return keys.length ? keys : [NONE];
      },
      multi: true,
      readOnly: true,
    };
  }
  if (element) {
    // An integration status lookup: the service's statuses in its order with their colors, then any it has added since.
    const statuses: { label: string; color?: string | null }[] = Array.isArray(field.config.statuses) ? field.config.statuses : [];
    const label = (r: Row) => { const x = v(r); return x === null || x === undefined || x === "" ? null : String(x); };
    const known = new Set(statuses.map((st) => st.label));
    const extra = [...new Set(rows.map(label).filter((l): l is string => l !== null && !known.has(l)))].sort((a, b) => a.localeCompare(b));
    return {
      all: [...[...statuses, ...extra.map((l) => ({ label: l, color: "slate" }))].map((st, i) => ({
        id: groupKey(st.label), name: st.label, color: st.color ?? "slate", position: i, value: null,
      })), none("No value")],
      keysOf: (r) => { const l = label(r); return [l === null ? NONE : groupKey(l)]; },
      multi: false,
      readOnly: true,
    };
  }
  switch (field.type) {
    case "single_select":
    case "multi_select": {
      const options: { id: string; label: string; color?: string | null }[] = field.config.options ?? [];
      const known = new Set(options.map((o) => o.id));
      const multi = field.type === "multi_select";
      return {
        all: [...options.map((o, i) => ({ id: groupKey(o.id), name: o.label, color: o.color ?? "slate", position: i, value: multi ? [o.id] : o.id })), none("No value")],
        keysOf: (r) => {
          const ids = asList(v(r)).filter((id) => known.has(id));
          return ids.length ? ids.map(groupKey) : [NONE];
        },
        multi,
      };
    }
    case "people": {
      const byId = new Map(members.map((m) => [m.id, m]));
      const ids = [...new Set(rows.flatMap((r) => asList(v(r))))]
        .sort((a, b) => (byId.get(a)?.name ?? "￿").localeCompare(byId.get(b)?.name ?? "￿"));
      return {
        all: [...ids.map((id, i) => ({
          id: groupKey(id), name: byId.get(id)?.name ?? "Former member", color: PEOPLE_COLORS[i % PEOPLE_COLORS.length], position: i, value: [id],
        })), none("No one")],
        keysOf: (r) => {
          const list = asList(v(r));
          return list.length ? list.map(groupKey) : [NONE];
        },
        multi: true,
      };
    }
    case "checkbox":
      return {
        all: [{ id: groupKey(true), name: "Checked", color: "green", position: 0, value: true }, { id: groupKey(false), name: "Not checked", color: "slate", position: 1, value: null }],
        keysOf: (r) => [groupKey(!!v(r))],
        multi: false,
      };
    case "rating": {
      const max = Number(field.config.max) || 5;
      const stars = Array.from({ length: max }, (_, i) => max - i);
      return {
        all: [...stars.map((n, i) => ({ id: groupKey(n), name: `${n} ${n === 1 ? "star" : "stars"}`, color: "amber", position: i, value: n })), none("No rating")],
        keysOf: (r) => {
          const n = Number(v(r));
          return Number.isInteger(n) && n >= 1 && n <= max ? [groupKey(n)] : [NONE];
        },
        multi: false,
      };
    }
    default:
      return { all: [none("All items")], keysOf: () => [NONE], multi: false };
  }
}
