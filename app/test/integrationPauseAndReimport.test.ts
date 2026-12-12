/** A connection that the plan paused reads and writes nothing in the service (INTG-4, INTG-5): no upload into a record
 *  column, no list of choices, and no sync from a job that was queued before the pause. An import into the same board
 *  again keeps an automation that a person changed, never turns one on again, and writes audit events (GAPE-14). */
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HonoEnv } from "../src/api/app";
import { router as connectionsRouter } from "../src/api/routes/connections";
import "../src/automations";
import "../src/integrations";
import { recordData, type RecordData } from "../src/integrations/base";
import { uploadTarget } from "../src/integrations/files";
import * as imports from "../src/integrations/imports";
import { getProvider } from "../src/integrations/registry";
import * as sync from "../src/integrations/sync";
import type { Automation, Board, IntegrationConnection } from "../src/models";
import { LimitReached } from "../src/services/entitlements";
import { ServiceError } from "../src/services/errors";
import { USER, admin, board, connection, ctx, db, fresh, recordColumn } from "./integrationBaselineWorld";

beforeEach(() => fresh());
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** A plan without the provider (as Standard is for Dropbox and QuickBooks). */
const pause = (provider: string) => db.setMeta("entitlements", { plan: "standard", features: { integrations: true, [`integration_${provider}`]: false } });

describe("a connection that the plan paused", () => {
  it("takes no upload into a record column", () => {
    const conn = connection("dropbox", "Dropbox");
    const B = board("Files");
    const col = recordColumn(B, conn, "file", "File");
    expect(uploadTarget(ctx(), admin, B, col.id).conn.id).toBe(conn.id);
    pause("dropbox");
    expect(() => uploadTarget(ctx(), admin, B, col.id)).toThrow(LimitReached);
  });

  it("gives no list of choices", async () => {
    const conn = connection("slack", "Slack");
    pause("slack");
    const fetched = vi.fn();
    vi.stubGlobal("fetch", fetched);
    const api = new Hono<HonoEnv>();
    api.onError((err, c) => (err instanceof ServiceError ? c.json({ detail: err.message }, err.status as 400) : c.json({ detail: String(err) }, 500)));
    api.use("*", async (c, next) => {
      c.set("ctx", ctx());
      const u = db.one<{ id: string; name: string; email: string }>("user", 'SELECT * FROM "user" WHERE id = ?', USER)!;
      c.set("auth", { user: u, actor: admin } as never);
      await next();
    });
    api.route("/api/v1", connectionsRouter);
    const kind = Object.keys(getProvider("slack").choices)[0];
    const r = await api.request(`/api/v1/connections/${conn.id}/choices/${kind}`);
    expect(r.status).toBe(402);
    expect(fetched).not.toHaveBeenCalled();
  });

  it("runs no sync from a job that was queued before the pause", async () => {
    const conn = connection("quickbooks", "QuickBooks");
    pause("quickbooks");
    const fetched = vi.fn();
    vi.stubGlobal("fetch", fetched);
    await sync.run(ctx(), conn.id);
    expect(fetched).not.toHaveBeenCalled();
    expect(db.get<IntegrationConnection>("integration_connection", conn.id)!.last_error).toBeNull();
  });
});

describe("an import into the same board again", () => {
  const customers = [recordData("c1", "Acme", { fields: { name: "Acme", email: "ap@acme.test" } })];
  const serve = (list: RecordData[]) => {
    const p = getProvider("quickbooks");
    vi.spyOn(p, "listRecords").mockImplementation(async () => [list, null]);
    vi.spyOn(p, "fetch").mockImplementation(async () => []);
  };
  const opts = { fields: ["email"], addNew: true, nameField: "email" };
  const autos = (boardId: string) => db.all<Automation>("automation", "SELECT * FROM automation WHERE board_id = ?", boardId);
  const events = (action: string) => Number(db.value("SELECT count(*) FROM audit_event WHERE action = ?", action));

  async function firstImport(conn: IntegrationConnection): Promise<Board> {
    serve(customers);
    const first = await imports.run(ctx(), admin, conn, imports.choose(getProvider("quickbooks"), "customers", opts), { board: null, name: "Clients" });
    vi.restoreAllMocks();
    return db.get<Board>("board", String(first.board_id))!;
  }

  it("keeps an automation whose steps a person changed, and leaves a turned-off one off", async () => {
    const conn = connection("quickbooks", "QuickBooks");
    const b = await firstImport(conn);
    expect(events("automation.created")).toBe(1);
    const [auto] = autos(b.id);
    const steps = [...auto.actions, { type: "notify", message: "New customer" }];
    db.update("automation", { actions: steps, enabled: false }, "id = ?", auto.id);
    serve([...customers, recordData("c2", "Bolt", { fields: { name: "Bolt", email: "b@bolt.test" } })]);
    const again = await imports.run(ctx(), admin, conn, imports.choose(getProvider("quickbooks"), "customers", opts), { board: b, name: "" });
    const [after] = autos(b.id);
    expect(after.actions).toEqual(steps);
    expect(Boolean(after.enabled)).toBe(false);
    expect(again.notes).toEqual([`The board has the automation “${auto.name}” for this already: its steps are not the import's, so the import did not change it (it stays off)`]);
    expect(events("automation.changed")).toBe(0);
  });

  it("leaves a turned-off automation off when its steps are the import's", async () => {
    const conn = connection("quickbooks", "QuickBooks");
    const b = await firstImport(conn);
    const [auto] = autos(b.id);
    db.update("automation", { enabled: false }, "id = ?", auto.id);
    serve([...customers, recordData("c3", "Core", { fields: { name: "Core", email: "c@core.test" } })]);
    await imports.run(ctx(), admin, conn, imports.choose(getProvider("quickbooks"), "customers", opts), { board: b, name: "" });
    expect(Boolean(autos(b.id)[0].enabled)).toBe(false);
    expect(autos(b.id)).toHaveLength(1);
  });
});
