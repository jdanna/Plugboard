/** How a correlate widget pairs a primary board's items with each other board's: through a connection column on either
 *  board (pointing at the other), or by equal values in a column of each. Each other board links to the primary on its
 *  own: its source's `key` names its column, `link` the primary's. The primary board's items lead: each shows once, with
 *  every matching item of each other board beside it (none, one or many). Pure, for CorrelateWidget and its tests. */
import { boardLookup, cellText } from "../fields/text";
import { isMultiValued, linksBoards, ROW_META } from "../fields/types";
import type { Board, Field, Row, User } from "../lib/types";
import type { SourceRows } from "./chartData";
import { GROUP } from "./types";

export type Link =
  | { kind: "forward"; field: Field }   // a connection column on the primary board, to the other
  | { kind: "backward"; field: Field }  // a connection column on the other board, to the primary
  | { kind: "match"; primary: Field; other: Field };

const connects = (f: Field | undefined, to: Board) => !!f && linksBoards(f.type) && f.config.target_board_id === to.id;

/** Connection columns between two boards, either way. */
export function connections(primary: Board, other: Board): { forward: Field[]; backward: Field[] } {
  return { forward: primary.fields.filter((f) => connects(f, other)), backward: other.fields.filter((f) => connects(f, primary)) };
}

/** The link the other board's source names, if it still holds (columns can be deleted). */
export function linkOf(primary: SourceRows, other: SourceRows): Link | null {
  const p = primary.board.fields.find((f) => f.id === other.source.link);
  const o = other.board.fields.find((f) => f.id === other.source.key);
  if (p && connects(p, other.board) && !o) return { kind: "forward", field: p };
  if (o && connects(o, primary.board) && !p) return { kind: "backward", field: o };
  return p && o ? { kind: "match", primary: p, other: o } : null;
}

/** The texts a cell matches on: each item of a list (tags, people, links), or the whole value; case and spacing aside. */
function matchKeys(f: Field, value: unknown, members: User[], lookup: (id: string) => Field | undefined): string[] {
  // A list's items one at a time (each still a list, as the column holds them).
  const items = isMultiValued(f.type) && Array.isArray(value) ? value.map((v) => [v]) : [value];
  return [...new Set(items.map((v) => cellText(f, v, members, lookup).trim().toLowerCase()).filter(Boolean))];
}

const linkedIds = (v: unknown): string[] => (Array.isArray(v) ? v.map((x) => (x && typeof x === "object" ? String((x as { id: string }).id) : String(x))) : []);

export interface Pair { row: Row; matches: Row[] }

export function correlate(primary: SourceRows, other: SourceRows, link: Link, members: User[], matchedOnly = false): Pair[] {
  const others = new Map(other.rows.map((r) => [r.id, r]));
  let matchesOf: (r: Row) => Row[];
  if (link.kind === "forward") {
    matchesOf = (r) => linkedIds(r.values[link.field.id]).map((id) => others.get(id)).filter((x): x is Row => !!x);
  } else if (link.kind === "backward") {
    const back = new Map<string, Row[]>();
    for (const o of other.rows) for (const id of linkedIds(o.values[link.field.id])) back.set(id, [...(back.get(id) ?? []), o]);
    matchesOf = (r) => back.get(r.id) ?? [];
  } else {
    const byKey = new Map<string, Row[]>();
    const otherLookup = boardLookup(other.board), primaryLookup = boardLookup(primary.board);
    for (const o of other.rows) {
      for (const k of matchKeys(link.other, o.values[link.other.id], members, otherLookup)) byKey.set(k, [...(byKey.get(k) ?? []), o]);
    }
    matchesOf = (r) => {
      const seen = new Set<string>();
      return matchKeys(link.primary, r.values[link.primary.id], members, primaryLookup)
        .flatMap((k) => byKey.get(k) ?? []).filter((o) => !seen.has(o.id) && !!seen.add(o.id));
    };
  }
  const pairs = primary.rows.map((row) => ({ row, matches: matchesOf(row) }));
  return matchedOnly ? pairs.filter((p) => p.matches.length) : pairs;
}

/** Another board, with how it links to the primary. */
export type Linked = { data: SourceRows; link: Link };

/** A primary item with its matches on each other board, a list per board. */
export interface Line { row: Row; matches: Row[][] }

/** Every primary item with its matches on each other board; `matchedOnly` keeps those with a match on any of them.
 *  Lines follow the primary board's sort; without one, the other boards' sorts order them (`bySortedOthers`). */
export function correlateAll(primary: SourceRows, others: Linked[], members: User[], matchedOnly = false): Line[] {
  const each = others.map((o) => correlate(primary, o.data, o.link, members));
  const lines = primary.rows.map((row, i) => ({ row, matches: each.map((pairs) => pairs[i].matches) }));
  const kept = matchedOnly ? lines.filter((l) => l.matches.some((m) => m.length)) : lines;
  return sorted(primary) ? kept : bySortedOthers(kept, others);
}

/** Whether a source orders its items itself: a sort on a column its board still has (as `useSources` sends them). */
const sorted = ({ source, board }: SourceRows) =>
  !!source.sort?.some((s) => s.field_id === GROUP || s.field_id in ROW_META || board.fields.some((f) => f.id === s.field_id));

/** Lines in the order of the other boards that have a sort: by where a line's first match comes in the first such board's
 *  items, then the next's. Lines without a match there go after those with one; ties keep the primary board's order. */
function bySortedOthers(lines: Line[], others: Linked[]): Line[] {
  const places = others.flatMap((o, j) => (sorted(o.data) ? [{ j, at: new Map(o.data.rows.map((r, i) => [r.id, i])) }] : []));
  if (!places.length) return lines;
  const keyed = lines.map((line) => ({ line, key: places.map(({ j, at }) => Math.min(Infinity, ...line.matches[j].map((r) => at.get(r.id) ?? Infinity))) }));
  keyed.sort((a, b) => {
    for (let k = 0; k < places.length; k++) if (a.key[k] !== b.key[k]) return a.key[k] < b.key[k] ? -1 : 1;
    return 0;
  });
  return keyed.map((x) => x.line);
}

/** The other board's items no primary item matched (`matches`: every primary item's, so not only matched ones). */
export function unmatched(matches: Row[][], other: SourceRows): Row[] {
  const linked = new Set(matches.flatMap((m) => m.map((r) => r.id)));
  return other.rows.filter((r) => !linked.has(r.id));
}

type Values = Record<string, unknown>;

/** The connection column on one side of a link (the primary board's, or the other's) that holds it: the link's own
 *  column, or on the far side its two-way inverse; null for none (a match, or a one-way column seen from its far side). */
export function linkField(link: Link, primary: boolean): string | null {
  if (link.kind === "match") return null;
  if ((link.kind === "forward") === primary) return link.field.id;
  return link.field.config.two_way ? link.field.config.inverse_field_id ?? null : null;
}

/** Items already there that the new ones link to: the primary's (`primary`, when no new one is made: the others link to
 *  it), or with a new primary item, at most one per other board (`others`: it links to them). `update` writes the
 *  connections they gain. A new item's own connection to one of them, its link column or that column's two-way
 *  inverse (`linkField`), comes in its values (the dialog's form shows it filled in, so it can be changed), and the
 *  existing item isn't written for it. */
export interface Existing { primary?: Row | null; others?: (Row | null)[]; update: (row: Row, values: Values) => Promise<unknown> }

const blank = (v: unknown) => v === undefined || v === null || v === "" || (Array.isArray(v) && !v.length);

/** Create the items given `values` (the primary's first, then each other board's; null for none), each other board's
 *  linked to the primary's the way the widget pairs them. Through a connection column, the item it points at is made
 *  first and the other then links to it; for matching values, the item given none takes the other's (`keyText`: a
 *  column as it reads on that row, null for the new primary item's). Items in `existing` link up the same way; without
 *  a primary item, new or existing, the others are made alone. */
export async function createLinked(links: Link[], make: (i: number, values: Values) => Promise<{ id: string }>,
  values: (Values | null)[], keyText: (f: Field, row: Row | null) => string, existing?: Existing): Promise<void> {
  const [primary, ...others] = values;
  const there = primary ? null : existing?.primary;
  if (!primary && !there) {
    for (const [i, v] of others.entries()) if (v) await make(i + 1, v);
    return;
  }
  // An existing other board's item, linked only to a new primary one, and only when no new item is made on its board.
  const old = (i: number) => (primary && !others[i] ? existing?.others?.[i] ?? null : null);
  // A new primary item's values, or what changes on the existing one: the forward connections to new items, its links kept.
  const first: Values = { ...primary };
  for (const [i, link] of links.entries()) {
    const v = others[i], o = old(i);
    if (link.kind === "forward") {
      const id = v ? (await make(i + 1, v)).id : null;
      if (id && !(there && linkField(link, false))) first[link.field.id] = [...((first[link.field.id] as string[] | undefined) ?? (there ? linkedIds(there.values[link.field.id]) : [])), id];
    } else if (link.kind === "match" && o && blank(first[link.primary.id])) {
      const text = keyText(link.other, o);
      if (text) first[link.primary.id] = text;
    }
  }
  let p: { id: string };
  if (primary) p = await make(0, first);
  else {
    p = there!;
    if (Object.keys(first).length) await existing!.update(there!, first);
  }
  for (const [i, link] of links.entries()) {
    const v = others[i], o = old(i);
    if (link.kind === "backward") {
      if (v) await make(i + 1, primary ? { ...v, [link.field.id]: [p.id] } : v);
      else if (o && !linkField(link, true)) await existing!.update(o, { [link.field.id]: [...linkedIds(o.values[link.field.id]), p.id] });
    } else if (link.kind === "match" && v) {
      const text = keyText(link.primary, there ?? null);
      await make(i + 1, blank(v[link.other.id]) && text ? { ...v, [link.other.id]: text } : v);
    }
  }
}

/** The connection columns `createLinked` sets on board `i`'s item (0: the primary) when the boards `on` are made, so its
 *  form leaves them out. */
export function linkedColumns(links: Link[], i: number, on: boolean[]): string[] {
  const l = links[i - 1];
  if (l) return on[0] && l.kind === "backward" ? [l.field.id] : [];
  return links.flatMap((l, j) => (on[j + 1] && l.kind === "forward" ? [l.field.id] : []));
}

/** A board's one connection column to the board `target`; null when it has none, or more than one. */
export function onlyConnection(board: Board, target: string): Field | null {
  const all = board.fields.filter((f) => linksBoards(f.type) && f.config.target_board_id === target);
  return all.length === 1 ? all[0] : null;
}

/** Where "New item" last picked a connection to each board (target board id → the form, 0 for the primary's, and its
 *  column). */
export type Picks = Record<string, { board: number; field: string }>;

/** The connections each form of "New item" takes from a pick on another form: a board's one column to the same board
 *  as a pick (`onlyConnection`) gets that pick's value. A column that was given a value on its own form keeps it, and an
 *  empty pick gives nothing (`given`: each form's values by column). */
export function sharedPicks<V>(boards: Board[], given: Record<string, V>[], picks: Picks, empty: (v: V) => boolean): Record<string, V>[] {
  return boards.map((board, i) => {
    const out: Record<string, V> = {};
    for (const [target, p] of Object.entries(picks)) {
      const v = given[p.board]?.[p.field];
      const f = p.board === i || v === undefined || empty(v) ? null : onlyConnection(board, target);
      if (f && !(f.id in given[i])) out[f.id] = v;
    }
    return out;
  });
}

/** The columns that link board `i` (0: the primary) to the other boards of "New item": the widget's link columns on that
 *  side (a connection, its two-way inverse, or the column a match reads), then the board's other connections to one of
 *  `boards`. The form always shows them. */
export function linkColumns(links: Link[], boards: Board[], i: number): string[] {
  const own = i ? [links[i - 1]] : links;
  const ids = own.map((l) => (l.kind === "match" ? (i ? l.other.id : l.primary.id) : linkField(l, !i)));
  const others = new Set(boards.filter((_, j) => j !== i).map((b) => b.id));
  for (const f of boards[i].fields) if (linksBoards(f.type) && others.has(f.config.target_board_id)) ids.push(f.id);
  return [...new Set(ids.filter((id): id is string => !!id))];
}
