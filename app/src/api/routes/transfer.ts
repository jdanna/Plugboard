/** api/routes/transfer.py, mounted at /api/v1. Import (spreadsheets into a new or existing board, boards from monday.com,
 *  boards from an integration's records) and export (a board as CSV, XLSX, or text for its PDF). */
import { Hono } from "hono";
import { z } from "zod";
import type { Ctx } from "../../ctx";
import { fieldType } from "../../fields";
import { FormulaError } from "../../formula/values";
import * as connections from "../../integrations/connections";
import * as integrationImports from "../../integrations/imports";
import { getProvider } from "../../integrations/registry";
import type { Board, Field, Group, IntegrationConnection, View } from "../../models";
import { SHARED } from "../../models";
import { requireBoard, requireWorkspace, rowGate, visibleViews } from "../../services/access";
import type { Actor } from "../../services/actor";
import { BoardService } from "../../services/boards";
import { Conflict, Invalid, NotFound, ServiceError } from "../../services/errors";
import { type ExcelCell, excelValue, toCsv, toXlsx } from "../../services/exports";
import { boardFields } from "../../services/fields";
import { GROUP_TOKEN } from "../../services/filters";
import { MAX_IMPORT_BYTES, importRows, readSheets } from "../../services/imports";
import { MAX_BOARD_ROWS } from "../../services/limits";
import { listBoards, startImport } from "../../services/monday/importer";
import { allRuns, getRun, runOut } from "../../services/monday/runs";
import { check as rateLimit } from "../../services/ratelimit";
import type { HonoEnv } from "../app";
import { actorOf, largeBodyTurn, noteItemsRead } from "../deps";
import { body, uuidParam } from "../validate";
import { uploadForm } from "./files";
import { MAX_ROWS_PAGE, queryRows, tzField, uuidStr } from "./rows";

export const router = new Hono<HonoEnv>();
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

// ── request bodies (api/schemas.py) ──
const optUuid = uuidStr.nullable().optional();
const dicts = z.array(z.record(z.string(), z.any()));
const ImportBoardIn = z.object({ name: z.string().min(1).max(200), folder_id: optUuid, visibility: z.enum(["workspace", "private"]).default(SHARED) });
/** Where one source column goes: `field` (an existing column, `field_id`), `primary` (the board's primary column; on a
 *  new board `name` renames it), `new` (a column made with `name` and `type`), `group` (the item's group, by name;
 *  missing groups are created) or `skip`. */
const ImportColumnIn = z.object({
  target: z.enum(["skip", "field", "primary", "new", "group"]).default("skip"),
  field_id: optUuid,
  name: z.string().max(200).nullable().optional(),
  type: z.string().nullable().optional(),
});
const ImportIn = z.object({
  board_id: optUuid,
  board: ImportBoardIn.nullable().optional(),
  group_id: optUuid,
  columns: z.array(ImportColumnIn).max(200),
  rows: z.array(z.array(z.any())).max(MAX_BOARD_ROWS),
});
const MondayKeyIn = z.object({ api_key: z.string().min(1).max(4000) });
const MondayImportIn = MondayKeyIn.extend({
  board_ids: z.array(z.string().regex(/^\d{1,20}$/)).min(1).max(50),
  folder_id: optUuid,
  include_files: z.boolean().default(true),
});
const short = z.string().max(100);
const IntegrationImportIn = z.object({
  import: short.optional(),
  kind: short.optional(),
  statuses: z.array(short).max(50).nullable().optional(),
  since: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  /** When the day `since` starts where the reader is (their local midnight, an ISO time with its zone). Providers that
   *  read times use it; without it the day starts at UTC midnight. */
  since_at: z.string().max(40).nullable().optional(),
  active: z.boolean().default(false),
  fields: z.array(short).max(100).default([]),
  group_by: short.nullable().optional(),
  child: short.nullable().optional(),
  child_fields: z.array(short).max(100).default([]),
  related: z.array(short).max(20).default([]),
  add_new: z.boolean().default(false),
  keep_groups: z.boolean().default(false),
  name_field: short.nullable().optional(),
  folder: z.string().max(1000).nullable().optional(),
  ids: z.array(z.string().min(1).max(200)).min(1).max(integrationImports.MAX_IDS).nullable().optional(),
  recursive: z.boolean().default(true),
  /** The provider's own filters (`extra_filters` of the import in /meta): key → the chosen values, or one value. */
  extra_filters: z.record(short, z.union([z.string().max(200), z.array(z.string().max(200)).max(integrationImports.MAX_FILTER_VALUES)]))
    .refine((o) => Object.keys(o).length <= 20, { message: "Too many filters" }).nullable().optional(),
  board: ImportBoardIn.nullable().optional(),
  board_id: optUuid,
}).refine((b) => (b.import ?? b.kind) !== undefined, { message: "Field required", path: ["import"] });
const ExportIn = z.object({
  format: z.enum(["csv", "xlsx", "table"]).default("csv"),
  view_id: optUuid,
  columns: z.array(z.string()).max(500).nullable().optional(),
  filters: dicts.default([]),
  sort: dicts.default([]),
  /** The board page's search text: with it, the export holds only the items that the page shows. */
  q: z.string().max(500).nullable().optional(),
  tz: tzField,
});

/** Read a CSV or XLSX file: each sheet's columns (with a suggested type) and rows. Nothing is stored. */
router.post("/workspaces/:workspace_id/import/preview", async (c) => {
  const ctx = c.get("ctx");
  requireWorkspace(ctx, uuidParam(c, "workspace_id"), actorOf(c), "member");
  // `uploadForm` refuses a body that does not declare its length (411) or that is over the upload limit.
  const { file } = await uploadForm(c);
  const data = new Uint8Array(await file.slice(0, MAX_IMPORT_BYTES + 1).arrayBuffer());
  const name = file.name || "";
  const sheets = await readSheets(name, data);
  return c.json({ filename: name, sheets: sheets.map((s) => s.describe()) });
});

/** Add one item per row, all or nothing (values a column won't take are left out and listed). */
router.post("/workspaces/:workspace_id/import", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const workspaceId = uuidParam(c, "workspace_id");
  // Up to 32 MB of JSON in memory: one such body at a time.
  await largeBodyTurn(c);
  const b = await body(c, ImportIn);
  return c.json(ctx.db.tx(() => {
    requireWorkspace(ctx, workspaceId, act, "member");
    if (!b.board_id === !b.board) throw new Invalid("Give either board_id (an existing board) or board (a new one)");
    let board: Board;
    if (b.board_id) {
      board = requireBoard(ctx, b.board_id, act, { write: true });
      if (board.workspace_id !== workspaceId || board.kind !== "board") throw new NotFound("Board not found");
    } else {
      board = new BoardService(ctx, act).create(workspaceId, b.board!.name, { template: "blank", visibility: b.board!.visibility, folderId: b.board!.folder_id });
    }
    const targets = b.columns.map((col) => ({ kind: col.target, fieldId: col.field_id, name: col.name, type: col.type }));
    return importRows(ctx, act, board, targets, b.rows, { newBoard: Boolean(b.board), groupId: b.group_id });
  }));
});

// monday.com: read-only (services/monday/client.ts). The list of boards uses the key for the request and forgets it.
// An import keeps the key sealed while its job runs, and deletes it when the import ends or fails.
const MONDAY_PER_MINUTE = 20;

/** The boards a monday.com API key can see, to choose from. Nothing on monday.com changes, and the key isn't kept. */
router.post("/workspaces/:workspace_id/import/monday/boards", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const workspaceId = uuidParam(c, "workspace_id");
  const b = await body(c, MondayKeyIn);
  requireWorkspace(ctx, workspaceId, act, "member");
  rateLimit(ctx, `monday:${act.user_id}`, MONDAY_PER_MINUTE);
  return c.json(await listBoards(b.api_key));
});

/** People with an import running in this isolate (`<tenant>:<user>`): one at a time each. */
const importing = new Set<string>();
type Progress = (message: string, done?: number | null, total?: number | null) => void;

/** Runs an integration import (`work`, which does its writes in one transaction of its own) in the background and
 *  answers as it goes (NDJSON: `progress` lines, then `done` with what `work` returned, or `error`). It carries on if the
 *  page goes away. One such import per person at a time. Live messages and queued jobs of the import go out when it
 *  ends well (the request itself has long been answered by then). The monday.com import does not use this: it is a job. */
function stream(ctx: Ctx, act: Actor, source: string, work: (progress: Progress) => Promise<Record<string, unknown>>): Response {
  const who = `${ctx.tenant.id}:${act.user_id}`;
  if (importing.has(who)) throw new Conflict("An import is already running; wait for it to finish");
  importing.add(who);
  const enc = new TextEncoder();
  let out: ReadableStreamDefaultController<Uint8Array> | null = null;
  const lines = new ReadableStream<Uint8Array>({
    start(controller) {
      out = controller;
    },
    cancel() {
      out = null; // the page went away: the import carries on
    },
  });
  const send = (event: Record<string, unknown>): void => {
    try {
      out?.enqueue(enc.encode(JSON.stringify(event) + "\n"));
    } catch {
      out = null;
    }
  };
  const run = async (): Promise<void> => {
    const live = ctx.live.length;
    try {
      // Not in this turn: the response starts first, and the request's own bookkeeping is done.
      await new Promise((resolve) => setTimeout(resolve, 0));
      const result = await work((message, done = null, total = null) => send({ type: "progress", message, done, total }));
      ctx.owner.afterRequest(ctx);
      send({ type: "done", ...result });
    } catch (e) {
      ctx.live.length = Math.min(ctx.live.length, live); // nothing was written: nothing to announce
      if (e instanceof ServiceError) send({ type: "error", message: e.message });
      else {
        console.error(`${source} import failed`, e);
        send({ type: "error", message: "The import failed. Nothing was added; try again." });
      }
    } finally {
      importing.delete(who);
      try {
        out?.close();
      } catch {
        /* already closed */
      }
    }
  };
  ctx.waitUntil(run());
  return new Response(lines, { headers: { "Content-Type": "application/x-ndjson", "Cache-Control": "no-store", "X-Accel-Buffering": "no" } });
}

/** Start an import: each monday.com board as a new board, all or nothing (groups, items, subitems, columns, files, and
 *  updates as comments; connections between boards imported together connect the new boards). Nothing on monday.com
 *  changes. The import is a job (services/monday/importer.ts): the answer is the run (202), and the page polls it. The
 *  import carries on if the page goes away. One import per person at a time. */
router.post("/workspaces/:workspace_id/import/monday", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const workspaceId = uuidParam(c, "workspace_id");
  const b = await body(c, MondayImportIn);
  requireWorkspace(ctx, workspaceId, act, "member");
  rateLimit(ctx, `monday:${act.user_id}`, MONDAY_PER_MINUTE);
  const run = await startImport(ctx, act, workspaceId, b.api_key, b.board_ids, { folderId: b.folder_id, includeFiles: b.include_files });
  return c.json(runOut(run), 202);
});

/** The caller's monday.com imports into this workspace, the newest first: the one that runs, or the result of the last
 *  one. A person's next import deletes the earlier runs. */
router.get("/workspaces/:workspace_id/import/monday/runs", (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const workspaceId = uuidParam(c, "workspace_id");
  requireWorkspace(ctx, workspaceId, act, "member");
  return c.json(allRuns(ctx).filter((r) => r.status && r.workspace === workspaceId && r.user === act.user_id).map(runOut));
});

/** One monday.com import of the caller: its step and progress while it runs, then its results, or its error. A failed
 *  import removes what it made; `undone` says when that is complete. */
router.get("/workspaces/:workspace_id/import/monday/runs/:run_id", (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const workspaceId = uuidParam(c, "workspace_id");
  requireWorkspace(ctx, workspaceId, act, "member");
  const run = getRun(ctx, uuidParam(c, "run_id"));
  if (!run || !run.status || run.workspace !== workspaceId || run.user !== act.user_id) throw new NotFound("Import not found");
  return c.json(runOut(run));
});

// Integrations: boards from a connection's records (src/integrations/imports.ts), reading the service only.
const INTEGRATION_IMPORTS_PER_MINUTE = 20;

/** The connection (one the caller may build on), the import as asked for, and the existing board it goes into, if any. */
function integrationImport(ctx: Ctx, workspaceId: string, connectionId: string, b: z.infer<typeof IntegrationImportIn>,
  act: Actor): [IntegrationConnection, integrationImports.Choice, Board | null] {
  requireWorkspace(ctx, workspaceId, act, "member");
  rateLimit(ctx, `iimport:${act.user_id}`, INTEGRATION_IMPORTS_PER_MINUTE);
  const conn = connections.forWorkspace(ctx, workspaceId, connectionId);
  connections.checkUsable(ctx, conn, act);
  connections.requirePlan(ctx, conn.provider);
  const provider = getProvider(conn.provider);
  const choice = integrationImports.choose(provider, (b.import ?? b.kind)!, {
    statuses: b.statuses, since: b.since, sinceAt: b.since_at, active: b.active, fields: b.fields, groupBy: b.group_by, child: b.child,
    childFields: b.child_fields, related: b.related, addNew: b.add_new, keepGroups: b.keep_groups, nameField: b.name_field,
    folder: b.folder, recursive: b.recursive, ids: b.ids, extra: b.extra_filters,
  });
  let board: Board | null = null;
  if (b.board_id) {
    board = requireBoard(ctx, b.board_id, act, { write: true });
    if (board.workspace_id !== workspaceId || board.kind !== "board") throw new NotFound("Board not found");
    if (!integrationImports.recordColumn(boardFields(ctx, board.id), conn, choice.spec.entity)) {
      throw new Invalid(`“${board.name}” has no column linking ${choice.spec.label.toLowerCase()} from “${conn.name}”`);
    }
  }
  return [conn, choice, board];
}

/** About how many records the import would bring in, and the first few. Reads the service; nothing is stored. */
router.post("/workspaces/:workspace_id/import/integrations/:connection_id/preview", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const workspaceId = uuidParam(c, "workspace_id"), connectionId = uuidParam(c, "connection_id");
  const b = await body(c, IntegrationImportIn);
  const [conn, choice] = integrationImport(ctx, workspaceId, connectionId, b, act);
  return c.json(await integrationImports.preview(ctx, conn, choice));
});

/** A board from the connection's records, as one of its provider's imports makes it (or more items on a board with a
 *  column linking the same kind of record), all or nothing. The service is only read. Answers as it goes, like the
 *  monday.com import (NDJSON: `progress`, then `done` with `result`, or `error`). */
router.post("/workspaces/:workspace_id/import/integrations/:connection_id", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const workspaceId = uuidParam(c, "workspace_id"), connectionId = uuidParam(c, "connection_id");
  const b = await body(c, IntegrationImportIn);
  const [conn, choice, board] = integrationImport(ctx, workspaceId, connectionId, b, act);
  if (!board && !b.board) throw new Invalid("Give either board_id (an existing board) or board (a new one)");
  const connId = conn.id, boardId = board ? board.id : null;
  return stream(ctx, act, conn.name, async (progress) => {
    // Read again: the request that asked is over by now.
    const now = connections.getConnection(ctx, connId);
    if (!now) throw new NotFound("Connection not found");
    const target = boardId ? ctx.db.get<Board>("board", boardId) ?? null : null;
    const fresh = b.board;
    return {
      result: await integrationImports.run(ctx, act, now, choice, {
        board: target, name: fresh ? fresh.name : "", folderId: fresh ? fresh.folder_id ?? null : null, visibility: fresh ? fresh.visibility : null, progress,
      }),
    };
  });
});

/** A board's items as a file: a view's (its filters, sort and shown columns), chosen columns and filters, or everything.
 *  Subitems aren't included. */
router.post("/boards/:board_id/export", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const boardId = uuidParam(c, "board_id");
  const b = await body(c, ExportIn);
  const board = requireBoard(ctx, boardId, act);
  const valued = boardFields(ctx, board.id).filter((f) => fieldType(f).hasValue);
  const grouped = board.kind === "board";
  let title = board.name;
  let filters = b.filters, sort = b.sort;
  let columns: (Field | string)[];
  if (b.view_id) {
    const view = ctx.db.get<View>("board_view", b.view_id);
    const allowed = visibleViews(ctx, board, act);
    if (!view || view.board_id !== board.id || (allowed !== null && !allowed.has(view.id))) throw new NotFound("View not found");
    const cfg = view.config ?? {};
    const hidden = new Set(((cfg.hidden as unknown[]) || []).map(String));
    columns = [...valued.filter((f) => f.is_primary || !hidden.has(f.id)), ...(grouped ? [GROUP_TOKEN] : [])];
    filters = cfg.filters || [];
    sort = cfg.sort || [];
    title = `${board.name} - ${view.name}`;
  } else if (b.columns) {
    const byId = new Map<string, Field | string>(valued.map((f) => [f.id, f]));
    if (grouped) byId.set(GROUP_TOKEN, GROUP_TOKEN);
    columns = [...new Set(b.columns)].filter((x) => byId.has(x)).map((x) => byId.get(x)!);
  } else columns = [...valued, ...(grouped ? [GROUP_TOKEN] : [])];
  if (!columns.length) throw new Invalid("Choose at least one column");

  const [rows, g] = queryRows(ctx, board, { filters, sort, q: b.q || null, limit: MAX_ROWS_PAGE, tz: b.tz }, rowGate(ctx, board, act));
  noteItemsRead(ctx, rows.length);
  const groups = grouped ? ctx.db.all<Group>("board_group", "SELECT * FROM board_group WHERE board_id = ? ORDER BY position", board.id) : [];
  const groupNames = new Map(groups.map((gr) => [gr.id, gr.name]));
  const headers = columns.map((col) => (typeof col === "string" ? "Group" : col.name));
  const groupOf = (groupId: string | null): string => (groupId ? groupNames.get(groupId) ?? "" : "");

  if (b.format === "xlsx") {
    const cells: ExcelCell[][] = rows.map((r) => columns.map((col) => {
      if (typeof col === "string") return groupOf(r.group_id);
      let value: unknown;
      try {
        value = g.formulaValue(r, col);
      } catch (e) {
        if (!(e instanceof FormulaError)) throw e;
        value = null; // an erroring formula (or a column reading one) shows its text
      }
      return excelValue(value, g.text(r, col));
    }));
    return download(await toXlsx(title, headers, cells), `${title}.xlsx`, XLSX);
  }
  const texts = rows.map((r) => columns.map((col) => (typeof col === "string" ? groupOf(r.group_id) : g.text(r, col))));
  if (b.format === "table") {
    return c.json({
      title,
      columns: columns.map((col) => (typeof col === "string" ? { id: GROUP_TOKEN, name: "Group", type: "group" } : { id: col.id, name: col.name, type: col.type })),
      groups: groups.map((gr) => ({ id: gr.id, name: gr.name, color: gr.color })),
      rows: rows.map((r, i) => ({ group_id: r.group_id || null, cells: texts[i] })),
    });
  }
  return download(toCsv(headers, texts), `${title}.csv`, "text/csv; charset=utf-8");
});

/** Python's `urllib.parse.quote`: everything but letters, digits and `_.-~/` percent-encoded. */
function quote(s: string): string {
  return encodeURIComponent(s).replace(/[!'()*]/g, (ch) => "%" + ch.charCodeAt(0).toString(16).toUpperCase()).replaceAll("%2F", "/");
}

function download(data: Uint8Array, filename: string, mediaType: string): Response {
  const plain = filename.replace(/[^A-Za-z0-9 ._()-]/g, "_");
  return new Response(data, {
    headers: { "Content-Type": mediaType, "Content-Disposition": `attachment; filename="${plain}"; filename*=UTF-8''${quote(filename)}`, "Cache-Control": "no-store" },
  });
}
