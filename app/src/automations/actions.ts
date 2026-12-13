/** Automation steps (automations/actions.py): registered classes, in the editor's menu order (integrations' follow).
 *
 *  A step's `run` is synchronous database work, which the engine wraps in one transaction (a step that fails leaves
 *  nothing behind). A step that talks to the network sets `static network = true` and returns a promise: the engine then
 *  awaits it without a transaction, and the step keeps its own writes in synchronous stretches (`a.ctx.db.tx`) before and
 *  after its awaits. */
import type { Ctx } from "../ctx";
import { nowIso } from "../db/sql";
import type { Automation, Board, Group, Notebook, Row } from "../models";
import { boardScope, notebookScope } from "../services/access";
import type { Actor } from "../services/actor";
import { BoardService } from "../services/boards";
import { CommentService } from "../services/comments";
import { Invalid } from "../services/errors";
import type { DomainEvent } from "../services/events";
import type { DataGraph } from "../services/graph";
import { moveItems } from "../services/moves";
import { NotebookService } from "../services/notebooks";
import * as refs from "../services/refs";
import { RowService } from "../services/rows";
import { BlockedURL, HIDDEN, SendError, eventPayload, outbound, send } from "../services/webhooks";
import type { TokenContext } from "./tokens";

export type Setting = Record<string, any>;
export type ActionClass = (new (config: Record<string, any>) => Action) & typeof Action;

/** In the editor's menu order (integrations' actions follow). */
export const ACTIONS = new Map<string, ActionClass>();

export function register<T extends ActionClass>(cls: T): T {
  ACTIONS.set(cls.key, cls);
  return cls;
}

/** Thrown by an action to end the run early without failing; `result` goes in the run log with the reason. */
export class StopAutomation extends Error {
  readonly result: Record<string, unknown>;
  constructor(message: string, result: Record<string, unknown> = {}) {
    super(message);
    this.result = result;
  }
}

export interface ActionContext {
  /** The request context (the original's `session`). */
  ctx: Ctx;
  automation: Automation;
  actor: Actor;
  event: DomainEvent;
  row: Row;
  board: Board;
  tokens: TokenContext;
  graph: DataGraph;
  outputs: Record<string, unknown>;
  /** The subitem that started the run (subitem triggers), as it is now; null once it's deleted. */
  subitem: Row | null;
}

/** What other modules add to steps without this one importing them (they import this module, not the reverse). */
export const extensions: {
  /** integrations/automations `check_step`: steps and triggers on integration records need record columns on the board
   *  and connections the saver may use. Called for every trigger and step when an automation is saved. `subitems`: a
   *  subitem starts the automation (its trigger's `subitems`), so a remote step may name a record column of the
   *  subitems board. */
  checkStep: (ctx: Ctx, board: Board, step: Record<string, any>, settings: Setting[], actor: Actor, opts: { writes?: boolean; subitems?: boolean }) => void;
} = {
  checkStep: () => {},
};

export class Action {
  static key = "";
  static label = "";
  static description = "";
  static settings: Setting[] = [];
  /** Acts on the subitem that started the run: only for subitem triggers (checked on save). */
  static subitem = false;
  /** Tokens the step sets for the steps after it (`{$ssh.output}` → label): `run` puts their values in `a.outputs`. Every
   *  declared one reads as empty until a step sets it, and /meta lists them with the step so the editor offers them after one. */
  static outputs: Record<string, string> = {};
  /** Changes something in a connected service (integrations' steps; `extensions.checkStep` reads it). */
  static writes = false;
  /** `run` awaits network I/O: the engine doesn't wrap it in a transaction (see the module comment). */
  static network = false;

  readonly config: Record<string, any>;
  constructor(config: Record<string, any> | null | undefined) {
    this.config = config ?? {};
  }

  get cls(): ActionClass {
    return this.constructor as ActionClass;
  }

  static describe(): Record<string, unknown> {
    return { key: this.key, label: this.label, description: this.description, settings: this.settings, subitem: this.subitem };
  }

  static validate(config: Record<string, any>): void {
    for (const s of this.settings) {
      const v = config[s.key];
      if (s.required && (v === null || v === undefined || v === "" || (Array.isArray(v) && !v.length))) {
        throw new Invalid(`${this.label}: '${s.label}' is required`);
      }
    }
  }

  run(_a: ActionContext): Record<string, unknown> | Promise<Record<string, unknown>> {
    throw new Error("Not implemented");
  }

  renderValues(a: ActionContext, values: Record<string, unknown> | null | undefined): Record<string, unknown> {
    return Object.fromEntries(Object.entries(values ?? {}).map(([k, v]) => [k, a.tokens.render(v)]));
  }
}

const rows = (a: ActionContext) => new RowService(a.ctx, a.actor);

export class SetField extends Action {
  static key = "set_field";
  static label = "Change a column";
  static description = "Set a column on the row. The value may use {tokens}; leave empty to clear.";
  static settings: Setting[] = [
    { key: "field_id", type: "field", label: "Column", required: true },
    { key: "value", type: "template", label: "Value" },
  ];

  run(a: ActionContext) {
    const value = a.tokens.render(this.config.value);
    const changes = rows(a).update(a.row, { [String(this.config.field_id)]: value });
    return { changed: changes.map((c) => c.field.name), value };
  }
}
register(SetField);

/** What a step that acts on the subitem says when the run has none. */
export const NO_SUBITEM = "No subitem: it was deleted, or the item has none";

export class SetSubitemField extends Action {
  static key = "set_subitem_field";
  static label = "Change a subitem column";
  static description = "Set a column on the subitem that started the run. The value may use {tokens} (the item's columns, {$subitem[Column]}); leave empty to clear.";
  static subitem = true;
  static settings: Setting[] = [
    { key: "field_id", type: "subitem_field", label: "Subitem column", required: true, editable: true },
    { key: "value", type: "template", label: "Value" },
  ];

  run(a: ActionContext) {
    const sub = a.subitem;
    if (!sub) throw new Invalid(NO_SUBITEM);
    const f = a.graph.field(this.config.field_id);
    if (!f || f.board_id !== sub.board_id) throw new Invalid("Subitem column no longer exists");
    const value = a.tokens.render(this.config.value);
    const changes = rows(a).update(sub, { [f.id]: value });
    return { subitem: sub.id, changed: changes.map((c) => c.field.name), value };
  }
}
register(SetSubitemField);

export class SetLinkedField extends Action {
  static key = "set_linked_field";
  static label = "Change a column on connected rows";
  static description = "For every row linked through a Connection, set one of its columns.";
  static settings: Setting[] = [
    { key: "connection_field_id", type: "connection_field", label: "Connection", required: true },
    { key: "field_id", type: "linked_field", label: "Column on the connected board", required: true },
    { key: "value", type: "template", label: "Value" },
  ];

  run(a: ActionContext) {
    const conn = a.graph.field(this.config.connection_field_id);
    if (!conn) throw new Invalid("Connection column no longer exists");
    const value = a.tokens.render(this.config.value);
    const updated: string[] = [];
    const rs = rows(a);
    for (const linked of a.graph.linkedRows(conn, a.row)) {
      rs.update(linked, { [String(this.config.field_id)]: value });
      updated.push(linked.id);
    }
    return { updated_rows: updated, value };
  }
}
register(SetLinkedField);

export class MoveToGroup extends Action {
  static key = "move_to_group";
  static label = "Move row to group";
  static settings: Setting[] = [{ key: "group_id", type: "group_here", label: "Group", required: true }];

  run(a: ActionContext) {
    const g = a.ctx.db.get<Group>("board_group", String(this.config.group_id).toLowerCase());
    if (!g || g.board_id !== a.row.board_id) throw new Invalid("Group not found on this row's board");
    rows(a).update(a.row, {}, { groupId: g.id });
    return { group: g.name };
  }
}
register(MoveToGroup);

/** A step's other board, as it is now: checked when the automation was saved, but it may be trashed or moved since,
 *  and either board's visibility may have changed. */
export function targetBoard(a: ActionContext, boardId: unknown): Board {
  const board = a.ctx.db.get<Board>("board", String(boardId).toLowerCase());
  if (!board || board.deleted_at !== null || board.workspace_id !== a.board.workspace_id || board.kind !== "board") {
    throw new Invalid("Target board not found");
  }
  if (boardScope(a.ctx, board) !== boardScope(a.ctx, a.board)) throw new Invalid(`“${board.name}” is now visible to different people than this board`);
  return board;
}

/** services/moves.ts MODES */
export const COLUMN_MODES: Record<string, string> = { merge: "Merge fields", add: "Add fields", existing: "Existing fields only" };

export class MoveToBoard extends Action {
  static key = "move_to_board";
  static label = "Move row to board";
  static description = "Moves the row, with its history, comments and subitems, to another board; links to other items end. Merge fields " +
    "fills columns of the same name and adds the rest, Add fields adds a column for each, Existing fields only leaves " +
    "out values the board has no column for. Later actions are skipped.";
  static settings: Setting[] = [
    { key: "board_id", type: "board", label: "Board", required: true, exclude_self: true },
    { key: "group_id", type: "group", label: "Group" },
    { key: "columns", type: "select", label: "Columns", options: Object.keys(COLUMN_MODES), labels: COLUMN_MODES },
  ];

  static validate(config: Record<string, any>): void {
    super.validate(config);
    if (!Object.hasOwn(COLUMN_MODES, config.columns || "merge")) throw new Invalid(`${this.label}: choose how columns move`);
  }

  run(a: ActionContext): Record<string, unknown> {
    const board = targetBoard(a, this.config.board_id);
    if (a.row.parent_row_id !== null) throw new Invalid("Subitems move with their item, not on their own");
    if (board.id === a.row.board_id) throw new Invalid("The row is already on this board");
    const groupId = this.config.group_id ? String(this.config.group_id).toLowerCase() : null;
    const res = moveItems(a.ctx, a.actor, [a.row], board, this.config.columns || "merge", { groupId }) as Record<string, any>;
    const added = (res.columns as Record<string, any>[]).filter((c) => c.action === "add").map((c) => c.target);
    throw new StopAutomation(`Row moved to ${board.name}`, {
      board: board.name, subitems: res.subitems, added_columns: added,
      left_out: (res.problems as Record<string, any>[]).map((p) => `${p.column}: ${p.message}`),
    });
  }
}
register(MoveToBoard);

export class CreateSubitem extends Action {
  static key = "create_subitem";
  static label = "Create a subitem";
  static settings: Setting[] = [{ key: "values", type: "values", label: "Values", board_key: "$subitems" }];

  run(a: ActionContext) {
    const sub = new BoardService(a.ctx, a.actor).subitemsBoard(a.board, true);
    if (!sub) throw new Invalid("This board can't have subitems");
    const created = rows(a).create(sub, this.renderValues(a, this.config.values ?? {}), { parentRowId: a.row.id });
    return { created_row_id: created.id };
  }
}
register(CreateSubitem);

export class CreateRow extends Action {
  static key = "create_row";
  static label = "Create a row on a board";
  static description = "Optionally link it back to this row through a Connection column.";
  static settings: Setting[] = [
    { key: "board_id", type: "board", label: "Board", required: true },
    { key: "values", type: "values", label: "Values", board_key: "board_id" },
    { key: "link_field_id", type: "connection_field", label: "Link via (optional)" },
  ];

  run(a: ActionContext) {
    const board = targetBoard(a, this.config.board_id);
    const rs = rows(a);
    const created = rs.create(board, this.renderValues(a, this.config.values ?? {}));
    if (this.config.link_field_id) rs.update(a.row, { [String(this.config.link_field_id)]: { add: [created.id] } });
    return { created_row_id: created.id };
  }
}
register(CreateRow);

export class AddComment extends Action {
  static key = "add_comment";
  static label = "Post a comment";
  static settings: Setting[] = [{ key: "body", type: "template_long", label: "Comment", required: true, mentions: true }];

  run(a: ActionContext) {
    const body = String(a.tokens.render(this.config.body, { mentions: true }) ?? "");
    new CommentService(a.ctx, a.actor).create(a.row, body);
    return { body };
  }
}
register(AddComment);

/** A step's notebook, as it is now: like `targetBoard`, it must still be seen by the same people as this board, or the
 *  text would show its rows to others. */
function targetNotebook(a: ActionContext, notebookId: unknown): Notebook {
  const nb = a.ctx.db.get<Notebook>("notebook", String(notebookId).toLowerCase());
  if (!nb || nb.deleted_at !== null || nb.workspace_id !== a.board.workspace_id) throw new Invalid("Notebook not found");
  if (notebookScope(a.ctx, nb) !== boardScope(a.ctx, a.board)) throw new Invalid(`“${nb.name}” is now visible to different people than this board`);
  return nb;
}

export class AddToNotebook extends Action {
  static key = "add_to_notebook";
  static label = "Add text to a notebook";
  static description = "Adds the text (Markdown, with {tokens}) at the end of the notebook, optionally with a link to the row.";
  static settings: Setting[] = [
    { key: "notebook_id", type: "notebook", label: "Notebook", required: true },
    { key: "text", type: "template_long", label: "Text", required: true },
    { key: "link_row", type: "toggle", label: "Add a link to the row" },
  ];

  run(a: ActionContext) {
    const nb = targetNotebook(a, this.config.notebook_id);
    let text = String(a.tokens.render(this.config.text) || "").replaceAll("\r\n", "\n").replace(/^\n+|\n+$/g, "");
    if (this.config.link_row) {
      // A one-line entry ends with the row's chip; longer text gets it as a paragraph of its own.
      const sep = text.includes("\n") ? "\n\n" : text.trim() ? " " : "";
      text = `${text}${sep}{{row:${a.row.id}}}`;
    }
    if (!text.trim()) return { notebook: nb.name, text: "", skipped: "The text was empty" };
    // The step acts with every right, so it mustn't put files in front of the notebook's readers (a cell can hold any text).
    if (refs.tokens(text).file.length) throw new Invalid("Automations can't add files or images to a notebook");
    const body = (nb.body ?? "").trimEnd();
    new NotebookService(a.ctx, a.actor).update(nb, { body: body ? `${body}\n\n${text}\n` : `${text}\n` });
    return { notebook: nb.name, text };
  }
}
register(AddToNotebook);

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

/** Render header templates into values HTTP accepts. Surrounding whitespace and line breaks (easy to pick up around a
 *  token, or from a multi-line column) are illegal in a header, and line breaks would let a cell value inject extra
 *  headers, so whitespace runs collapse to one space. Non-ASCII values go out as UTF-8 (`webhooks.send`). */
function renderHeaders(a: ActionContext, raw: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, template] of Object.entries(raw)) {
    const name = String(key).trim();
    if (!name) continue;
    if (!HEADER_NAME.test(name)) throw new Invalid(`Invalid header name '${name}'`);
    out[name] = String(a.tokens.render(template) ?? "").split(/\s+/).filter(Boolean).join(" ");
  }
  return out;
}

export class SendWebhook extends Action {
  static key = "send_webhook";
  static label = "Send a webhook";
  static description = "HTTP request with the row data. Body 'row' sends the full row JSON; 'custom' renders your template.";
  static network = true;
  static outputs: Record<string, string> = {};
  static settings: Setting[] = [
    { key: "url", type: "template", label: "URL", required: true },
    { key: "method", type: "select", label: "Method", options: ["POST", "PUT", "PATCH", "GET", "DELETE"] },
    { key: "headers", type: "keyvalue", label: "Headers" },
    { key: "body_mode", type: "select", label: "Body", options: ["row", "custom"] },
    { key: "body", type: "template_long", label: "Custom body" },
  ];

  async run(a: ActionContext): Promise<Record<string, unknown>> {
    // Everything read from the database first; then the request; then the delivery log.
    const url = String(a.tokens.render(this.config.url) ?? "");
    const method = String(this.config.method || "POST").toUpperCase();
    const headers = renderHeaders(a, this.config.headers ?? {});
    let body: string;
    if (this.config.body_mode === "custom") {
      const tmpl: string = this.config.body || "";
      const looksJson = /^[{[]/.test(tmpl.trim());
      body = String(a.tokens.render(tmpl, { jsonEscape: looksJson }));
      if (!looksJson && !Object.keys(headers).some((k) => k.toLowerCase() === "content-type")) headers["Content-Type"] = "text/plain; charset=utf-8";
    } else {
      const payload = eventPayload(a.ctx, a.event);
      payload.automation = { id: a.automation.id, name: a.automation.name };
      body = JSON.stringify(payload);
    }
    const id = a.ctx.db.insertId("webhook_delivery", { automation_id: a.automation.id, event: a.event.type, url, request_body: body, attempts: 1, status: "pending", created_at: nowIso() });
    const save = (patch: Record<string, unknown>) => a.ctx.db.update("webhook_delivery", patch, "id = ?", id);
    let res;
    try {
      res = await send(url, { method, body, headers, event: a.event.type, depth: a.actor.depth, net: outbound(a.ctx) });
    } catch (e) {
      if (!(e instanceof BlockedURL) && !(e instanceof SendError)) throw e;
      save({ status: "failed", response_body: e instanceof BlockedURL ? `BlockedURL: ${e.message}` : e.message });
      throw new Invalid(`Webhook failed: ${e.message}`);
    }
    // Anyone who can edit the board can build this request, so don't let it read pages on the private network
    // (routers, other containers…): keep the status, drop the body.
    const status = res.status;
    const text = res.public ? res.text : HIDDEN;
    const ok = status >= 200 && status < 300;
    save({ response_status: status, response_body: text, status: ok ? "success" : "failed", delivered_at: nowIso() });
    if (!ok) throw new Invalid(`Webhook returned HTTP ${status}`);
    a.outputs.webhook_response = text;
    return { status, url };
  }
}
register(SendWebhook);

export class DeleteRow extends Action {
  static key = "delete_row";
  static label = "Delete the row";
  static description = "Moves the row to trash. Later actions are skipped.";

  run(a: ActionContext): Record<string, unknown> {
    rows(a).delete(a.row);
    throw new StopAutomation("Row deleted");
  }
}
register(DeleteRow);
