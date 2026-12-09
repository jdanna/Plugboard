/** How a combine widget shows several boards as one table: its columns (the items' names, then columns of the same name
 *  and type, or matched by hand), a board standing for them all (each column a field, each source board a group, or each
 *  group name of theirs) with the
 *  items as its own, each board's filters written from the table's, and the order across boards. Pure, for
 *  CombineWidget and its tests. */
import { activeFilters, GROUP } from "../board/Toolbar";
import type { AddTarget, CellTarget } from "../board/context";
import { acceptsUploads, filterInput, hasValue, isClickable, linksBoards, ROW_META } from "../fields/types";
import type { Board, BoardWithFields, Field, Filter, Row } from "../lib/types";
import type { SourceRows } from "./chartData";
import type { CombineColumn, CombineView, CombineWidget, Source } from "./types";

export { sortRows } from "../fields/sort";

/** The items' names: every board's primary column. */
export const NAME = "$name";
/** A column matched by name: its type and name (any case) say which column of each board it is. */
export const nameKey = (f: Field) => `n:${f.type}:${f.name.trim().toLowerCase()}`;

const labelKey = (s: string) => s.trim().toLowerCase();

/** `table.group_by` for grouping by the boards' own groups (those of the same name as one) rather than by board. */
export const BY_GROUPS = "$groups";
const groupKey = (name: string) => `g:${labelKey(name).slice(0, 200)}`;  // also a `heights` key (at most 240)

type Opt = { id: string; label: string; color: string };

/** A column as shown: `fields[i]` is source i's column (none where that board has none), `field` stands for them all.
 *  Option columns show every board's options as one list (by label); `shown` and `own` map between those and each
 *  board's own option ids. */
export interface Combined {
  key: string;
  field: Field;
  fields: (Field | undefined)[];
  shown?: Map<string, string>[];
  own?: Map<string, string>[];
  labels?: Map<string, string>;
}

/** Which column of each board every combined column is, in order: the names first. */
export function matchColumns(boards: BoardWithFields[], widget: Pick<CombineWidget, "match" | "columns">): { key: string; name: string; fields: (Field | undefined)[] }[] {
  const primaries = boards.map((b) => b.fields.find((f) => f.is_primary));
  const out = [{ key: NAME, name: primaries.find(Boolean)?.name ?? "Name", fields: primaries }];
  if (widget.match === "manual") {
    for (const c of widget.columns ?? []) {
      const fields = boards.map((b) => b.fields.find((f) => !f.is_primary && c.fields.includes(f.id)));
      const first = fields.find(Boolean);
      // A column whose type has changed since no longer matches the others.
      if (first) out.push({ key: c.key, name: c.name, fields: fields.map((f) => (f && f.type === first.type ? f : undefined)) });
    }
    return out;
  }
  const byKey = new Map<string, (Field | undefined)[]>();
  boards.forEach((b, i) => {
    for (const f of b.fields) {
      if (f.is_primary || !hasValue(f.type)) continue;
      const key = nameKey(f);
      const fields = byKey.get(key) ?? byKey.set(key, boards.map(() => undefined)).get(key)!;
      fields[i] ??= f;
    }
  });
  for (const [key, fields] of byKey) out.push({ key, name: fields.find(Boolean)!.name, fields });
  return out;
}

/** The columns as shown, each a field of the board standing for them all (`boardId`). */
export function combineColumns(boards: BoardWithFields[], widget: Pick<CombineWidget, "match" | "columns">, boardId: string): Combined[] {
  return matchColumns(boards, widget).flatMap(({ key, name, fields }) => {
    const first = fields.find(Boolean);
    if (!first) return [];
    const c: Combined = { key, fields, field: { ...first, id: key, name, board_id: boardId, is_primary: key === NAME } };
    if (filterInput(first.type) === "options") {
      const byLabel = new Map<string, Opt>();
      for (const f of fields) for (const o of (f?.config.options ?? []) as Opt[]) if (!byLabel.has(labelKey(o.label))) byLabel.set(labelKey(o.label), o);
      const options = [...byLabel.values()];
      c.field = { ...c.field, config: { ...first.config, options, auto_create: fields.every((f) => !f || f.config.auto_create !== false) } };
      c.labels = new Map(options.map((o) => [o.id, o.label]));
      c.shown = fields.map((f) => new Map(((f?.config.options ?? []) as Opt[]).map((o) => [o.id, byLabel.get(labelKey(o.label))!.id])));
      c.own = fields.map((f) => new Map(((f?.config.options ?? []) as Opt[]).map((o) => [labelKey(o.label), o.id])));
    }
    return [c];
  });
}

const mapItems = (v: unknown, fn: (s: string) => string) => (Array.isArray(v) ? v.map((x) => (typeof x === "string" ? fn(x) : x))
  : typeof v === "string" ? fn(v) : v);

/** The groups of the boards' own groups: one per name (any case), in the first board's order, then each next board's new
 *  ones; the color of the first. */
function sharedGroups(boards: Board[]): Board["groups"] {
  const out = new Map<string, Board["groups"][number]>();
  for (const b of boards) {
    for (const g of [...b.groups].sort((x, y) => x.position - y.position)) {
      const id = groupKey(g.name);
      if (!out.has(id)) out.set(id, { id, name: g.name, color: g.color, position: out.size });
    }
  }
  return [...out.values()];
}

/** The board standing for all of them: the columns, and a group for each board (in the widget's order), or with
 *  `byGroups` one for each group name. */
export function combinedBoard(id: string, boards: Board[], columns: Combined[], byGroups = false): Board {
  const pool = new Map<string, BoardWithFields>();
  for (const b of boards.flatMap((x) => [x, x.subitems_board, ...x.linked_boards])) if (b && !pool.has(b.id)) pool.set(b.id, b);
  return {
    ...boards[0], id, kind: "board", fields: columns.map((c) => c.field), views: [], subitems_board: null,
    groups: byGroups ? sharedGroups(boards) : boards.map((b, i) => ({ id: b.id, name: b.name, color: b.color ?? null, position: i })),
    // Reference and rollup columns look their targets up here (`findField`).
    linked_boards: [...pool.values()],
    summary: {},
  };
}

/** Every board's items as the combined board's: in its board's group (`byGroups`: its group's, by name), values under
 *  the combined columns (options as the combined ones). `cache` keeps each item's copy while it's unchanged (rows
 *  re-render only when theirs changes); it's for one `columns` and `byGroups`. */
export function combinedRows(data: SourceRows[], columns: Combined[], cache: WeakMap<Row, Row>, byGroups = false): Row[] {
  return data.flatMap((d, i) => {
    const groups = new Map(d.board.groups.map((g) => [g.id, groupKey(g.name)]));
    return d.rows.map((r) => {
      let out = cache.get(r);
      if (!out) {
        const values: Record<string, unknown> = {};
        for (const c of columns) {
          const f = c.fields[i];
          if (f) values[c.key] = c.shown ? mapItems(r.values[f.id], (x) => c.shown![i].get(x) ?? x) : r.values[f.id];
        }
        const group = byGroups ? groups.get(r.group_id ?? "") : undefined;
        cache.set(r, out = { ...r, group_id: group ?? d.board.id, values });
      }
      return out;
    });
  });
}

/** Where an edit to source i's item goes: its board's column, options by label (one it lacks is created, as typing it
 *  would). Connections and files belong to one board's column, and buttons run its own: those open in the item. */
export function writeTarget(c: Combined, i: number): CellTarget | null {
  const f = c.fields[i];
  if (!f || linksBoards(f.type) || acceptsUploads(f.type) || isClickable(f.type)) return null;
  return {
    field: f,
    value: (v) => (c.own ? mapItems(v, (x) => { const label = c.labels!.get(x); return label === undefined ? x : c.own![i].get(labelKey(label)) ?? label; }) : v),
  };
}

/** The boards a group's add row makes items on, each in its own group, named in its own primary column:
 *  - by board: that board, in its first group;
 *  - by the boards' groups (`byGroups`): each board with a group of that name, in that group;
 *  - by a column's value: each board whose column can hold it, with the value as its own (no value: every board);
 *  - one list (`group` null): every board. */
export function addTargets(boards: Board[], columns: Combined[], group: { id: string } | null,
  by?: { field: Field; value: unknown }, byGroups = false): AddTarget[] {
  const names = columns.find((c) => c.key === NAME);
  const first = (b: Board) => [...b.groups].sort((x, y) => x.position - y.position)[0]?.id ?? null;
  const out: AddTarget[] = [];
  boards.forEach((b, i) => {
    const primary = names?.fields[i];
    if (!primary) return;
    if (by) {
      if (by.value === null || by.value === undefined) return out.push({ board: b, group_id: first(b), primary });
      const c = columns.find((x) => x.key === by.field.id);
      const t = c && writeTarget(c, i);
      if (t) out.push({ board: b, group_id: first(b), primary, values: { [t.field.id]: t.value(by.value) } });
    } else if (!group) out.push({ board: b, group_id: first(b), primary });
    else if (byGroups) {
      const own = [...b.groups].sort((x, y) => x.position - y.position).find((g) => groupKey(g.name) === group.id);
      if (own) out.push({ board: b, group_id: own.id, primary });
    } else if (b.id === group.id) out.push({ board: b, group_id: first(b), primary });
  });
  return out;
}

/** No item lacks a creation date: a filter list nothing matches. */
const NOTHING: Filter[] = [{ field_id: "$created_at", op: "empty", join: "and" }];
/** What items of a board without the column match (they have no value there). */
const MISSING_MATCH = ["empty", "neq", "not_contains"];

/** The table's filters as source i's board's own (`boardId`; its group in the table): on its columns, options by label
 *  (the server matches each board's option of that label). Filters on a column the board lacks, or on the boards (the
 *  groups), hold for all its items or none, so they drop out or take their clause with them. */
export function sourceFilters(filters: Filter[] | undefined, columns: Combined[], i: number, boardId: string): Filter[] {
  const clauses: Filter[][] = [];
  for (const f of activeFilters(filters)) {
    if (!clauses.length || f.join === "or") clauses.push([]);
    clauses[clauses.length - 1].push(f);
  }
  if (!clauses.length) return [];
  const kept: Filter[][] = [];
  for (const clause of clauses) {
    let holds = true;
    const out: Filter[] = [];
    for (const f of clause) {
      if (f.field_id === GROUP) {
        const hit = f.op === "not_empty" || (f.op !== "empty" && (Array.isArray(f.value) ? f.value : [f.value]).includes(boardId));
        holds &&= f.op === "neq" ? !hit : hit;
      } else if (f.field_id in ROW_META) out.push(f);
      else {
        const c = columns.find((x) => x.key === f.field_id);
        const own = c?.fields[i];
        if (c && !own) holds &&= MISSING_MATCH.includes(f.op);
        else if (c && own) out.push({ field_id: own.id, op: f.op, value: c.labels ? mapItems(f.value, (x) => c.labels!.get(x) ?? x) : f.value });
        // A column gone since is left out, as the row query leaves out filters on deleted columns.
      }
    }
    if (!holds) continue;
    if (!out.length) return [];  // every item matches this clause
    kept.push(out);
  }
  if (!kept.length) return NOTHING;
  return kept.flatMap((c, ci) => c.map((f, j) => ({ ...f, join: j === 0 && ci > 0 ? "or" as const : "and" as const })));
}

/** The widget with each source's `fields` (the columns it shows, sorts or groups by: what a public link may read) and
 *  `filters` written from the table's, for `boards` (the sources', loaded, in order). */
export function withSources(widget: CombineWidget, boards: Board[]): CombineWidget {
  const columns = combineColumns(boards, widget, "");
  const view = widget.view ?? {};
  const used = new Set([...(view.sort ?? []).map((s) => s.field_id), view.table?.group_by].filter(Boolean));
  const shown = columns.filter((c) => c.key === NAME || !view.hidden?.includes(c.key) || used.has(c.key));
  const sources = widget.sources.map((s, i): Source => ({
    board_id: s.board_id,
    fields: shown.flatMap((c) => (c.fields[i] ? [c.fields[i]!.id] : [])),
    filters: sourceFilters(view.filters, columns, i, boards[i].id),
  }));
  return { ...widget, sources };
}

/** The view with column keys renamed (`keys`: old → new; others kept), when columns change how they're matched. */
export function rekeyView(view: CombineView | undefined, keys: Map<string, string>): CombineView {
  const k = (id: string) => keys.get(id) ?? id;
  const v = view ?? {};
  return {
    ...v,
    filters: v.filters?.map((f) => ({ ...f, field_id: k(f.field_id) })),
    sort: v.sort?.map((s) => ({ ...s, field_id: k(s.field_id) })),
    hidden: v.hidden?.map(k),
    table: v.table && { ...v.table, group_by: v.table.group_by && k(v.table.group_by) },
  };
}

/** Columns matched by hand from what matching by name shows (`hidden` left out), and the keys that changes. */
export function toManual(boards: BoardWithFields[], view: CombineView | undefined, newKey: () => string): { columns: CombineColumn[]; keys: Map<string, string> } {
  const keys = new Map<string, string>();
  const columns = matchColumns(boards, { match: "name" }).slice(1).filter((c) => !view?.hidden?.includes(c.key)).map((c) => {
    const key = `c:${newKey()}`;
    keys.set(c.key, key);
    return { key, name: c.name, fields: c.fields.flatMap((f) => (f ? [f.id] : [])) };
  });
  return { columns, keys };
}

/** The keys matching by name gives columns matched by hand (by their first board's column). */
export function toNamed(boards: BoardWithFields[], columns: CombineColumn[] | undefined): Map<string, string> {
  const all = boards.flatMap((b) => b.fields);
  return new Map((columns ?? []).flatMap((c) => {
    const f = all.find((x) => c.fields.includes(x.id));
    return f ? [[c.key, nameKey(f)] as [string, string]] : [];
  }));
}
