/** api/routes/public_links.py, mounted at /api/v1. Public links (services/publicLinks.ts): managing them (`router`, signed
 *  in) and reading through one (`publicRouter`, anyone with the link, under `/public/:token`). The public routes mirror the
 *  few signed-in reads a view, pane or notebook makes, so the web client renders those pages with its usual components;
 *  each answers only within the link's scopes. A form link (services/forms.ts) has no scopes: it serves its form and takes
 *  submissions (`/form`), nothing else; a calendar link has its view's scope but serves only the iCalendar feed
 *  (`/calendar.ics`, services/ical.ts). */
import { createHash } from "node:crypto";
import { Hono } from "hono";
import type { Context } from "hono";
import { z } from "zod";
import type { Ctx } from "../../ctx";
import { type Db, ids, nowIso, uuid } from "../../db/sql";
import { registerKept } from "../../kept";
import { registeredTypes } from "../../fields/base";
import { type Board, type Field, type Notebook, type PublicLink, ROW_COLUMNS, type Row, type StoredFile, type User, type View, type Workspace } from "../../models";
import * as audit from "../../services/audit";
import { RowGate, requireBoard, requireNotebook, requirePane, rowGate, visibleViews } from "../../services/access";
import type { Actor } from "../../services/actor";
import { Forbidden, Invalid, NotFound } from "../../services/errors";
import { boardFields } from "../../services/fields";
import { serveFile, servePreview } from "../../services/files";
import { checkFeature } from "../../services/entitlements";
import { ROW_META } from "../../services/filters";
import * as forms from "../../services/forms";
import { DataGraph, rowUrl } from "../../services/graph";
import * as ical from "../../services/ical";
import { Uuid } from "../../services/layouts";
import { notebookDetail, resolveRefs } from "../../services/notebooks";
import { paneSummary } from "../../services/panes";
import * as pl from "../../services/publicLinks";
import * as ratelimit from "../../services/ratelimit";
import { tokenUrlsafe } from "../../services/validation";
import type { HonoEnv } from "../app";
import { actorOf } from "../deps";
import { boardDetail } from "../serializers";
import { RequestInvalid, body, query, uuidParam } from "../validate";
import { Flag, PreviewQuery } from "./files";
import { evaluateTiles } from "../../services/tiles";
import { MAX_ROWS_PAGE, RowQuery, queryRowIds, queryRows, tzField } from "./rows";
import { WORKSPACE_ICON } from "./workspaces";

const PUBLIC_HIDDEN_META = ["$created_by", "$updated_by"]; // rows reach visitors without their authors

export const router = new Hono<HonoEnv>();

/** Routes without a signed-in user (mounted at /api/v1): everything under `/public/:token`. */
export const publicRouter = new Hono<HonoEnv>();

// ── managing links (signed in) ──

const FormQuestionIn = z.object({
  field_id: Uuid,
  required: z.boolean().default(false),
  label: z.string().max(200).nullable().default(null),
  help: z.string().max(1000).nullable().default(null),
});

const FormIn = z.object({
  title: z.string().max(200).nullable().default(null),
  description: z.string().max(5000).nullable().default(null),
  success: z.string().max(1000).nullable().default(null),
  fields: z.array(FormQuestionIn).max(forms.MAX_QUESTIONS).default([]),
  group_id: Uuid.nullable().default(null),
  closed: z.boolean().default(false),
});

const PublicLinkIn = z.object({
  kind: z.enum(["view", "pane", "notebook", "form", "calendar"]),
  view_id: Uuid.nullable().optional(),
  pane_id: Uuid.nullable().optional(),
  notebook_id: Uuid.nullable().optional(),
  board_id: Uuid.nullable().optional(),
  label: z.string().max(200).nullable().optional(),
  password: z.string().max(200).nullable().optional(),
  form: FormIn.nullable().optional(),
});

const PublicLinkPatch = z.object({
  label: z.string().max(200).nullable().optional(),
  password: z.string().max(200).nullable().optional(),
  form: FormIn.nullable().optional(),
});

type TargetIds = { view_id?: string | null; pane_id?: string | null; notebook_id?: string | null; board_id?: string | null };
type Target = { kind: string; workspace_id: string; board_id?: string; view_id?: string; pane_id?: string; notebook_id?: string };

/** The page a link points at, which the caller must be able to edit (viewers can't publish pages). A member who was
 *  granted only some views of a board reaches the links of those views only: another view answers as one that is not there.
 *  The same member does not list, make, change or delete the board's form links: a form asks about any column of the board
 *  and adds items as its creator, outside the granted views too (as `viewsEditable` in routes/boards.ts and `fullAccess`
 *  in routes/automations.ts refuse). */
export function target(ctx: Ctx, act: Actor, t: TargetIds): Target {
  if (t.board_id) {
    const board = requireBoard(ctx, t.board_id, act, { write: true });
    if (visibleViews(ctx, board, act) !== null) throw new Forbidden("You only have access to some views of this board, so you can't manage its forms");
    if (board.kind !== "board") throw new Invalid("Subitem boards can't have forms");
    return { kind: "form", workspace_id: board.workspace_id, board_id: board.id };
  }
  if (t.view_id) {
    const view = ctx.db.get<View>("board_view", t.view_id);
    if (!view) throw new NotFound("View not found");
    const board = requireBoard(ctx, view.board_id, act, { write: true });
    const granted = visibleViews(ctx, board, act);
    if (granted !== null && !granted.has(view.id)) throw new NotFound("View not found");
    if (board.kind !== "board") throw new Invalid("Subitem boards can't be shared");
    return { kind: "view", workspace_id: board.workspace_id, board_id: board.id, view_id: view.id };
  }
  if (t.pane_id) {
    const pane = requirePane(ctx, t.pane_id, act, { write: true });
    return { kind: "pane", workspace_id: pane.workspace_id, pane_id: pane.id };
  }
  if (t.notebook_id) {
    const nb = requireNotebook(ctx, t.notebook_id, act, { write: true });
    return { kind: "notebook", workspace_id: nb.workspace_id, notebook_id: nb.id };
  }
  throw new Invalid("Choose a view, pane, notebook or board");
}

function linkTarget(link: PublicLink): TargetIds {
  return link.kind === "form" ? { board_id: link.board_id } : { view_id: link.view_id, pane_id: link.pane_id, notebook_id: link.notebook_id };
}

const ListQuery = z.object({ view_id: Uuid.optional(), pane_id: Uuid.optional(), notebook_id: Uuid.optional(), board_id: Uuid.optional() });

/** The links to one view, pane or notebook, or a board's forms (`board_id`), newest first. */
router.get("/public-links", (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const q = query(c, ListQuery);
  const t = target(ctx, act, q);
  const col = { view: "view_id", pane: "pane_id", notebook: "notebook_id", form: "board_id" }[t.kind]!;
  const kinds = t.kind === "view" ? pl.VIEW_KINDS : [t.kind];
  const links = ctx.db.all<PublicLink>("public_link",
    `SELECT * FROM public_link WHERE ${col} = ? AND kind IN (SELECT value FROM json_each(?)) ORDER BY created_at DESC`,
    q.view_id ?? q.pane_id ?? q.notebook_id ?? q.board_id ?? null, ids(kinds));
  return c.json(links.map(pl.linkDict));
});

function cleanForm(ctx: Ctx, boardId: string, form: z.infer<typeof FormIn> | null | undefined): Record<string, any> {
  const board = ctx.db.get<Board>("board", boardId)!;
  return forms.cleanForm(ctx, board, form ?? {});
}

router.post("/public-links", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const b = await body(c, PublicLinkIn);
  if (!act.user_id) throw new Forbidden("Public links need a signed-in creator");
  const wanted: TargetIds = { view: { view_id: b.view_id }, calendar: { view_id: b.view_id }, pane: { pane_id: b.pane_id },
    notebook: { notebook_id: b.notebook_id }, form: { board_id: b.board_id } }[b.kind];
  // Checked before the password is hashed (scrypt), so a refused request costs nothing.
  const t = target(ctx, act, wanted);
  if (b.kind !== "form") checkFeature(ctx, "public_links", "Public links");
  if (b.kind === "calendar") {
    if (b.password) throw new Invalid("Calendar feeds can't have a password (calendar apps can't give one): the link is the secret");
    const view = ctx.db.get<View>("board_view", b.view_id!)!;
    if (!pl.viewDateFields(boardFields(ctx, view.board_id), view).length) throw new Invalid("This view shows no date column");
    t.kind = "calendar";
  }
  const now = nowIso();
  const link: PublicLink = {
    id: uuid(), workspace_id: t.workspace_id, token: tokenUrlsafe(24), kind: t.kind, board_id: t.board_id ?? null, view_id: t.view_id ?? null,
    pane_id: t.pane_id ?? null, notebook_id: t.notebook_id ?? null, label: (b.label ?? "").trim() || null,
    password_hash: b.password ? pl.hashPassword(b.password) : null, form: null, created_by: act.user_id, created_at: now, updated_at: now,
  };
  ctx.db.tx(() => {
    if (link.kind === "form") link.form = cleanForm(ctx, link.board_id!, b.form);
    ctx.db.insert("public_link", link);
    audit.record(ctx, act, "public_link.created", { kind: "public_link", id: link.id, label: link.label ?? link.kind, workspace_id: link.workspace_id },
      { kind: link.kind, password: !!link.password_hash });
  });
  return c.json(pl.linkDict(link), 201);
});

function managed(ctx: Ctx, linkId: string, act: Actor): PublicLink {
  const link = ctx.db.get<PublicLink>("public_link", linkId);
  if (!link) throw new NotFound("Link not found");
  target(ctx, act, linkTarget(link));
  return link;
}

/** Change a link's label or password (a new one voids every unlocked browser's access), or a form link's form. */
router.patch("/public-links/:link_id", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const id = uuidParam(c, "link_id");
  const b = await body(c, PublicLinkPatch);
  return c.json(ctx.db.tx(() => {
    const link = managed(ctx, id, act);
    const before = { label: link.label, password: link.password_hash };
    if ("label" in b) link.label = (b.label ?? "").trim() || null;
    if ("password" in b) {
      if (link.kind === "calendar" && b.password) throw new Invalid("Calendar feeds can't have a password");
      link.password_hash = b.password ? pl.hashPassword(b.password) : null;
    }
    if ("form" in b) {
      if (link.kind !== "form") throw new Invalid("Only form links have a form");
      link.form = cleanForm(ctx, link.board_id!, b.form);
    }
    link.updated_at = nowIso();
    ctx.db.update("public_link", { label: link.label, password_hash: link.password_hash, form: link.form, updated_at: link.updated_at }, "id = ?", link.id);
    // What changed, never the password itself: set, removed or replaced.
    const password = before.password === link.password_hash ? null : !link.password_hash ? "removed" : before.password ? "replaced" : "set";
    audit.record(ctx, act, "public_link.changed", { kind: "public_link", id: link.id, label: link.label ?? link.kind, workspace_id: link.workspace_id },
      { kind: link.kind, label_changed: before.label !== link.label, password, form_changed: "form" in b });
    return pl.linkDict(link);
  }));
});

router.delete("/public-links/:link_id", (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const id = uuidParam(c, "link_id");
  ctx.db.tx(() => {
    const link = managed(ctx, id, act);
    ctx.db.run("DELETE FROM public_link WHERE id = ?", link.id);
    audit.record(ctx, act, "public_link.revoked", { kind: "public_link", id: link.id, label: link.label ?? link.kind, workspace_id: link.workspace_id }, { kind: link.kind });
  });
  return c.json({ ok: true });
});

// ── reading through a link (anyone) ──

type C = Context<HonoEnv>;

/** The link, unlocked; a calendar link answers only its feed (`feed`), every other link everything but. `files`: a page
 *  may show hundreds of previews, so they're counted apart from its other calls, against more. */
function linkOf(c: C, opts: { feed?: boolean; files?: boolean } = {}): PublicLink {
  const ctx = c.get("ctx");
  ratelimit.check(ctx, `public${opts.files ? "-files" : ""}:${ratelimit.clientIp(c.req.raw)}`, ratelimit.LIMITS.public * (opts.files ? 5 : 1));
  const link = pl.byToken(ctx, c.req.param("token") ?? "");
  if ((link.kind === "calendar") !== Boolean(opts.feed)) throw new NotFound("Link not found");
  if (!pl.granted(link, c.req.header("x-public-access"))) throw new Forbidden("Password required");
  return link;
}

function scopeOf(c: C): pl.LinkScope {
  return pl.load(c.get("ctx"), linkOf(c));
}

/** What the link shows; just `locked` (nothing else, not even its name) until its password is given. `title` is the
 *  browser tab's (a view's is its board's name), `icon` the workspace's icon through the link (its address changes with
 *  it), if it has one. */
publicRouter.get("/public/:token", (c) => {
  const ctx = c.get("ctx");
  ratelimit.check(ctx, `public:${ratelimit.clientIp(c.req.raw)}`, ratelimit.LIMITS.public);
  const link = pl.byToken(ctx, c.req.param("token"));
  if (link.kind === "calendar") throw new NotFound("Link not found");
  if (!pl.granted(link, c.req.header("x-public-access"))) return c.json({ locked: true });
  const ls = pl.load(ctx, link);
  const ws = ctx.db.get<Workspace>("workspace", link.workspace_id);
  const title = link.kind === "view" && link.board_id ? ls.boards.get(link.board_id)!.name : ls.name;
  const icon = ws && ws.image ? `/icon?${ws.image.includes("?") ? ws.image.slice(ws.image.indexOf("?") + 1) : ""}` : null;
  return c.json({ locked: false, kind: link.kind, name: ls.name, title, icon, workspace_id: link.workspace_id, board_id: link.board_id ?? null,
    view_id: link.view_id ?? null, pane_id: link.pane_id ?? null, notebook_id: link.notebook_id ?? null });
});

const UnlockIn = z.object({ password: z.string().max(200) });
/** The largest body a visitor without a session sends: a password, or a form's answers. */
const PUBLIC_BODY_BYTES = 256 * 1024;

publicRouter.post("/public/:token/unlock", async (c) => {
  const ctx = c.get("ctx");
  const token = c.req.param("token");
  const ip = ratelimit.clientIp(c.req.raw);
  // Every call, in memory: an unknown token costs no write.
  ratelimit.check(ctx, `unlock:${ip}`, ratelimit.LIMITS.unlock);
  const link = pl.byToken(ctx, token);
  if (link.kind === "calendar") throw new NotFound("Link not found");
  // A link with a password: the tries are also kept (`_meta`), before the body is read. A guesser gets no new tries when
  // the TenantDO leaves memory.
  if (link.password_hash) {
    ratelimit.checkKept(ctx, `unlock:${ip}`, ratelimit.LIMITS.unlock);
    ratelimit.checkKept(ctx, `unlock-link:${link.token.slice(0, 64)}`, ratelimit.LIMITS.unlock * 3);
  }
  const b = await body(c, UnlockIn, { maxBytes: PUBLIC_BODY_BYTES });
  if (link.password_hash && !pl.checkPassword(b.password, link.password_hash)) throw new Forbidden("Wrong password");
  return c.json({ access: pl.grant(link) });
});

/** Whether `If-None-Match` names `etag` (a list, or a weak tag: a proxy that compresses the answer makes it weak). */
export function matchesTag(header: string | null | undefined, etag: string): boolean {
  return (header ?? "").split(",").some((t) => t.trim().replace(/^W\//, "") === etag);
}

/** What the page shows, as one version (services/publicLinks.ts `contentVersion`, kept in memory by `keptVersion`): the
 *  page asks for it on each poll and fetches its content again only when it changes. The browser keeps the answer
 *  (`private, no-cache`) and asks again with its ETag; a version that did not change answers 304 with no body. `Vary`: a
 *  locked link answers 403 without the grant. */
publicRouter.get("/public/:token/version", (c) => {
  const ctx = c.get("ctx");
  const link = linkOf(c);
  // A kept version costs no read (`keptVersion`): only the `public` bucket of `linkOf`. A version that must be computed
  // also takes from its own smaller bucket.
  const version = pl.keptVersion(ctx, link, () => {
    ratelimit.check(ctx, `public-version:${ratelimit.clientIp(c.req.raw)}:${link.token.slice(0, 64)}`, ratelimit.LIMITS.publicVersion);
    return pl.load(ctx, link);
  });
  const etag = `"${version}"`;
  const headers = { ETag: etag, "Cache-Control": "private, no-cache", Vary: "X-Public-Access" };
  if (matchesTag(c.req.header("if-none-match"), etag)) return new Response(null, { status: 304, headers });
  return c.json({ version }, 200, headers);
});

/** The catalog signed-in pages read at `/meta`, for a link's page. */
publicRouter.get("/public/:token/meta", async (c) => {
  linkOf(c);
  // NEEDS(core-pages): routes/boards.ts keeps the catalog's body and ETag to itself; until it exports them, this asks the
  // app for `/api/v1/meta` (which needs no session) with the caller's cache headers.
  const { handle } = await import("../app");
  const headers = new Headers();
  const tag = c.req.header("if-none-match");
  if (tag) headers.set("if-none-match", tag);
  return handle(new Request(new URL("/api/v1/meta", c.req.url), { headers }), c.env.tenant);
});

/** The workspace's icon, which forms show at the top and every link's page has as its favicon. */
publicRouter.get("/public/:token/icon", async (c) => {
  const ctx = c.get("ctx");
  const link = linkOf(c);
  return WORKSPACE_ICON.serve(ctx, ctx.db.get<Workspace>("workspace", link.workspace_id));
});

interface Gate {
  allows(ctx: Ctx, rows: Row[], opts?: { includeDeleted?: boolean }): Set<string>;
  filter<R extends Row>(ctx: Ctx, rows: R[]): R[];
}

/** Rows both gates allow: the link's scope and its creator's own (a view-restricted member). */
class BothGates implements Gate {
  private gates: Gate[];
  constructor(...gates: Gate[]) {
    this.gates = gates;
  }
  allows(ctx: Ctx, rows: Row[], opts: { includeDeleted?: boolean } = {}): Set<string> {
    let ok = new Set(rows.map((r) => r.id));
    for (const g of this.gates) {
      const allowed = g.allows(ctx, rows, opts);
      ok = new Set([...ok].filter((id) => allowed.has(id)));
    }
    return ok;
  }
  filter<R extends Row>(ctx: Ctx, rows: R[]): R[] {
    const ok = this.allows(ctx, rows);
    return rows.filter((r) => ok.has(r.id));
  }
}

/** The scopes' filters, and the gate of the link's creator when they see only some views of the board. */
function scopeGate(ctx: Ctx, ls: pl.LinkScope, board: Board, scopes: pl.Scope[]): Gate {
  const gate: Gate = new RowGate(board, scopes.map((s) => s.filters), false);
  const own = rowGate(ctx, board, ls.actor);
  return own === null ? gate : new BothGates(gate, own);
}

/** The rows of the board the scopes show (filtered on the server), as the link's creator may see them: a page of them
 *  (every one by default) and how many there are. */
function scopedRows(ctx: Ctx, ls: pl.LinkScope, board: Board, scopes: pl.Scope[], sort: Record<string, any>[] = [], groupId: string | null = null,
  offset = 0, limit = MAX_ROWS_PAGE): [Row[], DataGraph, number] {
  const gate = scopeGate(ctx, ls, board, scopes);
  if (!scopes.every((s) => s.files !== null && !s.files.empty)) return queryRows(ctx, board, { sort, group_id: groupId, offset, limit }, gate);
  // Files views leave out rows showing no file, which takes their values to tell.
  const [all, g] = queryRows(ctx, board, { sort, group_id: groupId }, gate);
  const fields = ls.columns.get(board.id) ?? [];
  const rows = all.filter((r) => scopes.some((s) => pl.scopeFiles(s, fields, r, g).length > 0));
  return [rows.slice(offset, offset + limit), g, rows.length];
}

/** A calendar link's iCalendar feed: an event per row and date column the view shows (its filters applied), described by
 *  the other columns it shows, and the item's address. Answers 304 to the ETag it sent last. */
publicRouter.get("/public/:token/calendar.ics", (c) => {
  const ctx = c.get("ctx");
  const ls = pl.load(ctx, linkOf(c, { feed: true }));
  const [[boardId, scopes]] = [...ls.scopes.entries()];
  const board = ls.boards.get(boardId)!, fields = ls.columns.get(boardId) ?? [], shown = ls.boardFields(boardId);
  const dated = pl.dateFields(fields, shown);
  const described = fields.filter((f) => shown.has(f.id) && !f.is_primary);
  const [rows, g] = scopedRows(ctx, ls, board, scopes);
  let host = "plugboard";
  try {
    host = new URL(ctx.tenant.origin).hostname || host;
  } catch {
    // keep the default
  }
  const events: ical.Event[] = [];
  for (const r of rows) {
    const spans = dated.map((f) => [f, ical.eventSpan(g.value(r, f))] as const).filter((x): x is [Field, [ical.Point, ical.Point | null]] => x[1] !== null);
    if (!spans.length) continue;
    const title = g.title(r) || "Untitled", url = rowUrl(ctx, r);
    for (const [f, [start, end]] of spans) {
      const lines = described.filter((col) => col !== f).map((col) => [col.name, pl.publicText(g, r, col)] as const).filter(([, text]) => text)
        .map(([name, text]) => `${name}: ${text}`);
      events.push({ uid: `${r.id}-${f.id}@${host}`, summary: title, start, end, modified: new Date(r.updated_at), description: [...lines, url].join("\n"), url });
    }
  }
  const text = ical.feed(ls.name, events);
  const etag = `"${createHash("sha256").update(text).digest("hex").slice(0, 32)}"`;
  const headers = { ETag: etag, "Cache-Control": "no-cache" };
  if (c.req.header("if-none-match") === etag) return new Response(null, { status: 304, headers });
  return new Response(text, { headers: { ...headers, "Content-Type": "text/calendar; charset=utf-8", "Content-Disposition": 'inline; filename="calendar.ics"' } });
});

function formBoard(ls: pl.LinkScope): Board {
  if (ls.formBoard === null) throw new NotFound("Form not found");
  return ls.formBoard;
}

/** A form link's questions and texts. */
publicRouter.get("/public/:token/form", (c) => {
  const ls = scopeOf(c);
  return c.json(forms.publicForm(c.get("ctx"), ls.link, formBoard(ls)));
});

const FormSubmitIn = z.object({ values: z.record(z.string(), z.any()).default({}) });

/** Add an item from a visitor's answers, as the form's creator; nothing about it comes back. */
publicRouter.post("/public/:token/form", async (c) => {
  const ctx = c.get("ctx");
  // Before the body is read.
  const limit = ratelimit.LIMITS.form;
  ratelimit.check(ctx, `form:${ratelimit.clientIp(c.req.raw)}`, limit);
  ratelimit.check(ctx, `form-link:${c.req.param("token").slice(0, 64)}`, limit * 10);
  const b = await body(c, FormSubmitIn, { maxBytes: PUBLIC_BODY_BYTES });
  ctx.db.tx(() => {
    const ls = scopeOf(c);
    const board = formBoard(ls);
    forms.submit(ctx, ls.link, board, forms.formActor(ls.link, board, ls.actor), b.values);
  });
  return c.json({ ok: true }, 201);
});

function boardOf(ls: pl.LinkScope, boardId: string): Board {
  const board = ls.boards.get(boardId);
  if (!board) throw new NotFound("Board not found");
  return board;
}

/** The ids of the columns of other boards that `fields` read: a reference's or a rollup's `target_field_id`, and
 *  what such a column reads in turn (a reference to a reference, and the connection it goes through). */
export function readColumns(fields: Record<string, any>[], others: Record<string, any>[]): Set<string> {
  const byId = new Map(others.map((f) => [String(f.id), f]));
  const need = new Set<string>();
  let next = fields;
  for (let hop = 0; hop < 4 && next.length; hop++) {
    const found: Record<string, any>[] = [];
    for (const f of next) {
      for (const key of ["target_field_id", "connection_field_id"]) {
        const id = String((f.config ?? {})[key] ?? "");
        const target = byId.get(id);
        if (target && !need.has(id)) {
          need.add(id);
          found.push(target);
        }
      }
    }
    next = found;
  }
  return need;
}

/** A connected board as a public page gets it: its name, and only the columns the page's columns need to show their
 *  values (its name column for connections, the columns that references and rollups read). No other column, no
 *  description, no author, nothing about its folder or who sees it. */
export function publicLinkedBoard(b: Record<string, any>, need: Set<string>): Record<string, any> {
  const fields = ((b.fields ?? []) as Record<string, any>[]).filter((f) => f.is_primary || need.has(String(f.id)))
    .map((f) => ({ ...f, config: pl.publicConfig(f.config), description: null }));
  return { id: b.id, workspace_id: b.workspace_id, name: b.name, kind: b.kind, color: b.color ?? null, icon: b.icon ?? null, fields };
}

/** The board's schema with only the columns and views the page shows; no subitems, nothing linked beyond what those
 *  columns name (`publicLinkedBoard`). Every group starts expanded (an empty list, so the browser's own memory doesn't
 *  fold any either). */
publicRouter.get("/public/:token/boards/:board_id", (c) => {
  const ctx = c.get("ctx");
  const ls = scopeOf(c);
  const board = boardOf(ls, uuidParam(c, "board_id"));
  const out = boardDetail(ctx, board, new Set(ls.views.get(board.id) ?? []));
  const keep = ls.boardFields(board.id);
  const fields: Record<string, any>[] = (out.fields as Record<string, any>[]).filter((f) => keep.has(f.id)).map((f) => ({ ...f, config: pl.publicConfig(f.config) }));
  const types = registeredTypes();
  const linked = new Set<string>();
  for (const f of fields) for (const b of types.get(f.type)?.linkedBoardIds(f.config) ?? []) linked.add(String(b));
  const views = (out.views as Record<string, any>[]).map((v) => ({ ...v, config: { ...(v.config ?? {}), collapsed: [] } }));
  const all = (out.linked_boards ?? []) as Record<string, any>[];
  const need = readColumns(fields, all.flatMap((b) => (b.fields ?? []) as Record<string, any>[]));
  return c.json({ ...out, fields, views, linked_boards: all.filter((b) => linked.has(b.id)).map((b) => publicLinkedBoard(b, need)),
    subitems_board: null, views_locked: true, automation_count: 0, description: null, created_by: null, presets: [] });
});

/** Whether every scope showing the column is a files view of some types only. */
function narrowed(f: Field, scopes: pl.Scope[]): boolean {
  return scopes.filter((s) => s.fields.has(f.id)).every((s) => s.files !== null && s.files.types.length > 0);
}

function shownFiles(f: Field, files: Record<string, any>[], scopes: pl.Scope[]): Record<string, any>[] {
  return files.filter((x) => scopes.some((s) => s.fields.has(f.id) && pl.showsFile(s, x)));
}

/** A value's text, for search: a Files column's without the files the page leaves out. */
function searchText(g: DataGraph, row: Row, f: Field, scopes: pl.Scope[]): string {
  if (narrowed(f, scopes)) {
    const files = pl.filesOf(f, g.value(row, f), g);
    if (files !== null) return shownFiles(f, files, scopes).map((x) => String(x.name ?? "")).join(", ");
  }
  return pl.publicText(g, row, f);
}

/** The search text of rows that the scopes show (row id → the lower-case text of each shown column), kept in memory
 *  for each link, board, scopes and shown columns. No request builds it: the build runs after the answer, in slices of
 *  SEARCH_SLICE_ROWS rows, and other requests run between the slices. So no request does more work than a search
 *  without a kept text did. Rules:
 *  - No text yet, or a text older than SEARCH_STALE_MS: the search reads the rows itself, as before, and a build starts.
 *  - A text of another version that is older than SEARCH_REUSE_MS, or any text older than VERSION_KEEP_MS (the names of
 *    people are not in the version): the search uses it, and a new build starts. A row can then show its earlier text
 *    until the build ends.
 *  - Rows that are not in the text (new since it was built) are read at each search, at most SEARCH_FRESH_ROWS; with
 *    more, a build starts.
 *  - One build runs at a time for each database; a search that wants another one while it runs reads the rows itself.
 *  - Each column's kept text stops at SEARCH_TEXT_MAX characters, and the row is marked `cut`. A search whose words the
 *    kept start of a cut row does not hold reads that row's whole text. With more than SEARCH_FRESH_ROWS such rows, the
 *    search counts as one without a kept text (its limits).
 *  - The store keeps at most `searchLimits.texts` texts, `searchLimits.rows` row texts and `searchLimits.chars`
 *    characters together, the least recently used
 *    leave first. A build stops between slices when its text left the store, or when the object stops its background
 *    reads (`TenantDO.readInBackground`: a delete, a promote, a move). A scope with more rows than the store keeps is
 *    never built.
 *  The rows and their order come from the database at each search, so a deleted row never comes back, and the values
 *  of the page are current. A row that a files view leaves out has an empty text. */
interface SearchText {
  key: string;
  /** The version that `texts` is complete for; null before the first build ends. */
  version: string | null;
  /** When the last build ended (or found the scope too large). */
  at: number;
  texts: Map<string, string[]>;
  /** Rows whose text of a column was cut at SEARCH_TEXT_MAX: a search that the kept start does not match reads them. */
  cut: Set<string>;
  /** The characters of `texts`. */
  chars: number;
  /** The scope has more rows or characters than the store keeps: no build until SEARCH_STALE_MS has passed. */
  tooLarge: boolean;
}
interface SearchStore {
  entries: Map<string, SearchText>;
  /** The text that the one running build is for. */
  building: SearchText | null;
}
const SEARCH_TEXTS = new WeakMap<Db, SearchStore>();
registerKept((db) => {
  // A running build sees that its text left the store, and stops at its next slice.
  SEARCH_TEXTS.get(db)?.entries.clear();
  SEARCH_TEXTS.delete(db);
});
/** What the store keeps for each database: `texts` texts, `rows` row texts and `chars` characters of all of them
 *  together (a test lowers them). 8 million characters are about 16 MB of an isolate's 128 MB. */
export const searchLimits = { texts: 32, rows: 100_000, chars: 8_000_000 };
/** The characters of one column's text that the store keeps; a row with a longer text is marked `cut`. */
export const SEARCH_TEXT_MAX = 2_000;
export const SEARCH_REUSE_MS = 30_000;
export const SEARCH_STALE_MS = 2 * pl.VERSION_KEEP_MS;
/** Rows that one slice of a build reads (about 0.1 s on a 10,000-row board of the benchmark). */
export const SEARCH_SLICE_ROWS = 250;
/** Rows outside the kept text that one search reads itself. */
export const SEARCH_FRESH_ROWS = 100;

function searchStore(db: Db): SearchStore {
  let store = SEARCH_TEXTS.get(db);
  if (!store) SEARCH_TEXTS.set(db, (store = { entries: new Map(), building: null }));
  return store;
}

/** Drop the least recently used texts until the store is within its limits. `keep` stays. */
function trimStore(store: SearchStore, keep: SearchText | null): void {
  let rows = 0, chars = 0;
  for (const e of store.entries.values()) {
    rows += e.texts.size;
    chars += e.chars;
  }
  for (const [key, e] of store.entries) {
    if (store.entries.size <= searchLimits.texts && rows <= searchLimits.rows && chars <= searchLimits.chars) break;
    if (e === keep) continue;
    store.entries.delete(key);
    rows -= e.texts.size;
    chars -= e.chars;
  }
}

interface Slice {
  texts: Map<string, string[]>;
  /** Rows with a text cut at `max`. */
  cut: Set<string>;
  chars: number;
}

/** The search text of `list` (row ids), read from the database. Rows that are gone are left out; a row that a files
 *  view leaves out gets no text. `max`: each column's text is cut at this many characters, and the row is in `cut`
 *  (Infinity: whole texts, for a search's own check). */
function sliceTexts(ctx: Ctx, ls: pl.LinkScope, board: Board, scopes: pl.Scope[], shown: Field[], list: string[], max = SEARCH_TEXT_MAX): Slice {
  const rows = list.length ? ctx.db.all<Row>("row", `SELECT ${ROW_COLUMNS} FROM "row" WHERE id IN (SELECT value FROM json_each(?))
    AND board_id = ? AND deleted_at IS NULL`, ids(list), board.id) : [];
  const g = new DataGraph(ctx);
  g.load(rows);
  const fields = ls.columns.get(board.id) ?? [];
  const files = scopes.every((s) => s.files !== null && !s.files.empty);
  const out: Slice = { texts: new Map(), cut: new Set(), chars: 0 };
  for (const r of rows) {
    // A row that the files view leaves out has no text: it matches nothing, and it is not read again as a new row.
    if (files && !scopes.some((s) => pl.scopeFiles(s, fields, r, g).length > 0)) {
      out.texts.set(r.id, []);
      continue;
    }
    const texts = shown.map((f) => {
      const t = searchText(g, r, f, scopes).toLowerCase();
      if (t.length <= max) return t;
      out.cut.add(r.id);
      return t.slice(0, max);
    });
    for (const t of texts) out.chars += t.length;
    out.texts.set(r.id, texts);
  }
  return out;
}

/** Add a slice to a kept text. */
function addSlice(entry: { texts: Map<string, string[]>; cut: Set<string>; chars: number }, slice: Slice): void {
  for (const [id, t] of slice.texts) {
    const old = entry.texts.get(id);
    if (old) for (const x of old) entry.chars -= x.length;
    entry.texts.set(id, t);
    if (slice.cut.has(id)) entry.cut.add(id);
    else entry.cut.delete(id);
  }
  entry.chars += slice.chars;
}

/** A build of the text after the answer: the scopes' row ids, then their text in slices, each after a turn of the
 *  event loop. The build ends with the version it started at. Nothing starts while another build of the same database
 *  runs. */
function startBuild(ctx: Ctx, entry: SearchText, ls: pl.LinkScope, board: Board, scopes: pl.Scope[], shown: Field[], version: string) {
  const store = searchStore(ctx.db);
  if (store.building || store.entries.get(entry.key) !== entry) return;
  store.building = entry;
  const turn = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  ctx.readInBackground(async (stopped) => {
    // The text left the store (more recent texts took its place), or the object stops its background reads.
    const gone = () => stopped() || store.entries.get(entry.key) !== entry;
    try {
      await turn();
      if (gone()) return;
      const [order] = queryRowIds(ctx, board, {}, scopeGate(ctx, ls, board, scopes));
      const tooLarge = () => {
        entry.tooLarge = true;
        entry.at = Date.now();
      };
      if (order.length > searchLimits.rows) return tooLarge();
      const next = { texts: new Map<string, string[]>(), cut: new Set<string>(), chars: 0 };
      for (let i = 0; i < order.length; i += SEARCH_SLICE_ROWS) {
        await turn();
        if (gone()) return;
        addSlice(next, sliceTexts(ctx, ls, board, scopes, shown, order.slice(i, i + SEARCH_SLICE_ROWS)));
        // More characters than the whole store keeps: this scope is never kept.
        if (next.chars > searchLimits.chars) return tooLarge();
      }
      entry.texts = next.texts;
      entry.cut = next.cut;
      entry.chars = next.chars;
      entry.version = version;
      entry.at = Date.now();
      entry.tooLarge = false;
      trimStore(store, entry);
    } catch (e) {
      console.error("public search text build failed:", e instanceof Error ? e.message : e);
    } finally {
      if (store.building === entry) store.building = null;
    }
  });
}

/** The kept text for a search, after a start of a build when the rules above ask for one. Null: the search reads the
 *  rows itself. */
function searchTexts(ctx: Ctx, ls: pl.LinkScope, board: Board, scopes: pl.Scope[], shown: Field[], now = Date.now()): SearchText | null {
  const version = pl.keptVersion(ctx, ls.link, ls);
  const all = ls.scopes.get(board.id) ?? [];
  const key = JSON.stringify([ls.link.id, board.id, scopes.map((s) => all.indexOf(s)), shown.map((f) => f.id)]);
  const store = searchStore(ctx.db);
  let entry = store.entries.get(key);
  store.entries.delete(key);
  if (!entry) entry = { key, version: null, at: 0, texts: new Map(), cut: new Set(), chars: 0, tooLarge: false };
  store.entries.set(key, entry);
  trimStore(store, entry);
  const age = now - entry.at;
  if (entry.tooLarge && age >= 0 && age < SEARCH_STALE_MS) return null;
  if (entry.version === null || age < 0 || age >= SEARCH_STALE_MS) {
    startBuild(ctx, entry, ls, board, scopes, shown, version);
    return null;
  }
  if ((entry.version !== version && age >= SEARCH_REUSE_MS) || age >= pl.VERSION_KEEP_MS) startBuild(ctx, entry, ls, board, scopes, shown, version);
  return entry;
}

/** For tests: the kept search texts of a database and the build that runs. */
export function searchStoreOf(db: Db): { keys: string[]; rows: number; chars: number; cut: number; building: boolean } {
  const store = searchStore(db);
  let rows = 0, chars = 0, cut = 0;
  for (const e of store.entries.values()) {
    rows += e.texts.size;
    chars += e.chars;
    cut += e.cut.size;
  }
  return { keys: [...store.entries.keys()], rows, chars, cut, building: store.building !== null };
}

/** A public row query: a page's own filters, sorts and search text. Smaller than a signed-in query. */
const PublicRowQuery = RowQuery.extend({
  filters: z.array(z.record(z.string(), z.any())).max(200).default([]),
  sort: z.array(z.record(z.string(), z.any())).max(50).default([]),
  q: z.string().max(500).nullable().optional(),
});

/** Rows as the page shows them. `filters` must be one of the page's own (a view's, a widget's), which pick the scope: the
 *  server applies them, and sorts and search may only use that scope's columns, whose values alone come back. */
publicRouter.post("/public/:token/boards/:board_id/rows/query", async (c) => {
  const ctx = c.get("ctx");
  const boardId = uuidParam(c, "board_id");
  // The rate limit and the token first: a request for a link that does not exist reads no body.
  const link = linkOf(c);
  const b = await body(c, PublicRowQuery, { maxBytes: PUBLIC_BODY_BYTES });
  const ls = pl.load(ctx, link);
  const board = boardOf(ls, boardId);
  const fields = ls.columns.get(board.id) ?? [];
  const scopes = pl.matchingScopes(ls, board.id, b.filters, pl.knownColumns(fields));
  if (!scopes.length) throw new Forbidden("Not part of this page");
  const allowed = new Set(scopes.flatMap((s) => [...s.fields]));
  const arrows = new Set(scopes.flatMap((s) => [...s.arrows]).filter((k) => !allowed.has(k)));
  // `fields` (a summary or a chart widget): only those of the shown columns in `values`, as a signed-in row query.
  const asked = b.fields ? new Set(b.fields) : null;
  // Items' own times come with every row; their authors don't, so a sort by them (a view's) is left out rather than refused.
  const sort = b.sort.filter((s) => !PUBLIC_HIDDEN_META.includes(String(s.field_id || "")));
  for (const s of sort) {
    const key = String(s.field_id || "");
    if (!allowed.has(key) && !(key in ROW_META)) throw new Forbidden("Not part of this page");
  }
  const limit = Math.min(b.limit, MAX_ROWS_PAGE);
  const needle = (b.q ?? "").trim().toLowerCase();
  let page: Row[], g: DataGraph, total: number;
  if (needle) {
    // Search only what the page shows (the kept search text covers every column). With a kept text (`searchTexts`), a
    // search reads only the order of the rows, the rows new since the text, and the page.
    const shown = fields.filter((f) => allowed.has(f.id));
    const kept = searchTexts(ctx, ls, board, scopes, shown);
    // Only a search that reads every row has its own limits; one with a kept text costs about as much as a page.
    if (!kept) {
      ratelimit.check(ctx, `public-search:${ratelimit.clientIp(c.req.raw)}`, ratelimit.LIMITS.publicSearch);
      ratelimit.check(ctx, `public-search-link:${link.token.slice(0, 64)}`, ratelimit.LIMITS.publicSearchLink);
    }
    if (kept) {
      const [order] = queryRowIds(ctx, board, { sort, group_id: b.group_id ?? null }, scopeGate(ctx, ls, board, scopes));
      const fresh = order.filter((id) => !kept.texts.has(id));
      // New rows since the text: a few are read now, and more start a build.
      addSlice(kept, sliceTexts(ctx, ls, board, scopes, shown, fresh.slice(0, SEARCH_FRESH_ROWS)));
      trimStore(searchStore(ctx.db), kept);
      if (fresh.length > SEARCH_FRESH_ROWS) startBuild(ctx, kept, ls, board, scopes, shown, pl.keptVersion(ctx, ls.link, ls));
      // A cut text that does not hold the words at its start: the row's whole text decides.
      const matched = (id: string) => kept.texts.get(id)?.some((t) => t.includes(needle)) ?? false;
      const recheck = order.filter((id) => kept.cut.has(id) && !matched(id));
      if (recheck.length > SEARCH_FRESH_ROWS) {
        ratelimit.check(ctx, `public-search:${ratelimit.clientIp(c.req.raw)}`, ratelimit.LIMITS.publicSearch);
        ratelimit.check(ctx, `public-search-link:${link.token.slice(0, 64)}`, ratelimit.LIMITS.publicSearchLink);
      }
      const whole = new Set<string>();
      for (let i = 0; i < recheck.length; i += SEARCH_SLICE_ROWS) {
        for (const [id, t] of sliceTexts(ctx, ls, board, scopes, shown, recheck.slice(i, i + SEARCH_SLICE_ROWS), Infinity).texts) {
          if (t.some((x) => x.includes(needle))) whole.add(id);
        }
      }
      const hits = order.filter((id) => matched(id) || whole.has(id));
      const pageIds = hits.slice(b.offset, b.offset + limit);
      const byId = new Map(ctx.db.all<Row>("row", `SELECT ${ROW_COLUMNS} FROM "row" WHERE id IN (SELECT value FROM json_each(?))`, ids(pageIds))
        .map((r) => [r.id, r]));
      page = pageIds.map((id) => byId.get(id)).filter((r): r is Row => r !== undefined);
      g = new DataGraph(ctx);
      g.load(page);
      total = hits.length;
    } else {
      // No kept text yet: over every row, as a search without it (the build starts after the answer).
      let rows: Row[];
      [rows, g] = scopedRows(ctx, ls, board, scopes, sort, b.group_id ?? null);
      rows = rows.filter((r) => shown.some((f) => searchText(g, r, f, scopes).toLowerCase().includes(needle)));
      page = rows.slice(b.offset, b.offset + limit);
      total = rows.length;
    }
  } else {
    [page, g, total] = scopedRows(ctx, ls, board, scopes, sort, b.group_id ?? null, b.offset, limit);
  }
  const trimmed = fields.filter((f) => allowed.has(f.id) && narrowed(f, scopes));
  const rows = page.map((row) => {
    const r = g.rowDict(row) as Record<string, any>;
    const values = r.values as Record<string, unknown>;
    for (const f of trimmed) {
      const v = values[f.id];
      const files = pl.filesOf(f, v, g);
      if (files !== null) {
        const kept = shownFiles(f, files, scopes);
        values[f.id] = Array.isArray(v) ? (kept.length ? kept : null) : kept[0] ?? null;
      }
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(values)) if (allowed.has(k) && (!asked || asked.has(k))) out[k] = pl.publicValue(v);
    for (const [k, v] of Object.entries(values)) if (arrows.has(k) && (!asked || asked.has(k))) out[k] = ((v ?? []) as Record<string, any>[]).map((x) => ({ id: x.id }));
    return { ...r, values: out, subitem_count: 0, comment_count: 0, created_by: null, updated_by: null };
  });
  return c.json({ rows, total, limit, offset: b.offset });
});

/** Names (no addresses) of the people the page's rows name in the columns it shows. */
publicRouter.get("/public/:token/workspaces/:workspace_id/members", (c) => {
  const ctx = c.get("ctx");
  const workspaceId = uuidParam(c, "workspace_id");
  const ls = scopeOf(c);
  if (workspaceId !== ls.link.workspace_id) throw new NotFound("Workspace not found");
  // Kept for the page's version: the list reads every row of every scope.
  return c.json(MEMBERS.get(ctx.db, ls.link.id, pl.keptVersion(ctx, ls.link, ls), 0, () => linkMembers(ctx, ls)));
});

const MEMBERS = new pl.KeptAnswers<Record<string, unknown>[]>(32);

function linkMembers(ctx: Ctx, ls: pl.LinkScope): Record<string, unknown>[] {
  const types = registeredTypes();
  const found = new Set<string>();
  for (const [boardId, scopes] of ls.scopes) {
    const board = ls.boards.get(boardId)!, fields = ls.columns.get(boardId) ?? [];
    for (const scope of scopes) {
      const [rows, g] = scopedRows(ctx, ls, board, [scope]);
      for (const f of fields) {
        const cls = types.get(f.type);
        if (!scope.fields.has(f.id) || !cls) continue;
        const attr = (cls as unknown as { attr?: string }).attr;
        if (cls.namesUsers) {
          const t = g.ftype(f);
          for (const r of rows) for (const u of t.userIds((r.data ?? {})[f.id])) found.add(u);
        } else if (attr === "created_by" || attr === "updated_by") {
          for (const r of rows) if (r[attr]) found.add(r[attr]!);
        }
      }
    }
  }
  const users = found.size ? ctx.db.all<User>("user", 'SELECT * FROM "user" WHERE id IN (SELECT value FROM json_each(?))', ids(found)) : [];
  return users.map((u) => ({ id: u.id, name: u.name || "Someone", email: "", image: u.image, role: "viewer" }));
}

publicRouter.get("/public/:token/panes/:pane_id", (c) => {
  const paneId = uuidParam(c, "pane_id");
  const ls = scopeOf(c);
  if (ls.pane === null || ls.pane.id !== paneId) throw new NotFound("Pane not found");
  return c.json({ ...paneSummary(ls.pane), created_by: null, updated_by: null, layout_locked: true, fill_height: Boolean(ls.pane.fill_height),
    tabs: ls.pane.tabs ?? [], widgets: pl.publicWidgets(ls.widgets) });
});

/** The answers of a summary widget's formula tiles on a public pane. The formulas, the boards and the filters are the
 *  stored ones: the page sends only its time zone. The page never gets a formula's text, and an error names no column. */
publicRouter.get("/public/:token/panes/:pane_id/widgets/:widget_id/formulas", (c) => {
  const ctx = c.get("ctx");
  const paneId = uuidParam(c, "pane_id");
  const widgetId = c.req.param("widget_id");
  const { tz } = query(c, z.object({ tz: tzField }));
  const ls = scopeOf(c);
  if (ls.pane === null || ls.pane.id !== paneId) throw new NotFound("Pane not found");
  const w = ls.widgets.find((x) => x.id === widgetId && x.type === "summary");
  if (!w) throw new NotFound("Widget not found");
  const tiles = ((w.formulas ?? []) as Record<string, unknown>[]).map((t) => ({ id: String(t.id), expression: String(t.expression ?? "") }));
  const sources = ((w.sources ?? []) as Record<string, any>[]).map((s) => ({ board_id: String(s.board_id), filters: s.filters ?? [] }));
  // Read as the link's creator, as the page's rows are.
  const { answer } = evaluateTiles(ctx, ls.actor, ls.pane.workspace_id, { sources, tz, tiles });
  return c.json({ volatile: answer.volatile,
    results: answer.results.map((r) => (r.ok ? r : { id: r.id, ok: false, error: "This formula cannot be shown" })) });
});

const FILE_URL = /\/api\/v1\/files\/([0-9a-f-]{36})/g;

function notebookOf(ls: pl.LinkScope, notebookId: string): Notebook {
  const nb = ls.notebooks.get(notebookId);
  if (!nb) throw new NotFound("Notebook not found");
  return nb;
}

/** The notebook, its images served through the link. */
publicRouter.get("/public/:token/notebooks/:notebook_id", (c) => {
  const ctx = c.get("ctx");
  const token = c.req.param("token");
  const id = uuidParam(c, "notebook_id");
  const ls = scopeOf(c);
  const out = notebookDetail(ctx, notebookOf(ls, id), ls.actor);
  return c.json({ ...out, body: String(out.body ?? "").replace(FILE_URL, (_m, fid) => `/api/v1/public/${token}/files/${fid}`), created_by: null, updated_by: null });
});

publicRouter.get("/public/:token/notebooks/:notebook_id/refs", (c) => {
  const ctx = c.get("ctx");
  const id = uuidParam(c, "notebook_id");
  const ls = scopeOf(c);
  const out = resolveRefs(ctx, notebookOf(ls, id), ls.actor);
  return c.json({ ...out, files: Object.fromEntries(Object.entries(out.files).filter(([, v]) => !v.stored_in)) });
});

/** A file the page shows: one of its notebooks', or one in a column it shows of a row it shows (`rowId`). */
function fileOf(c: C, fileId: string, rowId: string | null): StoredFile {
  const ctx = c.get("ctx");
  const ls = pl.load(ctx, linkOf(c, { files: true }));
  const f = ctx.db.get<StoredFile>("stored_file", fileId);
  // A service's files are never public (services/fileStorage.ts).
  if (!f || f.workspace_id !== ls.link.workspace_id || f.remote) throw new NotFound("File not found");
  for (const nb of ls.notebooks.values()) if ((nb.file_ids ?? []).map(String).includes(fileId)) return f;
  const row = rowId ? ctx.db.get<Row>("row", rowId) : undefined;
  const board = row ? ls.boards.get(row.board_id) : undefined;
  if (!row || !board) throw new NotFound("File not found");
  const own = rowGate(ctx, board, ls.actor);
  if (own === null || own.allows(ctx, [row]).has(row.id)) {
    const g = new DataGraph(ctx);
    g.load([row]);
    for (const scope of ls.scopes.get(board.id) ?? []) {
      if (pl.scopeFiles(scope, ls.columns.get(board.id) ?? [], row, g).some((x) => x.id === fileId)
        && new RowGate(board, [scope.filters], false).allows(ctx, [row]).has(row.id)) return f;
    }
  }
  throw new NotFound("File not found");
}

const FileQuery = z.object({ row: Uuid.nullable().optional(), download: Flag });

/** A file the page shows: in one of its notebooks, or in a column of a row it shows (`row`). */
publicRouter.get("/public/:token/files/:file_id", async (c) => {
  const q = query(c, FileQuery);
  const f = fileOf(c, uuidParam(c, "file_id"), q.row ?? null);
  return serveFile(c.get("ctx"), f, { download: q.download, range: c.req.header("range") ?? null });
});

publicRouter.get("/public/:token/files/:file_id/preview", async (c) => {
  const q = query(c, PreviewQuery);
  const f = fileOf(c, uuidParam(c, "file_id"), q.row ?? null);
  return servePreview(c.get("ctx"), f, q.size);
});

/** The workspace's pages aren't public: empty lists, for components that look them up (the notebook's references resolve
 *  through its refs instead). */
publicRouter.get("/public/:token/workspaces/:workspace_id/:kind", (c) => {
  uuidParam(c, "workspace_id");
  if (!["boards", "notebooks", "panes", "folders"].includes(c.req.param("kind"))) {
    throw new RequestInvalid([{ type: "literal_error", loc: ["path", "kind"], msg: "Input should be 'boards', 'notebooks', 'panes' or 'folders'" }]);
  }
  scopeOf(c);
  return c.json([]);
});
