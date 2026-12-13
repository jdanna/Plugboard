/** Automation runs (src/automations/engine.ts): a skipped run is free and every count uses that rule; a run stops before a
 *  step when its item went to the trash; a run that a Worker stop cut is marked as failed by housekeeping. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../src/automations";
import { ROW_TRASHED, RUN_INTERRUPTED, runAutomation } from "../src/automations/engine";
import { Ctx } from "../src/ctx";
import type { Db } from "../src/db/sql";
import type { Env } from "../src/env";
import { housekeeping } from "../src/jobs";
import type { Board } from "../src/models";
import { actor } from "../src/services/actor";
import { automationRunsLocal } from "../src/services/entitlements";
import { type DomainEvent, ROW_CREATED, enqueue } from "../src/services/events";
import { RowService } from "../src/services/rows";
import type { TenantDO } from "../src/tenant";
import { memoryDb } from "./sqlite";

let db: Db;
let n = 0;
const id = () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;
const T0 = "2026-01-01T00:00:00.000Z";
const owner = { background: () => undefined } as unknown as TenantDO;
const ctx = () => new Ctx(db, {} as Env, { id: "t1", slug: "t", origin: "https://t.example", status: "active" }, owner);
let ws = "";
let user = "";
let board: Board;
let nameField = "";
let noteField = "";

beforeEach(() => {
  db = memoryDb();
  n = 0;
  user = id();
  ws = id();
  db.insert("user", { id: user, name: "Ana", email: "ana@x.test", emailVerified: 1, createdAt: T0, updatedAt: T0 });
  db.insert("workspace", { id: ws, name: "W", created_at: T0, updated_at: T0 });
  db.insert("workspace_member", { id: id(), workspace_id: ws, user_id: user, role: "owner", created_at: T0 });
  board = db.insert("board", { id: id(), workspace_id: ws, name: "B", kind: "board", position: 0, created_at: T0, updated_at: T0 }) as unknown as Board;
  db.insert("board_group", { id: id(), board_id: board.id, name: "G", position: 0, created_at: T0, updated_at: T0 });
  nameField = id();
  noteField = id();
  db.insert("field", { id: nameField, board_id: board.id, name: "Name", type: "text", config: {}, position: 0, is_primary: true, created_at: T0, updated_at: T0 });
  db.insert("field", { id: noteField, board_id: board.id, name: "Note", type: "text", config: {}, position: 1, is_primary: false, created_at: T0, updated_at: T0 });
});

afterEach(() => vi.unstubAllGlobals());

function addRow(name: string): string {
  const rid = id();
  db.insert("row", { id: rid, number: db.next("row_number"), board_id: board.id, position: n, data: { [nameField]: name }, created_at: T0, updated_at: T0 });
  return rid;
}

function addAutomation(actions: Record<string, unknown>[], conditions: Record<string, unknown>[] = []): string {
  const aid = id();
  db.insert("automation", { id: aid, board_id: board.id, name: `A${n}`, enabled: true, trigger: { type: "row_created" }, conditions, actions,
    created_by: user, run_count: 0, created_at: T0, updated_at: T0 });
  return aid;
}

const event = (rowId: string): DomainEvent => ({ id: crypto.randomUUID(), type: ROW_CREATED, workspace_id: ws, board_id: board.id, row_id: rowId,
  actor: actor({ type: "user", user_id: user, label: "Ana" }), data: {}, occurred_at: new Date().toISOString() }) as DomainEvent;

describe("the count of a month's automation runs", () => {
  it("counts no run that its conditions skip, and the recount agrees", async () => {
    const aid = addAutomation([{ type: "set_field", field_id: noteField, value: "seen" }], [{ field_id: nameField, op: "eq", value: "go" }]);
    for (let i = 0; i < 10; i++) expect((await runAutomation(ctx(), aid, event(addRow("stay")))).status).toBe("skipped");
    expect(automationRunsLocal(db)).toBe(0);
    expect((await runAutomation(ctx(), aid, event(addRow("go")))).status).toBe("success");
    expect(automationRunsLocal(db)).toBe(1);
    // The recount of a month (a new counter) gives the same number.
    db.run("DELETE FROM _meta WHERE key LIKE 'usage:runs:%'");
    expect(automationRunsLocal(db)).toBe(1);
  });

  it("counts a run on a row that is gone as free, and a failed run once", async () => {
    const aid = addAutomation([{ type: "move_to_group", group_id: "00000000-0000-4000-8000-999999999999" }]);
    expect((await runAutomation(ctx(), aid, event(id()))).status).toBe("skipped");
    expect(automationRunsLocal(db)).toBe(0);
    expect((await runAutomation(ctx(), aid, event(addRow("x")))).status).toBe("failed");
    expect(automationRunsLocal(db)).toBe(1);
    db.run("DELETE FROM _meta WHERE key LIKE 'usage:runs:%'");
    expect(automationRunsLocal(db)).toBe(1);
  });
});

describe("a run whose item goes to the trash", () => {
  it("stops before the next step and says why", async () => {
    const rowId = addRow("x");
    vi.stubGlobal("fetch", async () => {
      // A person moves the item to the trash while the webhook waits.
      const c = ctx();
      c.db.tx(() => new RowService(c, actor({ type: "user", user_id: user, label: "Ana" })).delete(c.db.get("row", rowId)!));
      return new Response("ok", { status: 200 });
    });
    const aid = addAutomation([{ type: "send_webhook", url: "https://hooks.example/x" }, { type: "set_field", field_id: noteField, value: "after" }]);
    const run = await runAutomation(ctx(), aid, event(rowId));
    expect(run.status).toBe("success");
    expect(run.log.at(-1)).toEqual({ step: 1, status: "skipped", message: ROW_TRASHED });
    expect((db.get<{ data: Record<string, unknown> }>("row", rowId)!.data)[noteField]).toBeUndefined();
  });
});

describe("a run that a Worker stop cut", () => {
  it("is failed after housekeeping, keeps its log, and the retry does not run it again", async () => {
    const rowId = addRow("x");
    const aid = addAutomation([{ type: "set_field", field_id: noteField, value: "a" }, { type: "send_webhook", url: "https://hooks.example/x" }]);
    const e = event(rowId);
    // The Worker stops while the webhook waits: the request never ends.
    vi.stubGlobal("fetch", () => new Promise<Response>(() => undefined));
    const c = ctx();
    enqueue(c, "run_automations", { event: { ...e, actor: { type: "user", user_id: user, label: "Ana", depth: 0, automation_id: null } } });
    db.run("UPDATE job SET status = 'running', attempts = 1");
    void runAutomation(c, aid, e);
    await new Promise((r) => setTimeout(r, 0));
    const before = db.one<{ status: string; log: unknown[] }>("automation_run", "SELECT status, log FROM automation_run WHERE automation_id = ?", aid)!;
    expect(before.status).toBe("running");
    expect(before.log).toEqual([
      { step: "conditions", status: "ok" },
      expect.objectContaining({ step: 0, action: "set_field", status: "ok" }),
      expect.objectContaining({ step: 1, action: "send_webhook", status: "running" }),
    ]);
    housekeeping(ctx());
    const after = db.one<{ status: string; error: string; log: { status: string; message?: string }[] }>("automation_run",
      "SELECT status, error, log FROM automation_run WHERE automation_id = ?", aid)!;
    expect(after.status).toBe("failed");
    expect(after.error).toBe(RUN_INTERRUPTED);
    expect(after.log.at(-1)).toEqual({ status: "failed", message: RUN_INTERRUPTED });
    expect(after.log).toHaveLength(4);
    expect(db.value("SELECT status FROM job WHERE kind = 'run_automations'")).toBe("pending");
  });
});
