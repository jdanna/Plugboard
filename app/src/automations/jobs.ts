/** The automation and webhook jobs (worker.py `handle_run_automations`, `handle_run_schedule`,
 *  `handle_fan_out_webhooks`, `handle_deliver_webhook`, `schedules_pass`). Importing this module registers them. */
import type { Ctx } from "../ctx";
import { Defer, type JobRow, keepPayload, othersWaiting, registerJob, registerPass } from "../jobs";
import type { Automation, Board } from "../models";
import { actor } from "../services/actor";
import { AUTOMATION_SCHEDULED, type DomainEvent, eventFromDict } from "../services/events";
import { deliver, fanOut } from "../services/webhooks";
import { matchingAutomations, runAutomation } from "./engine";
import * as schedule from "./schedule";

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
 *  claim a job while an earlier one for the same row is unfinished (src/jobs.ts), so no lock or deferral is needed here. */
export async function handleRunAutomations(ctx: Ctx, payload: Record<string, any>): Promise<void> {
  const event = eventFromDict(payload.event);
  if (event.row_id === null) return;
  const automations = matchingAutomations(ctx, event).map((a) => a.id);
  const ran = new Set(ctx.db.whereIn<{ automation_id: string }>("automation_run", "automation_id", automations, "AND event_id = ?", event.id).map((r) => r.automation_id));
  for (const aid of automations) {
    if (ran.has(aid)) continue;
    const run = await runAutomation(ctx, aid, event);
    console.log(`automation ${aid} on ${event.type} -> ${run.status}`);
  }
}

/** A scheduled firing: the automation on each item matching its conditions, one at a time. The items are fixed when it
 *  starts (`payload.rows`); it works through them in slices, giving way to other jobs between them, and saves what's left
 *  before it does. A retry skips items whose run is recorded (event ids are per firing and item). */
export async function handleRunSchedule(ctx: Ctx, jobPayload: Record<string, any>, job: JobRow): Promise<void> {
  const payload = { ...jobPayload };
  const aid: string = payload.automation_id;
  if (!("rows" in payload)) {
    const rows = schedule.matchingRows(ctx, aid);
    if (rows === null) return;
    payload.rows = rows;
    keepPayload(ctx, job, payload);
  }
  const todo: string[] = [...payload.rows];
  let tried = 0;
  const started = Date.now();
  while (todo.length) {
    const spent = (Date.now() - started) / 1000;
    // Each slice gets through one item at least, so a firing always moves on.
    if (tried && (spent > SLICE_MAX || tried >= SLICE_MAX_ROWS || ((spent > SLICE || tried % SLICE_ROWS === 0) && othersWaiting(ctx, job.id)))) {
      keepPayload(ctx, job, { ...payload, rows: todo });
      throw new Defer(0.5, { reason: "giving way to other jobs" });
    }
    const rowId = todo.shift()!;
    tried++;
    const a = ctx.db.get<Automation>("automation", aid);
    const board = a ? ctx.db.get<Board>("board", a.board_id) : undefined;
    if (!a || !a.enabled || (a.trigger ?? {}).type !== schedule.TRIGGER || !board || board.deleted_at !== null) {
      return; // disabled, changed or trashed partway: the rest of the firing is off too
    }
    const event: DomainEvent = {
      id: await schedule.firingId(aid, payload.at, rowId), type: AUTOMATION_SCHEDULED, workspace_id: board.workspace_id, board_id: board.id,
      row_id: rowId, data: { scheduled_at: payload.at }, actor: actor({ type: "system", user_id: a.created_by, label: "Schedule" }),
      occurred_at: new Date().toISOString(),
    };
    if (ctx.db.value("SELECT id FROM automation_run WHERE automation_id = ? AND event_id = ?", aid, event.id) !== undefined) continue;
    // What's left is saved first: if this item's run dies with the alarm, the retry starts after it (its run is recorded).
    keepPayload(ctx, job, { ...payload, rows: todo });
    await runAutomation(ctx, aid, event);
  }
}

export function handleFanOutWebhooks(ctx: Ctx, payload: Record<string, any>): void {
  const event = eventFromDict(payload.event);
  const n = ctx.db.tx(() => fanOut(ctx, event));
  if (n) console.log(`queued ${n} webhook deliveries for ${event.type}`);
}

export async function handleDeliverWebhook(ctx: Ctx, payload: Record<string, any>): Promise<void> {
  await deliver(ctx, Number(payload.delivery_id));
}

registerJob("run_automations", handleRunAutomations);
registerJob(schedule.JOB, handleRunSchedule);
registerJob("fan_out_webhooks", handleFanOutWebhooks);
registerJob("deliver_webhook", handleDeliverWebhook);
registerPass({ name: "schedules", everySeconds: SCHEDULES_EVERY, due: schedule.nextDue, run: async (ctx) => void (await schedule.duePass(ctx)) });
