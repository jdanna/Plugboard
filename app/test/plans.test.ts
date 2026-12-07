/** What a plan sets (src/services/entitlements.ts): the workspace limit, the retention that follows the plan
 *  (src/services/instance.ts `effectiveRetention`), the integrations a plan includes, the snapshot time, and the audit
 *  log (src/services/audit.ts). Without an entitlements record (a self-hosted server) nothing is limited. */
import { describe, expect, it } from "vitest";
import { Ctx } from "../src/ctx";
import { MIGRATIONS } from "../src/db/schema";
import type { Env } from "../src/env";
import { requirePlan } from "../src/integrations/connections";
import "../src/integrations/providers";
import { requestSync } from "../src/integrations/sync";
import type { IntegrationConnection } from "../src/models";
import * as audit from "../src/services/audit";
import { type Entitlements, LimitReached, checkWorkspaces, integrationOn, snapshotDays } from "../src/services/entitlements";
import { effectiveRetention, getSettingsDict, updateSettings } from "../src/services/instance";
import { prune } from "../src/services/retention";
import type { TenantDO } from "../src/tenant";
import { memoryDb } from "./sqlite";

const T0 = "2026-01-01T00:00:00.000Z";
function world(e: Partial<Entitlements> | null = null): Ctx {
  const ctx = new Ctx(memoryDb(), { MODE: "saas" } as unknown as Env, { id: "t", slug: "t", origin: "https://t.example", status: "active" },
    { background: () => undefined } as unknown as TenantDO);
  if (e) plan(ctx, e);
  return ctx;
}
function plan(ctx: Ctx, e: Partial<Entitlements>): void {
  ctx.db.setMeta("entitlements", { plan: "standard", seats: 10, storage_bytes: 0, automation_runs_per_month: 0, api_requests_per_minute: 0,
    features: {}, flags: {}, updated_at: new Date().toISOString(), ...e });
}
let n = 0;
const workspace = (ctx: Ctx, name = "W") => {
  const id = `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;
  ctx.db.insert("workspace", { id, name, created_at: T0, updated_at: T0 });
  return id;
};

describe("the workspace limit", () => {
  it("refuses one more workspace when the plan's number is reached, and not before", () => {
    const ctx = world({ workspaces: 2 });
    workspace(ctx);
    expect(() => checkWorkspaces(ctx)).not.toThrow();
    workspace(ctx);
    expect(() => checkWorkspaces(ctx)).toThrow(LimitReached);
  });

  it("limits nothing without a record, or with a plan that sets no number", () => {
    const free = world();
    for (let i = 0; i < 12; i++) workspace(free);
    expect(() => checkWorkspaces(free)).not.toThrow();
    const open = world({ workspaces: 0 });
    workspace(open);
    workspace(open);
    expect(() => checkWorkspaces(open)).not.toThrow();
  });
});

describe("retention that follows the plan", () => {
  const days = (ctx: Ctx) => {
    const r = effectiveRetention(ctx);
    return [r.trash.days, r.orphaned_files.days];
  };

  it("takes the plan's maximum while the customer set nothing, so an upgrade raises it", () => {
    const ctx = world({ retention_days: 30 });
    expect(days(ctx)).toEqual([30, 30]);
    plan(ctx, { retention_days: 90 });
    expect(days(ctx)).toEqual([90, 90]);
    expect(getSettingsDict(ctx).retention_plan).toEqual({ max_days: 90, follows: { trash: true, orphaned_files: true } });
  });

  it("keeps a shorter choice after an upgrade, and cuts a longer one or 'no limit' to the maximum", () => {
    const ctx = world({ retention_days: 30 });
    updateSettings(ctx, { retention: { trash: { days: 14 }, orphaned_files: { days: null } } });
    expect(days(ctx)).toEqual([14, 30]);
    plan(ctx, { retention_days: 90 });
    expect(days(ctx)).toEqual([14, 90]);
    updateSettings(ctx, { retention: { trash: { days: 365 } } });
    expect(days(ctx)).toEqual([90, 90]);
    expect(getSettingsDict(ctx).retention_plan).toEqual({ max_days: 90, follows: { trash: false, orphaned_files: false } });
  });

  it("a change to a smaller plan lowers the time and keeps the stored number", () => {
    const ctx = world({ retention_days: 90 });
    updateSettings(ctx, { retention: { trash: { days: 60 } } });
    plan(ctx, { retention_days: 30 });
    expect(days(ctx)).toEqual([30, 30]);
    plan(ctx, { retention_days: 90 });
    expect(days(ctx)).toEqual([60, 90]);
  });

  it("'plan' takes a limit away again", () => {
    const ctx = world({ retention_days: 90 });
    updateSettings(ctx, { retention: { trash: { days: 10 } } });
    expect(days(ctx)[0]).toBe(10);
    updateSettings(ctx, { retention: { trash: { days: "plan" } } });
    expect(days(ctx)[0]).toBe(90);
    expect((getSettingsDict(ctx).retention_plan as { follows: Record<string, boolean> }).follows.trash).toBe(true);
  });

  it("stores only what was set: another limit keeps its default", () => {
    const ctx = world();
    updateSettings(ctx, { retention: { notifications: { days: 5 } } });
    const stored = ctx.db.one<{ value: unknown }>("instance_setting", "SELECT value FROM instance_setting WHERE key = 'retention'")!.value;
    expect(stored).toEqual({ notifications: { days: 5 } });
    expect(effectiveRetention(ctx).notifications).toEqual({ days: 5, count: 500 });
  });

  it("without a record nothing is capped: the default, a long time and 'no limit' stay", () => {
    const ctx = world();
    expect(days(ctx)).toEqual([30, 30]);
    updateSettings(ctx, { retention: { trash: { days: 400 }, orphaned_files: { days: null } } });
    expect(days(ctx)).toEqual([400, null]);
    expect((getSettingsDict(ctx).retention_plan as { max_days: number | null }).max_days).toBeNull();
  });

  it("the migration takes the old default out of the stored limits, and leaves a choice", () => {
    const ctx = world();
    const sql = MIGRATIONS.find((m) => m.version === 6)!.sql.split(";").filter((s) => s.includes("UPDATE instance_setting")).join(";");
    const store = (v: unknown) => ctx.db.run(
      "INSERT INTO instance_setting (key, value, updated_at) VALUES ('retention', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", JSON.stringify(v), T0);
    const stored = () => ctx.db.one<{ value: unknown }>("instance_setting", "SELECT value FROM instance_setting WHERE key = 'retention'")!.value;
    store({ trash: { days: 30 }, orphaned_files: { days: 30 }, notifications: { days: 90, count: 500 } });
    ctx.db.sql.exec(sql);
    expect(stored()).toEqual({ notifications: { days: 90, count: 500 } });
    store({ trash: { days: 7 }, orphaned_files: { days: null } });
    ctx.db.sql.exec(sql);
    expect(stored()).toEqual({ trash: { days: 7 }, orphaned_files: { days: null } });
  });
});

describe("the integrations of a plan", () => {
  const standard = { features: { integrations: true, integration_dropbox: false, integration_quickbooks: false } };

  it("a provider the plan names false is off; one it does not name is on", () => {
    const ctx = world(standard);
    expect(integrationOn(ctx, "dropbox")).toBe(false);
    expect(integrationOn(ctx, "slack")).toBe(true);
    expect(integrationOn(ctx, "scope")).toBe(true);
    expect(() => requirePlan(ctx, "dropbox")).toThrow(LimitReached);
    expect(() => requirePlan(ctx, "slack")).not.toThrow();
  });

  it("no integration is on when the plan has none, and all are on without a record", () => {
    expect(integrationOn(world({ features: { integrations: false } }), "slack")).toBe(false);
    expect(integrationOn(world(), "dropbox")).toBe(true);
  });

  it("a paused connection gets no sync; the same connection syncs when the plan includes it", () => {
    const ctx = world(standard);
    const conn = { id: "c1", provider: "quickbooks" } as IntegrationConnection;
    expect(requestSync(ctx, conn)).toBe(false);
    expect(ctx.db.value("SELECT count(*) FROM job")).toBe(0);
    plan(ctx, { features: { integrations: true } });
    expect(requestSync(ctx, conn)).toBe(true);
    expect(ctx.db.value("SELECT count(*) FROM job WHERE kind = 'integration_sync'")).toBe(1);
  });
});

describe("snapshot days", () => {
  it("is the plan's number, else 30", () => {
    expect(snapshotDays(world().db)).toBe(30);
    expect(snapshotDays(world({ snapshot_days: 7 }).db)).toBe(7);
    expect(snapshotDays(world({ snapshot_days: 90 }).db)).toBe(90);
  });
});

describe("the audit log", () => {
  const ann = { type: "user", user_id: "u1", label: "Ann" };

  it("lists events newest first, a page at a time, with the workspace's name while it exists", () => {
    const ctx = world();
    const ws = workspace(ctx, "Sales");
    for (let i = 0; i < 5; i++) audit.record(ctx, ann, "board.created", { kind: "board", id: `b${i}`, label: `Board ${i}`, workspace_id: ws });
    audit.record(ctx, ann, "workspace.deleted", { kind: "workspace", id: "gone", label: "Old", workspace_id: "gone" });
    const first = audit.list(ctx, { limit: 4 });
    expect(first.items.map((e) => e.target_label)).toEqual(["Old", "Board 4", "Board 3", "Board 2"]);
    expect(first.items[0].workspace_name).toBeNull();
    expect(first.items[1].workspace_name).toBe("Sales");
    const second = audit.list(ctx, { limit: 4, before: first.next });
    expect(second.items.map((e) => e.target_label)).toEqual(["Board 1", "Board 0"]);
    expect(second.next).toBeNull();
  });

  it("filters by workspace, person, action group and text", () => {
    const ctx = world();
    const a = workspace(ctx, "A"), b = workspace(ctx, "B");
    audit.record(ctx, ann, "member.added", { kind: "user", id: "u2", label: "Bob · bob@x.test", workspace_id: a }, { role: "member" });
    audit.record(ctx, { type: "user", user_id: "u2", label: "Bob" }, "member.removed", { kind: "user", id: "u3", label: "Cy", workspace_id: b });
    audit.record(ctx, null, "subscription.plan_changed", { kind: "subscription", label: "pro" });
    audit.record(ctx, { type: "api", user_id: "u1", label: "Key 100%" }, "membership", { kind: "x", label: "not a member event" });
    expect(audit.list(ctx, { workspace_id: a }).items.map((e) => e.action)).toEqual(["member.added"]);
    expect(audit.list(ctx, { actor_id: "u2" }).items.map((e) => e.action)).toEqual(["member.removed"]);
    expect(audit.list(ctx, { action: "member" }).items.map((e) => e.action)).toEqual(["member.removed", "member.added"]);
    expect(audit.list(ctx, { action: "member.added" }).items).toHaveLength(1);
    expect(audit.list(ctx, { q: "bob@x" }).items.map((e) => e.action)).toEqual(["member.added"]);
    expect(audit.list(ctx, { q: "100%" }).items.map((e) => e.actor_type)).toEqual(["api"]);
    expect(audit.list(ctx, { action: "subscription" }).items[0]).toMatchObject({ actor_type: "system", actor_label: "System", detail: {} });
    expect(audit.actions(ctx)).toEqual(["member.added", "member.removed", "membership", "subscription.plan_changed"]);
  });

  it("writes a CSV that a spreadsheet does not run as a formula", () => {
    const ctx = world();
    audit.record(ctx, { type: "user", user_id: "u1", label: '=HYPERLINK("x")' }, "board.created", { kind: "board", label: 'A "quoted" name' });
    const [head, line] = audit.csv(ctx).trim().split("\r\n");
    expect(head).toBe("when,who,who_type,action,target_kind,target,workspace,detail");
    expect(line).toContain(`"'=HYPERLINK(""x"")"`);
    expect(line).toContain('"A ""quoted"" name"');
  });

  it("never fails the change it belongs to", () => {
    const ctx = world();
    ctx.db.sql.exec("DROP TABLE audit_event");
    expect(() => audit.record(ctx, ann, "board.created")).not.toThrow();
  });

  it("is trimmed by the retention kind audit_events", () => {
    const ctx = world();
    audit.record(ctx, ann, "old");
    ctx.db.run("UPDATE audit_event SET at = ?", new Date(Date.now() - 400 * 86_400_000).toISOString());
    audit.record(ctx, ann, "new");
    expect(prune(ctx, "audit_events", effectiveRetention(ctx).audit_events.days, undefined)).toBe(1);
    expect(audit.list(ctx).items.map((e) => e.action)).toEqual(["new"]);
  });
});
