/** api/routes/automations.py, mounted at /api/v1. */
import { Hono } from "hono";
import { z } from "zod";
import { ACTIONS, extensions } from "../../automations/actions";
import * as columns from "../../automations/columns";
import { BRANCH, RUN_LIMIT_TEXT, type Step, runAutomation, validateDefinition, walkSteps } from "../../automations/engine";
import * as schedule from "../../automations/schedule";
import { TRIGGERS } from "../../automations/triggers";
import type { Ctx } from "../../ctx";
import { nowIso, uuid } from "../../db/sql";
import type { Automation, AutomationRun, Board, Group, Notebook, Row } from "../../models";
import { wakeNamed } from "../../integrations/connections";
import * as audit from "../../services/audit";
import { boardScope, isRestricted, notebookScope, requireBoard, requireNotebook, requireRow, visibleViews } from "../../services/access";
import { type Actor, trusted } from "../../services/actor";
import { automationRunAllowed, checkBoardAutomations } from "../../services/entitlements";
import { Conflict, Forbidden, Invalid, NotFound } from "../../services/errors";
import { AUTOMATION_TEST, domainEvent, enqueue } from "../../services/events";
import { getMembership } from "../../services/memberships";
import { isUuid } from "../../services/refs";
import type { HonoEnv } from "../app";
import { actorOf } from "../deps";
import { body, query, uuidParam } from "../validate";

export const router = new Hono<HonoEnv>();

const Dict = z.record(z.string(), z.any());
/** Conditions: a filter list ({field_id, op, value, join}). Steps: [{type, …settings}], a `branch` step last on its list. */
const AutomationIn = z.object({
  name: z.string(),
  enabled: z.boolean().default(true),
  trigger: Dict,
  conditions: z.array(Dict).default([]),
  actions: z.array(Dict),
});
const AutomationPatch = z.object({
  name: z.string().nullable().optional(),
  enabled: z.boolean().nullable().optional(),
  trigger: Dict.nullable().optional(),
  conditions: z.array(Dict).nullable().optional(),
  actions: z.array(Dict).nullable().optional(),
});

/** The longest name of an automation, and the longest text in one of its steps (a template, a body). A saved automation
 *  over a limit keeps working: only a save that brings a new name or text over the limit is refused. */
export const MAX_NAME = 200;
export const MAX_STEP_TEXT = 20_000;

/** Every text in the steps (branches' paths too), deep. */
function stepTexts(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const v of value) stepTexts(v, out);
  else if (value && typeof value === "object") for (const v of Object.values(value)) stepTexts(v, out);
  return out;
}

/** Refuse a name or a step text over the limits, unless the automation held the same text before (`old`). */
export function checkLengths(name: string | null | undefined, actions: unknown, old?: { name: string; actions: unknown }): void {
  if (typeof name === "string" && name.length > MAX_NAME && name !== old?.name) {
    throw new Invalid(`The name of an automation has at most ${MAX_NAME} characters`);
  }
  if (actions === undefined) return;
  const had = new Set(old ? stepTexts(old.actions).filter((t) => t.length > MAX_STEP_TEXT) : []);
  if (stepTexts(actions).some((t) => t.length > MAX_STEP_TEXT && !had.has(t))) {
    throw new Invalid(`A text in a step has at most ${MAX_STEP_TEXT.toLocaleString("en-US")} characters`);
  }
}

/** A PATCH's steps in the stored form (column ids), after `checkLengths` against the stored steps. The stored steps
 *  name columns by id and the client sends names, so both sides are compared in the stored form. */
export function storedChecked(ctx: Ctx, boardId: string, name: string | undefined, actions: Step[] | undefined,
  old: { name: string; actions: unknown }): Step[] | undefined {
  const stored = actions === undefined ? undefined : columns.stored(ctx, boardId, actions);
  checkLengths(name, stored, old);
  return stored;
}

const isSchedule = (trigger: Record<string, any> | null | undefined) => (trigger ?? {}).type === schedule.TRIGGER;

/** `actions` as `columns.shown` gives them: the columns their text names by id, by name. */
function out(a: Automation, actions: Step[]): Record<string, unknown> {
  return {
    id: a.id, board_id: a.board_id, name: a.name, enabled: Boolean(a.enabled), trigger: a.trigger, conditions: a.conditions, actions,
    run_count: a.run_count, last_run_at: a.last_run_at ?? null, next_run_at: a.next_run_at ?? null, created_at: a.created_at ?? null,
  };
}

function shown(ctx: Ctx, a: Automation): Record<string, unknown> {
  return out(a, columns.shown(ctx, a.board_id, a.actions)[0]);
}

/** An automation runs as a trusted actor on every row of its board. A member with restricted access (some pages, or
 *  some views of this board) sees only a part, so that member does not make, change, delete, test or inspect automations. */
export function fullAccess(ctx: Ctx, board: Board, act: Actor): void {
  if (trusted(act)) return;
  const m = act.user_id ? getMembership(ctx, board.workspace_id, act.user_id) : undefined;
  if (isRestricted(m) || visibleViews(ctx, board, act) !== null) {
    throw new Forbidden("Your access to this workspace is limited to some pages or views, so you can't manage automations");
  }
}

/** Whether the caller may change the board's automations: write access to the board, and no restricted access. */
function manages(ctx: Ctx, board: Board, act: Actor): boolean {
  try {
    requireBoard(ctx, board.id, act, { write: true });
    fullAccess(ctx, board, act);
    return true;
  } catch (e) {
    if (e instanceof Forbidden) return false;
    throw e;
  }
}

export const MASK = "••••";

/** A webhook URL with only its scheme and host. Many services keep the secret in the path (Slack, Discord, n8n) or in
 *  the query, and a URL can hold `user:password@`. A URL that does not start with a scheme (a token) becomes MASK. */
export function maskUrl(url: string): string {
  const m = /^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/?#]*@)?([^/?#]*)([\s\S]*)$/.exec(url.trim());
  if (!m) return url ? MASK : url;
  const [, scheme, user, host, rest] = m;
  return `${scheme}${user ? `${MASK}@` : ""}${host}${rest && rest !== "/" ? "/…" : rest}`;
}

/** Steps for a reader who may not change them (a viewer, a member with restricted access). A "Send webhook" step can
 *  hold secrets: its header values (an `Authorization` header) and a custom body are replaced by MASK, and its URL keeps
 *  only the scheme and the host (`maskUrl`). The header names stay. */
export function maskSecrets<T>(steps: T): T {
  if (Array.isArray(steps)) return steps.map(maskSecrets) as unknown as T;
  if (!steps || typeof steps !== "object") return steps;
  const step = Object.fromEntries(Object.entries(steps as Record<string, unknown>).map(([k, v]) => [k, maskSecrets(v)])) as Record<string, any>;
  if (step.type === "send_webhook") {
    if (typeof step.url === "string") step.url = maskUrl(step.url);
    if (step.body_mode === "custom" && typeof step.body === "string" && step.body) step.body = MASK;
    const h = step.headers;
    if (Array.isArray(h)) step.headers = h.map((x) => (Array.isArray(x) ? [x[0], MASK] : x && typeof x === "object" ? { ...x, value: MASK } : MASK));
    else if (h && typeof h === "object") step.headers = Object.fromEntries(Object.keys(h).map((k) => [k, MASK]));
    else if (h !== null && h !== undefined) step.headers = MASK;
  }
  return step as T;
}

router.get("/boards/:board_id/automations", (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const boardId = uuidParam(c, "board_id");
  const board = requireBoard(ctx, boardId, act);
  const autos = ctx.db.all<Automation>("automation", "SELECT * FROM automation WHERE board_id = ? ORDER BY created_at, rowid", boardId);
  const full = manages(ctx, board, act);
  const steps = columns.shown(ctx, boardId, ...autos.map((a) => a.actions));
  return c.json(autos.map((a, i) => out(a, full ? steps[i] : maskSecrets(steps[i]))));
});

router.post("/boards/:board_id/automations", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const boardId = uuidParam(c, "board_id");
  const b = await body(c, AutomationIn);
  const a = ctx.db.tx(() => {
    const board = requireBoard(ctx, boardId, act, { write: true });
    fullAccess(ctx, board, act);
    const trigger = validateDefinition(b.trigger, b.actions, b.conditions);
    checkLengths(b.name.trim(), b.actions);
    checkBoardAutomations(ctx, boardId, { adds: true, addsSchedule: b.enabled && isSchedule(trigger) });
    checkTargets(ctx, board, b.actions, act, trigger);
    const now = nowIso();
    const a: Automation = {
      id: uuid(), board_id: boardId, name: b.name.trim() || defaultName(b.actions), enabled: b.enabled, trigger, conditions: b.conditions,
      actions: columns.stored(ctx, boardId, b.actions), created_by: act.user_id, run_count: 0, last_run_at: null, next_run_at: null,
      created_at: now, updated_at: now,
    };
    a.next_run_at = schedule.nextFor(a);
    ctx.db.insert("automation", a);
    if (a.enabled) wakeNamed(ctx, board.workspace_id, JSON.stringify([a.trigger, a.actions]));
    audit.record(ctx, act, "automation.created", { kind: "automation", id: a.id, label: a.name, workspace_id: board.workspace_id }, { board: board.name, enabled: a.enabled });
    return a;
  });
  return c.json(shown(ctx, a), 201);
});

/** Unnamed automations (API callers; the editor sends its own richer name) are named after their first step. */
function defaultName(actions: Step[] | null | undefined): string {
  const first = (actions?.length ? actions[0] : {}).type;
  const cls = ACTIONS.get(first);
  return cls ? cls.label : first === BRANCH ? "Branch" : "Automation";
}

/** Actions that reach another board or a notebook need access to it, and it must share this board's visibility (and,
 *  `exclude_self`, be another board); a group setting names a group on the step's board. Steps on integration records
 *  need record columns on this board and connections the saver may use (`extensions.checkStep`, which
 *  integrations/automations sets). Branches' paths are checked alike. */
function checkTargets(ctx: Ctx, board: Board, actions: Step[], act: Actor, trigger: Record<string, any> | null = null): void {
  const tcls = trigger ? TRIGGERS.get(trigger.type) : undefined;
  if (trigger && tcls) extensions.checkStep(ctx, board, trigger, tcls.settings, act, {});
  const scope = boardScope(ctx, board);
  for (const a of walkSteps(actions)) {
    const cls = ACTIONS.get(a.type);
    if (!cls) continue;
    // `subitems`: a subitem starts the automation, so a remote step may act on the subitem's record (F12).
    extensions.checkStep(ctx, board, a, cls.settings, act, { writes: cls.writes, subitems: Boolean(tcls?.subitems) });
    for (const s of cls.settings) {
      const v = a[s.key];
      if (s.type === "board" && v) {
        let target: Board;
        try {
          if (!isUuid(String(v))) throw new NotFound("Board not found");
          target = requireBoard(ctx, String(v).toLowerCase(), act);
        } catch (e) {
          if (e instanceof NotFound) throw new Invalid("Target board not found");
          throw e;
        }
        if (s.exclude_self && target.id === board.id) throw new Invalid(`${cls.label}: choose another board`);
        if (boardScope(ctx, target) !== scope) throw new Invalid(`“${target.name}” is visible to different people than this board`);
      }
      if (s.type === "notebook" && v) {
        let nb: Notebook;
        try {
          if (!isUuid(String(v))) throw new NotFound("Notebook not found");
          nb = requireNotebook(ctx, String(v).toLowerCase(), act, { write: true });
        } catch (e) {
          if (e instanceof NotFound) throw new Invalid("Notebook not found");
          throw e;
        }
        if (nb.workspace_id !== board.workspace_id) throw new Invalid("Notebook not found");
        if (notebookScope(ctx, nb) !== scope) throw new Invalid(`“${nb.name}” is visible to different people than this board`);
      }
      if (s.type === "group" && v) {
        const group = isUuid(String(v)) ? ctx.db.get<Group>("board_group", String(v).toLowerCase()) : undefined;
        if (!group || group.board_id !== String(a.board_id ?? "").toLowerCase()) throw new Invalid(`${cls.label}: the group isn't on the chosen board`);
      }
    }
  }
}

/** The automation, for a caller who may change it (`write`) or read its runs. A member with restricted access may do
 *  neither (`fullAccess`). */
function get(ctx: Ctx, automationId: string, act: Actor, write = true): Automation {
  const a = ctx.db.get<Automation>("automation", automationId);
  if (!a) throw new NotFound("Automation not found");
  fullAccess(ctx, requireBoard(ctx, a.board_id, act, { write }), act);
  return a;
}

router.patch("/automations/:automation_id", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const id = uuidParam(c, "automation_id");
  const data = await body(c, AutomationPatch);
  const a = ctx.db.tx(() => {
    const a = get(ctx, id, act);
    const wasOn = a.enabled;
    const before = { name: a.name, actions: a.actions, scheduleOn: Boolean(a.enabled) && isSchedule(a.trigger) };
    // Only the keys the caller sent change (pydantic's exclude_unset).
    if ("name" in data) a.name = (data.name || "").trim() || defaultName((data.actions as Step[] | null | undefined) || a.actions);
    if ("enabled" in data && data.enabled !== null && data.enabled !== undefined) a.enabled = data.enabled;
    if ("trigger" in data) a.trigger = data.trigger as Record<string, any>;
    if ("conditions" in data) a.conditions = data.conditions ?? [];
    if ("actions" in data) a.actions = data.actions as Step[];
    a.trigger = validateDefinition(a.trigger, a.actions, a.conditions);
    const storedActions = storedChecked(ctx, a.board_id, "name" in data ? a.name : undefined, "actions" in data ? a.actions : undefined, before);
    if (!before.scheduleOn && a.enabled && isSchedule(a.trigger)) checkBoardAutomations(ctx, a.board_id, { addsSchedule: true, except: a.id });
    if ("trigger" in data || "enabled" in data) a.next_run_at = schedule.nextFor(a);
    if ("actions" in data || "trigger" in data) {
      const board = ctx.db.get<Board>("board", a.board_id)!;
      checkTargets(ctx, board, a.actions, act, a.trigger);
    }
    if (storedActions) a.actions = storedActions;
    ctx.db.update("automation", {
      name: a.name, enabled: a.enabled, trigger: a.trigger, conditions: a.conditions, actions: a.actions, updated_at: nowIso(),
    }, "id = ?", a.id);
    // `update` skips nothing here on purpose: a schedule that was switched off loses its next time.
    ctx.db.run("UPDATE automation SET next_run_at = ? WHERE id = ?", a.next_run_at, a.id);
    const ws = audit.boardWorkspace(ctx, a.board_id);
    if (a.enabled && ws) wakeNamed(ctx, ws, JSON.stringify([a.trigger, a.actions]));
    const defined = "trigger" in data || "conditions" in data || "actions" in data || "name" in data;
    const what = { kind: "automation", id: a.id, label: a.name, workspace_id: ws };
    if (wasOn !== a.enabled) audit.record(ctx, act, a.enabled ? "automation.turned_on" : "automation.turned_off", what);
    if (defined) audit.record(ctx, act, "automation.changed", what);
    return a;
  });
  return c.json(shown(ctx, a));
});

router.delete("/automations/:automation_id", (c) => {
  const ctx = c.get("ctx");
  const id = uuidParam(c, "automation_id");
  ctx.db.tx(() => {
    const act = actorOf(c);
    const a = get(ctx, id, act);
    ctx.db.run("DELETE FROM automation WHERE id = ?", a.id);
    audit.record(ctx, act, "automation.deleted", { kind: "automation", id: a.id, label: a.name, workspace_id: audit.boardWorkspace(ctx, a.board_id) });
  });
  return c.json({ ok: true });
});

const RunsQuery = z.object({ limit: z.coerce.number().int().min(1).max(500).default(50) });

router.get("/automations/:automation_id/runs", (c) => {
  const ctx = c.get("ctx");
  const id = uuidParam(c, "automation_id");
  const q = query(c, RunsQuery);
  // A run log holds rendered values (webhook bodies, addresses): only a person who may change the automation reads it.
  get(ctx, id, actorOf(c));
  const runs = ctx.db.all<AutomationRun>("automation_run", "SELECT * FROM automation_run WHERE automation_id = ? ORDER BY id DESC LIMIT ?",
    id, q.limit);
  return c.json(runs.map((r) => ({
    id: r.id, row_id: r.row_id ?? null, event: r.event, status: r.status, log: r.log, error: r.error ?? null,
    started_at: r.started_at, finished_at: r.finished_at ?? null,
  })));
});

const TestQuery = z.object({ row_id: z.string().uuid() });

/** Run an automation now against a row (skips the trigger, still checks conditions). Not one transaction: each step
 *  commits on its own, as in a run a trigger starts (automations/engine.ts). */
router.post("/automations/:automation_id/test", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const id = uuidParam(c, "automation_id");
  const q = query(c, TestQuery);
  const a = get(ctx, id, act);
  // `requireRow`: the row must be one the caller may see. A row that is hidden answers like a row that does not exist.
  let row: Row;
  try {
    [row] = requireRow(ctx, q.row_id.toLowerCase(), act);
  } catch (e) {
    if (e instanceof NotFound) throw new Invalid("Row is not on this automation's board");
    throw e;
  }
  if (row.board_id !== a.board_id) throw new Invalid("Row is not on this automation's board");
  const board = ctx.db.get<Board>("board", a.board_id)!;
  const event = domainEvent({ type: AUTOMATION_TEST, workspace_id: board.workspace_id, board_id: a.board_id, row_id: row.id, actor: act });
  const run = await runAutomation(ctx, a.id, event);
  return c.json({ id: run.id, status: run.status, log: run.log, error: run.error });
});

/** "Run now": start a firing of an automation whose trigger is "Manually". It runs the steps on each item that matches
 *  the conditions, as a scheduled firing does (the `run_schedule` job with `manual`). The answer comes when the firing is
 *  queued: the runs show in the run log. One firing at a time: a second click while one runs is refused. */
router.post("/automations/:automation_id/run", (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const id = uuidParam(c, "automation_id");
  ctx.db.tx(() => {
    const a = get(ctx, id, act);
    if (!TRIGGERS.get(String((a.trigger ?? {}).type ?? ""))?.manual) throw new Invalid("Only an automation with the trigger “Manually” runs from its button");
    if (!a.enabled) throw new Invalid("Turn the automation on first");
    if (!automationRunAllowed(ctx)) throw new Invalid(RUN_LIMIT_TEXT);
    const busy = ctx.db.value("SELECT id FROM job WHERE kind = ? AND ref = ? AND status IN ('pending', 'running') LIMIT 1", schedule.JOB, a.id);
    if (busy !== undefined) throw new Conflict("This automation is still running");
    enqueue(ctx, schedule.JOB, { automation_id: a.id, at: nowIso(), manual: true });
  });
  return c.json({ ok: true }, 202);
});
