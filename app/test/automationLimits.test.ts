/** The limits of automations on one board (services/entitlements.ts `checkBoardAutomations`) and of their texts
 *  (api/routes/automations.ts `checkLengths`). A board or an automation over a limit keeps working: only a save that adds
 *  is refused. */
import { beforeEach, describe, expect, it } from "vitest";
import { MAX_NAME, MAX_STEP_TEXT, checkLengths } from "../src/api/routes/automations";
import { Ctx } from "../src/ctx";
import type { Db } from "../src/db/sql";
import type { Env } from "../src/env";
import { AUTOMATIONS_PER_BOARD, LimitReached, SCHEDULES_PER_BOARD, boardAutomationLimits, checkBoardAutomations } from "../src/services/entitlements";
import { Invalid } from "../src/services/errors";
import type { TenantDO } from "../src/tenant";
import { memoryDb } from "./sqlite";

let db: Db;
let n = 0;
const T0 = "2026-01-01T00:00:00.000Z";
const BOARD = "00000000-0000-4000-8000-00000000b001";
const ctx = () => new Ctx(db, {} as Env, { id: "t1", slug: "t", origin: "https://t.example", status: "active" }, { background: () => undefined } as unknown as TenantDO);

function add(count: number, opts: { schedule?: boolean; enabled?: boolean } = {}): string[] {
  const out: string[] = [];
  for (let i = 0; i < count; i++) {
    const id = `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;
    db.run(`INSERT INTO automation (id, board_id, name, enabled, "trigger", conditions, actions, run_count, created_at, updated_at)
            VALUES (?, ?, 'A', ?, ?, '[]', '[]', 0, ?, ?)`, id, BOARD, opts.enabled === false ? 0 : 1,
      JSON.stringify(opts.schedule ? { type: "schedule", schedule: { mode: "interval", every: 5, unit: "minutes" } } : { type: "row_created" }), T0, T0);
    out.push(id);
  }
  return out;
}

function plan(e: Record<string, number>): void {
  db.setMeta("entitlements", { plan: "p", seats: 10, storage_bytes: 0, automation_runs_per_month: 0, api_requests_per_minute: 0, features: {}, flags: {}, updated_at: T0, ...e });
}

beforeEach(() => {
  db = memoryDb();
  n = 0;
});

describe("automations on one board", () => {
  it("default to 100 automations and 10 schedules that are on, with or without a record", () => {
    expect(boardAutomationLimits(db)).toEqual({ automations: AUTOMATIONS_PER_BOARD, schedules: SCHEDULES_PER_BOARD });
    plan({});
    expect(boardAutomationLimits(db)).toEqual({ automations: 100, schedules: 10 });
    plan({ automations_per_board: 0, schedules_per_board: 3 });
    expect(boardAutomationLimits(db)).toEqual({ automations: null, schedules: 3 });
  });

  it("refuses the 101st automation and the 11th schedule that is on, and lets the others change", () => {
    add(AUTOMATIONS_PER_BOARD - 1);
    expect(() => checkBoardAutomations(ctx(), BOARD, { adds: true })).not.toThrow();
    add(1);
    expect(() => checkBoardAutomations(ctx(), BOARD, { adds: true })).toThrow(LimitReached);
    db.run("DELETE FROM automation");
    const on = add(SCHEDULES_PER_BOARD, { schedule: true });
    const off = add(1, { schedule: true, enabled: false });
    expect(() => checkBoardAutomations(ctx(), BOARD, { addsSchedule: true, except: off[0] })).toThrow(LimitReached);
    // A schedule that is on already counts as itself: its own save is not an addition.
    expect(() => checkBoardAutomations(ctx(), BOARD, { addsSchedule: true, except: on[0] })).not.toThrow();
    try {
      checkBoardAutomations(ctx(), BOARD, { addsSchedule: true, except: off[0] });
    } catch (e) {
      expect((e as LimitReached).limit).toBe("schedules_per_board");
      expect((e as LimitReached).status).toBe(402);
    }
  });

  it("keeps a board that holds more than the limit as it is", () => {
    plan({ automations_per_board: 5 });
    add(8);
    expect(() => checkBoardAutomations(ctx(), BOARD, { addsSchedule: false })).not.toThrow();
    expect(() => checkBoardAutomations(ctx(), BOARD, { adds: true })).toThrow(LimitReached);
  });
});

describe("the texts of an automation", () => {
  const long = "x".repeat(MAX_STEP_TEXT + 1);

  it("refuses a new name over 200 characters and a new step text over 20,000", () => {
    expect(() => checkLengths("n".repeat(MAX_NAME), [])).not.toThrow();
    expect(() => checkLengths("n".repeat(MAX_NAME + 1), [])).toThrow(Invalid);
    expect(() => checkLengths("ok", [{ type: "add_comment", body: long }])).toThrow(Invalid);
    expect(() => checkLengths("ok", [{ type: "branch", paths: [{ steps: [{ type: "send_webhook", body: long }] }] }])).toThrow(Invalid);
  });

  it("keeps a saved name or text over the limit", () => {
    const old = { name: "n".repeat(MAX_NAME + 5), actions: [{ type: "add_comment", body: long }] };
    expect(() => checkLengths(old.name, [{ type: "add_comment", body: long }, { type: "add_comment", body: "new" }], old)).not.toThrow();
    expect(() => checkLengths(undefined, undefined, old)).not.toThrow();
    expect(() => checkLengths("ok", [{ type: "add_comment", body: `${long}y` }], old)).toThrow(Invalid);
  });
});
