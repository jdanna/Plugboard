/** The trigger "Manually" (src/automations/triggers.ts `Manual`): "Run now" (`POST /automations/{id}/run`) queues one
 *  firing, which runs the steps on each item that matches the conditions, as a scheduled firing does. */
import { describe, expect, it } from "vitest";
import "../src/automations";
import { router as automations } from "../src/api/routes/automations";
import { validateDefinition } from "../src/automations/engine";
import { handleRunSchedule } from "../src/automations/jobs";
import * as schedule from "../src/automations/schedule";
import { Manual, RowCreated, Scheduled } from "../src/automations/triggers";
import type { JobRow } from "../src/jobs";
import { AUTOMATION_MANUAL } from "../src/services/events";
import { call, routeApp } from "./routeApp";
import { T0, addRow, board, ctx, db, field, uid } from "./rowQueryWorld";

const NOTHING = [{ type: "add_comment", body: "hi" }];

function world() {
  const user = uid();
  db.insert("user", { id: user, name: "Ana", email: "ana@x.test", emailVerified: 1, createdAt: T0, updatedAt: T0 });
  const ws = uid();
  db.insert("workspace", { id: ws, name: "W", created_at: T0, updated_at: T0 });
  db.insert("workspace_member", { id: uid(), workspace_id: ws, user_id: user, role: "admin", created_at: T0 });
  const b = board(ws, "B");
  db.insert("board_group", { id: uid(), board_id: b.id, name: "G", position: 0, created_at: T0, updated_at: T0 });
  const name = field(b, "Name", "text", {}, true);
  const rows = ["one", "two", "skip"].map((n) => addRow(b, { [name]: n }));
  const automation = (trigger: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
    const id = uid();
    db.insert("automation", { id, board_id: b.id, name: "A", enabled: true, trigger,
      conditions: [{ field_id: name, op: "not_contains", value: "skip" }], actions: NOTHING, created_by: user, run_count: 0,
      created_at: T0, updated_at: T0, ...extra });
    return id;
  };
  return { user, b, rows, automation, app: routeApp([automations], user) };
}

const jobs = () => db.all<JobRow>("job", "SELECT * FROM job WHERE kind = ? ORDER BY id", schedule.JOB);
const runs = (aid: string) => db.raw<{ row_id: string; event: string; status: string }>(
  "SELECT row_id, event, status FROM automation_run WHERE automation_id = ? ORDER BY id", aid);

describe("the trigger Manually", () => {
  it("saves with steps and no settings, and says so in /meta", () => {
    expect(validateDefinition({ type: schedule.MANUAL }, NOTHING, [])).toEqual({ type: schedule.MANUAL });
    expect(() => validateDefinition({ type: schedule.MANUAL }, [], [])).toThrow(/at least one action/);
    expect(Manual.describe()).toMatchObject({ key: "manual", for_each_row: true, manual: true });
    // The other triggers' /meta entries do not change (automationMeta.test.ts).
    expect("manual" in RowCreated.describe()).toBe(false);
    expect("manual" in Scheduled.describe()).toBe(false);
  });

  it("Run now queues one firing, which runs the steps on each matching item", async () => {
    const w = world();
    const aid = w.automation({ type: "manual" });
    const res = await call(w.app, "POST", `/automations/${aid}/run`);
    expect(res.status).toBe(202);
    expect(jobs()).toHaveLength(1);
    expect(jobs()[0].payload).toMatchObject({ automation_id: aid, manual: true });
    // One firing at a time.
    expect((await call(w.app, "POST", `/automations/${aid}/run`)).status).toBe(409);
    expect(jobs()).toHaveLength(1);

    const job = jobs()[0];
    await handleRunSchedule(ctx, job.payload, job);
    expect(runs(aid)).toEqual(w.rows.slice(0, 2).map((row_id) => ({ row_id, event: AUTOMATION_MANUAL, status: "success" })));
  });

  it("refuses an automation of another trigger, and one that is off", async () => {
    const w = world();
    const scheduled = w.automation({ type: "schedule", schedule: { mode: "interval", every: 5, unit: "minutes" } });
    const res = await call(w.app, "POST", `/automations/${scheduled}/run`);
    expect(res.status).toBe(422);
    expect(res.json.detail).toMatch(/Manually/);
    const off = w.automation({ type: "manual" }, { enabled: false });
    expect((await call(w.app, "POST", `/automations/${off}/run`)).json.detail).toMatch(/Turn the automation on/);
    expect(jobs()).toHaveLength(0);
  });

  it("a firing stops when the automation is turned off or gets another trigger", async () => {
    const w = world();
    const aid = w.automation({ type: "manual" });
    await call(w.app, "POST", `/automations/${aid}/run`);
    db.run(`UPDATE automation SET "trigger" = ? WHERE id = ?`, JSON.stringify({ type: "row_created" }), aid);
    const job = jobs()[0];
    await handleRunSchedule(ctx, job.payload, job);
    expect(runs(aid)).toEqual([]);
  });
});
