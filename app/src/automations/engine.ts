/** Matches events to automations and executes them step by step (automations/engine.py).
 *
 *  A run isn't one transaction as in the original: a Durable Object can't hold one across the awaits of network steps.
 *  Each step is its own transaction instead (the original's savepoint per step), so a failed step still leaves nothing
 *  behind, and the steps before it stay, as they did. The run's log row is written when the run starts and completed when
 *  it ends. */
import { edition } from "../edition";
import { automationRunAllowed, countAutomationRun } from "../services/entitlements";
import type { Ctx } from "../ctx";
import { nowIso } from "../db/sql";
import type { Automation, AutomationRun, Board, Row, User } from "../models";
import { type Actor, actor as makeActor } from "../services/actor";
import { Invalid, ServiceError } from "../services/errors";
import type { DomainEvent } from "../services/events";
import { DataGraph } from "../services/graph";
import { getRow } from "../services/rows";
import { ACTIONS, type ActionContext, StopAutomation } from "./actions";
import { checkConditions } from "./conditions";
import { automationZone } from "./schedule";
import { TokenContext } from "./tokens";
import { TRIGGERS } from "./triggers";
import { automationHolder } from "../services/handOver";

/** The loop guard: an event made by an automation `depth` hops from a person starts no automation once it's this deep
 *  (the original's `automation_max_depth`). */
export const MAX_DEPTH = 5;

/** The breadth guard: the most runs that the events of one root event can start. The root event is the event that a
 *  person, the system or a schedule made. Its own runs do not count; the runs of the events that automations made from
 *  it do. Without this limit, k automations that each add a row start about k·(k−1)^4 runs from one event. */
export const MAX_RUNS_PER_EVENT = 500;
export const TOO_MANY_RUNS = `Stopped: too many runs from one event (more than ${MAX_RUNS_PER_EVENT})`;
export const RUN_LIMIT_TEXT = "This month's automation runs for your plan are used up.";
export const ROW_TRASHED = "The item is in the trash, so the run stopped before this step";
export const RUN_INTERRUPTED = "The server stopped during this run. The steps after the last one in the log did not run.";

/** The `_meta` key prefix of the run counter of one root event (`cascadeTurn`). */
export const CASCADE_PREFIX = "automation_cascade:";
/** A counter older than this is removed when a new one starts. */
const CASCADE_KEEP_MS = 24 * 3600_000;

/** Records a skipped run that did nothing. The unique key (automation, event) keeps it to one row: a retry writes
 *  nothing. */
export function recordSkip(ctx: Ctx, automationId: string, e: { id: string; type: string; row_id: string | null }, message: string,
  step = "trigger"): void {
  const now = nowIso();
  ctx.db.run(
    `INSERT OR IGNORE INTO automation_run (automation_id, event_id, row_id, event, status, log, error, started_at, finished_at)
     VALUES (?, ?, ?, ?, 'skipped', ?, ?, ?, ?)`,
    automationId, e.id, e.row_id, e.type, JSON.stringify([{ step, status: "skipped", message }]), message, now, now);
}

/** Counts one run for the root event `root`. Returns "run" while the count is below MAX_RUNS_PER_EVENT, "stop" one time
 *  when it reaches the limit (the caller records one skipped run), and "quiet" after that (the caller records nothing).
 *  Only the events that automations made have a counter, so an event of a person writes nothing here. */
export function cascadeTurn(ctx: Ctx, root: string): "run" | "stop" | "quiet" {
  const key = CASCADE_PREFIX + root;
  const now = Date.now();
  const c = ctx.db.meta<{ n: number; at: number; stopped?: boolean }>(key);
  if (!c) {
    // A new counter: remove the old ones (a range of the primary key, so it reads only these keys).
    ctx.db.run(`DELETE FROM _meta WHERE key >= ? AND key < ? AND json_extract(value, '$.at') < ?`,
      CASCADE_PREFIX, CASCADE_PREFIX.slice(0, -1) + ";", now - CASCADE_KEEP_MS);
    ctx.db.setMeta(key, { n: 1, at: now });
    return "run";
  }
  if (c.n < MAX_RUNS_PER_EVENT) {
    ctx.db.setMeta(key, { ...c, n: c.n + 1 });
    return "run";
  }
  if (c.stopped) return "quiet";
  ctx.db.setMeta(key, { ...c, stopped: true });
  console.warn(`automation runs from event ${root} stopped at ${MAX_RUNS_PER_EVENT}`);
  return "stop";
}

/** A step stopped the run (StopAutomation): no later step runs, on any path. */
class Stopped extends Error {}

/** A branch step sends the run down the first of its paths whose conditions match the row (as it is then), else
 *  `otherwise`. It ends its step list: what follows goes inside its paths. */
export const BRANCH = "branch";
export const MAX_STEPS = 100, MAX_PATHS = 10, MAX_BRANCH_DEPTH = 5;

export type Step = Record<string, any>;

/** A branch's step lists: each path's, then `otherwise` (its index is the number of paths). */
export function branchLanes(step: Step): Step[][] {
  return [...((step.paths as Step[] | undefined) ?? []).map((p) => (p.actions as Step[] | undefined) ?? []), (step.otherwise as Step[] | undefined) ?? []];
}

/** Every action in a step list, through the paths of its branches (branches themselves aren't actions). */
export function* walkSteps(steps: Step[] | null | undefined): Generator<Step> {
  for (const s of steps ?? []) {
    if (s.type === BRANCH) for (const lane of branchLanes(s)) yield* walkSteps(lane);
    else yield s;
  }
}

const isObject = (x: unknown): x is Record<string, any> => Boolean(x) && typeof x === "object" && !Array.isArray(x);

/** Checks an automation; returns its trigger as saved. */
export function validateDefinition(trigger: Record<string, any> | null | undefined, actions: unknown, conditions: unknown): Record<string, any> {
  const cls = TRIGGERS.get(String((trigger ?? {}).type ?? ""));
  if (!cls) throw new Invalid("Choose a trigger");
  trigger = cls.validate(trigger!);
  const count = validateSteps(actions, 0);
  const steps = [...walkSteps(actions as Step[])];
  const subitemStep = cls.subitems ? undefined : steps.find((a) => ACTIONS.get(a.type)?.subitem);
  if (subitemStep) {
    throw new Invalid(`${ACTIONS.get(subitemStep.type)!.label}: only for automations a subitem starts (“When a subitem is added”, “When a subitem column changes”)`);
  }
  if (!cls.acts && !steps.length) throw new Invalid("Add at least one action");
  if (count > MAX_STEPS) throw new Invalid(`An automation has at most ${MAX_STEPS} steps`);
  validateConditions(conditions);
  return trigger;
}

/** Checks a step list and the branches in it; returns how many steps it holds. */
function validateSteps(steps: unknown, depth: number): number {
  if (!Array.isArray(steps) || !steps.every(isObject)) throw new Invalid("Steps must be a list of objects");
  let count = steps.length;
  steps.forEach((a: Step, i) => {
    if (a.type !== BRANCH) {
      const cls = ACTIONS.get(a.type);
      if (!cls) throw new Invalid(`Unknown action '${a.type ?? "None"}'`);
      cls.validate(a);
      return;
    }
    if (i !== steps.length - 1) throw new Invalid("A branch must be the last step on its path: put the steps after it inside its paths");
    if (depth >= MAX_BRANCH_DEPTH) throw new Invalid(`Branches nest ${MAX_BRANCH_DEPTH} deep at most`);
    const paths = a.paths;
    if (!Array.isArray(paths) || !paths.length || !paths.every(isObject)) throw new Invalid("A branch needs at least one path");
    if (paths.length > MAX_PATHS) throw new Invalid(`A branch has at most ${MAX_PATHS} paths`);
    for (const p of paths) {
      const name = p.name || "";
      if (typeof name !== "string" || name.length > 100) throw new Invalid("Path names are text of at most 100 characters");
      validateConditions(p.conditions);
    }
    for (const lane of branchLanes(a)) count += validateSteps(lane, depth + 1);
  });
  return count;
}

function validateConditions(conditions: unknown): void {
  const list = conditions ?? [];
  if (!Array.isArray(list) || !list.every(isObject)) throw new Invalid("Conditions must be a list of objects");
  for (const c of list) if (!c.field_id) throw new Invalid("Every condition needs a column");
}

export function matchingAutomations(ctx: Ctx, event: DomainEvent): Automation[] {
  if (event.board_id === null || event.row_id === null) return [];
  if (event.actor.depth >= MAX_DEPTH) {
    console.warn(`automation depth limit reached for event ${event.type}`);
    return [];
  }
  // A subitems board's events also reach the automations of its item's board, whose triggers fire on subitems.
  const parent = ctx.db.value<string | null>("SELECT parent_board_id FROM board WHERE id = ?", event.board_id) ?? null;
  const found = ctx.db.all<Automation>("automation",
    "SELECT * FROM automation WHERE enabled = 1 AND (board_id = ? OR board_id = ?) ORDER BY created_at, id", event.board_id, parent);
  const out: Automation[] = [];
  for (const a of found) {
    const trig = TRIGGERS.get(String((a.trigger ?? {}).type ?? ""));
    if (!trig || trig.subitems !== (a.board_id !== event.board_id)) continue;
    // Don't let an automation re-trigger itself directly.
    if (event.actor.type === "automation" && event.actor.automation_id === a.id) continue;
    if (new trig(a.trigger).matches(event, event.board_id)) out.push(a);
  }
  return out;
}

export function firstSubitem(ctx: Ctx, row: Row): Row | null {
  const id = ctx.db.value<string>(`SELECT id FROM "row" WHERE parent_row_id = ? AND deleted_at IS NULL ORDER BY position, number LIMIT 1`, row.id);
  return id ? getRow(ctx, id) ?? null : null;
}

type LogEntry = Record<string, unknown>;

/** `opts.root`: the root event of the event (see MAX_RUNS_PER_EVENT); the event itself when not given. The
 *  `run_automations` jobs that the steps queue get it as `payload.root`. */
export async function runAutomation(ctx: Ctx, automationId: string, event: DomainEvent, opts: { root?: string } = {}): Promise<AutomationRun> {
  const automation = ctx.db.get<Automation>("automation", automationId);
  if (!automation) throw new Invalid("Automation not found");
  // An automation of a deactivated person, or of one who left the workspace, passes to an owner (services/handOver.ts).
  const home = ctx.db.value<string>("SELECT workspace_id FROM board WHERE id = ?", automation.board_id);
  if (home) automationHolder(ctx, automation, home);
  const run: AutomationRun = {
    id: 0, automation_id: automation.id, event_id: event.id, row_id: event.row_id, event: event.type, status: "running", log: [],
    error: null, started_at: nowIso(), finished_at: null,
  };
  // The plan's monthly allowance (entitlements): past it, the run is recorded as skipped and does nothing.
  if (!automationRunAllowed(ctx)) {
    Object.assign(run, { status: "skipped", error: RUN_LIMIT_TEXT, finished_at: nowIso() });
    const { id: _skip, ...skipped } = run;
    run.id = ctx.db.insertId("automation_run", skipped);
    edition.onRunLimit?.(ctx);
    return run;
  }
  const { id: _none, ...values } = run;
  run.id = ctx.db.insertId("automation_run", values);
  const steps: LogEntry[] = [];
  // One rule in every count of the month's runs: a run that ends as skipped (the row is gone or moved, a condition is
  // not met) is free; every other run counts once. The counter counts it when its conditions pass, or at the end when it
  // failed before them. The month's recount (`automationRunsLocal`) and the platform's usage number count the same runs.
  let counted = false;
  const count = (): void => {
    if (counted) return;
    counted = true;
    countAutomationRun(ctx.db);
  };
  const actor: Actor = makeActor({ type: "automation", user_id: event.actor.user_id, label: `⚡ ${automation.name}`,
    depth: event.actor.depth + 1, automation_id: automation.id });
  // The actor does not carry the root event into the events it makes (services/actor.ts `actorDict`). So the
  // `run_automations` jobs that this run's steps queue get the root in their payload after each step.
  const root = opts.root ?? event.id;
  let lastJob = Number(ctx.db.value("SELECT COALESCE(MAX(id), 0) FROM job") ?? 0);
  const stamp = (): void => {
    const top = Number(ctx.db.value("SELECT COALESCE(MAX(id), 0) FROM job") ?? 0);
    if (top <= lastJob) return;
    ctx.db.run(`UPDATE job SET payload = json_set(payload, '$.root', ?) WHERE id > ? AND id <= ? AND kind = 'run_automations'
                AND status = 'pending' AND json_extract(payload, '$.root') IS NULL AND json_extract(payload, '$.event.actor.automation_id') = ?`,
      root, lastJob, top, automation.id);
    lastJob = top;
  };
  const user = event.actor.user_id ? ctx.db.one<User>("user", 'SELECT * FROM "user" WHERE id = ?', event.actor.user_id) ?? null : null;
  const tz = automationZone(automation); // where conditions read days: UTC, or a schedule's timezone
  const graphOf = (rows: Row[]): DataGraph => {
    const g = new DataGraph(ctx);
    g.tz = tz;
    g.load(rows);
    return g;
  };
  try {
    let row = event.row_id ? getRow(ctx, event.row_id) ?? null : null;
    let subitemId: string | null = null;
    const trig = TRIGGERS.get(String((automation.trigger ?? {}).type ?? ""));
    if (row && trig?.subitems) {
      // The subitem that fired it, and its item, which the steps act on (a test run on an item takes its first subitem).
      const subitem = row.parent_row_id ? row : firstSubitem(ctx, row);
      subitemId = subitem && subitem.deleted_at === null ? subitem.id : null;
      if (row.parent_row_id) row = getRow(ctx, row.parent_row_id) ?? null;
      if (row && row.board_id !== automation.board_id) row = null;
    }
    if (!row || row.deleted_at !== null) {
      run.status = "skipped";
      steps.push({ step: "trigger", status: "skipped", message: "Row no longer exists" });
      return run;
    }
    if (row.board_id !== automation.board_id) {
      // Another automation moved the row to another board before this run started: its steps are not for that board.
      run.status = "skipped";
      steps.push({ step: "trigger", status: "skipped", message: "The row moved to another board" });
      return run;
    }
    const [ok, reason] = checkConditions(graphOf([row]), row, automation.conditions ?? []);
    if (!ok) {
      run.status = "skipped";
      steps.push({ step: "conditions", status: "skipped", message: reason });
      return run;
    }
    steps.push({ step: "conditions", status: "ok" });
    count();
    const rowId = row.id;
    // What steps set for later ones (`Action.outputs`): every declared token, empty until a step of this run sets it.
    const outputs: Record<string, unknown> = {};
    for (const a of ACTIONS.values()) for (const t of Object.keys(a.outputs)) outputs[t.toLowerCase()] = "";

    /** Runs a step list in order (into a branch's chosen path); log entries name nested steps `<branch>.<path>.<i>`. */
    const runSteps = async (cfgs: Step[], prefix: string): Promise<void> => {
      for (let i = 0; i < cfgs.length; i++) {
        const cfg = cfgs[i];
        const sid: number | string = prefix ? `${prefix}${i}` : i;
        // Fresh graph per step so each step sees the effects of the previous one.
        const row = getRow(ctx, rowId);
        if (!row) throw new Invalid("Row no longer exists");
        if (row.deleted_at !== null) {
          // The item went to the trash after the run started (a person, or a step of another run): later steps must
          // not act on it. The step "Delete the row" of this run stops the run itself.
          steps.push({ step: sid, status: "skipped", message: ROW_TRASHED });
          throw new Stopped();
        }
        let subitem = subitemId ? getRow(ctx, subitemId) ?? null : null;
        if (subitem && subitem.deleted_at !== null) subitem = null;
        const graph = graphOf([row, ...(subitem ? [subitem] : [])]);
        if (cfg.type === BRANCH) {
          const paths: Step[] = cfg.paths ?? [];
          let chosen = paths.findIndex((p) => checkConditions(graph, row, p.conditions ?? [])[0]);
          if (chosen < 0) chosen = paths.length;
          const name = chosen < paths.length ? paths[chosen].name || `Path ${chosen + 1}` : "Otherwise";
          steps.push({ step: sid, action: BRANCH, label: "Branch", status: "ok", result: { path: chosen, name } });
          await runSteps(branchLanes(cfg)[chosen], `${sid}.${chosen}.`);
          return;
        }
        const cls = ACTIONS.get(cfg.type);
        if (!cls) throw new Invalid(`Unknown action ${cfg.type ?? "None"}`);
        const board = ctx.db.get<Board>("board", row.board_id);
        if (!board) throw new Invalid("Board no longer exists");
        const actx: ActionContext = {
          ctx, automation, actor, event, row, board, tokens: new TokenContext(graph, row, event, user, subitem, outputs), graph, outputs, subitem,
        };
        actx.tokens.prepare(cfg);
        let stopped: string | null = null;
        let result: Record<string, unknown>;
        const stop = (e: unknown): Record<string, unknown> => {
          if (!(e instanceof StopAutomation)) throw e;
          stopped = e.message;
          return { stopped: e.message, ...e.result };
        };
        // A network step waits for an answer. When the Worker stops during the wait, the run row keeps the log up to here
        // (housekeeping then marks the run as failed: `stopInterruptedRuns`).
        if (cls.network) {
          ctx.db.update("automation_run", { log: [...steps, { step: sid, action: cls.key, label: cls.label, status: "running" }] }, "id = ?", run.id);
        }
        try {
          // StopAutomation thrown in a transaction is caught inside it, so what the step wrote first stays.
          const call = () => {
            try {
              return new cls(cfg).run(actx);
            } catch (e) {
              return stop(e);
            }
          };
          // A network step: no transaction can span its awaits; it keeps its own writes in synchronous stretches.
          const got = cls.network ? call() : ctx.db.tx(call);
          try {
            result = await got;
          } catch (e) {
            result = stop(e);
          } finally {
            stamp();
          }
        } catch (e) {
          if (e instanceof ServiceError) {
            steps.push({ step: sid, action: cls.key, label: cls.label, status: "failed", message: e.message,
              ...(Object.keys(e.details ?? {}).length ? { details: e.details } : {}) });
          }
          throw e;
        }
        steps.push({ step: sid, action: cls.key, label: cls.label, status: "ok", result });
        if (stopped !== null) throw new Stopped();
      }
    };

    try {
      await runSteps(automation.actions ?? [], "");
    } catch (e) {
      if (!(e instanceof Stopped)) throw e;
    }
    run.status = "success";
  } catch (e) {
    if (e instanceof ServiceError) {
      run.status = "failed";
      run.error = e.message + (Object.keys(e.details ?? {}).length ? ` ${JSON.stringify(e.details)}` : "");
    } else {
      const err = e as Error;
      console.error(`automation ${automation.id} failed`, err);
      run.status = "failed";
      run.error = `${err?.name ?? "Error"}: ${err?.message ?? String(e)}`;
      steps.push({ status: "failed", message: run.error, trace: String(err?.stack ?? "").slice(-2000) });
    }
  } finally {
    run.log = steps;
    run.finished_at = nowIso();
    ctx.db.tx(() => {
      stamp();
      if (run.status !== "skipped") count();
      ctx.db.update("automation_run", { status: run.status, error: run.error, log: run.log, finished_at: run.finished_at }, "id = ?", run.id);
      ctx.db.run("UPDATE automation SET run_count = COALESCE(run_count, 0) + 1, last_run_at = ? WHERE id = ?", run.finished_at, automation.id);
    });
  }
  return run;
}

/** Runs that a stopped Worker left `running` (a deploy, an eviction, the CPU limit), for the automations `automationIds`
 *  and, when given, the event `eventId`. Each becomes `failed` and keeps the log it has. Its job runs again and skips
 *  the automation (the run row exists), so a step that already sent a request is not sent twice. Synchronous. */
export function stopInterruptedRuns(ctx: Ctx, automationIds: string[], eventId?: string): void {
  if (!automationIds.length) return;
  ctx.db.run(
    `UPDATE automation_run SET status = 'failed', error = ?, finished_at = ?,
       log = json_insert(COALESCE(log, '[]'), '$[#]', json_object('status', 'failed', 'message', ?))
     WHERE status = 'running' AND automation_id IN (SELECT value FROM json_each(?)) AND (? IS NULL OR event_id = ?)`,
    RUN_INTERRUPTED, nowIso(), RUN_INTERRUPTED, JSON.stringify(automationIds), eventId ?? null, eventId ?? null);
}
