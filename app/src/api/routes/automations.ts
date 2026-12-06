/** api/routes/automations.py, mounted at /api/v1. */
import { Hono } from "hono";
import { z } from "zod";
import { ACTIONS, extensions } from "../../automations/actions";
import * as columns from "../../automations/columns";
import { BRANCH, type Step, runAutomation, validateDefinition, walkSteps } from "../../automations/engine";
import * as schedule from "../../automations/schedule";
import { TRIGGERS } from "../../automations/triggers";
import type { Ctx } from "../../ctx";
import { nowIso, uuid } from "../../db/sql";
import type { Automation, AutomationRun, Board, Group, Notebook } from "../../models";
import { boardScope, notebookScope, requireBoard, requireNotebook } from "../../services/access";
import type { Actor } from "../../services/actor";
import { Invalid, NotFound } from "../../services/errors";
import { AUTOMATION_TEST, domainEvent } from "../../services/events";
import { isUuid } from "../../services/refs";
import { getRow } from "../../services/rows";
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

router.get("/boards/:board_id/automations", (c) => {
  const ctx = c.get("ctx");
  const boardId = uuidParam(c, "board_id");
  requireBoard(ctx, boardId, actorOf(c));
  const autos = ctx.db.all<Automation>("automation", "SELECT * FROM automation WHERE board_id = ? ORDER BY created_at, rowid", boardId);
  const steps = columns.shown(ctx, boardId, ...autos.map((a) => a.actions));
  return c.json(autos.map((a, i) => out(a, steps[i])));
});

router.post("/boards/:board_id/automations", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const boardId = uuidParam(c, "board_id");
  const b = await body(c, AutomationIn);
  const a = ctx.db.tx(() => {
    const board = requireBoard(ctx, boardId, act, { write: true });
    const trigger = validateDefinition(b.trigger, b.actions, b.conditions);
    checkTargets(ctx, board, b.actions, act, trigger);
    const now = nowIso();
    const a: Automation = {
      id: uuid(), board_id: boardId, name: b.name.trim() || defaultName(b.actions), enabled: b.enabled, trigger, conditions: b.conditions,
      actions: columns.stored(ctx, boardId, b.actions), created_by: act.user_id, run_count: 0, last_run_at: null, next_run_at: null,
      created_at: now, updated_at: now,
    };
    a.next_run_at = schedule.nextFor(a);
    ctx.db.insert("automation", a);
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
    extensions.checkStep(ctx, board, a, cls.settings, act, { writes: cls.writes });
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

function get(ctx: Ctx, automationId: string, act: Actor, write = true): Automation {
  const a = ctx.db.get<Automation>("automation", automationId);
  if (!a) throw new NotFound("Automation not found");
  requireBoard(ctx, a.board_id, act, { write });
  return a;
}

router.patch("/automations/:automation_id", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const id = uuidParam(c, "automation_id");
  const data = await body(c, AutomationPatch);
  const a = ctx.db.tx(() => {
    const a = get(ctx, id, act);
    // Only the keys the caller sent change (pydantic's exclude_unset).
    if ("name" in data) a.name = (data.name || "").trim() || defaultName((data.actions as Step[] | null | undefined) || a.actions);
    if ("enabled" in data && data.enabled !== null && data.enabled !== undefined) a.enabled = data.enabled;
    if ("trigger" in data) a.trigger = data.trigger as Record<string, any>;
    if ("conditions" in data) a.conditions = data.conditions ?? [];
    if ("actions" in data) a.actions = data.actions as Step[];
    a.trigger = validateDefinition(a.trigger, a.actions, a.conditions);
    if ("trigger" in data || "enabled" in data) a.next_run_at = schedule.nextFor(a);
    if ("actions" in data || "trigger" in data) {
      const board = ctx.db.get<Board>("board", a.board_id)!;
      checkTargets(ctx, board, a.actions, act, a.trigger);
    }
    if ("actions" in data) a.actions = columns.stored(ctx, a.board_id, a.actions);
    ctx.db.update("automation", {
      name: a.name, enabled: a.enabled, trigger: a.trigger, conditions: a.conditions, actions: a.actions, updated_at: nowIso(),
    }, "id = ?", a.id);
    // `update` skips nothing here on purpose: a schedule that was switched off loses its next time.
    ctx.db.run("UPDATE automation SET next_run_at = ? WHERE id = ?", a.next_run_at, a.id);
    return a;
  });
  return c.json(shown(ctx, a));
});

router.delete("/automations/:automation_id", (c) => {
  const ctx = c.get("ctx");
  const id = uuidParam(c, "automation_id");
  ctx.db.tx(() => {
    const a = get(ctx, id, actorOf(c));
    ctx.db.run("DELETE FROM automation WHERE id = ?", a.id);
  });
  return c.json({ ok: true });
});

const RunsQuery = z.object({ limit: z.coerce.number().int().default(50) });

router.get("/automations/:automation_id/runs", (c) => {
  const ctx = c.get("ctx");
  const id = uuidParam(c, "automation_id");
  const q = query(c, RunsQuery);
  get(ctx, id, actorOf(c), false);
  const runs = ctx.db.all<AutomationRun>("automation_run", "SELECT * FROM automation_run WHERE automation_id = ? ORDER BY id DESC LIMIT ?",
    id, Math.max(0, Math.min(q.limit, 500)));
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
  const row = getRow(ctx, q.row_id.toLowerCase());
  if (!row || row.board_id !== a.board_id) throw new Invalid("Row is not on this automation's board");
  const board = ctx.db.get<Board>("board", a.board_id)!;
  const event = domainEvent({ type: AUTOMATION_TEST, workspace_id: board.workspace_id, board_id: a.board_id, row_id: row.id, actor: act });
  const run = await runAutomation(ctx, a.id, event);
  return c.json({ id: run.id, status: run.status, log: run.log, error: run.error });
});
