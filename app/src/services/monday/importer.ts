/** Import boards from monday.com (Import → monday.com; services/monday/importer.py): each chosen board becomes a new
 *  Plugboard board with its groups, items, subitems, columns (mapping.ts says what each becomes), files, and updates as
 *  comments. Connections between boards imported together become connections between the new boards; monday's two-way
 *  pairs become one two-way connection.
 *
 *  Everything is read from monday first (client.ts, read-only), and files are copied into storage, before the database is
 *  touched; then everything is written in one synchronous transaction, all or nothing. The stored files, which no
 *  transaction covers, are deleted whatever fails.
 *
 *  Unlike the original, the write can't wait for monday in its middle (a transaction here is one synchronous stretch).
 *  When Plugboard refuses a formula or reference column once it's made, the write is rolled back, the column is turned
 *  into one holding values (a formula's are read from monday then), and the write starts again. */
import type { Ctx } from "../../ctx";
import type { Board, Field, Group, Row, StoredFile } from "../../models";
import type { Actor } from "../actor";
import { BoardService } from "../boards";
import { CommentService } from "../comments";
import { Invalid } from "../errors";
import { FieldService, boardFields } from "../fields";
import { maxUploadBytes, objectKey, putFile, saveFile } from "../files";
import { DataGraph } from "../graph";
import { MAX_PROBLEMS } from "../imports";
import { MAX_BOARD_ROWS } from "../limits";
import { RowService } from "../rows";
import { freeName } from "../validation";
import { type Fetcher, MondayClient, MondayError } from "./client";
import {
  FILES, FORMULA, GROUP_COLORS, LINK, MIRROR, PRIMARY, SKIP, colorOf, fileAssets, formulaRefs, kindOf, linkKey, pairTwoWay, settingsOf,
  staticKind, toNumber, translateFormula,
} from "./mapping";

export const MAX_BOARDS = 50;
/** Items and subitems per import: everything read is held in memory until it's written. */
export const MAX_ITEMS = 20_000;
/** Files downloading at once (each is held in memory until it is stored). */
export const DOWNLOADS = 2;
const SUBITEM_TYPES = ["subtasks", "subitems"];
/** The second column of a monday two-way pair: the first one's connection brings it. */
const INVERSE = "$inverse";
/** Board names (monday allows longer ones). */
const NAME_MAX = 200;
/** Items created per step, so progress moves on big boards. */
const CHUNK = 250;

type Dict = Record<string, any>;
type Item = Dict;
/** What the import is doing, as it goes: a step, and how far through it (done of total) when that's counted. */
export type Progress = (message: string, done?: number | null, total?: number | null) => void;

const quiet: Progress = () => undefined;
const num = (n: number): string => n.toLocaleString("en-US");

/** One monday column and what it becomes. */
class Col {
  name = "";
  config: Dict = {};
  /** item → value written with the item (null: written another way, or not at all). */
  read: ((it: Item) => unknown) | null = null;
  /** LINK: the monday board it connects to. */
  target: string | null = null;
  multiple = true;
  /** LINK: the column the connection's inverse stands for. */
  partner: Col | null = null;
  /** MIRROR: its connection, and the column it shows from the other board. */
  link: Col | null = null;
  looks: Col | null = null;
  /** FORMULA: the Plugboard formula, when translated. */
  expression: string | null = null;
  field: Field | null = null;

  /** `source`: monday's type. `becomes`: a Plugboard type key or a mapping marker. */
  constructor(readonly id: string, readonly title: string, readonly source: string, readonly settings: Dict, public becomes: string) {}
}

/** A monday board being imported (or its subitems board: `parent` set). */
class Src {
  sub: Src | null = null;
  items: Item[] = [];
  truncated = false;
  updates: Dict[] = [];
  cols: Col[] = [];
  board: Board | null = null;
  groupIds = new Map<string, string>();
  /** monday item id → row. */
  rows = new Map<string, Row>();
  /** item → column → what monday shows. */
  formulas = new Map<string, Record<string, string>>();
  /** monday asset id → Plugboard file id. */
  files = new Map<string, string>();
  notes: string[] = [];
  problems: { item: string; column: string; message: string }[] = [];
  problemCount = 0;
  unmatched = new Set<string>();
  /** The workspace members' emails (People columns), set before writing. */
  members = new Set<string>();
  comments = 0;

  constructor(readonly id: string, readonly name: string, readonly description: string | null, readonly groups: Dict[],
    readonly columns: Dict[], readonly parent: Src | null = null) {}

  problem(item: string, column: string, message: string): void {
    this.problemCount++;
    if (this.problems.length < MAX_PROBLEMS) this.problems.push({ item, column, message });
  }
}

/** A formula or reference column Plugboard refused once it was made: the write starts again without it. */
class Refused extends Error {
  constructor(readonly src: Src, readonly col: Col) {
    super("column refused");
  }
}

/** A usable Plugboard column name: no braces, not starting with $. */
export function cleanName(title: string, fallback = "Column"): string {
  return (title || "").replace(/[{}]/g, "").trim().replace(/^\$+/, "").trim().slice(0, 190) || fallback;
}

function cv(item: Item, colId: string): Dict {
  return ((item.column_values as Dict[]) || []).find((v) => v.id === colId) ?? {};
}

function linkedIds(item: Item, colId: string): string[] {
  return ((cv(item, colId).linked_item_ids as unknown[]) || []).map(String);
}

/** What monday displays for a link or mirror (the linked items' names, the mirrored values). */
function shown(colId: string): (it: Item) => unknown {
  return (it) => cv(it, colId).display_value || cv(it, colId).text || null;
}

// ── entry points ──

export async function listBoards(apiKey: string, opts: { fetcher?: Fetcher } = {}): Promise<Record<string, unknown>[]> {
  const boards = await new MondayClient(apiKey, opts).boards();
  return boards.map((b) => ({
    id: String(b.id), name: b.name || "Untitled", workspace: b.workspace?.name || "Main workspace", items: Math.trunc(Number(b.items_count || 0)) || 0,
  }));
}

/** Each board in `boardIds` (monday ids) as a new board; returns what came in per board. `progress` hears each step. */
export async function importBoards(ctx: Ctx, actor: Actor, workspaceId: string, apiKey: string, boardIds: string[],
  opts: { folderId?: string | null; includeFiles?: boolean; progress?: Progress; fetcher?: Fetcher } = {}): Promise<Record<string, unknown>[]> {
  const progress = opts.progress ?? quiet;
  const includeFiles = opts.includeFiles ?? true;
  const wanted = [...new Set(boardIds.map((b) => String(b).trim()).filter(Boolean))];
  if (!wanted.length) throw new Invalid("Choose at least one board to import");
  if (wanted.length > MAX_BOARDS) throw new Invalid(`Up to ${MAX_BOARDS} boards can be imported at once`);
  const stored: string[] = [];
  let srcs: Src[];
  try {
    const mc = new MondayClient(apiKey, { fetcher: opts.fetcher, maxBytes: maxUploadBytes(ctx) });
    progress("Reading the boards' columns from monday.com");
    srcs = await fetchAll(mc, wanted, includeFiles, progress);
    progress("Reading monday.com's people");
    const users = new Map((await mc.users()).map((u) => [String(u.id), u]));
    plan(srcs, users, includeFiles);
    const all = every(srcs);
    for (const src of all) {
      const fixed = src.cols.filter((c) => c.becomes === FORMULA && c.expression === null).map((c) => c.id);
      if (fixed.length) {
        progress(`Reading formula results on ${label(src)}`);
        src.formulas = await mc.formulaValues(src.id, fixed, { limit: MAX_BOARD_ROWS });
      }
    }
    const files = await download(ctx, mc, actor, workspaceId, all, stored, progress);
    // The database is touched from here on, in one synchronous transaction per attempt.
    for (;;) {
      const live = ctx.live.length;
      const before = all.map((s) => [s.problems.length, s.problemCount] as const);
      try {
        ctx.db.tx(() => {
          const members = memberEmails(ctx, workspaceId);
          for (const src of all) src.members = members;
          for (const f of files) saveFile(ctx, f);
          write(ctx, actor, workspaceId, srcs, opts.folderId ?? null, progress);
        });
        break;
      } catch (e) {
        if (!(e instanceof Refused)) throw e;
        // Rolled back: forget what the attempt made, then bring the column in as values.
        ctx.live.length = live;
        all.forEach((s, i) => {
          s.board = null;
          s.groupIds.clear();
          s.rows.clear();
          s.comments = 0;
          s.problems.length = before[i][0];
          s.problemCount = before[i][1];
          for (const c of s.cols) c.field = null;
        });
        await fallback(mc, e.src, e.col);
      }
    }
    progress("Saving");
  } catch (e) {
    // Rows and file records roll back with the transaction; stored objects don't. Best effort: the error that got us
    // here is the one to report.
    await Promise.all(stored.map((key) => ctx.env.FILES.delete(objectKey(ctx, key)).catch(() => undefined)));
    throw e;
  }
  return srcs.map(result);
}

function label(src: Src): string {
  return src.parent ? `“${src.parent.name}” subitems` : `“${src.name}”`;
}

/** The boards, each followed by its subitems board. */
function every(srcs: Src[]): Src[] {
  return srcs.flatMap((s) => (s.sub ? [s, s.sub] : [s]));
}

// ── reading ──

async function fetchAll(mc: MondayClient, wanted: string[], includeFiles: boolean, progress: Progress): Promise<Src[]> {
  const schemas = new Map((await mc.schemas(wanted)).map((b) => [String(b.id), b]));
  const missing = wanted.filter((i) => !schemas.has(i));
  if (missing.length) throw new Invalid(`${missing.length} of the chosen boards weren't found on monday.com`);
  const subIds = new Map<string, string>();
  for (const i of wanted) {
    for (const c of (schemas.get(i)!.columns as Dict[]) || []) {
      const board = SUBITEM_TYPES.includes(c.type) ? (settingsOf(c).boardIds || [null])[0] : null;
      if (board) {
        subIds.set(i, String(board));
        break;
      }
    }
  }
  const subSchemas = subIds.size ? new Map((await mc.schemas([...subIds.values()])).map((b) => [String(b.id), b])) : new Map<string, Dict>();
  let total = 0;
  for (const b of [...wanted.map((i) => schemas.get(i)!), ...subSchemas.values()]) total += Math.min(Math.trunc(Number(b.items_count || 0)) || 0, MAX_BOARD_ROWS);
  if (total > MAX_ITEMS) {
    throw new Invalid(`These boards hold ${num(total)} items and subitems; up to ${num(MAX_ITEMS)} can be imported at once. Choose fewer boards.`);
  }
  const srcs: Src[] = [];
  for (const i of wanted) {
    const src = makeSrc(schemas.get(i)!);
    const sid = subIds.get(i);
    if (sid && subSchemas.has(sid)) src.sub = makeSrc(subSchemas.get(sid)!, src);
    srcs.push(src);
  }
  for (const src of every(srcs)) {
    const files = includeFiles && src.columns.some((c) => kindOf(c.type || "").becomes === FILES);
    const what = `Reading ${label(src)} from monday.com`;
    progress(what, 0, null);
    let items = await mc.items(src.id, { assets: files, limit: MAX_BOARD_ROWS + 1, onPage: (n) => progress(what, n, null) });
    if (src.parent) {
      const parents = new Set(src.parent.items.map((p) => String(p.id)));
      items = items.filter((it) => parents.has(String(it.parent_item?.id)));
    }
    src.truncated = items.length > MAX_BOARD_ROWS;
    src.items = items.slice(0, MAX_BOARD_ROWS);
    progress(`Reading updates on ${label(src)}`);
    src.updates = await mc.updates(src.id);
  }
  return srcs;
}

function makeSrc(schema: Dict, parent: Src | null = null): Src {
  const position = (g: Dict): number => {
    const n = Number(g.position || 0);
    return Number.isFinite(n) ? n : 0;
  };
  const name = String(schema.name || "").trim().slice(0, NAME_MAX).trim() || "Untitled";
  const groups = [...((schema.groups as Dict[]) || [])].sort((a, b) => position(a) - position(b));
  return new Src(String(schema.id), name, schema.description || null, groups, schema.columns || [], parent);
}

function memberEmails(ctx: Ctx, workspaceId: string): Set<string> {
  return new Set(ctx.db.raw<{ email: string | null }>(
    'SELECT lower(u.email) AS email FROM "user" u JOIN workspace_member m ON m.user_id = u.id WHERE m.workspace_id = ?', workspaceId)
    .map((r) => r.email).filter((e): e is string => Boolean(e)));
}

// ── planning ──

/** What every column becomes: plain columns first, then links (they need every board), two-way pairs, mirrors (they
 *  need links) and formulas (they need every column's name). */
function plan(srcs: Src[], users: Map<string, Dict>, includeFiles: boolean): void {
  const top = new Map(srcs.map((s) => [s.id, s]));
  const all = every(srcs);
  for (const src of all) {
    const taken = new Set<string>();
    for (const c of src.columns) {
      const col = planColumn(src, c, users, includeFiles);
      if (!col) continue;
      col.name = freeName(cleanName(col.title, col.becomes === PRIMARY ? "Name" : "Column"), taken);
      src.cols.push(col);
      if (col.becomes === LINK) planLink(src, col, top);
    }
    if (!src.cols.some((c) => c.becomes === PRIMARY)) {
      const col = new Col("name", "Name", "name", {}, PRIMARY);
      col.name = freeName("Name", taken);
      col.read = itemName;
      src.cols.unshift(col);
    }
  }
  const owners = new Map<Col, Src>();
  for (const src of all) for (const c of src.cols) owners.set(c, src);
  const links = new Map<string, [string, Record<string, string[]>]>();
  const byKey = new Map<string, Col>();
  for (const [c, src] of owners) {
    byKey.set(linkKey(src.id, c.id), c);
    if (c.becomes === LINK) links.set(linkKey(src.id, c.id), [c.target || "", Object.fromEntries(src.items.map((it) => [String(it.id), linkedIds(it, c.id)]))]);
  }
  for (const [keep, other] of pairTwoWay(links)) {
    const col = byKey.get(keep)!, partner = byKey.get(other)!;
    col.partner = partner;
    partner.becomes = INVERSE;
    partner.read = null;
  }
  for (const src of all) {
    const cols = new Map(src.cols.map((c) => [c.id, c]));
    for (const col of src.cols) if (col.becomes === MIRROR) planMirror(src, col, cols, top, owners);
    const names = new Map(src.cols.map((c) => [c.id, c.name]));
    for (const col of src.cols) {
      if (col.becomes !== FORMULA) continue;
      col.expression = translateFormula(String(col.settings.formula || ""), names);
      if (col.expression === null) src.notes.push(`'${col.title}' (formula) came in as its values: its formula couldn't be translated`);
    }
  }
}

function itemName(it: Item): unknown {
  return String(it.name || "").trim() || null;
}

function planColumn(src: Src, c: Dict, users: Map<string, Dict>, includeFiles: boolean): Col | null {
  const source: string = c.type || "";
  const kind = kindOf(source);
  const col = new Col(String(c.id), c.title || "", source, settingsOf(c), kind.becomes);
  if (kind.becomes === SKIP) {
    if (!SUBITEM_TYPES.includes(source)) src.notes.push(`'${col.title}' (${source.replaceAll("_", " ")}) was left out: Plugboard has nothing like it`);
    return null;
  }
  if (kind.becomes === FILES) {
    if (!includeFiles) {
      src.notes.push(`'${col.title}' (files) was left out: files weren't included`);
      return null;
    }
    col.becomes = "file";
    col.read = (it) => {
      const ids = (fileAssets(cv(it, col.id)) ?? []).map(([a]) => src.files.get(a)).filter((x): x is string => Boolean(x));
      return ids.length ? ids : null;
    };
  } else if (kind.becomes === PRIMARY) col.read = itemName;
  else if ([LINK, MIRROR, FORMULA].includes(kind.becomes)) col.read = null;
  else if (source === "people") col.read = (it) => people(src, cv(it, col.id), users);
  else col.read = (it) => kind.value(cv(it, col.id));
  if (col.read && kind.becomes !== PRIMARY && kind.becomes !== FILES) {
    col.config = kind.config(col.settings, source !== "people" ? src.items.map(col.read) : []);
  }
  return col;
}

/** A connection to the new board, when the board it connects to is imported too (connections point at top-level
 *  boards); otherwise text holding the linked items' names. */
function planLink(src: Src, col: Col, top: Map<string, Src>): void {
  const targets: string[] = col.source === "dependency" ? (src.parent === null ? [src.id] : []) : ((col.settings.boardIds as unknown[]) || []).map(String);
  col.target = targets.find((t) => top.has(t)) ?? null;
  if (col.target === null) {
    col.becomes = "text";
    col.read = shown(col.id);
    src.notes.push(`'${col.title}' connects to a board that wasn't imported, so it holds the linked items' names`);
    return;
  }
  col.multiple = col.settings.allowMultipleItems !== false;
}

/** A reference through the mirror's connection to the column it shows, when both came in; otherwise text. */
function planMirror(src: Src, col: Col, cols: Map<string, Col>, top: Map<string, Src>, owners: Map<Col, Src>): void {
  const rel = col.settings.relation_column || {};
  const isDict = (v: unknown): v is Dict => v !== null && typeof v === "object" && !Array.isArray(v);
  const linkId = isDict(rel) ? Object.keys(rel).find((k) => cols.has(k)) : undefined;
  const link = linkId ? cols.get(linkId)! : null;
  const displayed = col.settings.displayed_linked_columns || {};
  let pairs: [string, string[]][] = [];
  if (Array.isArray(displayed)) pairs = displayed.filter(isDict).map((d) => [String(d.board_id), ((d.column_ids as unknown[]) || []).map(String)]);
  else if (isDict(displayed)) pairs = Object.entries(displayed).map(([b, v]) => [String(b), ((v as unknown[]) || []).map(String)]);
  let other: Src | null = null;
  if (link && link.becomes === LINK) other = top.get(link.target || "") ?? null;
  else if (link && link.becomes === INVERSE) other = [...owners].find(([c]) => c.partner === link)?.[1] ?? null;
  if (other) {
    const byId = new Map(other.cols.map((c) => [c.id, c]));
    let looks: Col | null = null;
    for (const [b, cids] of pairs) {
      if (b !== other.id) continue;
      const hit = cids.find((cid) => byId.has(cid));
      if (hit) {
        looks = byId.get(hit)!;
        break;
      }
    }
    if (looks) {
      col.link = link;
      col.looks = looks;
      if (pairs.reduce((n, [, cids]) => n + cids.length, 0) > 1) {
        src.notes.push(`'${col.title}' mirrors several columns: its reference shows the first, '${looks.title}'`);
      }
      return;
    }
  }
  asText(src, col, "what it looks up wasn't imported");
}

function asText(src: Src, col: Col, why: string): void {
  col.becomes = "text";
  col.read = shown(col.id);
  src.notes.push(`'${col.title}' (mirror) holds what monday showed: ${why}`);
}

/** Workspace members by their monday email; anyone else is left out and listed. */
function people(src: Src, value: Dict, users: Map<string, Dict>): unknown {
  const out: string[] = [];
  for (const p of (value.persons_and_teams as Dict[]) || []) {
    if ((p.kind ?? "person") !== "person") continue;
    const u = users.get(String(p.id)) ?? {};
    const email = String(u.email || "").toLowerCase();
    if (src.members.has(email)) out.push(email);
    else src.unmatched.add(`${u.name || "a monday user"}` + (email ? ` <${email}>` : ""));
  }
  return out.length ? out : null;
}

// ── writing (synchronous: one transaction) ──

function write(ctx: Ctx, actor: Actor, workspaceId: string, srcs: Src[], folderId: string | null, progress: Progress): void {
  const bs = new BoardService(ctx, actor), fs = new FieldService(ctx, actor);
  srcs.forEach((src, i) => {
    progress(`Making the board ${label(src)}`, i, srcs.length);
    src.board = bs.create(workspaceId, src.name, { description: src.description, color: GROUP_COLORS[i % GROUP_COLORS.length], template: "blank", folderId });
    groups(ctx, bs, src);
    if (src.sub) {
      src.sub.board = bs.subitemsBoard(src.board, true)!;
      // The columns new subitem boards start with.
      for (const f of boardFields(ctx, src.sub.board.id)) if (!f.is_primary) fs.delete(f);
    }
  });
  const all = every(srcs);
  progress("Making columns");
  for (const src of all) plainColumns(ctx, fs, src);
  const top = new Map(srcs.map((s) => [s.id, s]));
  for (const src of all) for (const col of src.cols) if (col.becomes === LINK) connection(ctx, fs, src, col, top.get(col.target || "")!);
  computedColumns(fs, all);
  for (const src of all) fs.reorder(src.board!, src.cols.filter((c) => c.field).map((c) => c.field!.id));
  const rs = new RowService(ctx, actor, { quiet: true, imported: true });
  for (const src of all) rows(rs, src, progress);
  for (const src of all) links(ctx, rs, src, top, progress);
  const cs = new CommentService(ctx, actor);
  const all_threads = all.flatMap((src) => threads(src).map((t) => [src, ...t] as const));
  const total = all_threads.reduce((n, [, , , replies]) => n + 1 + replies.length, 0);
  let done = 0, shownAt = -50;
  for (const [src, row, body, replies] of all_threads) {
    if (done - shownAt >= 50) {
      progress("Adding updates as comments", done, total);
      shownAt = done;
    }
    const thread = cs.create(row, body, null, { imported: true });
    for (const reply of replies) cs.create(row, reply, thread.id, { imported: true });
    src.comments += 1 + replies.length;
    done += 1 + replies.length;
  }
  rs.announceBulk();
}

/** monday's groups in order, the new board's first group renamed to the first of them. */
function groups(ctx: Ctx, bs: BoardService, src: Src): void {
  const board = src.board!;
  const first = ctx.db.one<Group>("board_group", "SELECT * FROM board_group WHERE board_id = ? ORDER BY position LIMIT 1", board.id)!;
  (src.groups.length ? src.groups : [{ id: "", title: "Items" }]).forEach((g, i) => {
    const name = String(g.title || "").trim().slice(0, 200) || "Group";
    const color = colorOf(g.color) || GROUP_COLORS[i % GROUP_COLORS.length];
    if (i === 0) {
      bs.updateGroup(board, first, { name, color });
      src.groupIds.set(String(g.id), first.id);
    } else src.groupIds.set(String(g.id), bs.createGroup(board, name, color, i + 1).id);
  });
}

/** The primary column's name and every column holding its own values (formulas that come in as values among them). */
function plainColumns(ctx: Ctx, fs: FieldService, src: Src): void {
  const board = src.board!;
  for (const col of src.cols) {
    if (col.becomes === PRIMARY) {
      const primary = boardFields(ctx, board.id).find((f) => f.is_primary)!;
      col.field = primary.name !== col.name ? fs.update(primary, { name: col.name }) : primary;
    } else if (col.becomes === FORMULA && col.expression === null) staticFormula(fs, src, col);
    else if (![LINK, MIRROR, FORMULA, INVERSE].includes(col.becomes)) col.field = fs.create(board, col.name, col.becomes, col.config, { emit: false });
  }
}

/** A formula as the values monday showed: a number column when they're all numbers, else text. */
function staticFormula(fs: FieldService, src: Src, col: Col): void {
  const value = (it: Item): string | undefined => src.formulas.get(String(it.id))?.[col.id];
  col.becomes = staticKind(src.items.map(value));
  col.config = {};
  col.read = col.becomes === "number" ? (it) => toNumber(value(it)) : (it) => value(it) || null;
  col.field = fs.create(src.board!, col.name, col.becomes, {}, { emit: false });
}

/** The connection, two-way when monday had a column on each side; its inverse takes the other column's name. */
function connection(ctx: Ctx, fs: FieldService, src: Src, col: Col, target: Src): void {
  const twoWay = col.partner !== null;
  col.field = fs.create(src.board!, col.name, "connection", {
    target_board_id: target.board!.id, two_way: twoWay, multiple: col.multiple || (twoWay && col.partner!.multiple),
  }, { emit: false });
  const inverseId = (col.field.config ?? {}).inverse_field_id;
  if (col.partner && inverseId) {
    const inverse = ctx.db.get<Field>("field", String(inverseId));
    if (inverse) col.partner.field = inverse.name !== col.partner.name ? fs.update(inverse, { name: col.partner.name }) : inverse;
  }
}

/** Formulas and references on every board, each once the columns it reads exist (they may be formulas or references
 *  themselves, on this board or another). One Plugboard refuses stops the write (`Refused`): it comes in as values in
 *  the next attempt. */
function computedColumns(fs: FieldService, all: Src[]): void {
  const owner = new Map<Col, Src>();
  const byId = new Map<string, Col>();
  for (const src of all) {
    for (const c of src.cols) {
      owner.set(c, src);
      byId.set(linkKey(src.id, c.id), c);
    }
  }
  const pending = [...owner.keys()].filter((c) => (c.becomes === FORMULA && c.expression !== null) || c.becomes === MIRROR);
  const ready = (col: Col): boolean => {
    const deps = col.becomes === FORMULA
      ? [...formulaRefs(String(col.settings.formula || ""))].map((r) => byId.get(linkKey(owner.get(col)!.id, r)) ?? null)
      : [col.link, col.looks];
    return deps.every((d) => d !== null && (d.field !== null || !pending.includes(d)));
  };
  while (pending.length) {
    const ok = pending.filter(ready);
    // None ready: what's left reads a cycle; try them, falling back.
    for (const col of ok.length ? ok : [...pending]) {
      pending.splice(pending.indexOf(col), 1);
      const src = owner.get(col)!;
      let kind: string, config: Dict;
      if (col.becomes === FORMULA) [kind, config] = ["formula", { expression: col.expression }];
      else if (col.link?.field && col.looks?.field) {
        [kind, config] = ["reference", { connection_field_id: col.link.field.id, target_field_id: col.looks.field.id, aggregate: "list" }];
      } else {
        asText(src, col, "what it looks up couldn't be brought over");
        col.field = fs.create(src.board!, col.name, "text", {}, { emit: false });
        continue;
      }
      try {
        col.field = fs.create(src.board!, col.name, kind, config, { emit: false });
      } catch (e) {
        if (e instanceof Invalid) throw new Refused(src, col);
        throw e;
      }
    }
  }
}

/** A column Plugboard refused comes in as values: a formula's, read from monday now; a mirror's, what monday showed. */
async function fallback(mc: MondayClient, src: Src, col: Col): Promise<void> {
  if (col.becomes === FORMULA) {
    for (const [item, values] of await mc.formulaValues(src.id, [col.id], { limit: MAX_BOARD_ROWS })) {
      src.formulas.set(item, { ...(src.formulas.get(item) ?? {}), ...values });
    }
    src.notes.push(`'${col.title}' (formula) came in as its values: Plugboard couldn't use its formula`);
    col.expression = null;
  } else asText(src, col, "its reference couldn't be made");
}

/** Every file the items' File columns hold, copied into storage (a few at once) before the database is touched.
 *  Returns their records for the write to add; `stored` lists the objects, which the import deletes if it fails. */
async function download(ctx: Ctx, mc: MondayClient, actor: Actor, workspaceId: string, all: Src[], stored: string[],
  progress: Progress): Promise<StoredFile[]> {
  // board, item name, column, asset id, file name, link
  const jobs: [Src, string, string, string, string, string][] = [];
  for (const src of all) {
    const cols = src.cols.filter((c) => c.source === "file");
    for (const it of src.items) {
      const assets = new Map(((it.assets as Dict[]) || []).map((a) => [String(a.id), a]));
      for (const col of cols) {
        for (const [assetId, name] of fileAssets(cv(it, col.id)) ?? []) {
          const asset = assets.get(assetId) ?? {};
          if (src.files.has(assetId)) continue;
          if (asset.public_url) {
            src.files.set(assetId, "");
            jobs.push([src, it.name || "", col.title, assetId, String(asset.name || name), String(asset.public_url)]);
          } else src.problem(it.name || "", col.title, `'${name}' couldn't be found on monday.com`);
        }
      }
    }
  }
  const records: StoredFile[] = [];
  let done = 0;
  if (jobs.length) progress("Copying files", 0, jobs.length);
  const one = async ([src, item, column, assetId, name, url]: (typeof jobs)[number]): Promise<void> => {
    try {
      const data = await mc.download(url);
      const f = await putFile(ctx, actor, workspaceId, { name, type: null, size: data.length, body: data });
      stored.push(f.storage_key);
      records.push(f);
      src.files.set(assetId, f.id);
    } catch (e) {
      if (!(e instanceof MondayError)) throw e;
      src.problem(item, column, `'${name}' wasn't copied: ${e.message}`);
    }
    done++;
    progress("Copying files", done, jobs.length);
  };
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(DOWNLOADS, jobs.length) }, async () => {
    while (next < jobs.length) await one(jobs[next++]);
  }));
  for (const src of all) for (const [k, v] of [...src.files]) if (!v) src.files.delete(k);
  return records;
}

/** The items, in monday's order and groups (subitems under their parents); values a column refuses are listed. */
function rows(rs: RowService, src: Src, progress: Progress): void {
  const written = src.cols.filter((c) => c.read && c.field);
  const items: [Record<string, unknown>, string | null][] = [];
  const parents: string[] = [];
  const kept: Item[] = [];
  for (const it of src.items) {
    if (src.parent) {
      const parent = src.parent.rows.get(String(it.parent_item?.id));
      if (!parent) continue;
      parents.push(parent.id);
    }
    const values: Record<string, unknown> = {};
    for (const c of written) {
      const v = c.read!(it);
      if (v !== null && v !== undefined && v !== "" && !(Array.isArray(v) && !v.length)) values[c.field!.id] = v;
    }
    items.push([values, src.parent ? null : src.groupIds.get(String(it.group?.id)) ?? null]);
    kept.push(it);
  }
  if (!items.length) return;
  const what = `Adding ${src.parent ? "subitems" : "items"} to “${(src.parent ?? src).name}”`;
  for (let start = 0; start < items.length; start += CHUNK) {
    progress(what, start, items.length);
    const end = start + CHUNK;
    const [made, problems] = rs.createMany(src.board!, items.slice(start, end), src.parent ? parents.slice(start, end) : null);
    made.forEach((row, i) => src.rows.set(String(kept[start + i].id), row));
    for (const [i, column, message] of problems) src.problem(kept[start + i].name || "", column, message);
  }
  progress(what, items.length, items.length);
}

/** Connections, once every board's rows exist; a two-way connection's inverse fills itself in. */
function links(ctx: Ctx, rs: RowService, src: Src, top: Map<string, Src>, progress: Progress): void {
  const cols = src.cols.filter((c) => c.becomes === LINK && c.field);
  if (!cols.length || !src.rows.size) return;
  const graph = new DataGraph(ctx);
  graph.load([...src.rows.values()]);
  const what = `Connecting ${label(src)} to the other boards`;
  src.items.forEach((it, n) => {
    if (n % CHUNK === 0) progress(what, n, src.items.length);
    const row = src.rows.get(String(it.id));
    const values: Record<string, unknown> = {};
    for (const c of cols) {
      const targets = top.get(c.target || "")!.rows;
      const ids = linkedIds(it, c.id).map((i) => targets.get(i)?.id).filter((x): x is string => Boolean(x));
      if (ids.length) values[c.field!.id] = (c.field!.config ?? {}).multiple ?? true ? ids : ids.slice(0, 1);
    }
    if (row && Object.keys(values).length) rs.update(row, values, { graph });
  });
}

/** Updates as comments, oldest first, with their replies (oldest first): only those on items that came in, with text. */
function threads(src: Src): [Row, string, string[]][] {
  const at = (u: Dict): string => String(u.created_at || "");
  const byTime = (a: Dict, b: Dict): number => (at(a) < at(b) ? -1 : at(a) > at(b) ? 1 : 0);
  const out: [Row, string, string[]][] = [];
  for (const u of [...src.updates].sort(byTime)) {
    const row = src.rows.get(String(u.item_id));
    const body = commentBody(u);
    if (!row || body === null) continue;
    out.push([row, body, [...((u.replies as Dict[]) || [])].sort(byTime).map(commentBody).filter((b): b is string => Boolean(b))]);
  }
  return out;
}

function commentBody(u: Dict): string | null {
  const text = String(u.text_body || "").trim();
  if (!text) return null;
  const who = String(u.creator?.name || "Someone").replaceAll("*", "");
  const when = String(u.created_at || "").slice(0, 10);
  return `**${who}**${when ? ` · ${when}` : ""} (from monday.com)\n\n${text}`;
}

function result(src: Src): Record<string, unknown> {
  const sub = src.sub;
  const notes = [...src.notes, ...(sub ? sub.notes.map((n) => `Subitems: ${n}`) : [])];
  if (src.truncated) notes.push(`A board holds up to ${num(MAX_BOARD_ROWS)} items, so only the first ones came in`);
  if (sub?.truncated) notes.push(`A board holds up to ${num(MAX_BOARD_ROWS)} subitems, so only the first ones came in`);
  const unmatched = [...new Set([...src.unmatched, ...(sub ? sub.unmatched : [])])].sort();
  if (unmatched.length) {
    notes.push("Not members of this workspace, so left out of People columns: " + unmatched.slice(0, 20).join(", ")
      + (unmatched.length > 20 ? ` and ${unmatched.length - 20} more` : ""));
  }
  return {
    monday_id: src.id, name: src.board!.name, board_id: src.board!.id, items: src.rows.size,
    subitems: sub ? sub.rows.size : 0, comments: src.comments + (sub ? sub.comments : 0),
    files: src.files.size + (sub ? sub.files.size : 0), notes,
    problem_count: src.problemCount + (sub ? sub.problemCount : 0),
    problems: [...src.problems, ...(sub ? sub.problems : [])].slice(0, MAX_PROBLEMS),
  };
}
