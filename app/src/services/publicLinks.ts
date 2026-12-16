/** Public links (services/public_links.py): anyone with the link reads one board view, pane or notebook, live, without
 *  signing in, or fills in a board's form (`kind` "form", services/forms.ts: no scopes, nothing to read but the form
 *  itself), or subscribes to a view's dated items from a calendar app (`kind` "calendar": the view's scope, read only as an
 *  iCalendar feed, services/ical.ts).
 *
 *  A link reads as its creator (`linkActor`), so it never shows more than they could see and stops working when they lose
 *  access, and only what the page itself shows. A link's *scopes* say exactly that, per board: the rows (a filter list, the
 *  view's or a widget source's) and the columns (those the view or widget shows). The public routes
 *  (routes/publicLinks.ts) answer a row query only for the scope whose filters it sends, gate the rows by them on the
 *  server, trim values to that scope's columns, and refuse filters, sorts and search on any other column, so nothing a
 *  page leaves out ever reaches the browser. Links go when their page or view is deleted (trashing too) and with their
 *  creator. */
import { createHash, createHmac, scryptSync, timingSafeEqual } from "node:crypto";
import type { Ctx } from "../ctx";
import { type Db, ids } from "../db/sql";
import { registerKept } from "../kept";
import { fieldType, groupsRows, holdsDates, registeredTypes } from "../fields/base";
import { LISTING } from "../fields/computed";
import type { Board, Field, Notebook, Pane, PublicLink, Row, User, View } from "../models";
import { requireBoard, requireNotebook, requirePane } from "./access";
import { type Actor, actor as makeActor } from "./actor";
import { Forbidden, NotFound } from "./errors";
import { matchesTypes } from "./fileKinds";
import { boardFields } from "./fields";
import { GROUP_TOKEN, ROW_META, activeClauses } from "./filters";
import { readsClock } from "../formula/aggregate";
import { DataGraph } from "./graph";
import { type Stored, visibleWidgets } from "./layouts";
import { getMembership } from "./memberships";
import { trusted } from "./actor";
import { featureOn } from "./entitlements";
import { Visibility } from "./access";
import { takeOver } from "./handOver";

export const KINDS = ["view", "pane", "notebook", "form", "calendar"] as const;
export const VIEW_KINDS = ["view", "calendar"];
export const GRANT_DAYS = 7;

// ── passwords and unlock grants ──

const SCRYPT = { N: 2 ** 14, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
const unhex = (s: string) => {
  if (!/^([0-9a-f]{2})*$/i.test(s)) throw new Error("not hex");
  return new Uint8Array((s.match(/../g) ?? []).map((h) => parseInt(h, 16)));
};
const utf8 = new TextEncoder();

function sameText(a: string, b: string): boolean {
  const x = utf8.encode(a), y = utf8.encode(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** `scrypt$<salt hex>$<digest hex>`, the original's format (hashlib.scrypt, n=2**14, r=8, p=1, 64 bytes). */
export function hashPassword(password: string): string {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return `scrypt$${hex(salt)}$${hex(scryptSync(password, salt, 64, SCRYPT))}`;
}

export function checkPassword(password: string, stored: string): boolean {
  try {
    const parts = stored.split("$");
    if (parts.length !== 3) return false;
    return sameText(hex(scryptSync(password, unhex(parts[1]), 64, SCRYPT)), parts[2]);
  } catch {
    return false;
  }
}

function sign(link: PublicLink, expires: number): string {
  // Keyed by the (salted, server-only) password hash: a new password or a deleted link voids every grant.
  return createHmac("sha256", link.password_hash ?? "").update(`${link.id}:${expires}`).digest("hex");
}

/** What a browser that gave the password sends back (`X-Public-Access`), for GRANT_DAYS. */
export function grant(link: PublicLink): string {
  const expires = Math.floor(Date.now() / 1000) + GRANT_DAYS * 86400;
  return `${expires}.${sign(link, expires)}`;
}

export function granted(link: PublicLink, value: string | null | undefined): boolean {
  if (!link.password_hash) return true;
  const i = (value ?? "").indexOf(".");
  if (i < 0) return false;
  const expiresText = (value as string).slice(0, i).trim();
  if (!/^[+-]?\d+$/.test(expiresText)) return false;
  const expires = Number(expiresText);
  return expires > Date.now() / 1000 && sameText((value as string).slice(i + 1), sign(link, expires));
}

// ── links ──

export function feedPath(link: PublicLink): string {
  return `/api/v1/public/${link.token}/calendar.ics`;
}

export function linkDict(link: PublicLink): Record<string, unknown> {
  return {
    id: link.id, token: link.token, path: link.kind === "calendar" ? feedPath(link) : `/p/${link.token}`, kind: link.kind, label: link.label,
    board_id: link.board_id ?? null, view_id: link.view_id ?? null, pane_id: link.pane_id ?? null, notebook_id: link.notebook_id ?? null,
    form: link.form ?? null, has_password: link.password_hash !== null && link.password_hash !== undefined, created_by: link.created_by,
    created_at: link.created_at,
  };
}

/** Delete the links to these pages and views (called as they're trashed or deleted; purges cascade too). */
export function forget(ctx: Ctx, opts: { boards?: Iterable<string | null>; views?: Iterable<string | null>; panes?: Iterable<string | null>;
  notebooks?: Iterable<string | null> }): void {
  for (const [col, list] of [["board_id", opts.boards], ["view_id", opts.views], ["pane_id", opts.panes], ["notebook_id", opts.notebooks]] as const) {
    const keep = [...(list ?? [])].filter((i): i is string => !!i);
    if (keep.length) ctx.db.run(`DELETE FROM public_link WHERE ${col} IN (SELECT value FROM json_each(?))`, ids(keep));
  }
}

export function byToken(ctx: Ctx, token: string): PublicLink {
  const link = token ? ctx.db.one<PublicLink>("public_link", "SELECT * FROM public_link WHERE token = ?", token.slice(0, 64)) : undefined;
  // Public links are a plan feature (entitlements `public_links`); form links are not part of it. A link the plan no
  // longer includes answers as an unknown one, and works again after an upgrade.
  if (!link || (link.kind !== "form" && !featureOn(ctx, "public_links"))) throw new NotFound("Link not found");
  return link;
}

export function linkActor(ctx: Ctx, link: PublicLink): Actor {
  // A link never reads as a deactivated person: it passes to an owner at its first use (services/handOver.ts).
  const holder = takeOver(ctx, link.created_by);
  if (!holder) throw new NotFound("Link not found");
  link.created_by = holder;
  const user = ctx.db.get<User>("user", link.created_by);
  if (!user) throw new NotFound("Link not found");
  return makeActor({ type: "user", user_id: user.id, label: user.name || "" });
}

// ── scopes ──

/** A files view: only files of these `types` (services/fileKinds.ts; none = every file), and only the rows holding one
 *  unless `empty` ones show too. */
export interface FilesShown {
  types: unknown[];
  empty: boolean;
}

/** Rows of one board matching `filters`, with only `fields` (ids) in them. `arrows`: connection columns a Gantt reads to
 *  draw arrows between the rows it shows, not showing the column: they come as row ids alone, since their titles can name
 *  rows the page leaves out, and can't be searched or sorted by. */
export interface Scope {
  filters: Record<string, any>[];
  fields: Set<string>;
  arrows: Set<string>;
  files: FilesShown | null;
}

export class LinkScope {
  readonly boards = new Map<string, Board>();
  readonly scopes = new Map<string, Scope[]>();
  /** board → ids of the views the page shows */
  readonly views = new Map<string, Set<string>>();
  readonly notebooks = new Map<string, Notebook>();
  pane: Pane | null = null;
  /** A form's board (which it adds items to, never shows). */
  formBoard: Board | null = null;
  widgets: Stored[] = [];
  /** board → its columns in order (`loadColumns`) */
  readonly columns = new Map<string, Field[]>();

  constructor(readonly link: PublicLink, readonly actor: Actor, readonly name: string) {}

  /** Every board's columns in one query, for the scopes and the routes reading through the link. */
  loadColumns(ctx: Ctx, boardIds: Iterable<string>): void {
    const missing = [...new Set(boardIds)].filter((b) => !this.columns.has(b));
    if (!missing.length) return;
    for (const b of missing) this.columns.set(b, []);
    for (const f of boardFields(ctx, ...missing)) this.columns.get(f.board_id)!.push(f);
  }

  add(board: Board, filters: Record<string, any>[] | null | undefined, fields: Set<string>, arrows: Set<string> = new Set(), files: FilesShown | null = null): void {
    this.boards.set(board.id, board);
    const list = this.scopes.get(board.id) ?? [];
    list.push({ filters: [...(filters ?? [])], fields, arrows, files });
    this.scopes.set(board.id, list);
  }

  boardFields(boardId: string): Set<string> {
    const out = new Set<string>();
    for (const s of this.scopes.get(boardId) ?? []) {
      for (const f of s.fields) out.add(f);
      for (const f of s.arrows) out.add(f);
    }
    return out;
  }
}

/** JSON with sorted keys (Python's `json.dumps(sort_keys=True)`), for comparing. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  return JSON.stringify(v ?? null);
}

/** A filter list as the web client sends it (half-built filters and deleted columns left out), for comparing. */
export function normalized(filters: Record<string, any>[] | null | undefined, known: Set<string>): string {
  const kept = (filters ?? []).filter((f) => known.has(String(f?.field_id ?? "")));
  return canonical(activeClauses(kept).map((c) => c.map((f) => ({ field_id: String(f.field_id), op: f.op ?? "eq", value: f.value ?? null }))));
}

const idsOf = (fields: Field[]) => new Set(fields.map((f) => f.id));

/** The columns (of `fields`, its board's) a view shows: a table's and a files view's not hidden, a Kanban's grouping
 *  column and card columns, a calendar's date columns and those shown with its items, a Gantt's date columns and those it
 *  reads besides (as the web client reads them, defaults included); always the name. */
function viewFields(fields: Field[], view: View): Set<string> {
  const cfg = view.config ?? {};
  const types = registeredTypes();
  const primary = fields.find((f) => f.is_primary) ?? fields[0];
  const out = new Set<string>(primary ? [primary.id] : []);
  if (view.type === "kanban") {
    const k = cfg.kanban ?? {};
    const groupable = fields.filter((f) => (types.get(f.type)?.groupable ?? []).includes("kanban"));
    // "$groups": the columns are the board's groups, so no column is the grouping column (the web client's kanbanSettings).
    // An integration status field is the grouping column only when the view names it.
    const named = [...groupable, ...fields.filter((f) => f.type === "record_field" && (f.config ?? {}).value_type === "status")];
    const group = k.field_id === "$groups" ? undefined : named.find((f) => f.id === k.field_id) ?? groupable[0];
    const cardable = fields.filter((f) => f !== primary && f !== group);
    const cards = k.card_fields as string[] | null | undefined;
    if (group) out.add(group.id);
    for (const f of cards !== null && cards !== undefined ? cardable.filter((f) => cards.includes(f.id)) : cardable.slice(0, 2)) out.add(f.id);
    return out;
  }
  if (view.type === "calendar") {
    const dated = fields.filter(holdsDates);
    const cal = cfg.calendar ?? {};
    const chosen = cal.fields as string[] | null | undefined;
    const details = (cal.details ?? []) as string[];
    for (const f of fields) if (details.includes(f.id)) out.add(f.id); // shown with items (subitems are never public)
    for (const f of chosen !== null && chosen !== undefined ? dated.filter((f) => chosen.includes(f.id)) : dated.slice(0, 1)) out.add(f.id);
    return out;
  }
  if (view.type === "gantt") {
    const g = cfg.gantt ?? {};
    const dated = fields.filter(holdsDates);
    const chosen = g.fields as string[] | null | undefined;
    for (const f of chosen !== null && chosen !== undefined ? dated.filter((f) => chosen.includes(f.id)) : dated.slice(0, 1)) out.add(f.id);
    const have = idsOf(fields);
    for (const k of ["milestone", "color_by", "group_by"]) if (g[k] && have.has(String(g[k]))) out.add(String(g[k]));
    return out;
  }
  const hidden = new Set<string>(cfg.hidden ?? []);
  for (const f of fields) if (!hidden.has(f.id)) out.add(f.id);
  return out;
}

/** The column a table or files view groups rows by, which its headings show even when the view hides the column. */
function groupField(fields: Field[], view: View): Set<string> {
  if (view.type !== "table" && view.type !== "files") return new Set();
  const cfg = (view.config ?? {})[view.type] ?? {};
  const f = fields.find((x) => x.id === cfg.group_by);
  const flat = view.type === "table" && cfg.flat; // one list, which wins over grouping
  return f && !flat && groupsRows(f) ? new Set([f.id]) : new Set();
}

/** Whether a record column's records are files a service keeps (fields/integration.py `holds_remote_files`: Dropbox,
 *  Google Drive). fields/integration.ts sets `remoteFiles.holds`; until it does, every record column counts, so a public
 *  files view never names a service's files. NEEDS(integrations): `remoteFiles.holds = (f) => holdsRemoteFiles(...)`. */
export const remoteFiles: { holds?: (f: Field) => boolean } = {};

function holdsRemoteFiles(f: Field): boolean {
  if (remoteFiles.holds) return remoteFiles.holds(f);
  return Boolean(registeredTypes().get(f.type)?.linksRecords);
}

function addView(ls: LinkScope, board: Board, view: View): void {
  const fields = ls.columns.get(board.id) ?? [];
  const columns = viewFields(fields, view);
  const cfg = view.config ?? {};
  // A service's files show there as files, which public pages never show: their names don't go either.
  if (view.type === "files") for (const f of fields) if (holdsRemoteFiles(f)) columns.delete(f.id);
  // A feed has no headings, and describes events with every column in its scope.
  if (ls.link.kind !== "calendar") for (const f of groupField(fields, view)) columns.add(f);
  const depends = view.type === "gantt" ? (cfg.gantt ?? {}).depends : null;
  let shown: FilesShown | null = null;
  if (view.type === "files") {
    const files = cfg.files ?? {};
    shown = { types: [...(files.types ?? [])], empty: Boolean(files.empty_items) };
  }
  const have = idsOf(fields);
  ls.add(board, cfg.filters ?? [], columns, new Set(depends && have.has(String(depends)) ? [String(depends)] : []), shown);
  const views = ls.views.get(board.id) ?? new Set<string>();
  views.add(view.id);
  ls.views.set(board.id, views);
}

// Columns each source attribute names, per widget type (services/layouts.ts stores them).
const SOURCE_COLUMNS = ["fields", "x", "y", "by", "key", "milestone", "color_by", "details"]; // calendar `details`: shown with items

function readerVisibility(ctx: Ctx, workspaceId: string, actor: Actor): Visibility {
  const m = trusted(actor) ? null : getMembership(ctx, workspaceId, actor.user_id) ?? null;
  return Visibility.load(ctx, workspaceId, m);
}

/** What the link shows, read as its creator; NotFound when the page is gone or they can no longer see it. */
export function load(ctx: Ctx, link: PublicLink): LinkScope {
  const actor = linkActor(ctx, link);
  if (VIEW_KINDS.includes(link.kind)) {
    const board = requireBoard(ctx, link.board_id!, actor);
    const view = ctx.db.get<View>("board_view", link.view_id);
    if (!view || view.board_id !== board.id || board.kind !== "board") throw new NotFound("Link not found");
    const ls = new LinkScope(link, actor, `${board.name} · ${view.name}`);
    ls.loadColumns(ctx, [board.id]);
    addView(ls, board, view);
    return ls;
  }
  if (link.kind === "form") {
    // A form adds items as its creator: it works while they can.
    let board: Board;
    try {
      board = requireBoard(ctx, link.board_id!, actor, { write: true });
    } catch (e) {
      if (e instanceof Forbidden) throw new NotFound("Link not found");
      throw e;
    }
    if (board.kind !== "board") throw new NotFound("Link not found");
    const ls = new LinkScope(link, actor, formTitle(link, board));
    ls.formBoard = board;
    return ls;
  }
  if (link.kind === "notebook") {
    const nb = requireNotebook(ctx, link.notebook_id!, actor);
    const ls = new LinkScope(link, actor, nb.name);
    ls.notebooks.set(nb.id, nb);
    return ls;
  }
  const pane = requirePane(ctx, link.pane_id!, actor);
  const ls = new LinkScope(link, actor, pane.name);
  ls.pane = pane;
  const vis = readerVisibility(ctx, pane.workspace_id, actor);
  // The Pages widget lists the workspace's pages: never public.
  ls.widgets = visibleWidgets(vis, pane.widgets ?? []).filter((w) => w.type !== "pages");
  // Every board the widgets read, their columns and the board views' views, in a query each.
  const shown = new Set(ls.widgets.filter((w) => w.type === "board_view").map((w) => String(w.board_id)));
  const read = new Set([...shown, ...ls.widgets.flatMap((w) => ((w.sources ?? []) as Stored[]).map((s) => String(s.board_id)))]);
  ls.loadColumns(ctx, [...read].filter((b) => vis.boards.has(b)));
  const viewsOf = new Map<string, View[]>();
  if (shown.size) {
    for (const v of ctx.db.all<View>("board_view", "SELECT * FROM board_view WHERE board_id IN (SELECT value FROM json_each(?)) ORDER BY position", ids(shown))) {
      const list = viewsOf.get(v.board_id) ?? [];
      list.push(v);
      viewsOf.set(v.board_id, list);
    }
  }
  for (const w of ls.widgets) {
    if (w.type === "notebook") {
      const nb = ctx.db.get<Notebook>("notebook", String(w.notebook_id));
      if (nb && nb.deleted_at === null) ls.notebooks.set(nb.id, nb);
    } else if (w.type === "board_view") {
      const board = vis.boards.get(String(w.board_id));
      if (!board) continue;
      const views = viewsOf.get(board.id) ?? [];
      const view = views.find((v) => v.id === String(w.view_id)) ?? views.find((v) => v.id === board.default_view_id) ?? views[0];
      if (view) addView(ls, board, view);
    }
    const sources = (w.sources ?? []) as Stored[];
    for (const src of sources) {
      const board = vis.boards.get(String(src.board_id));
      if (!board) continue;
      const fields = ls.columns.get(board.id) ?? [];
      const named = new Set<string>();
      for (const attr of SOURCE_COLUMNS) for (const k of Array.isArray(src[attr]) ? src[attr] : [src[attr]]) if (k) named.add(String(k));
      for (const k of Object.keys(src.ops ?? {})) named.add(k);
      for (const s of src.sort ?? []) named.add(String(s.field_id));
      // The columns the other boards link through.
      if (w.type === "correlate" && src === sources[0]) for (const s of sources.slice(1)) if (s.link) named.add(String(s.link));
      const have = idsOf(fields);
      const cols = new Set([...named].filter((k) => have.has(k)));
      for (const f of fields) if (f.is_primary) cols.add(f.id);
      ls.add(board, src.filters ?? [], cols, new Set(src.depends && have.has(String(src.depends)) ? [String(src.depends)] : []));
    }
  }
  return ls;
}

/** The widgets as a public page gets them. A formula tile goes without its formula: the page gets only the tile's
 *  label and number format, and asks for the answer (routes/publicLinks.ts `/formulas`). */
export function publicWidgets(widgets: Stored[]): Stored[] {
  return widgets.map((w) => (Array.isArray(w.formulas)
    ? { ...w, formulas: (w.formulas as Stored[]).map((t) => ({ id: t.id, label: t.label, decimals: t.decimals, prefix: t.prefix, suffix: t.suffix })) }
    : w));
}

/** A form's title: its own, or the board's name (services/forms.ts `title`; here so `load` needs no import cycle). */
export function formTitle(link: PublicLink, board: Board): string {
  return (link.form ?? {}).title || board.name;
}

/** The files a column's value lists (a Files column's, or a Reference's to one), or null for a column that shows no files. */
export function filesOf(f: Field, value: unknown, graph: DataGraph): Record<string, any>[] | null {
  const t = graph.ftype(f);
  const uploads = (x: { field: Field }) => Boolean(registeredTypes().get(x.field.type)?.acceptsUploads);
  let source = uploads(t) ? t : null;
  const element = (t as unknown as { element?: (lookup: (id: unknown) => Field | null) => Field | null }).element;
  if (source === null && typeof element === "function") {
    const target = element.call(t, (id) => graph.field(id));
    source = target && LISTING.includes((t.config ?? {}).aggregate ?? "list") ? graph.ftype(target) : null;
  }
  if (source === null || !uploads(source)) return null;
  const items = Array.isArray(value) ? value : value && typeof value === "object" ? [value] : [];
  return items.filter((x) => x && typeof x === "object" && "id" in x && !keptElsewhere(x));
}

/** A file a Files column keeps in a connected service (`stored_in`: services/fileStorage.ts), which public pages never
 *  name, show or serve: it's private to the service's account, whatever the page shows of the item. */
export function keptElsewhere(x: unknown): boolean {
  return !!x && typeof x === "object" && !Array.isArray(x) && "id" in x && Boolean((x as Record<string, unknown>).stored_in);
}

/** A value as public pages get it. An integration record that is a file (Dropbox, Google Drive: its value has a `file`)
 *  loses that part and its link into the service (whose path names folders), and a file a Files column keeps in such a
 *  service goes altogether (`keptElsewhere`): public pages never show or serve a service's files, only stored ones
 *  (`filesOf`). A Reference listing either lists them the same way. */
export function publicValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    const kept = value.filter((x) => !keptElsewhere(x)).map(publicValue);
    return kept.length || kept.length === value.length ? kept : null;
  }
  if (keptElsewhere(value)) return null;
  if (value && typeof value === "object" && "file" in value && "missing" in value) {
    const { file: _file, ...rest } = value as Record<string, unknown>;
    return { ...rest, url: null };
  }
  return value;
}

/** A value's text as public pages may show it (search, calendar feeds): a Files column's without the files kept in a
 *  service. */
export function publicText(g: DataGraph, row: Row, f: Field): string {
  const value = g.value(row, f);
  const files = filesOf(f, value, g);
  if (files !== null && (Array.isArray(value) ? value : [value]).some(keptElsewhere)) return files.map((x) => String(x.name ?? "")).join(", ");
  return g.text(row, f);
}

/** A column's config as public pages get it: without where a Files column keeps its files (a service's account, a folder). */
export function publicConfig(config: Record<string, any> | null | undefined): Record<string, any> {
  return Object.fromEntries(Object.entries(config ?? {}).filter(([k]) => k !== "storage"));
}

export function showsFile(scope: Scope, x: Record<string, any>): boolean {
  return scope.files === null || matchesTypes(scope.files.types, x.name ?? "", x.content_type);
}

/** Every file a row shows in the scope. */
export function scopeFiles(scope: Scope, fields: Field[], row: Row, graph: DataGraph): Record<string, any>[] {
  return fields.filter((f) => scope.fields.has(f.id)).flatMap((f) => (filesOf(f, graph.value(row, f), graph) ?? []).filter((x) => showsFile(scope, x)));
}

/** The shown columns holding dates (a calendar feed's events), in board order. */
export function dateFields(fields: Field[], shown: Set<string>): Field[] {
  return fields.filter((f) => shown.has(f.id) && holdsDates(f));
}

export function viewDateFields(fields: Field[], view: View): Field[] {
  return dateFields(fields, viewFields(fields, view));
}

/** The board's scopes whose filters are exactly these (one page may show the same rows twice). */
export function matchingScopes(ls: LinkScope, boardId: string, filters: Record<string, any>[], known: Set<string>): Scope[] {
  const want = normalized(filters, known);
  return (ls.scopes.get(boardId) ?? []).filter((s) => normalized(s.filters, known) === want);
}

export function knownColumns(fields: { id: string }[]): Set<string> {
  return new Set([...fields.map((f) => f.id), GROUP_TOKEN, ...Object.keys(ROW_META)]);
}

// ── change detection ──

/** The longest time (ms) a page keeps a version when its boards have a volatile column (the clock, a board's name):
 *  such values change with no write, so the version changes at least this often. */
export const VOLATILE_MS = 5 * 60_000;
/** The longest time (ms) any page keeps a version. This is a safety net for a change that no marker below records (a
 *  grant of the link's creator, a restore, a linked page). */
export const SAFETY_MS = 30 * 60_000;

/** One text per board set: what can change in the rows a page shows. Kept values (`row.computed`, services/computed.ts)
 *  change when a linked row, a reference or subitem math changes, so the rows of other boards need no read here. It reads
 *  every live row of the boards: `contentVersion` uses it only for boards without a board cache row. */
const ROWS_MARK = `SELECT count(*) AS n, group_concat(id || ':' || updated_at || ':' || position || ':' || ifnull(group_id, '') || ':'
  || ifnull(computed_cv, '') || ':' || length(data) || ':' || ifnull(length(computed), '') || ':' || ifnull(length(title), ''), ';') AS t
  FROM "row" WHERE board_id IN (SELECT value FROM json_each(?)) AND deleted_at IS NULL`;

/** The change mark of each board that has a stored copy (src/boardCache/): the copy's key and `seq`, and the board's
 *  highest change number in `board_change`. The triggers of migration 9 log there every change that a row's answer
 *  shows. While a copy is the board's, its change numbers only grow: `finishBuild` deletes entries only up to the new
 *  copy's `seq` and names a new key in the same step, and every other delete removes the cache row too. A key is a new
 *  uuid for each build, so a mark never comes back after a row was deleted and made again. A cache row without a copy
 *  (queued, failed, or started again after a delete) counts as no row: its board is read with ROWS_MARK, because such a
 *  row can come back with the same values. It reads two rows per board. */
const CACHE_MARK = `SELECT c.board_id, c.object_key, c.seq,
  (SELECT max(x.seq) FROM board_change x WHERE x.board_id = c.board_id) AS top
  FROM board_cache c WHERE c.board_id IN (SELECT value FROM json_each(?)) AND c.object_key IS NOT NULL ORDER BY c.board_id`;

/** A text that changes when anything the link's page shows changes: its boards (name, kept-values version), their
 *  columns, views and groups, their live rows, the pane's layout, the notebooks, and the link itself. It reads no row
 *  values and computes none, so a page can ask for it often (routes/publicLinks.ts `/version`, through `keptVersion`).
 *  A board with a stored copy costs two small reads (CACHE_MARK); any other board costs a read of its live rows
 *  (ROWS_MARK). It can change when the page does not (it covers every row of a board, not only the rows of the page's
 *  scopes); it does not stay the same longer than VOLATILE_MS or SAFETY_MS after a change it cannot see. `now`: for
 *  tests. */
export function contentVersion(ctx: Ctx, ls: LinkScope, now = Date.now()): string {
  return versionAndBucket(ctx, ls, now).version;
}

function versionAndBucket(ctx: Ctx, ls: LinkScope, now: number): { version: string; bucket: number } {
  const link = ls.link;
  const boardIds = ids([...ls.boards.keys()]);
  const parts: unknown[] = [link.id, link.kind, link.updated_at];
  let bucket = SAFETY_MS;
  if (ls.boards.size) {
    parts.push(ctx.db.raw("SELECT id, name, color, icon, default_view_id, computed_version, updated_at FROM board WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id", boardIds));
    for (const table of ["field", "board_view", "board_group"]) {
      parts.push(ctx.db.raw(`SELECT count(*) AS n, group_concat(id || ':' || updated_at || ':' || position || ':' || name || ':' || ${table === "board_group" ? "ifnull(color, '')" : "config"}, ';') AS t
        FROM ${table} WHERE board_id IN (SELECT value FROM json_each(?))`, boardIds));
    }
    const marks = ctx.db.raw<{ board_id: string }>(CACHE_MARK, boardIds);
    const marked = new Set(marks.map((m) => m.board_id));
    const scanned = [...ls.boards.keys()].filter((b) => !marked.has(b));
    parts.push(marks);
    if (scanned.length) parts.push(ctx.db.raw(ROWS_MARK, ids(scanned)));
    const g = new DataGraph(ctx);
    g.loadSchema(ls.boards.keys());
    const volatile = [...ls.boards.keys()].some((b) => g.boardFields(b).some((f) => g.ftype(f).hasValue && g.ftype(f).volatile(g)));
    if (volatile) bucket = VOLATILE_MS;
  }
  // A formula tile that reads the clock: its answer changes with time alone.
  if (ls.widgets.some((w) => ((w.formulas ?? []) as Stored[]).some((t) => readsClock(String(t.expression ?? ""))))) bucket = VOLATILE_MS;
  if (ls.pane) parts.push([ls.pane.id, ls.pane.name, ls.pane.color, ls.pane.updated_at, ls.pane.fill_height, ls.pane.tabs, ls.widgets]);
  for (const nb of ls.notebooks.values()) parts.push([nb.id, nb.updated_at, nb.version]);
  parts.push(Math.floor(now / bucket));
  return { version: createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32), bucket };
}

// ── kept versions and answers ──

/** A version is kept while the database has no new write, in the same time bucket, for at most KEEP_MS. */
export const VERSION_KEEP_MS = 5 * 60_000;
/** A kept version is also given for this long after a write: a page polls every 30 seconds, so the delay does not show,
 *  and a busy database computes a link's version at most once in this time. */
export const VERSION_REUSE_MS = 5_000;
/** The most links whose version one database keeps. */
const MAX_KEPT_VERSIONS = 200;

interface KeptVersion {
  writes: number;
  at: number;
  bucket: number;
  version: string;
}
/** Per database, so per Durable Object: an isolate can hold several. */
const VERSIONS = new WeakMap<Db, Map<string, KeptVersion>>();
registerKept((db) => VERSIONS.delete(db));

/** `contentVersion` of the link, kept in memory: an unchanged database answers a poll with no read. `scope` gives the
 *  link's scope; it is called only when the version is not kept. */
export function keptVersion(ctx: Ctx, link: PublicLink, scope: LinkScope | (() => LinkScope), now = Date.now()): string {
  let kept = VERSIONS.get(ctx.db);
  const hit = kept?.get(link.id);
  if (hit && now >= hit.at && now - hit.at < VERSION_KEEP_MS && Math.floor(now / hit.bucket) === Math.floor(hit.at / hit.bucket)
    && (hit.writes === ctx.db.writes || now - hit.at < VERSION_REUSE_MS)) return hit.version;
  const ls = typeof scope === "function" ? scope() : scope;
  const { version, bucket } = versionAndBucket(ctx, ls, now);
  if (!kept) VERSIONS.set(ctx.db, (kept = new Map()));
  kept.delete(link.id);
  if (kept.size >= MAX_KEPT_VERSIONS) kept.delete(kept.keys().next().value!);
  // A read can write (a hand-over at first use, kept values): the version is valid for the count after it.
  kept.set(link.id, { writes: ctx.db.writes, at: now, bucket, version });
  return version;
}

/** Answers kept per link and version (`/members`, the search text of a board): small in number, each can be large. An
 *  answer is kept at most VERSION_KEEP_MS: a few of its parts (the names of people) are not in the version. */
export class KeptAnswers<T> {
  private readonly kept = new WeakMap<Db, Map<string, { version: string; at: number; value: T }>>();

  constructor(private readonly max: number) {
    registerKept((db) => this.kept.delete(db));
  }

  /** The kept value of `key` at `version`, else `make()`, kept for it. `reuseMs`: a value of another version is also
   *  given while it is younger than this. */
  get(db: Db, key: string, version: string, reuseMs: number, make: () => T, now = Date.now()): T {
    let map = this.kept.get(db);
    const hit = map?.get(key);
    if (hit && now >= hit.at && now - hit.at < VERSION_KEEP_MS && (hit.version === version || now - hit.at < reuseMs)) {
      map!.delete(key);
      map!.set(key, hit);
      return hit.value;
    }
    const value = make();
    if (!map) this.kept.set(db, (map = new Map()));
    map.delete(key);
    while (map.size >= this.max) map.delete(map.keys().next().value!);
    map.set(key, { version, at: now, value });
    return value;
  }
}

export { fieldType };
