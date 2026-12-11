/** Baseline of the runs of remote steps (github-integration-plan.md, section 7.1, step 1): `RemoteAction.recordColumn`,
 *  `linkedId`, `link` and `checkLinked` (src/integrations/automations.ts) on a record column of the item's board act on
 *  the item. A fake provider records each call. This holds in an automation that a subitem starts too: the steps act on
 *  the item, not on the subitem. After F12 a column of the item's board still resolves to the item first. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import "../src/automations";
import { runAutomation } from "../src/automations/engine";
import "../src/integrations";
import { registerSteps } from "../src/integrations/automations";
import { EntitySpec, Provider, type RecordData, importSpec, recordData, remoteField } from "../src/integrations/base";
import type { Api } from "../src/integrations/http";
import * as records from "../src/integrations/records";
import { PROVIDERS } from "../src/integrations/registry";
import type { AutomationRun, IntegrationConnection, Row } from "../src/models";
import { type DomainEvent, ROW_CREATED, ROW_UPDATED, domainEvent } from "../src/services/events";
import { WS, admin, automation, board, connection, ctx, db, field, fresh, recordColumn, row, subitems } from "./integrationBaselineWorld";

/** A provider of invoices that name a customer. `calls` lists every call to the service, in order. */
class Fake extends Provider {
  calls: unknown[][] = [];
  remote = new Map<string, RecordData>();
  made = 0;
  constructor() {
    super();
    this.key = "fakerun";
    this.label = "Fake";
    this.entities = {
      Invoice: new EntitySpec("Invoice", "Invoice", { creatable: true, updatable: true,
        fields: [remoteField("customer", "Customer", "text", { writable: true, required: true }), remoteField("memo", "Memo", "text", { writable: true }),
          remoteField("number", "Number"), remoteField("status", "Status", "status"), remoteField("customer_id", "Customer id")],
        statuses: { Open: "blue", Paid: "green" },
        lines: [remoteField("item", "Item", "text", { writable: true }), remoteField("quantity", "Qty", "number", { writable: true }),
          remoteField("rate", "Rate", "money", { writable: true })] }),
      Customer: new EntitySpec("Customer", "Customer", { creatable: true, updatable: true }),
    };
    this.imports = [importSpec("invoices", "Invoices", "", "Invoice", { related: [{ field: "customer_id", entity: "Customer", label: "Customer" }] })];
  }
  async authHeaders(): Promise<Record<string, string>> {
    return {};
  }
  async create(_api: Api, entity: string, values: Record<string, any>, lines: Record<string, any>[], options: Record<string, any> | null = null): Promise<RecordData> {
    this.calls.push(["create", entity, values, lines, options]);
    this.made++;
    return recordData(`new-${this.made}`, `Invoice ${this.made}`, { fields: { ...values, number: String(this.made) }, status: "Open" });
  }
  async update(_api: Api, entity: string, externalId: string, values: Record<string, any>): Promise<RecordData> {
    this.calls.push(["update", entity, externalId, values]);
    return recordData(externalId, `Invoice ${externalId}`, { fields: { ...values }, status: "Open" });
  }
  async fetch(_api: Api, entity: string, ids: string[]): Promise<RecordData[]> {
    this.calls.push(["fetch", entity, ids]);
    return ids.flatMap((i) => this.remote.get(`${entity}|${i}`) ?? []);
  }
}

let fake: Fake;
let conn: IntegrationConnection;
let B: ReturnType<typeof board>;
let S: ReturnType<typeof subitems>;
const col: Record<string, string> = {};
let item: Row, widget: Row, gadget: Row;

beforeEach(() => {
  fresh();
  fake = new Fake();
  PROVIDERS.set(fake.key, fake);
  registerSteps(fake);
  conn = connection(fake.key, "Fake books");
  B = board("Orders");
  S = subitems(B);
  col.invoice = recordColumn(B, conn, "Invoice", "Invoice").id;
  col.customer = recordColumn(B, conn, "Customer", "Customer").id;
  col.subQty = field(S, "Qty", "number").id;
  col.subRate = field(S, "Rate", "number").id;
  col.subInvoice = recordColumn(S, conn, "Invoice", "Line invoice").id;
  item = row(B, { [B.name_id]: "Order 1", [col.invoice]: "i1" }, { group_id: B.group_id });
  widget = row(S, { [S.name_id]: "Widget", [col.subQty]: 2, [col.subRate]: 5, [col.subInvoice]: "i9" }, { parent_row_id: item.id });
  gadget = row(S, { [S.name_id]: "Gadget", [col.subQty]: 1, [col.subRate]: 7.5 }, { parent_row_id: item.id });
});

afterEach(() => {
  PROVIDERS.delete("fakerun");
});

const event = (type: string, boardId: string, rowId: string): DomainEvent =>
  domainEvent({ type, workspace_id: WS, board_id: boardId, row_id: rowId, actor: admin, data: { changes: [] } });
const rowData = (id: string) => db.get<Row>("row", id)!.data;
const shape = (r: AutomationRun) => ({ status: r.status, error: r.error, log: r.log });

async function runOn(trigger: Record<string, unknown>, actions: Record<string, unknown>[], e: DomainEvent): Promise<AutomationRun> {
  return runAutomation(ctx(), automation(B, "A", trigger, actions), e);
}

describe("a record step in an automation of the item", () => {
  it("record_create sends the values, the lines from the subitems and the item's id, then links the record on the item", async () => {
    const run = await runOn({ type: "row_updated" }, [{ type: "fakerun.record_create", field_id: col.invoice, replace: true,
      values: { customer: "{Name}", memo: "Row {$row.number}", number: "x" },
      lines: { source: "subitems", values: { item: "{Name}", quantity: "{Qty}", rate: "{Rate}", other: "y" } } }], event(ROW_UPDATED, B.id, item.id));
    expect(fake.calls).toEqual([["create", "Invoice", { customer: "Order 1", memo: "Row 1" },
      [{ item: "Widget", quantity: "2", rate: "5" }, { item: "Gadget", quantity: "1", rate: "7.5" }], { item_id: item.id }]]);
    expect(shape(run)).toEqual({ status: "success", error: null, log: [
      { step: "conditions", status: "ok" },
      { step: 0, action: "fakerun.record_create", label: "Fake: create a record", status: "ok", result: { created: "Invoice 1", id: "new-1" } },
    ] });
    expect(rowData(item.id)).toEqual({ [B.name_id]: "Order 1", [col.invoice]: "new-1" });
    expect(rowData(widget.id)[col.subInvoice]).toBe("i9");
    expect(records.asData(records.getMany(ctx(), conn.id, "Invoice", ["new-1"]).get("new-1")!)).toEqual(
      recordData("new-1", "Invoice 1", { fields: { customer: "Order 1", memo: "Row 1", number: "1" }, status: "Open" }));
  });

  it("record_create with one line from templates", async () => {
    await runOn({ type: "row_updated" }, [{ type: "fakerun.record_create", field_id: col.invoice,
      values: { customer: "{Name}" }, lines: { source: "single", values: { item: "Fee", quantity: "1" } } }], event(ROW_UPDATED, B.id, item.id));
    expect(fake.calls).toEqual([["create", "Invoice", { customer: "Order 1" }, [{ item: "Fee", quantity: "1" }], { item_id: item.id }]]);
  });

  it("record_create without a required value fails before any call", async () => {
    const run = await runOn({ type: "row_updated" }, [{ type: "fakerun.record_create", field_id: col.invoice, values: { memo: "x" } }],
      event(ROW_UPDATED, B.id, item.id));
    expect(fake.calls).toEqual([]);
    expect(shape(run)).toEqual({ status: "failed", error: "Invoice: 'Customer' is required", log: [
      { step: "conditions", status: "ok" },
      { step: 0, action: "fakerun.record_create", label: "Fake: create a record", status: "failed", message: "Invoice: 'Customer' is required" },
    ] });
  });

  it("record_create with Replace off stops on an item that links a record already", async () => {
    const run = await runOn({ type: "row_updated" }, [{ type: "fakerun.record_create", field_id: col.invoice, replace: false, values: { customer: "x" } },
      { type: "add_comment", body: "after" }], event(ROW_UPDATED, B.id, item.id));
    expect(fake.calls).toEqual([]);
    expect(shape(run)).toEqual({ status: "success", error: null, log: [
      { step: "conditions", status: "ok" },
      { step: 0, action: "fakerun.record_create", label: "Fake: create a record", status: "ok", result: { stopped: "“Invoice” is linked already" } },
    ] });
  });

  it("record_update sends the item's linked id", async () => {
    const run = await runOn({ type: "row_updated" }, [{ type: "fakerun.record_update", field_id: col.invoice, values: { memo: "Thanks {Name}", status: "Paid" } }],
      event(ROW_UPDATED, B.id, item.id));
    expect(fake.calls).toEqual([["update", "Invoice", "i1", { memo: "Thanks Order 1" }]]);
    expect(run.log[1]).toEqual({ step: 0, action: "fakerun.record_update", label: "Fake: update the linked record", status: "ok", result: { updated: "Invoice i1" } });
  });

  it("record_update stops on an item that links nothing", async () => {
    db.run(`UPDATE "row" SET data = json_remove(data, ?) WHERE id = ?`, `$."${col.invoice}"`, item.id);
    const run = await runOn({ type: "row_updated" }, [{ type: "fakerun.record_update", field_id: col.invoice, values: { memo: "x" } }],
      event(ROW_UPDATED, B.id, item.id));
    expect(fake.calls).toEqual([]);
    expect(shape(run)).toEqual({ status: "success", error: null, log: [
      { step: "conditions", status: "ok" },
      { step: 0, action: "fakerun.record_update", label: "Fake: update the linked record", status: "ok", result: { stopped: "“Invoice” is empty on this item" } },
    ] });
  });
});

describe("a record step in an automation that a subitem starts", () => {
  it("record_update on a column of the item's board updates the item's record, not the subitem's", async () => {
    const run = await runOn({ type: "subitem_created" }, [{ type: "fakerun.record_update", field_id: col.invoice, values: { memo: "{$subitem.title}" } }],
      event(ROW_CREATED, S.id, widget.id));
    expect(fake.calls).toEqual([["update", "Invoice", "i1", { memo: "Widget" }]]);
    expect(run.row_id).toBe(widget.id);
    expect(run.status).toBe("success");
  });

  it("record_create on a column of the item's board links the new record on the item", async () => {
    const run = await runOn({ type: "subitem_field_changed", field_id: col.subQty }, [{ type: "fakerun.record_create", field_id: col.invoice,
      values: { customer: "{Name} / {$subitem[Name]}" } }], event(ROW_UPDATED, S.id, gadget.id));
    expect(fake.calls).toEqual([["create", "Invoice", { customer: "Order 1 / Gadget" }, [], { item_id: item.id }]]);
    expect(run.status).toBe("success");
    expect(rowData(item.id)[col.invoice]).toBe("new-1");
    expect(rowData(gadget.id)).toEqual({ [S.name_id]: "Gadget", [col.subQty]: 1, [col.subRate]: 7.5 });
  });

  it("a test run on the item takes its first subitem; the step still acts on the item", async () => {
    const run = await runOn({ type: "subitem_created" }, [{ type: "fakerun.record_update", field_id: col.invoice, values: { memo: "{$subitem.title}" } }],
      domainEvent({ type: "automation.test", workspace_id: WS, board_id: B.id, row_id: item.id, actor: admin }));
    expect(fake.calls).toEqual([["update", "Invoice", "i1", { memo: "Widget" }]]);
    expect(run.status).toBe("success");
  });
});

describe("a record step whose column or connection is gone", () => {
  const failed = (action: string, label: string, message: string) => ({ status: "failed", error: message, log: [
    { step: "conditions", status: "ok" }, { step: 0, action, label, status: "failed", message }] });

  it("a column of the subitems board in an automation of the item fails as a column that no longer exists", async () => {
    const run = await runOn({ type: "row_updated" }, [{ type: "fakerun.record_update", field_id: col.subInvoice, values: { memo: "x" } }],
      event(ROW_UPDATED, B.id, item.id));
    expect(fake.calls).toEqual([]);
    expect(shape(run)).toEqual(failed("fakerun.record_update", "Fake: update the linked record", "The record column no longer exists"));
  });

  it("a deleted column", async () => {
    const aid = automation(B, "A", { type: "row_updated" }, [{ type: "fakerun.record_update", field_id: col.invoice, values: { memo: "x" } }]);
    db.run("DELETE FROM field WHERE id = ?", col.invoice);
    const run = await runAutomation(ctx(), aid, event(ROW_UPDATED, B.id, item.id));
    expect(fake.calls).toEqual([]);
    expect(shape(run)).toEqual(failed("fakerun.record_update", "Fake: update the linked record", "The record column no longer exists"));
  });

  it("a removed connection", async () => {
    db.run("DELETE FROM integration_connection WHERE id = ?", conn.id);
    const run = await runOn({ type: "row_updated" }, [{ type: "fakerun.record_update", field_id: col.invoice, values: { memo: "x" } }],
      event(ROW_UPDATED, B.id, item.id));
    expect(shape(run)).toEqual(failed("fakerun.record_update", "Fake: update the linked record", "“Invoice”: its connection was removed"));
  });

  it("a connection made read-only after the save", async () => {
    db.run(`UPDATE integration_connection SET settings = '{"read_only":true}' WHERE id = ?`, conn.id);
    const run = await runOn({ type: "row_updated" }, [{ type: "fakerun.record_update", field_id: col.invoice, values: { memo: "x" } }],
      event(ROW_UPDATED, B.id, item.id));
    expect(fake.calls).toEqual([]);
    expect(shape(run)).toEqual(failed("fakerun.record_update", "Fake: update the linked record",
      "“Invoice”: “Fake books” is read-only, so nothing can be changed in Fake through it"));
  });
});

describe("record_item with related links", () => {
  it("names, groups and links the item from the record, and reads the related record that the cache lacks", async () => {
    db.tx(() => records.store(ctx(), conn.id, "Invoice", [recordData("i1", "Invoice 1", { status: "Paid",
      fields: { number: "INV-1", customer_id: "c5", status: "Paid", customer: "Acme" } })]));
    fake.remote.set("Customer|c5", recordData("c5", "Acme"));
    const run = await runOn({ type: "fakerun.record_created", field_id: col.invoice }, [{ type: "fakerun.record_item", field_id: col.invoice,
      name_field: "number", group_by: "status", related: { customer_id: col.customer } }], event(ROW_UPDATED, B.id, item.id));
    expect(fake.calls).toEqual([["fetch", "Customer", ["c5"]]]);
    expect(shape(run)).toEqual({ status: "success", error: null, log: [
      { step: "conditions", status: "ok" },
      { step: 0, action: "fakerun.record_item", label: "Fake: set up the new record's item", status: "ok", result: { item: "Invoice 1", changed: 3 } },
    ] });
    const now = db.get<Row>("row", item.id)!;
    expect(now.data).toEqual({ [B.name_id]: "INV-1", [col.invoice]: "i1", [col.customer]: "c5" });
    expect(db.raw("SELECT name, color FROM board_group WHERE id = ?", now.group_id)).toEqual([{ name: "Paid", color: "green" }]);
    // Again: nothing to change, and the cache has the customer now.
    fake.calls = [];
    const again = await runAutomation(ctx(), run.automation_id, event(ROW_UPDATED, B.id, item.id));
    expect(fake.calls).toEqual([]);
    expect(again.log[1]).toMatchObject({ result: { item: "Invoice 1", changed: 0 } });
  });

  it("stops when the record is not in the cache", async () => {
    const run = await runOn({ type: "row_updated" }, [{ type: "fakerun.record_item", field_id: col.invoice }], event(ROW_UPDATED, B.id, item.id));
    expect(run.log[1]).toEqual({ step: 0, action: "fakerun.record_item", label: "Fake: set up the new record's item", status: "ok",
      result: { stopped: "“Invoice”: the record isn't known yet" } });
  });
});
