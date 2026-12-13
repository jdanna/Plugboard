/** Boards made from a connected service's records (Import → the connection; integrations/imports.py): one of the
 *  provider's `ImportSpec`s, as the person chose it (`Choice`: filters, what names items, lookup columns, groups,
 *  subitems, related record columns, automations).
 *
 *  The service is only read (`listRecords`, `fetch`), and everything is read before anything is written. Then the records
 *  (cached, so cells show at once), the board with its columns and groups, the items and subitems and the automations go
 *  into one transaction (`ctx.db.tx`), all or nothing. Into an existing board that links the same kind of record, only
 *  records no item there links come in, and the columns asked for that it lacks are added.
 *
 *  Port notes: `read` awaits the service; `write` is synchronous (its `progress` calls can't be awaited, so progress
 *  during the write is best effort). */
import { MAX_PATHS, validateDefinition } from "../automations/engine";
import type { Ctx } from "../ctx";
import { nowIso, uuid } from "../db/sql";
import { fieldType } from "../fields/base";
import { isBlank } from "../formula/values";
import type { Automation, Board, Field, Group, IntegrationConnection, Row } from "../models";
import type { Actor } from "../services/actor";
import { BoardService, subitemsBoardOf } from "../services/boards";
import * as audit from "../services/audit";
import { boardAutomationLimits } from "../services/entitlements";
import { Invalid } from "../services/errors";
import { FieldService, boardFields } from "../services/fields";
import { MAX_PROBLEMS } from "../services/imports";
import { MAX_BOARD_ROWS } from "../services/limits";
import { GROUP_COLORS } from "../services/monday/mapping";
import { RowService } from "../services/rows";
import { freeName } from "../services/validation";
import { type EntitySpec, type ImportChild, type ImportRelated, type ImportSpec, NAME_KINDS, type Provider, type RecordData, type RemoteField, cleanPath, sinceAt } from "./base";
import * as connections from "./connections";
import type { Api } from "./http";
import { getProvider } from "./registry";
import * as sync from "./sync";

/** Groups by value: the rest go in "Other". */
export const MAX_GROUPS = 50;
/** Parent ids per request for subitems. */
export const PARENT_CHUNK = 50;
/** Records the preview shows. */
export const SAMPLE = 8;
/** Items created per step, so progress moves. */
export const CHUNK = 250;
export const OTHER = "Other";
/** What the import is doing, as it goes: a step, and how far through it (done of total) when that's counted. */
export type Progress = (message: string, done?: number | null, total?: number | null) => void | Promise<void>;

const quiet: Progress = () => undefined;
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** An import as asked for, checked against its spec (`choose`). */
export interface Choice {
  spec: ImportSpec;
  statuses: string[] | null;
  /** An ISO date. */
  since: string | null;
  /** When `since` starts where the reader is (`sinceAt` in base.ts); null: at UTC midnight. */
  sinceAt: string | null;
  active: boolean;
  fields: string[];
  groupBy: string | null;
  child: ImportChild | null;
  childFields: string[];
  related: ImportRelated[];
  addNew: boolean;
  keepGroups: boolean;
  /** The field naming each item; null: the record's name as the service shows it. */
  nameField: string | null;
  /** File records in this folder only (a path; "": the top), with its subfolders when `recursive`. */
  folder: string | null;
  recursive: boolean;
  /** Only these records, read by id (the files a person chose in the service's own picker). null: the filters decide. */
  ids: string[] | null;
  /** The provider's own filters (`ImportSpec.extraFilters`), as picked: key → the values (`multiple`) or one value. Only
   *  the filters with a value. */
  extra: Record<string, string[] | string>;
}

/** Values one provider filter of an import may hold, and their longest length. */
export const MAX_FILTER_VALUES = 100;
const MAX_FILTER_TEXT = 200;

/** The records an import of chosen ids may name. Each one is a request to the service. */
export const MAX_IDS = 200;

export function whereOfChoice(c: Choice): Record<string, any> {
  const out: Record<string, any> = {};
  if (c.statuses?.length) out.statuses = c.statuses;
  if (c.since) out.since = c.since;
  if (c.since && c.sinceAt) out.since_at = c.sinceAt;
  if (c.active) out.active = true;
  if (c.folder !== null) Object.assign(out, { folder: c.folder, recursive: c.recursive });
  Object.assign(out, c.extra ?? {});
  return out;
}

/** The provider's own filters as asked for, checked against the import (`ImportSpec.extraFilters`). A filter without a
 *  value is left out. */
function extraFilters(spec: ImportSpec, asked: Record<string, unknown> | null | undefined): Record<string, string[] | string> {
  const out: Record<string, string[] | string> = {};
  const filters = spec.extraFilters ?? [];
  for (const [key, raw] of Object.entries(asked ?? {})) {
    const f = filters.find((x) => x.key === key);
    if (!f) throw new Invalid(`${spec.label} have no filter '${key}'`);
    const list = (Array.isArray(raw) ? raw : raw === null || raw === undefined ? [] : [raw]).map((v) => (typeof v === "string" ? v.trim() : null));
    if (list.some((v) => v === null || v.length > MAX_FILTER_TEXT)) throw new Invalid(`${f.label}: each value is a text of up to ${MAX_FILTER_TEXT} characters`);
    const values = [...new Set(list as string[])].filter(Boolean);
    if (!values.length) continue;
    if (f.multiple) {
      if (values.length > MAX_FILTER_VALUES) throw new Invalid(`${f.label}: choose up to ${MAX_FILTER_VALUES}`);
      out[key] = values;
    } else {
      if (values.length > 1) throw new Invalid(`${f.label}: choose one`);
      out[key] = values[0];
    }
  }
  return out;
}

/** An item's name: the record's `nameField`, or the name the service shows when that's empty (or none is chosen). */
export function itemName(r: RecordData, nameField: string | null | undefined): string {
  const v = nameField ? r.fields[nameField] : null;
  return !isBlank(v) ? String(v).trim().slice(0, 1000) : r.display;
}

export function choose(provider: Provider, kind: string, opts: { statuses?: string[] | null; since?: string | null; sinceAt?: string | null; active?: boolean;
  fields?: string[] | null; groupBy?: string | null; child?: string | null; childFields?: string[] | null; related?: string[] | null;
  addNew?: boolean; keepGroups?: boolean; nameField?: string | null; folder?: string | null; recursive?: boolean; ids?: string[] | null;
  extra?: Record<string, unknown> | null } = {}): Choice {
  const spec = provider.importSpec(kind);
  const entity = provider.entity(spec.entity);
  known(entity, opts.fields ?? []);
  const statuses = opts.statuses ?? null;
  if (statuses !== null && spec.filters.includes("statuses")) {
    if (!statuses.length) throw new Invalid("Choose at least one status");
    const unknown = statuses.filter((s) => !(s in entity.statuses));
    if (unknown.length) throw new Invalid(`${entity.label} has no status ${unknown.join(", ")}`);
  }
  if (opts.groupBy && !spec.groupBy.includes(opts.groupBy)) throw new Invalid(`${spec.label} can't be grouped by ${opts.groupBy}`);
  const kid = opts.child ? spec.children.find((c) => c.key === opts.child) ?? null : null;
  if (opts.child && !kid) throw new Invalid(`${spec.label} have no subitems '${opts.child}'`);
  if (kid) known(provider.entity(kid.entity), opts.childFields ?? []);
  const wanted = opts.related ?? [];
  const rels = spec.related.filter((r) => wanted.includes(r.field));
  if (rels.length !== new Set(wanted).size) throw new Invalid(`${spec.label} can't link those records`);
  const named = opts.nameField ? entity.readField(opts.nameField) : null;
  if (opts.nameField && (!named || !NAME_KINDS.includes(named.kind))) throw new Invalid(`${entity.label} items can't be named by ${opts.nameField}`);
  const grouped = opts.groupBy ? entity.readField(opts.groupBy) : null;
  let chosen: string[] | null = null;
  if (opts.ids !== null && opts.ids !== undefined) {
    if (!spec.filters.includes("ids")) throw new Invalid(`${spec.label} can't be chosen one by one`);
    chosen = [...new Set(opts.ids.map((i) => String(i).trim()).filter(Boolean))];
    if (!chosen.length) throw new Invalid(`Choose at least one of the ${spec.label.toLowerCase()}`);
    if (chosen.length > MAX_IDS) throw new Invalid(`Choose up to ${MAX_IDS} at a time`);
  }
  const extra = extraFilters(spec, opts.extra);
  const since = spec.filters.includes("since") ? opts.since ?? null : null;
  const at = since && opts.sinceAt ? sinceAt({ since, since_at: opts.sinceAt }) : null;
  if (since && opts.sinceAt && !at) throw new Invalid("since_at: give the start of the day “since” as an ISO time with its zone");
  return {
    spec, statuses: spec.filters.includes("statuses") ? statuses : null, since, sinceAt: at,
    active: Boolean(opts.active) && spec.filters.includes("active"), fields: [...new Set(opts.fields ?? [])], groupBy: opts.groupBy || null,
    child: kid, childFields: kid ? [...new Set(opts.childFields ?? [])] : [], related: rels,
    addNew: Boolean(opts.addNew) && chosen === null, // "new ones" has no meaning for a list of chosen records
    keepGroups: Boolean(opts.keepGroups) && grouped !== null && grouped.kind === "status", nameField: opts.nameField || null,
    folder: chosen === null && opts.folder !== null && opts.folder !== undefined && spec.filters.includes("folder") ? cleanPath(opts.folder || "") : null,
    recursive: opts.recursive ?? true, ids: chosen, extra,
  };
}

function known(entity: EntitySpec, keys: string[]): void {
  const unknown = keys.filter((k) => !entity.readField(k));
  if (unknown.length) throw new Invalid(`${entity.label} has no fields ${unknown.join(", ")}`);
}

// ── reading ──
/** One page of the import's records, and where the next page starts: the chosen ones by id (one page), else the
 *  provider's list under the filters. */
async function recordsPage(provider: Provider, api: Api, choice: Choice, after: any = null): Promise<[RecordData[], any]> {
  if (choice.ids !== null) return [await provider.fetch(api, choice.spec.entity, choice.ids), null];
  return provider.listRecords(api, choice.spec.entity, whereOfChoice(choice), after);
}

/** How many records would come in (about: null when the service can't say) and the first few. Of chosen records only
 *  the first few are read (each one is a request): the count is the number chosen, less those of the few that the
 *  service did not give. */
export async function preview(ctx: Ctx, conn: IntegrationConnection, choice: Choice): Promise<Record<string, unknown>> {
  const provider = getProvider(conn.provider);
  const api = await connections.api(ctx, conn);
  if (choice.ids !== null) {
    const asked = choice.ids.slice(0, SAMPLE);
    const got = (await provider.fetch(api, choice.spec.entity, asked)).filter((r) => !r.deleted);
    return { count: choice.ids.length - (asked.length - got.length), sample: got.map((r) => ({ id: r.id, name: r.display, status: r.status, fields: r.fields })) };
  }
  // The count and the first page do not depend on each other: a person waits for both.
  const [counted, [first, more]] = await Promise.all([provider.countRecords(api, choice.spec.entity, whereOfChoice(choice)), recordsPage(provider, api, choice)]);
  let count = counted;
  if (count === null && (more === null || more === undefined)) count = first.length;
  return { count, sample: first.slice(0, SAMPLE).map((r) => ({ id: r.id, name: r.display, status: r.status, fields: r.fields })) };
}

export interface Read {
  main: RecordData[];
  /** Parent id → its subitems' records, in order. */
  kids: Map<string, RecordData[]>;
  /** Entity → id → record. */
  related: Map<string, Map<string, RecordData>>;
  notes: string[];
}

const fmt = (n: number) => n.toLocaleString("en-US");

/** Everything the import writes. Refuses more records than the board has room for (narrower filters fix that); subitems
 *  past a board's limit are left out, with a note. */
export async function read(ctx: Ctx, conn: IntegrationConnection, choice: Choice, opts: { skip?: Set<string>; room?: number; progress?: Progress } = {}): Promise<Read> {
  const provider = getProvider(conn.provider);
  const spec = choice.spec;
  const skip = opts.skip ?? new Set<string>();
  const room = opts.room ?? MAX_BOARD_ROWS;
  const progress = opts.progress ?? quiet;
  const what = spec.label.toLowerCase();
  const main: RecordData[] = [];
  const seen = new Set<string>();
  const api = await connections.api(ctx, conn);
  let after: any = null;
  for (;;) {
    const [recs, next] = await recordsPage(provider, api, choice, after);
    after = next;
    for (const r of recs) {
      if (!seen.has(r.id) && !skip.has(r.id) && !r.deleted) {
        seen.add(r.id);
        main.push(r);
      }
    }
    if (main.length > room) {
      throw new Invalid(`More than ${fmt(room)} ${what} match, and a board holds up to ${fmt(MAX_BOARD_ROWS)} items: narrow the filters and import again`);
    }
    await progress(`Reading ${what} from ${provider.label}`, main.length, null);
    if (after === null || after === undefined) break;
  }
  const kids = new Map<string, RecordData[]>();
  const notes: string[] = [];
  if (choice.child && main.length) {
    const kid = choice.child;
    const all = main.map((r) => r.id);
    const parents = new Set(all);
    let total = 0;
    let cut = false;
    for (let n = 0; n < all.length; n += PARENT_CHUNK) {
      await progress(`Reading ${kid.label.toLowerCase()} from ${provider.label}`, n, all.length);
      after = null;
      while (!cut) {
        const [page, next] = await provider.listRecords(api, kid.entity, { parents: all.slice(n, n + PARENT_CHUNK), parent_field: kid.parentField }, after);
        after = next;
        for (const r of page) {
          const pid = String(r.fields[kid.parentField] ?? "");
          const list = kids.get(pid) ?? [];
          if (parents.has(pid) && !r.deleted && list.every((k) => k.id !== r.id)) {
            if (total >= MAX_BOARD_ROWS) {
              cut = true;
              break;
            }
            list.push(r);
            kids.set(pid, list);
            total++;
          }
        }
        if (after === null || after === undefined) break;
      }
    }
    if (cut) notes.push(`A board holds up to ${fmt(MAX_BOARD_ROWS)} subitems, so only the first ones came in`);
    if (kid.sameKind) oneLevel(main, kids, skip);
  }
  const related = new Map<string, Map<string, RecordData>>();
  for (const rel of choice.related) {
    const have = related.get(rel.entity) ?? new Map<string, RecordData>();
    related.set(rel.entity, have);
    const wanted = [...new Set(main.map((r) => r.fields[rel.field]).filter(Boolean).map(String))].filter((i) => !have.has(i)).sort();
    if (wanted.length) {
      await progress(`Reading ${rel.label.toLowerCase()} records from ${provider.label}`, null, null);
      for (const r of await provider.fetch(api, rel.entity, wanted)) have.set(r.id, r);
    }
  }
  return { main, kids, related, notes };
}

/** Subitems of the import's own kind (`ImportChild.sameKind`, F5): each record comes in once. A record that is a subitem
 *  of a record that stays an item comes in as that subitem, not as an item too. A subitem has no subitems of its own (one
 *  level), so a record whose parent became a subitem stays an item, and the subitems of a record that became a subitem
 *  are left out. A record in `skip` (an item of the board already) is not a subitem either. Changes `main` and `kids`
 *  in place. */
export function oneLevel(main: RecordData[], kids: Map<string, RecordData[]>, skip: Set<string> = new Set()): void {
  const inMain = new Set(main.map((r) => r.id));
  const parentOf = new Map<string, string>();
  for (const [pid, list] of kids) for (const k of list) if (inMain.has(k.id) && k.id !== pid && !parentOf.has(k.id)) parentOf.set(k.id, pid);
  const top = new Map<string, boolean>();
  const isTop = (id: string, depth = 0): boolean => {
    const known = top.get(id);
    if (known !== undefined) return known;
    const pid = parentOf.get(id);
    // A chain longer than any real one (GitHub allows 8 levels) or a loop: the record stays an item.
    const answer = pid === undefined || depth > 50 ? true : !isTop(pid, depth + 1);
    top.set(id, answer);
    return answer;
  };
  const kept = main.filter((r) => isTop(r.id));
  main.splice(0, main.length, ...kept);
  const tops = new Set(kept.map((r) => r.id));
  for (const pid of [...kids.keys()]) {
    if (!tops.has(pid)) kids.delete(pid);
    else kids.set(pid, kids.get(pid)!.filter((k) => k.id !== pid && !skip.has(k.id) && (!inMain.has(k.id) || parentOf.get(k.id) === pid)));
  }
  // A record under two parents (the cache can be behind GitHub): only under its first one.
  const placed = new Set<string>();
  for (const [pid, list] of kids) {
    kids.set(pid, list.filter((k) => !placed.has(k.id) && (placed.add(k.id), true)));
  }
}

// ── writing ──
/** The board's column linking records of this kind through this connection, if it has one. */
export function recordColumn(fields: Field[], conn: IntegrationConnection, entity: string): Field | null {
  return fields.find((f) => fieldType(f).cls.linksRecords && (f.config ?? {}).connection_id === conn.id && (f.config ?? {}).entity === entity) ?? null;
}

/** The records the board's live items link in `col`, and how many live items it holds. */
export function linkedIds(ctx: Ctx, board: Board, col: Field): [Set<string>, number] {
  const p = `$."${col.id}"`;
  const found = ctx.db.raw<{ v: unknown }>(
    `SELECT json_extract(data, ?) AS v FROM "row" WHERE board_id = ? AND deleted_at IS NULL AND json_type(data, ?) IS NOT NULL`, p, board.id, p);
  const count = Number(ctx.db.value(`SELECT count(*) FROM "row" WHERE board_id = ? AND deleted_at IS NULL`, board.id) ?? 0);
  return [new Set(found.filter((r) => r.v !== null).map((r) => String(r.v))), count];
}

/** A board's columns: finds the ones an import needs, or makes them. */
class Columns {
  readonly taken: Set<string>;
  constructor(readonly fs: FieldService, readonly board: Board, readonly conn: IntegrationConnection, readonly fields: Field[], readonly emit: boolean) {
    this.taken = new Set(fields.map((f) => f.name.toLowerCase()));
  }

  get primary(): Field {
    return this.fields.find((f) => f.is_primary)!;
  }

  private make(name: string, type: string, config: Record<string, unknown>): Field {
    const f = this.fs.create(this.board, freeName(name.slice(0, 200), this.taken), type, config, { emit: this.emit });
    this.fields.push(f);
    return f;
  }

  record(entity: string, label: string): Field {
    return recordColumn(this.fields, this.conn, entity) ?? this.make(label, "record", { connection_id: this.conn.id, entity });
  }

  lookup(source: Field, remote: RemoteField): Field {
    const found = this.fields.find((f) => fieldType(f).cls.looksUpRecords && (f.config ?? {}).record_field_id === source.id && (f.config ?? {}).field === remote.key);
    return found ?? this.make(remote.label, "record_field", { record_field_id: source.id, field: remote.key });
  }
}

/** The group a record goes in, and what orders groups of this kind (a month's first day, for dates). */
export function groupName(r: RecordData, remote: RemoteField): [string, string | null] {
  const v = remote.kind === "status" ? r.status : r.fields[remote.key];
  if (v === null || v === undefined || v === "" || (Array.isArray(v) && !v.length)) return [`No ${remote.label.toLowerCase()}`, null];
  if (remote.kind === "date") {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(v));
    const month = m ? Number(m[2]) : 0;
    if (!m || month < 1 || month > 12) return [String(v), null];
    return [`${MONTHS[month - 1]} ${m[1]}`, `${m[1]}-${m[2]}-01`];
  }
  if (remote.kind === "bool") return [v ? "Yes" : "No", null];
  return [String(v).slice(0, 200), null];
}

/** Groups for the records (a new board's first group becomes the first of them), and which group each goes in. Returns
 *  also the status groups by status, for keeping items in theirs. */
function makeGroups(ctx: Ctx, bs: BoardService, board: Board, entity: EntitySpec, choice: Choice, recs: RecordData[],
  isNew: boolean): [(r: RecordData) => string | null, Map<string, string>] {
  const existing = ctx.db.all<Group>("board_group", "SELECT * FROM board_group WHERE board_id = ? ORDER BY position", board.id);
  const remote = choice.groupBy ? entity.field(choice.groupBy) : null;
  if (!remote) {
    if (isNew && existing.length) bs.updateGroup(board, existing[0], { name: choice.spec.label.slice(0, 200) });
    return [() => null, new Map()];
  }
  const named = recs.map((r) => groupName(r, remote));
  const counts = new Map<string, number>();
  for (const [n] of named) counts.set(n, (counts.get(n) ?? 0) + 1);
  let order: string[];
  const statusNames = Object.keys(entity.statuses);
  if (remote.kind === "status") {
    // Kept current, items may move to any status the import took, so each gets a group, empty or not.
    const kept = new Set(choice.keepGroups ? choice.statuses ?? statusNames : []);
    order = [...statusNames.filter((s) => counts.has(s) || kept.has(s)), ...[...counts.keys()].filter((n) => !(n in entity.statuses)).sort()];
  } else if (remote.kind === "date") {
    const sort = new Map(named.filter(([, k]) => k !== null) as [string, string][]);
    order = [...[...counts.keys()].filter((n) => sort.has(n)).sort((a, b) => (sort.get(a)! < sort.get(b)! ? 1 : -1)),
      ...[...counts.keys()].filter((n) => !sort.has(n)).sort()];
  } else {
    order = [...counts.keys()].sort((a, b) => counts.get(b)! - counts.get(a)! || (a.toLowerCase() < b.toLowerCase() ? -1 : a.toLowerCase() > b.toLowerCase() ? 1 : 0));
    if (order.length > MAX_GROUPS) order = [...order.slice(0, MAX_GROUPS - 1), OTHER];
  }
  const byName = new Map(existing.map((g) => [g.name.toLowerCase(), g]));
  const groupIds = new Map<string, string>();
  order.forEach((name, i) => {
    const color = (remote.kind === "status" ? entity.statuses[name] : null) || GROUP_COLORS[i % GROUP_COLORS.length];
    const g = byName.get(name.toLowerCase());
    if (g) groupIds.set(name, g.id);
    else if (isNew && i === 0 && existing.length) groupIds.set(name, bs.updateGroup(board, existing[0], { name, color }).id);
    else groupIds.set(name, bs.createGroup(board, name, color).id);
  });
  const other = groupIds.get(OTHER) ?? null;
  const statuses = new Map<string, string>();
  if (remote.kind === "status") for (const s of statusNames) if (groupIds.has(s)) statuses.set(s, groupIds.get(s)!);
  return [(r) => groupIds.get(groupName(r, remote)[0]) ?? other, statuses];
}

type Problem = { item: string; column: string; message: string };

function add(rs: RowService, board: Board, items: [Record<string, unknown>, string | null][], recs: RecordData[], what: string,
  progress: Progress, problems: Problem[], parents: string[] | null = null): Row[] {
  const rows: Row[] = [];
  for (let start = 0; start < items.length; start += CHUNK) {
    void progress(what, start, items.length);
    const [made, refused] = rs.createMany(board, items.slice(start, start + CHUNK), parents ? parents.slice(start, start + CHUNK) : null);
    rows.push(...made);
    for (const [i, column, message] of refused) problems.push({ item: recs[start + i].display, column, message });
  }
  void progress(what, items.length, items.length);
  return rows;
}

/** The board (a new one when `board` is null) with what `read` found. Synchronous: call it inside `ctx.db.tx`. */
export function write(ctx: Ctx, actor: Actor, conn: IntegrationConnection, choice: Choice, data: Read, opts: { board: Board | null; name?: string;
  folderId?: string | null; visibility?: string | null; progress?: Progress }): Record<string, unknown> {
  const provider = getProvider(conn.provider);
  const progress = opts.progress ?? quiet;
  const spec = choice.spec;
  const entity = provider.entity(spec.entity);
  const bs = new BoardService(ctx, actor);
  const fs = new FieldService(ctx, actor);
  void progress("Saving the records", null, null);
  // Told like the sync's changes: a record that changed since it was cached reaches the items linking it elsewhere.
  // `fed`: the import makes the items of these records itself, so they are not new to the change feed.
  sync.observed(ctx, conn, spec.entity, data.main, { fed: true });
  if (choice.child) sync.observed(ctx, conn, choice.child.entity, [...data.kids.values()].flat(), { fed: true });
  for (const [ent, recs] of data.related) sync.observed(ctx, conn, ent, [...recs.values()]);
  const isNew = opts.board === null;
  const board = opts.board ?? bs.create(conn.workspace_id, (opts.name ?? "").trim().slice(0, 200) || spec.label,
    { template: "blank", folderId: opts.folderId ?? null, ...(opts.visibility ? { visibility: opts.visibility } : {}) });
  void progress("Making the board's columns", null, null);
  const cols = new Columns(fs, board, conn, boardFields(ctx, board.id), !isNew);
  const main = cols.record(spec.entity, entity.label);
  const wanted = [...choice.fields, ...(choice.keepGroups && !choice.fields.includes("status") && entity.field("status") ? ["status"] : [])];
  const lookups = new Map<string, Field>();
  for (const k of wanted) {
    const remote = entity.field(k);
    if (remote) lookups.set(k, cols.lookup(main, remote));
  }
  const relCols = new Map(choice.related.map((rel) => [rel.field, cols.record(rel.entity, rel.label)]));
  const [groupOf, statusGroups] = makeGroups(ctx, bs, board, entity, choice, data.main, isNew);
  const primary = cols.primary;
  const names = !fieldType(primary).computed;

  const rs = new RowService(ctx, actor, { quiet: true, imported: true });
  const problems: Problem[] = [];
  const items: [Record<string, unknown>, string | null][] = [];
  for (const r of data.main) {
    const values: Record<string, unknown> = { [main.id]: r.id, ...(names ? { [primary.id]: itemName(r, choice.nameField) } : {}) };
    for (const rel of choice.related) {
      const rid = String(r.fields[rel.field] ?? "");
      const got = data.related.get(rel.entity)?.get(rid);
      if (got && !got.deleted) values[relCols.get(rel.field)!.id] = rid;
    }
    items.push([values, groupOf(r)]);
  }
  const rows = add(rs, board, items, data.main, `Adding ${spec.label.toLowerCase()}`, progress, problems);

  let subitems = 0;
  if (choice.child && [...data.kids.values()].some((k) => k.length)) {
    const kid = choice.child;
    const kidEntity = provider.entity(kid.entity);
    const had = subitemsBoardOf(ctx, board.id);
    const sub = bs.subitemsBoard(board, true)!;
    let subFields = boardFields(ctx, sub.id);
    if (!had) {
      for (const f of subFields.filter((f) => !f.is_primary)) fs.delete(f); // the columns new subitem boards start with
      subFields = subFields.filter((f) => f.is_primary);
    }
    const subCols = new Columns(fs, sub, conn, subFields, !isNew);
    const kidCol = subCols.record(kid.entity, kidEntity.label);
    for (const k of choice.childFields) {
      const remote = kidEntity.field(k);
      if (remote) subCols.lookup(kidCol, remote);
    }
    const subNamed = !fieldType(subCols.primary).computed;
    const kidItems: [Record<string, unknown>, string | null][] = [];
    const kidRecs: RecordData[] = [];
    const parents: string[] = [];
    data.main.forEach((r, i) => {
      const row = rows[i];
      if (!row) return;
      for (const k of data.kids.get(r.id) ?? []) {
        kidItems.push([{ [kidCol.id]: k.id, ...(subNamed ? { [subCols.primary.id]: k.display } : {}) }, null]);
        kidRecs.push(k);
        parents.push(row.id);
      }
    });
    subitems = add(rs, sub, kidItems, kidRecs, `Adding ${kid.label.toLowerCase()}`, progress, problems, parents).length;
  }

  const notes = [...data.notes];
  if (choice.keepGroups && statusGroups.size) {
    const status = lookups.get("status")!;
    const paths = [...statusGroups].map(([s, gid]) => ({ name: s, conditions: [{ field_id: status.id, op: "eq", value: s }],
      actions: [{ type: "move_to_group", group_id: gid }] })).slice(0, MAX_PATHS);
    const name = `Keep ${spec.label.toLowerCase()} in their status's group`;
    const kept = automation(ctx, actor, board, name, { type: `${provider.key}.record_changed`, field_id: main.id, event: "any" }, [{ type: "branch", paths }]);
    notes.push(typeof kept === "number" ? fullNote(kept, name) : kept ? keptNote(kept) : `An automation moves an item to its status's group when the ${entity.label.toLowerCase()} changes`);
  }
  if (choice.addNew) {
    // The import's choices, as the step making each new record's item (the sync builds the item with it).
    const step: Record<string, unknown> = { type: `${provider.key}.record_item`, field_id: main.id, name_field: choice.nameField, group_by: choice.groupBy,
      related: Object.fromEntries(choice.related.map((rel) => [rel.field, relCols.get(rel.field)!.id])) };
    const trigger: Record<string, any> = { type: `${provider.key}.record_created`, field_id: main.id };
    // New files elsewhere in the service stay out, as the import left them out.
    if (choice.folder !== null) Object.assign(trigger, { folder: choice.folder || "/", recursive: choice.recursive });
    // The provider's own filters (a GitHub import's repositories), as the import used them: new records outside them
    // get no item (`whereOf`, `Provider.matches`). An import without them saves the trigger as before.
    const filtered = Object.keys(choice.extra).length > 0;
    if (filtered) trigger.filters = choice.extra;
    // An import that says so keeps its statuses too (`ImportSpec.newStatuses`): only every other import's trigger is as before.
    const statused = Boolean(spec.newStatuses && choice.statuses?.length);
    if (statused) trigger.statuses = choice.statuses;
    const kept = Object.fromEntries(Object.entries(step).filter(([, v]) => v && !(typeof v === "object" && !Object.keys(v as object).length)));
    const ownName = `Add new ${spec.label.toLowerCase()}`;
    const own = automation(ctx, actor, board, ownName, trigger, [kept]);
    notes.push(typeof own === "number" ? fullNote(own, ownName) : own ? keptNote(own) : `An automation adds an item for each new ${entity.label.toLowerCase()}` + (filtered ? " that matches the import's filters" : "") +
      (choice.folder !== null ? ` in ${choice.folder || "the top folder"}` : statused ? ` with the status ${choice.statuses!.join(" or ")}` : ", whatever its status"));
  }
  rs.announceBulk();
  return { name: board.name, board_id: board.id, items: rows.length, subitems, notes, problem_count: problems.length, problems: problems.slice(0, MAX_PROBLEMS) };
}

/** The board's automation on this trigger and column: made, or (importing into the board again) found. A found one
 *  keeps its steps when a person changed them (it is returned, for the note), and it is never turned on again. When
 *  its steps are the import's, only its trigger takes the import's choices. Created or changed: an audit event.
 *  A board that holds the most automations (`boardAutomationLimits`) gets none: the answer is the limit, for the note. */
function automation(ctx: Ctx, actor: Actor, board: Board, name: string, trigger: Record<string, any>, actions: Record<string, any>[]): Automation | null | number {
  trigger = validateDefinition(trigger, actions, []);
  const autos = ctx.db.all<Automation>("automation", "SELECT * FROM automation WHERE board_id = ?", board.id);
  const same = autos.find((a) => (a.trigger ?? {}).type === trigger.type && (a.trigger ?? {}).field_id === trigger.field_id && !(a.conditions ?? []).length);
  const now = nowIso();
  if (same) {
    if (JSON.stringify(same.actions ?? []) !== JSON.stringify(actions)) return same;
    if (JSON.stringify(same.trigger ?? {}) !== JSON.stringify(trigger)) {
      ctx.db.update("automation", { trigger, updated_at: now }, "id = ?", same.id);
      audit.record(ctx, actor, "automation.changed", { kind: "automation", id: same.id, label: same.name, workspace_id: board.workspace_id },
        { board: board.name, via: "import", fields: ["trigger"] });
    }
    return null;
  }
  const limit = boardAutomationLimits(ctx.db).automations;
  if (limit !== null && autos.length >= limit) return limit;
  const id = uuid();
  ctx.db.insert("automation", { id, board_id: board.id, name: name.slice(0, 200), enabled: true, trigger, conditions: [], actions,
    created_by: actor.user_id, run_count: 0, last_run_at: null, next_run_at: null, created_at: now, updated_at: now });
  audit.record(ctx, actor, "automation.created", { kind: "automation", id, label: name.slice(0, 200), workspace_id: board.workspace_id },
    { board: board.name, enabled: true, via: "import" });
  return null;
}

/** The note for an automation that the import did not make, because the board holds the most automations. */
function fullNote(limit: number, name: string): string {
  return `The board holds ${limit} automations, the most it can hold, so the import did not add the automation “${name}”. Delete an automation and import again to add it`;
}

/** The note for an automation that the import found with other steps, and left as it is. */
function keptNote(a: Automation): string {
  return `The board has the automation “${a.name}” for this already: its steps are not the import's, so the import did not change it` +
    (a.enabled ? "" : " (it stays off)");
}

/** Read, then write in one transaction. `conn` and `board` are checked by the caller. Nothing is written while the
 *  service answers. */
export async function run(ctx: Ctx, actor: Actor, conn: IntegrationConnection, choice: Choice, opts: { board: Board | null; name?: string;
  folderId?: string | null; visibility?: string | null; progress?: Progress }): Promise<Record<string, unknown>> {
  const progress = opts.progress ?? quiet;
  let skip = new Set<string>();
  let room = MAX_BOARD_ROWS;
  if (opts.board) {
    const col = recordColumn(boardFields(ctx, opts.board.id), conn, choice.spec.entity);
    if (!col) throw new Invalid(`“${opts.board.name}” has no column linking ${choice.spec.label.toLowerCase()} from “${conn.name}”`);
    const [linked, count] = linkedIds(ctx, opts.board, col);
    skip = linked;
    room = MAX_BOARD_ROWS - count;
  }
  const data = await read(ctx, conn, choice, { skip, room, progress });
  if (!data.main.length) {
    throw new Invalid(`No ${choice.spec.label.toLowerCase()} match` + (opts.board ? " that the board doesn't have already" : ""));
  }
  await progress("Saving", null, null);
  return ctx.db.tx(() => write(ctx, actor, conn, choice, data, { ...opts, progress }));
}
