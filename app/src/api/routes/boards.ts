/** api/routes/boards.py, mounted at /api/v1: the catalog (/meta), boards, their columns, groups and views. */
import { dropBoardCache } from "../../boardCache/index";
import { Hono } from "hono";
import { z } from "zod";
// The package's index registers every trigger and action when it loads.
import { ACTIONS, TRIGGERS } from "../../automations";
import { EXTRA_TOKENS, RECORD_EVENTS, RECORD_TOKENS, SUBITEM_TOKENS } from "../../automations/tokens";
import type { Ctx } from "../../ctx";
import { edition } from "../../edition";
import { ROW_COLUMNS, type Board, type Field, type Row, type View } from "../../models";
import { FieldConfigError, registeredTypes, typeClass } from "../../fields/base";
import { normalizeExpression } from "../../fields/computed";
import { Evaluator } from "../../formula/evaluator";
import { AGGREGATE_DOCS } from "../../formula/aggregate";
import { DOCS } from "../../formula/functions";
import { parse } from "../../formula/parser";
import { FormulaError, toJson } from "../../formula/values";
import { canonical, itemKeyPrefixes, redirectUri } from "../../integrations/connections";
// NEEDS(integrations): the provider modules register themselves when `integrations/providers.ts` is imported (by the
// module that mounts the integrations); /meta lists the providers registered by then.
import { PROVIDERS } from "../../integrations/registry";
import * as audit from "../../services/audit";
import { canSeeBoard, getBoard, requireBoard, requireRow, requireWorkspace, rowGate, visibleViews } from "../../services/access";
import type { Actor } from "../../services/actor";
import { describeTemplates } from "../../services/boardDefaults";
import { entitlements } from "../../services/entitlements";
import { BoardService } from "../../services/boards";
import { Forbidden, Invalid, NotFound } from "../../services/errors";
import { EVENT_TYPES, describeEventType } from "../../services/events";
import { FieldService, boardFields, serializeField } from "../../services/fields";
import { DataGraph } from "../../services/graph";
import { MAX_BOARD_ROWS } from "../../services/limits";
import { getMembership } from "../../services/memberships";
import * as nav from "../../services/nav";
import { titledRows } from "../../services/search";
import { sha256Hex } from "../../services/validation";
import * as widths from "../../services/widths";
import type { HonoEnv } from "../app";
import { actorOf } from "../deps";
import { boardDetail, boardSummary, groupDict, viewDict } from "../serializers";
import { body, query, uuidParam } from "../validate";

export const router = new Hono<HonoEnv>();

// /meta's body per public address, built once per isolate: it's the same for everyone. Its inputs besides the code are
// the address and the server's OAuth apps for this customer (the entitlements record): `key` changes with them, so a
// rollout of an app shows without a restart.
const META = new Map<string, { key: string; body: string; etag: string }>();

/** Catalog of column types, formula functions, automation triggers/actions, tokens and event types. */
router.get("/meta", async (c) => {
  const ctx = c.get("ctx");
  const e = entitlements(ctx.db);
  const key = `${e?.updated_at ?? ""}|${canonical(e?.apps ?? {})}`;
  let cached = META.get(ctx.tenant.origin);
  if (!cached || cached.key !== key) {
    const text = JSON.stringify(meta(ctx));
    cached = { key, body: text, etag: `"${(await sha256Hex(text)).slice(0, 32)}"` };
    META.set(ctx.tenant.origin, cached);
  }
  const headers = { ETag: cached.etag, "Cache-Control": "no-cache" }; // the browser asks again each time; a deploy changes the tag
  // The tag's digest, not its exact form: a compressing proxy may mark it weak (W/) or add a suffix.
  if ((c.req.header("if-none-match") ?? "").includes(cached.etag.replaceAll('"', ""))) return new Response(null, { status: 304, headers });
  return new Response(cached.body, { headers: { ...headers, "Content-Type": "application/json" } });
});

function meta(ctx: Ctx): Record<string, unknown> {
  const actions = [...ACTIONS.values()];
  return {
    field_types: [...registeredTypes().values()].map((t) => t.describe()),
    formula_functions: Object.entries(DOCS).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([name, doc]) => ({ name, doc })),
    /** The total functions of a formula tile of the summary widget (formula/aggregate.ts). */
    tile_functions: Object.entries(AGGREGATE_DOCS).map(([name, doc]) => ({ name, doc })),
    triggers: [...TRIGGERS.values()].map((t) => t.describe()),
    /** The triggers whose runs a record of a service starts: they give the `record` tokens. */
    record_triggers: [...TRIGGERS.values()].filter((t) => t.events.some((e) => RECORD_EVENTS.includes(e))).map((t) => t.key),
    actions: actions.map((a) => a.describe()),
    tokens: [
      ...Object.entries(EXTRA_TOKENS).map(([token, label]) => ({ token, label })),
      ...Object.entries(SUBITEM_TOKENS).map(([token, label]) => ({ token, label, subitem: true })),
      // Only with a trigger of `record_triggers`: the record that starts the run (F10).
      ...Object.entries(RECORD_TOKENS).map(([token, label]) => ({ token, label, record: true })),
      ...actions.flatMap((a) => Object.entries(a.outputs ?? {}).map(([token, label]) => ({ token, label, step: a.key }))),
    ],
    limits: { rows_per_board: MAX_BOARD_ROWS },
    events: Object.fromEntries(Object.entries(EVENT_TYPES).map(([k, t]) => [k, describeEventType(t)])),
    board_templates: describeTemplates(),
    integrations: [...PROVIDERS.values()].map((p) => p.describe(ctx.env, edition.oauthApps?.app(ctx, p.key) ?? null)),
    oauth_redirect_uri: redirectUri(ctx),
  };
}

const Visibility = z.enum(["workspace", "private"]);
const Uuid = z.string().uuid().transform((s) => s.toLowerCase());

const BoardIn = z.object({
  name: z.string(),
  description: z.string().nullable().optional(),
  color: z.string().nullable().optional(),
  icon: z.string().nullable().optional(),
  template: z.string().default("blank"),
  copy_from: Uuid.nullable().optional(),
  visibility: Visibility.default("workspace"),
  folder_id: Uuid.nullable().optional(),
});

router.post("/workspaces/:workspace_id/boards", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const wsId = uuidParam(c, "workspace_id");
  const b = await body(c, BoardIn);
  const board = ctx.db.tx(() => {
    requireWorkspace(ctx, wsId, act, "member");
    const svc = new BoardService(ctx, act);
    if (b.copy_from) {
      const source = requireBoard(ctx, b.copy_from, act);
      if (source.workspace_id !== wsId || source.kind !== "board") throw new Invalid("Can only copy boards from this workspace");
      return svc.copyLayout(source, b.name, { color: b.color, description: b.description, visibility: b.visibility });
    }
    return svc.create(wsId, b.name, { description: b.description, color: b.color, icon: b.icon, template: b.template, visibility: b.visibility, folderId: b.folder_id });
  });
  audit.record(ctx, act, "board.created", { kind: "board", id: board.id, label: board.name, workspace_id: board.workspace_id });
  return c.json(boardDetail(ctx, board, null, null, act), 201);
});

router.get("/boards/:board_id", (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const board = requireBoard(ctx, uuidParam(c, "board_id"), act);
  // `item_keys`: the prefixes that name the board's items in connected services (the item view's "Copy key").
  return c.json({ ...boardDetail(ctx, board, visibleViews(ctx, board, act), getMembership(ctx, board.workspace_id, act.user_id), act),
    item_keys: itemKeyPrefixes(ctx, board.workspace_id) });
});

const BoardPatch = z.object({
  folder_id: Uuid.nullable().optional(),
  default_view_id: Uuid.nullable().optional(),
  name: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
  color: z.string().nullable().optional(),
  icon: z.string().nullable().optional(),
  position: z.number().nullable().optional(),
  summary: z.record(z.string(), z.any()).nullable().optional(),
  visibility: Visibility.nullable().optional(),
});

/** The keys the request gave (pydantic's `exclude_unset`). */
function given<T extends Record<string, unknown>>(b: T): Partial<T> {
  return Object.fromEntries(Object.entries(b).filter(([, v]) => v !== undefined)) as Partial<T>;
}

/** `position` is the board's place in the caller's own sidebar (services/nav.ts). */
router.patch("/boards/:board_id", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const boardId = uuidParam(c, "board_id");
  const { position, ...changes } = given(await body(c, BoardPatch));
  const out = ctx.db.tx(() => {
    let board = requireBoard(ctx, boardId, act, { write: true });
    if (Object.keys(changes).length) board = new BoardService(ctx, act).update(board, changes);
    if (position !== null && position !== undefined && board.kind === "board") nav.place(ctx, act, "board", board, position);
    return nav.own(ctx, act, boardSummary(board));
  });
  return c.json(out);
});

router.delete("/boards/:board_id", (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const boardId = uuidParam(c, "board_id");
  ctx.db.tx(() => {
    const board = requireBoard(ctx, boardId, act, { write: true });
    if (board.kind !== "board") throw new Invalid("Subitem boards are removed with their parent board");
    new BoardService(ctx, act).delete(board);
    // A copy of a board in the trash has no use. Without it, the purge later logs no change of each deleted row.
    dropBoardCache(ctx, [board.id, ...ctx.db.raw<{ id: string }>("SELECT id FROM board WHERE parent_board_id = ?", board.id).map((b) => b.id)]);
    audit.record(ctx, act, "board.trashed", { kind: "board", id: board.id, label: board.name, workspace_id: board.workspace_id });
  });
  return c.json({ ok: true });
});

/** Its subitems board comes back with it, and its rows as they were (rows trashed on their own stay in the trash). */
router.post("/boards/:board_id/restore", (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const boardId = uuidParam(c, "board_id");
  ctx.db.tx(() => {
    const board = requireBoard(ctx, boardId, act, { write: true, includeDeleted: true });
    if (board.kind !== "board") throw new Invalid("Subitem boards come back with their parent board");
    new BoardService(ctx, act).restore(board);
    audit.record(ctx, act, "board.restored", { kind: "board", id: board.id, label: board.name, workspace_id: board.workspace_id });
  });
  return c.json(boardSummary(getBoard(ctx, boardId)!));
});

router.post("/boards/:board_id/subitems-board", (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const boardId = uuidParam(c, "board_id");
  const sub = ctx.db.tx(() => new BoardService(ctx, act).subitemsBoard(requireBoard(ctx, boardId, act, { write: true }), true)!);
  return c.json(boardDetail(ctx, sub, null, null, act));
});

// ── fields ──
const MdiName = z.string().max(64).regex(/^([a-z0-9]+(-[a-z0-9]+)*)?$/);
const Header = z.enum(["both", "icon", "text", "none"]);

const FieldIn = z.object({
  name: z.string(),
  type: z.string(),
  fit_width: z.boolean().default(false),
  header: Header.default("both"),
  icon: MdiName.nullable().optional(),
  config: z.record(z.string(), z.any()).default({}),
  description: z.string().nullable().optional(),
  position: z.number().nullable().optional(),
  width: z.number().int().nullable().optional(),
});

function fieldOut(ctx: Ctx, f: Field, act: Actor | null): Record<string, unknown> {
  const d = serializeField(f, boardFields(ctx, f.board_id));
  if (act) widths.apply(ctx, act, [d]);
  return d;
}

router.post("/boards/:board_id/fields", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const boardId = uuidParam(c, "board_id");
  const b = await body(c, FieldIn);
  const f = ctx.db.tx(() => {
    const board = requireBoard(ctx, boardId, act, { write: true });
    return new FieldService(ctx, act).create(board, b.name, b.type, b.config, {
      position: b.position, width: b.width, description: b.description, fitWidth: b.fit_width, header: b.header, icon: b.icon,
    });
  });
  return c.json(fieldOut(ctx, f, act), 201);
});

const FieldWidthIn = z.object({ width: z.number().int().nullable().optional(), fit_width: z.boolean().nullable().optional() });

function fieldAndBoard(ctx: Ctx, fieldId: string, act: Actor, write = true): [Field, Board] {
  const f = ctx.db.get<Field>("field", fieldId);
  if (!f) throw new NotFound("Column not found");
  return [f, requireBoard(ctx, f.board_id, act, { write })];
}

/** Set the caller's own width and/or auto-fit for a column (those given). Anyone who sees the board may: it changes the
 *  column for them alone, so no one else hears of it. A column's `width`/`fit_width` PATCHed are the default for everyone
 *  who hasn't set theirs. */
router.put("/fields/:field_id/width", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const fieldId = uuidParam(c, "field_id");
  const b = given(await body(c, FieldWidthIn));
  const [f] = fieldAndBoard(ctx, fieldId, act, false);
  ctx.db.tx(() => widths.place(ctx, act, f, b));
  return c.json(fieldOut(ctx, f, act));
});

const FieldPatch = z.object({
  fit_width: z.boolean().nullable().optional(),
  header: Header.nullable().optional(),
  icon: MdiName.nullable().optional(),
  name: z.string().nullable().optional(),
  type: z.string().nullable().optional(),
  config: z.record(z.string(), z.any()).nullable().optional(),
  description: z.string().nullable().optional(),
  position: z.number().nullable().optional(),
  width: z.number().int().nullable().optional(),
});

router.patch("/fields/:field_id", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const fieldId = uuidParam(c, "field_id");
  const b = await body(c, FieldPatch);
  const f = ctx.db.tx(() => {
    const [field] = fieldAndBoard(ctx, fieldId, act);
    return new FieldService(ctx, act).update(field, {
      name: b.name, config: b.config, type: b.type, width: b.width, position: b.position, description: b.description,
      fit_width: b.fit_width, header: b.header, icon: b.icon,
    });
  });
  return c.json(fieldOut(ctx, f, null));
});

const TypeCheckIn = z.object({
  type: z.string().min(1).max(100),
  config: z.record(z.string(), z.any()).nullable().optional(),
});

/** What a change of the column's type would lose, before the change: `values` items hold a value now (trashed ones
 *  too), and `lost` of these values the new type cannot hold (`lost_in_trash` of them on trashed items). Changes
 *  nothing. Send the `type` and `config` that the PATCH will send. A change that the PATCH would refuse answers the
 *  same error here. */
router.post("/fields/:field_id/type-check", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const fieldId = uuidParam(c, "field_id");
  const b = await body(c, TypeCheckIn);
  const [field] = fieldAndBoard(ctx, fieldId, act);
  return c.json(new FieldService(ctx, act).typeChangeLoss(field, b.type, b.config));
});

router.delete("/fields/:field_id", (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const fieldId = uuidParam(c, "field_id");
  ctx.db.tx(() => new FieldService(ctx, act).delete(fieldAndBoard(ctx, fieldId, act)[0]));
  return c.json({ ok: true });
});

const ReorderIn = z.object({ ids: z.array(Uuid) });

router.post("/boards/:board_id/fields/reorder", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const boardId = uuidParam(c, "board_id");
  const b = await body(c, ReorderIn);
  ctx.db.tx(() => new FieldService(ctx, act).reorder(requireBoard(ctx, boardId, act, { write: true }), b.ids));
  return c.json({ ok: true });
});

/** Candidate rows for a Connection column picker. */
router.get("/fields/:field_id/options", (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const { q, limit } = query(c, z.object({ q: z.string().max(500).default(""), limit: z.coerce.number().int().min(1).max(200).default(30) }));
  const [f] = fieldAndBoard(ctx, uuidParam(c, "field_id"), act, false);
  const t = typeClass(f.type);
  if (!t || !t.linksBoards) throw new Invalid("Not a connection column");
  const target = [...t.linkedBoardIds(f.config)][0];
  if (!target) return c.json([]);
  const targetBoard = getBoard(ctx, target);
  const m = targetBoard && act.user_id ? getMembership(ctx, targetBoard.workspace_id, act.user_id) : undefined;
  if (!targetBoard || targetBoard.deleted_at !== null || (m && !canSeeBoard(ctx, targetBoard, m))) return c.json([]);
  const gate = rowGate(ctx, targetBoard, act);
  const g = new DataGraph(ctx);
  g.loadBoards([target]);
  const rows = titledRows(ctx, g, targetBoard, q.trim(), gate, Math.min(limit, 200), { order: "updated_at DESC" });
  return c.json(rows.map((r) => ({ id: r.id, title: g.title(r) })));
});

const FormulaCheckIn = z.object({ expression: z.string().max(20_000), row_id: Uuid.nullable().optional(), field_id: Uuid.nullable().optional() });
const TOO_DEEP = "Formula is too deeply nested";

/** A stack overflow (Python's RecursionError): a formula nested too deeply to parse or evaluate. */
function tooDeep(e: unknown): boolean {
  return e instanceof RangeError;
}

/** Validate a formula and optionally preview its result on a row. */
router.post("/boards/:board_id/formula/check", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const boardId = uuidParam(c, "board_id");
  const b = await body(c, FormulaCheckIn);
  const board = requireBoard(ctx, boardId, act);
  const g = new DataGraph(ctx);
  g.loadBoards([board.id]);
  let expr: string;
  let refs: Set<string>;
  let node: ReturnType<typeof parse>;
  try {
    [expr, refs] = normalizeExpression(b.expression, g.boardFields(board.id), null);
    node = parse(expr);
  } catch (e) {
    if (e instanceof FieldConfigError || e instanceof FormulaError) return c.json({ ok: false, error: e.message });
    if (tooDeep(e)) return c.json({ ok: false, error: TOO_DEEP });
    throw e;
  }
  let preview: unknown = null;
  if (b.row_id) {
    let row: Row | null = null;
    try {
      [row] = requireRow(ctx, b.row_id, act); // applies the caller's row gate
    } catch (e) {
      if (!(e instanceof NotFound)) throw e;
    }
    if (row && row.board_id === board.id) {
      const r = row;
      g.load([r]);
      try {
        preview = toJson(new Evaluator((t) => g.tokenValue(r, t), b.field_id ? `${r.id}:${b.field_id}` : r.id).eval(node));
      } catch (e) {
        if (e instanceof FormulaError) return c.json({ ok: false, error: e.message });
        if (tooDeep(e)) return c.json({ ok: false, error: TOO_DEEP });
        throw e;
      }
    }
  }
  return c.json({ ok: true, expression: expr, references: [...refs].sort(), preview });
});

// ── groups ──
const GroupIn = z.object({ name: z.string().default("New group"), color: z.string().nullable().optional(), position: z.number().nullable().optional() });
const GroupPatch = z.object({ name: z.string().nullable().optional(), color: z.string().nullable().optional(), position: z.number().nullable().optional() });

router.post("/boards/:board_id/groups", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const boardId = uuidParam(c, "board_id");
  const b = await body(c, GroupIn);
  const g = ctx.db.tx(() => new BoardService(ctx, act).createGroup(requireBoard(ctx, boardId, act, { write: true }), b.name, b.color, b.position));
  return c.json(groupDict(g), 201);
});

router.patch("/boards/:board_id/groups/:group_id", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const boardId = uuidParam(c, "board_id");
  const groupId = uuidParam(c, "group_id");
  const b = given(await body(c, GroupPatch));
  const g = ctx.db.tx(() => {
    const board = requireBoard(ctx, boardId, act, { write: true });
    const svc = new BoardService(ctx, act);
    return svc.updateGroup(board, svc.getGroup(board, groupId), b);
  });
  return c.json(groupDict(g));
});

/** Reset group positions to 1..n, keeping their order. Clients call this when a fractional position runs out of room. */
router.post("/boards/:board_id/groups/renumber", (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const boardId = uuidParam(c, "board_id");
  const positions = ctx.db.tx(() => new BoardService(ctx, act).renumberGroups(requireBoard(ctx, boardId, act, { write: true })));
  return c.json({ positions });
});

/** Reset row positions to 1..n, keeping their order. Returns positions only for rows the caller can see. */
router.post("/boards/:board_id/rows/renumber", (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const boardId = uuidParam(c, "board_id");
  const board = requireBoard(ctx, boardId, act, { write: true });
  let positions = ctx.db.tx(() => new BoardService(ctx, act).renumberRows(board));
  const gate = rowGate(ctx, board, act);
  if (gate) {
    const rows = ctx.db.all<Row>("row", `SELECT ${ROW_COLUMNS} FROM "row" WHERE board_id = ? AND deleted_at IS NULL`, board.id);
    const visible = gate.allows(ctx, rows);
    positions = Object.fromEntries(Object.entries(positions).filter(([k]) => visible.has(k)));
  }
  return c.json({ positions });
});

router.delete("/boards/:board_id/groups/:group_id", (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const boardId = uuidParam(c, "board_id");
  const groupId = uuidParam(c, "group_id");
  ctx.db.tx(() => {
    const board = requireBoard(ctx, boardId, act, { write: true });
    const svc = new BoardService(ctx, act);
    svc.deleteGroup(board, svc.getGroup(board, groupId));
  });
  return c.json({ ok: true });
});

// ── views ──
/** Members granted only some views can't change views: editing a granted view's filters would widen their access. */
function viewsEditable(ctx: Ctx, board: Board, act: Actor): void {
  if (visibleViews(ctx, board, act) !== null) throw new Forbidden("You only have access to some views of this board");
}

const ViewIn = z.object({ name: z.string().nullable().optional(), type: z.string().nullable().optional(), config: z.record(z.string(), z.any()).nullable().optional() });

router.post("/boards/:board_id/views", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const boardId = uuidParam(c, "board_id");
  const b = await body(c, ViewIn);
  const v = ctx.db.tx(() => {
    const board = requireBoard(ctx, boardId, act, { write: true });
    viewsEditable(ctx, board, act);
    return new BoardService(ctx, act).saveView(board, null, { name: b.name, config: b.config, type: b.type });
  });
  return c.json(viewDict(v), 201);
});

router.post("/boards/:board_id/views/reorder", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const boardId = uuidParam(c, "board_id");
  const b = await body(c, ReorderIn);
  ctx.db.tx(() => {
    const board = requireBoard(ctx, boardId, act, { write: true });
    viewsEditable(ctx, board, act);
    new BoardService(ctx, act).reorderViews(board, b.ids);
  });
  return c.json({ ok: true });
});

function viewAndBoard(ctx: Ctx, viewId: string, act: Actor): [View, Board] {
  const v = ctx.db.get<View>("board_view", viewId);
  if (!v) throw new NotFound("View not found");
  const board = requireBoard(ctx, v.board_id, act, { write: true });
  viewsEditable(ctx, board, act);
  return [v, board];
}

router.patch("/views/:view_id", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const viewId = uuidParam(c, "view_id");
  const b = await body(c, ViewIn);
  const v = ctx.db.tx(() => {
    const [view, board] = viewAndBoard(ctx, viewId, act);
    return new BoardService(ctx, act).saveView(board, view, { name: b.name, config: b.config, type: b.type });
  });
  return c.json(viewDict(v));
});

router.delete("/views/:view_id", (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const viewId = uuidParam(c, "view_id");
  ctx.db.tx(() => {
    const [view, board] = viewAndBoard(ctx, viewId, act);
    new BoardService(ctx, act).deleteView(board, view);
  });
  return c.json({ ok: true });
});
