/** The automation and webhook jobs (worker.py `handle_run_automations`, `handle_run_schedule`,
 *  `handle_fan_out_webhooks`, `handle_deliver_webhook`, `schedules_pass`). Importing this module registers them. */
import type { Ctx } from "../ctx";
import { edition } from "../edition";
import { Defer, type JobRow, keepPayload, othersWaiting, registerJob, registerPass } from "../jobs";
import type { Automation, Board } from "../models";
import { actor } from "../services/actor";
import { automationRunAllowed, featureOn } from "../services/entitlements";
import { AUTOMATION_MANUAL, AUTOMATION_SCHEDULED, type DomainEvent, eventFromDict } from "../services/events";
import { deliver, fanOut } from "../services/webhooks";
import { RUN_LIMIT_TEXT, TOO_MANY_RUNS, cascadeTurn, matchingAutomations, recordSkip, runAutomation, stopInterruptedRuns } from "./engine";
import * as schedule from "./schedule";
import { automationHolder } from "../services/handOver";

/** The schedules pass runs when a firing is due (`schedule.nextDue`); after a failed run it tries again this many
 *  seconds later. */
export const SCHEDULES_EVERY = 30;
/** A scheduled firing runs its items in slices: after SLICE it gives way to jobs waiting, after SLICE_MAX to anything
 *  (the alarm's budget), then picks up where it stopped. A Durable Object's clock stands still while it computes (it
 *  moves on I/O only), so slices are also counted in items. */
export const SLICE = 2.0, SLICE_MAX = 15.0;
export const SLICE_ROWS = 25, SLICE_MAX_ROWS = 200;

/** Each automation commits on its own; a retry skips those already recorded for this event.
 *
 *  Automations for one row run one job at a time and in event order: the runner runs one job at a time, and doesn't
 *  claim a job while an earlier one for the same row is unfinished (src/jobs.ts), so no lock or deferral is needed here.
 *
 *  `payload.root`: the root event, when an automation's step made this event (engine.ts `runAutomation` sets it). The
 *  runs of such an event count towards MAX_RUNS_PER_EVENT. */
export async function handleRunAutomations(ctx: Ctx, payload: Record<string, any>): Promise<void> {
  const event = eventFromDict(payload.event);
  if (event.row_id === null) return;
  const root = typeof payload.root === "string" && payload.root ? payload.root : event.id;
  const automations = matchingAutomations(ctx, event).map((a) => a.id);
  const ran = new Set(ctx.db.whereIn<{ automation_id: string }>("automation_run", "automation_id", automations, "AND event_id = ?", event.id).map((r) => r.automation_id));
  for (const aid of automations) {
    if (ran.has(aid)) continue;
    if (root !== event.id) {
      const turn = cascadeTurn(ctx, root);
      if (turn === "stop") recordSkip(ctx, aid, event, TOO_MANY_RUNS);
      if (turn !== "run") continue;
    }
    const run = await runAutomation(ctx, aid, event, { root });
    console.log(`automation ${aid} on ${event.type} -> ${run.status}`);
  }
}

/** The event type of a firing's runs: `payload.manual` marks a firing that a person started ("Run now"). */
const firingEvent = (payload: Record<string, any>) => (payload.manual ? AUTOMATION_MANUAL : AUTOMATION_SCHEDULED);

/** One skipped run for the whole firing when the plan's monthly runs are used up (not one for each item). */
async function skipFiring(ctx: Ctx, aid: string, payload: Record<string, any>): Promise<void> {
  recordSkip(ctx, aid, { id: await schedule.firingId(aid, payload.at, "limit"), type: firingEvent(payload), row_id: null }, RUN_LIMIT_TEXT);
  edition.onRunLimit?.(ctx);
}

/** A firing (of a schedule, or of "Run now": `payload.manual`): the automation on each item matching its conditions, one at a time. The items are fixed when it
 *  starts (`payload.rows`, written once); it works through them in slices, giving way to other jobs between them. Its
 *  place in the list is a small `_meta` value (`schedule.cursorOf`), written before each item: the list is not written
 *  again. A retry also skips items whose run is recorded (event ids are per firing and item). */
export async function handleRunSchedule(ctx: Ctx, jobPayload: Record<string, any>, job: JobRow): Promise<void> {
  const payload = { ...jobPayload };
  const aid: string = payload.automation_id;
  if (!("rows" in payload)) {
    // The allowance is checked once before the firing reads the board: past it, the firing does nothing.
    if (!automationRunAllowed(ctx)) return skipFiring(ctx, aid, payload);
    const rows = schedule.matchingRows(ctx, aid);
    if (rows === null) return;
    payload.rows = rows;
    keepPayload(ctx, job, payload);
  }
  await work(ctx, job, payload);
  // Done (also when the firing stopped early): the place in the list is not needed again. A Defer or an error keeps it.
  schedule.dropCursor(ctx, job.id);
}

async function work(ctx: Ctx, job: JobRow, payload: Record<string, any>): Promise<void> {
  const aid: string = payload.automation_id;
  const rows: string[] = payload.rows;
  let next = schedule.cursorOf(ctx, job.id);
  let tried = 0;
  const started = Date.now();
  while (next < rows.length) {
    const spent = (Date.now() - started) / 1000;
    // Each slice gets through one item at least, so a firing always moves on.
    if (tried && (spent > SLICE_MAX || tried >= SLICE_MAX_ROWS || ((spent > SLICE || tried % SLICE_ROWS === 0) && othersWaiting(ctx, job.id)))) {
      schedule.keepCursor(ctx, job.id, next);
      throw new Defer(0.5, { reason: "giving way to other jobs" });
    }
    // The allowance can run out during the firing: one skipped run for the rest of it.
    if (!automationRunAllowed(ctx)) return skipFiring(ctx, aid, payload);
    const rowId = rows[next++];
    tried++;
    const a = ctx.db.get<Automation>("automation", aid);
    const board = a ? ctx.db.get<Board>("board", a.board_id) : undefined;
    if (!a || !a.enabled || !schedule.FIRING_TRIGGERS.has(String((a.trigger ?? {}).type ?? "")) || !board || board.deleted_at !== null) {
      return; // disabled, changed or trashed partway: the rest of the firing is off too
    }
    // A firing's run acts for the automation's holder: never a deactivated person (services/handOver.ts). A manual
    // firing too: the person who clicked "Run now" may change the automation, so may start what it does.
    automationHolder(ctx, a, board.workspace_id);
    const manual = Boolean(payload.manual);
    const event: DomainEvent = {
      id: await schedule.firingId(aid, payload.at, rowId), type: firingEvent(payload), workspace_id: board.workspace_id, board_id: board.id,
      row_id: rowId, data: manual ? { started_at: payload.at } : { scheduled_at: payload.at },
      actor: actor({ type: "system", user_id: a.created_by, label: manual ? "Run now" : "Schedule" }),
      occurred_at: new Date().toISOString(),
    };
    if (ctx.db.value("SELECT id FROM automation_run WHERE automation_id = ? AND event_id = ?", aid, event.id) !== undefined) continue;
    // The place is saved first: if this item's run dies with the alarm, the retry starts after it (its run is recorded).
    schedule.keepCursor(ctx, job.id, next);
    await runAutomation(ctx, aid, event);
  }
}

export function handleFanOutWebhooks(ctx: Ctx, payload: Record<string, any>): void {
  if (!featureOn(ctx, "webhooks")) return; // queued before the plan lost its webhooks
  const event = eventFromDict(payload.event);
  const n = ctx.db.tx(() => fanOut(ctx, event));
  if (n) console.log(`queued ${n} webhook deliveries for ${event.type}`);
}

export async function handleDeliverWebhook(ctx: Ctx, payload: Record<string, any>): Promise<void> {
  await deliver(ctx, Number(payload.delivery_id), typeof payload.depth === "number" ? payload.depth : undefined);
}

/** The automations that an event of the board `boardId` can run: those of the board and of its item's board. */
function automationsOf(ctx: Ctx, boardId: string | null): string[] {
  if (!boardId) return [];
  return ctx.db.raw<{ id: string }>(
    `SELECT id FROM automation WHERE board_id = ? OR board_id = (SELECT parent_board_id FROM board WHERE id = ?)`, boardId, boardId).map((r) => r.id);
}

registerJob("run_automations", handleRunAutomations, {
  // The run that the stopped Worker cut stays recorded (so the retry skips it), but as failed with its log.
  cutShort: (ctx, payload) => {
    const event = payload.event as Record<string, any> | undefined;
    if (typeof event?.id === "string") stopInterruptedRuns(ctx, automationsOf(ctx, event.board_id ?? null), event.id);
  },
});
registerJob(schedule.JOB, handleRunSchedule, {
  cutShort: (ctx, payload) => {
    if (typeof payload.automation_id === "string") stopInterruptedRuns(ctx, [payload.automation_id]);
  },
});
registerJob("fan_out_webhooks", handleFanOutWebhooks);
registerJob("deliver_webhook", handleDeliverWebhook, {
  // A delivery whose job never returned (the server stopped) must not stay "pending" for ever.
  interrupted: (ctx, payload) => {
    if (typeof payload.delivery_id !== "string" && typeof payload.delivery_id !== "number") return;
    ctx.db.run("UPDATE webhook_delivery SET status = 'failed', response_body = ? WHERE id = ? AND status = 'pending'",
      "The server stopped while this was sent. Send it again.", payload.delivery_id);
  },
});
registerPass({ name: "schedules", everySeconds: SCHEDULES_EVERY, due: schedule.nextDue, run: async (ctx) => void (await schedule.duePass(ctx)) });
