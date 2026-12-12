/** A write from an old copy of a row (QBP-1). A network step reads the row, awaits the service, and then writes the
 *  item. Another request can change the row during the await. `RowService.update` starts from the row as stored now, so
 *  the other request's edit, trash or move stays. `RemoteAction.link` stops when the row is gone, in the trash or moved,
 *  and the run log keeps the record that the service made. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import "../src/automations";
import { runAutomation } from "../src/automations/engine";
import "../src/integrations";
import { registerSteps } from "../src/integrations/automations";
import { EntitySpec, Provider, type RecordData, recordData, remoteField } from "../src/integrations/base";
import type { Api } from "../src/integrations/http";
import * as records from "../src/integrations/records";
import { PROVIDERS } from "../src/integrations/registry";
import type { IntegrationConnection, Row } from "../src/models";
import { ROW_UPDATED, domainEvent } from "../src/services/events";
import { RowService, getRow } from "../src/services/rows";
import { WS, admin, automation, board, connection, ctx, db, field, fresh, member, recordColumn, row } from "./integrationBaselineWorld";

/** A provider whose `create` runs `during` before it answers: what another request does while the service works. */
class Slow extends Provider {
  during: () => void = () => undefined;
  made = 0;
  constructor() {
    super();
    this.key = "slowrun";
    this.label = "Slow";
    this.entities = {
      Invoice: new EntitySpec("Invoice", "Invoice", { creatable: true, fields: [remoteField("customer", "Customer", "text", { writable: true })] }),
    };
  }
  async authHeaders(): Promise<Record<string, string>> {
    return {};
  }
  async create(_api: Api, _entity: string, values: Record<string, any>): Promise<RecordData> {
    await Promise.resolve();
    this.during();
    this.made++;
    return recordData(`inv-${this.made}`, `Invoice ${this.made}`, { fields: { ...values } });
  }
}

let slow: Slow;
let conn: IntegrationConnection;
let B: ReturnType<typeof board>;
let other: ReturnType<typeof board>;
let invoiceCol: string, poCol: string;
let item: Row;

beforeEach(() => {
  fresh();
  slow = new Slow();
  PROVIDERS.set(slow.key, slow);
  registerSteps(slow);
  conn = connection(slow.key, "Slow books");
  B = board("Orders");
  other = board("Archive");
  invoiceCol = recordColumn(B, conn, "Invoice", "Invoice").id;
  poCol = field(B, "PO", "text").id;
  item = row(B, { [B.name_id]: "Order 1" }, { group_id: B.group_id });
});
afterEach(() => PROVIDERS.delete("slowrun"));

const stored = (id: string) => getRow(ctx(), id)!;
const event = () => domainEvent({ type: ROW_UPDATED, workspace_id: WS, board_id: B.id, row_id: item.id, actor: admin, data: { changes: [] } });
const createStep = () => automation(B, "Invoice it", { type: "row_updated" }, [{ type: "slowrun.record_create", field_id: invoiceCol, values: { customer: "{Name}" } }]);

describe("RowService.update from an old copy", () => {
  it("keeps a value that another request wrote after the copy was read", () => {
    const old = stored(item.id);
    new RowService(ctx(), member).update(stored(item.id), { [poCol]: "PO-7" });
    new RowService(ctx(), admin).update(old, { [B.name_id]: "Order 1b" });
    expect(stored(item.id).data).toEqual({ [B.name_id]: "Order 1b", [poCol]: "PO-7" });
  });

  it("keeps an item in the trash, and a move to another group", () => {
    const g2 = "00000000-0000-4000-8000-0000000000f1";
    db.insert("board_group", { id: g2, board_id: B.id, name: "G2", position: 1, created_at: item.created_at, updated_at: item.created_at });
    const old = stored(item.id);
    new RowService(ctx(), member).update(stored(item.id), {}, { groupId: g2 });
    new RowService(ctx(), member).delete(stored(item.id));
    new RowService(ctx(), admin).update(old, { [poCol]: "late" });
    const now = stored(item.id);
    expect(now.deleted_at).not.toBeNull();
    expect(now.group_id).toBe(g2);
    expect(now.data[poCol]).toBe("late");
  });

  it("updates the caller's copy in place, so its graph reads the stored values", () => {
    const old = stored(item.id);
    new RowService(ctx(), member).update(stored(item.id), { [poCol]: "PO-8" });
    new RowService(ctx(), admin).update(old, { [B.name_id]: "Renamed" });
    expect(old.data).toEqual({ [B.name_id]: "Renamed", [poCol]: "PO-8" });
  });
});

describe("a network step that writes the item after the service answered", () => {
  it("keeps an edit that a person made to the item during the request", async () => {
    slow.during = () => new RowService(ctx(), member).update(stored(item.id), { [poCol]: "PO-42" });
    const run = await runAutomation(ctx(), createStep(), event());
    expect(run.status).toBe("success");
    expect(stored(item.id).data).toEqual({ [B.name_id]: "Order 1", [poCol]: "PO-42", [invoiceCol]: "inv-1" });
  });

  it("leaves an item that went to the trash during the request in the trash, and the run log names the record", async () => {
    slow.during = () => new RowService(ctx(), member).delete(stored(item.id));
    const run = await runAutomation(ctx(), createStep(), event());
    const now = stored(item.id);
    expect(now.deleted_at).not.toBeNull();
    expect(now.data[invoiceCol]).toBeUndefined();
    const step = (run.log as Record<string, any>[]).find((s) => s.action === "slowrun.record_create")!;
    expect(step.result).toMatchObject({ created: "Invoice 1", id: "inv-1" });
    expect(String(step.result.stopped)).toMatch(/deleted or moved during the step/);
    // The record is cached: the sync does not report it as new later.
    expect(records.getMany(ctx(), conn.id, "Invoice", ["inv-1"]).get("inv-1")).toBeTruthy();
  });

  it("does not link the record on an item that moved to another board during the request", async () => {
    slow.during = () => db.run('UPDATE "row" SET board_id = ? WHERE id = ?', other.id, item.id);
    const run = await runAutomation(ctx(), createStep(), event());
    expect(stored(item.id).board_id).toBe(other.id);
    expect(stored(item.id).data[invoiceCol]).toBeUndefined();
    const step = (run.log as Record<string, any>[]).find((s) => s.action === "slowrun.record_create")!;
    expect(step.result).toMatchObject({ id: "inv-1" });
  });
});
