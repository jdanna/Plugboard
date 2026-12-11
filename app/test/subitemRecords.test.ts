/** F11 and F12 (github-integration-plan.md, section 4.16; section 7.1, step 2): automations on a subitem's linked record.
 *
 *  - F11: the trigger `<provider>.subitem_record_changed` hears a change of a record that a subitem links. It starts once,
 *    with `a.subitem` set to that subitem. It does not start a `record_changed` automation of the item's board, and a
 *    change of the item's own record does not start it.
 *  - F12: in an automation that a subitem starts, a remote step may name a record column of the subitems board. It then
 *    acts on the subitem. A column of the item's board still acts on the item. With no subitem, the step stops with
 *    "No subitem". Outside a subitem trigger, the subitem column is refused, as before.
 *
 *  The baseline tests (automationMatching, remoteActionRuns, automationDefinitions) hold today's behavior. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import "../src/automations";
import { ACTIONS } from "../src/automations/actions";
import { checkSaved } from "../src/automations/check";
import { matchingAutomations, runAutomation } from "../src/automations/engine";
import { TRIGGERS } from "../src/automations/triggers";
import "../src/integrations";
import { checkStep, registerSteps } from "../src/integrations/automations";
import { EntitySpec, Provider, type RecordData, recordData, remoteField } from "../src/integrations/base";
import type { Api } from "../src/integrations/http";
import * as records from "../src/integrations/records";
import { PROVIDERS } from "../src/integrations/registry";
import * as sync from "../src/integrations/sync";
import type { Automation, AutomationRun, Board, IntegrationConnection, Row } from "../src/models";
import { type Actor, actor } from "../src/services/actor";
import { type DomainEvent, RECORD_CHANGED, ROW_UPDATED, domainEvent, eventFromDict, publish } from "../src/services/events";
import { WS, admin, automation, board, connection, ctx, db, field, fresh, member, recordColumn, row, subitems } from "./integrationBaselineWorld";

/** A provider of invoices and estimates. `calls` lists every call to the service, in order. */
class Fake extends Provider {
  calls: unknown[][] = [];
  made = 0;
  constructor() {
    super();
    this.key = "fakesub";
    this.label = "Fake";
    this.entities = {
      Invoice: new EntitySpec("Invoice", "Invoice", { creatable: true, updatable: true,
        fields: [remoteField("customer", "Customer", "text", { writable: true, required: true }), remoteField("memo", "Memo", "text", { writable: true }),
          remoteField("status", "Status", "status")],
        statuses: { Open: "blue", Paid: "green" } }),
      Estimate: new EntitySpec("Estimate", "Estimate", { creatable: false, updatable: false }),
    };
  }
  async authHeaders(): Promise<Record<string, string>> {
    return {};
  }
  async create(_api: Api, entity: string, values: Record<string, any>, lines: Record<string, any>[], options: Record<string, any> | null = null): Promise<RecordData> {
    this.calls.push(["create", entity, values, lines, options]);
    this.made++;
    return recordData(`new-${this.made}`, `Invoice ${this.made}`, { fields: { ...values }, status: "Open" });
  }
  async update(_api: Api, entity: string, externalId: string, values: Record<string, any>): Promise<RecordData> {
    this.calls.push(["update", entity, externalId, values]);
    return recordData(externalId, `Invoice ${externalId}`, { fields: { ...values }, status: "Open" });
  }
  async fetch(_api: Api, entity: string, ids: string[]): Promise<RecordData[]> {
    this.calls.push(["fetch", entity, ids]);
    return [];
  }
}

let fake: Fake;
let conn: IntegrationConnection;
let B: ReturnType<typeof board>;
let S: ReturnType<typeof subitems>;
let other: ReturnType<typeof board>;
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
  other = board("Other");
  col.invoice = recordColumn(B, conn, "Invoice", "Invoice").id;
  col.notes = field(B, "Notes", "text").id;
  col.subQty = field(S, "Qty", "number").id;
  col.subInvoice = recordColumn(S, conn, "Invoice", "Line invoice").id;
  col.subEstimate = recordColumn(S, conn, "Estimate", "Line estimate").id;
  col.otherInvoice = recordColumn(other, conn, "Invoice", "Invoice elsewhere").id;
  item = row(B, { [B.name_id]: "Order 1", [col.invoice]: "i1" }, { group_id: B.group_id });
  widget = row(S, { [S.name_id]: "Widget", [col.subQty]: 2, [col.subInvoice]: "i9" }, { parent_row_id: item.id });
  gadget = row(S, { [S.name_id]: "Gadget", [col.subQty]: 1 }, { parent_row_id: item.id });
});

afterEach(() => {
  PROVIDERS.delete("fakesub");
  for (const k of [...TRIGGERS.keys()]) if (k.startsWith("fakesub.")) TRIGGERS.delete(k);
  for (const k of [...ACTIONS.keys()]) if (k.startsWith("fakesub.")) ACTIONS.delete(k);
});

const ev = (type: string, boardId: string, rowId: string, data: Record<string, unknown>, who: Actor = admin): DomainEvent =>
  domainEvent({ type, workspace_id: WS, board_id: boardId, row_id: rowId, actor: who, data });
const recordEvent = (fieldId: string, extra: Record<string, unknown> = {}) => ({ field_id: fieldId, connection_id: conn.id, provider: "fakesub",
  entity: "Invoice", external_id: "i9", name: "#9", status: "Paid", op: "updated", events: ["updated", "paid"], changes: [], ...extra });
const rowData = (id: string) => db.get<Row>("row", id)!.data;
const shape = (r: AutomationRun) => ({ status: r.status, error: r.error, log: r.log });
const SUB = "fakesub.subitem_record_changed";

describe("F11: the trigger and its registration", () => {
  it("is registered per provider with records, as a subitem trigger listening for record.changed", () => {
    for (const p of ["quickbooks", "scope", "paddle", "dropbox", "gdrive", "fakesub"]) {
      const t = TRIGGERS.get(`${p}.subitem_record_changed`)!;
      expect(t.subitems).toBe(true);
      expect(t.events).toEqual([RECORD_CHANGED]);
    }
    expect(TRIGGERS.get("slack.subitem_record_changed")).toBeUndefined();
    expect(TRIGGERS.get("quickbooks.subitem_record_changed")!.describe()).toMatchObject({
      key: "quickbooks.subitem_record_changed", label: "QuickBooks: when a subitem's linked record changes", subitems: true, acts: false,
      for_each_row: false,
      settings: [
        { key: "field_id", type: "subitem_record_column", label: "Subitem record column", required: true, provider: "quickbooks" },
        { key: "event", type: "record_event", label: "When it's", record_key: "field_id", exclude: ["created"] },
      ],
    });
  });
});

describe("F11: matching", () => {
  let A: Record<string, string>;
  beforeEach(() => {
    const step = [{ type: "add_comment", body: "x" }];
    A = {
      subAny: automation(B, "subAny", { type: SUB, field_id: col.subInvoice, event: "any" }, step),
      subPaid: automation(B, "subPaid", { type: SUB, field_id: col.subInvoice, event: "paid" }, step),
      subNoEvent: automation(B, "subNoEvent", { type: SUB, field_id: col.subInvoice }, step),
      itemAny: automation(B, "itemAny", { type: "fakesub.record_changed", field_id: col.invoice, event: "any" }, step),
    };
  });
  const names = (event: DomainEvent) => {
    const ids = new Map(Object.entries(A).map(([k, v]) => [v, k]));
    return matchingAutomations(ctx(), event).map((a) => ids.get(a.id));
  };

  it("a change of a subitem's record starts the subitem trigger once, and no record_changed of the item's board", () => {
    expect(names(ev(RECORD_CHANGED, S.id, widget.id, recordEvent(col.subInvoice)))).toEqual(["subAny", "subPaid", "subNoEvent"]);
    expect(names(ev(RECORD_CHANGED, S.id, widget.id, recordEvent(col.subInvoice, { events: ["updated"] })))).toEqual(["subAny", "subNoEvent"]);
  });

  it("a change of the item's own record does not start the subitem trigger", () => {
    expect(names(ev(RECORD_CHANGED, B.id, item.id, recordEvent(col.invoice)))).toEqual(["itemAny"]);
  });

  it("another subitem column, an added item and another event type start nothing", () => {
    expect(names(ev(RECORD_CHANGED, S.id, widget.id, recordEvent(col.subEstimate)))).toEqual([]);
    expect(names(ev(RECORD_CHANGED, S.id, widget.id, recordEvent(col.subInvoice, { added: true })))).toEqual([]);
    expect(names(ev(ROW_UPDATED, S.id, widget.id, { changes: [{ field_id: col.subInvoice, old: null, new: "i9" }] }))).toEqual([]);
  });

  it("a disabled automation and the automation's own event start nothing", () => {
    db.run("UPDATE automation SET enabled = 0 WHERE id = ?", A.subPaid);
    const self = actor({ type: "automation", user_id: admin.user_id, label: "⚡", depth: 1, automation_id: A.subAny });
    expect(names(ev(RECORD_CHANGED, S.id, widget.id, recordEvent(col.subInvoice), self))).toEqual(["subNoEvent"]);
  });

  it("with only the new trigger listening, a subitem's record.changed queues a run_automations job", () => {
    db.run("DELETE FROM automation WHERE id != ?", A.subAny);
    publish(ctx(), ev(RECORD_CHANGED, S.id, widget.id, recordEvent(col.subInvoice)));
    publish(ctx(), ev(RECORD_CHANGED, B.id, item.id, recordEvent(col.invoice)));
    const jobs = db.raw<{ payload: string; row_id: string }>("SELECT payload, row_id FROM job WHERE kind = 'run_automations' ORDER BY id");
    expect(jobs.map((j) => [JSON.parse(j.payload).event.board_id, j.row_id])).toEqual([[S.id, widget.id]]);
  });
});

describe("F11: a run from the sync", () => {
  it("a step that writes the subitem's record tells the subitem; the automation runs on the item with a.subitem set", async () => {
    const aid = automation(B, "On a subitem's invoice", { type: SUB, field_id: col.subInvoice, event: "any" }, [
      { type: "set_subitem_field", field_id: col.subQty, value: "7" },
      { type: "add_comment", body: "{$subitem[Name]}: {Name}" },
    ]);
    db.tx(() => records.store(ctx(), conn.id, "Invoice", [recordData("i9", "#9", { fields: { customer: "Acme" }, status: "Open" })]));
    db.tx(() => sync.written(ctx(), conn, "Invoice", recordData("i9", "#9", { fields: { customer: "Acme" }, status: "Paid" }), admin));
    const jobs = db.raw<{ payload: string }>("SELECT payload FROM job WHERE kind = 'run_automations' ORDER BY id");
    expect(jobs).toHaveLength(1);
    const event = eventFromDict(JSON.parse(jobs[0].payload).event);
    expect([event.type, event.board_id, event.row_id]).toEqual([RECORD_CHANGED, S.id, widget.id]);
    expect(matchingAutomations(ctx(), event).map((a) => a.id)).toEqual([aid]);
    const run = await runAutomation(ctx(), aid, event);
    expect(run.status).toBe("success");
    expect(rowData(widget.id)[col.subQty]).toBe(7);
    expect(rowData(gadget.id)[col.subQty]).toBe(1);
    expect(db.raw<{ row_id: string; body: string }>("SELECT row_id, body FROM row_comment")).toEqual([{ row_id: item.id, body: "Widget: Order 1" }]);
  });
});

describe("F12: remote steps in an automation that a subitem starts", () => {
  const onWidget = () => ev(RECORD_CHANGED, S.id, widget.id, recordEvent(col.subInvoice));
  const run = (actions: Record<string, unknown>[], e: DomainEvent = onWidget(), trigger: Record<string, unknown> = { type: SUB, field_id: col.subInvoice }) =>
    runAutomation(ctx(), automation(B, "A", trigger, actions), e);

  it("record_update on a subitem column updates the subitem's record", async () => {
    const r = await run([{ type: "fakesub.record_update", field_id: col.subInvoice, values: { memo: "{$subitem[Name]} of {Name}" } }]);
    expect(fake.calls).toEqual([["update", "Invoice", "i9", { memo: "Widget of Order 1" }]]);
    expect(shape(r).status).toBe("success");
  });

  it("record_update on a column of the item's board updates the item's record", async () => {
    const r = await run([{ type: "fakesub.record_update", field_id: col.invoice, values: { memo: "x" } }]);
    expect(fake.calls).toEqual([["update", "Invoice", "i1", { memo: "x" }]]);
    expect(r.status).toBe("success");
  });

  it("record_create on a subitem column links the new record on the subitem, made for the subitem", async () => {
    const r = await run([{ type: "fakesub.record_create", field_id: col.subInvoice, values: { customer: "{$subitem[Name]}" } }],
      ev(ROW_UPDATED, S.id, gadget.id, { changes: [] }), { type: "subitem_field_changed", field_id: col.subQty });
    expect(fake.calls).toEqual([["create", "Invoice", { customer: "Gadget" }, [], { item_id: gadget.id }]]);
    expect(r.status).toBe("success");
    expect(rowData(gadget.id)[col.subInvoice]).toBe("new-1");
    expect(rowData(item.id)[col.invoice]).toBe("i1");
    expect(rowData(widget.id)[col.subInvoice]).toBe("i9");
  });

  it("record_create with Replace off stops on a subitem that links a record already", async () => {
    const r = await run([{ type: "fakesub.record_create", field_id: col.subInvoice, replace: false, values: { customer: "x" } }]);
    expect(fake.calls).toEqual([]);
    expect(r.log[1]).toMatchObject({ status: "ok", result: { stopped: "“Line invoice” is linked already" } });
  });

  it("record_update stops on a subitem that links nothing", async () => {
    const r = await run([{ type: "fakesub.record_update", field_id: col.subInvoice, values: { memo: "x" } }], ev(ROW_UPDATED, S.id, gadget.id, { changes: [] }),
      { type: "subitem_field_changed", field_id: col.subQty });
    expect(fake.calls).toEqual([]);
    expect(r.log[1]).toMatchObject({ status: "ok", result: { stopped: "“Line invoice” is empty on this subitem" } });
  });

  it("with the subitem deleted, the step stops with No subitem", async () => {
    const aid = automation(B, "A", { type: SUB, field_id: col.subInvoice }, [{ type: "fakesub.record_update", field_id: col.subInvoice, values: { memo: "x" } },
      { type: "add_comment", body: "after" }]);
    db.run(`UPDATE "row" SET deleted_at = '2026-01-02T00:00:00.000Z' WHERE id = ?`, widget.id);
    // The run starts on the item (as a test run does); the item's first live subitem is gadget: delete it too.
    db.run(`UPDATE "row" SET deleted_at = '2026-01-02T00:00:00.000Z' WHERE id = ?`, gadget.id);
    const r = await runAutomation(ctx(), aid, domainEvent({ type: "automation.test", workspace_id: WS, board_id: B.id, row_id: item.id, actor: admin }));
    expect(fake.calls).toEqual([]);
    expect(shape(r)).toEqual({ status: "success", error: null, log: [
      { step: "conditions", status: "ok" },
      { step: 0, action: "fakesub.record_update", label: "Fake: update the linked record", status: "ok",
        result: { stopped: "No subitem: it was deleted, or the item has none" } },
    ] });
  });

  it("a test run on an item without subitems stops with No subitem", async () => {
    const lone = row(B, { [B.name_id]: "Order 2" }, { group_id: B.group_id });
    const aid = automation(B, "A", { type: SUB, field_id: col.subInvoice }, [{ type: "fakesub.record_update", field_id: col.subInvoice, values: { memo: "x" } }]);
    const r = await runAutomation(ctx(), aid, domainEvent({ type: "automation.test", workspace_id: WS, board_id: B.id, row_id: lone.id, actor: admin }));
    expect(r.log[1]).toMatchObject({ result: { stopped: "No subitem: it was deleted, or the item has none" } });
  });

  it("record_item stays on the item's board: a subitem column no longer exists for it", async () => {
    const r = await run([{ type: "fakesub.record_item", field_id: col.subInvoice }]);
    expect(r.status).toBe("failed");
    expect(r.error).toBe("The record column no longer exists");
  });

  it("a column of another board fails as a column that no longer exists", async () => {
    const r = await run([{ type: "fakesub.record_update", field_id: col.otherInvoice, values: { memo: "x" } }]);
    expect(fake.calls).toEqual([]);
    expect(r.error).toBe("The record column no longer exists");
  });
});

describe("F12: the checks of a save", () => {
  const save = (def: { trigger: Record<string, any>; actions: Record<string, any>[] }, by: Actor = admin) => {
    const a = { id: "x", board_id: B.id, name: "", enabled: true, trigger: def.trigger, conditions: [], actions: def.actions, created_by: by.user_id } as unknown as Automation;
    try {
      checkSaved(ctx(), a, db.get<Board>("board", B.id)!);
      return "saved";
    } catch (e) {
      return `${(e as Error).constructor.name}: ${(e as Error).message}`;
    }
  };

  it("the new trigger takes a record column of the subitems board, narrowed to its provider", () => {
    expect(save({ trigger: { type: SUB, field_id: col.subInvoice, event: "paid" }, actions: [{ type: "add_comment", body: "x" }] })).toBe("saved");
    expect(save({ trigger: { type: SUB, field_id: col.invoice }, actions: [{ type: "add_comment", body: "x" }] }))
      .toBe("Invalid: 'Subitem record column': choose an integration record column on the subitems board");
    expect(save({ trigger: { type: SUB, field_id: col.subQty }, actions: [{ type: "add_comment", body: "x" }] }))
      .toBe("Invalid: 'Subitem record column': choose an integration record column on the subitems board");
    expect(save({ trigger: { type: "quickbooks.subitem_record_changed", field_id: col.subInvoice }, actions: [{ type: "add_comment", body: "x" }] }))
      .toBe("Invalid: 'Subitem record column': “Line invoice” can't be used for this step");
    expect(save({ trigger: { type: SUB }, actions: [{ type: "add_comment", body: "x" }] })).toBe("Invalid: Trigger: 'Subitem record column' is required");
  });

  it("the new trigger checks the connection's users, and allows the subitem steps", () => {
    expect(save({ trigger: { type: SUB, field_id: col.subInvoice }, actions: [{ type: "add_comment", body: "x" }] }, member))
      .toBe("Forbidden: Only workspace admins can use the “Fake books” connection");
    expect(save({ trigger: { type: SUB, field_id: col.subInvoice }, actions: [{ type: "set_subitem_field", field_id: col.subQty, value: "1" }] })).toBe("saved");
  });

  it("a subitem trigger lets a remote step name a subitem column, and still a column of the item's board", () => {
    for (const trigger of [{ type: SUB, field_id: col.subInvoice }, { type: "subitem_created" }, { type: "subitem_field_changed", field_id: col.subQty }]) {
      expect(save({ trigger, actions: [{ type: "fakesub.record_update", field_id: col.subInvoice, values: { memo: "x" } }] })).toBe("saved");
      expect(save({ trigger, actions: [{ type: "fakesub.record_create", field_id: col.subInvoice, values: { customer: "x" } }] })).toBe("saved");
      expect(save({ trigger, actions: [{ type: "fakesub.record_update", field_id: col.invoice, values: { memo: "x" } }] })).toBe("saved");
    }
  });

  it("the step's own narrowing still applies to a subitem column", () => {
    expect(save({ trigger: { type: SUB, field_id: col.subInvoice }, actions: [{ type: "fakesub.record_update", field_id: col.subEstimate, values: { memo: "x" } }] }))
      .toBe("Invalid: 'Record column': “Line estimate” can't be used for this step");
    db.run(`UPDATE integration_connection SET settings = '{"read_only":true}' WHERE id = ?`, conn.id);
    expect(save({ trigger: { type: SUB, field_id: col.subInvoice }, actions: [{ type: "fakesub.record_update", field_id: col.subInvoice, values: { memo: "x" } }] }))
      .toBe("Invalid: Record column: “Fake books” is read-only, so nothing can be changed in Fake through it");
  });

  it("record_item and a column of another board are refused in a subitem trigger", () => {
    expect(save({ trigger: { type: SUB, field_id: col.subInvoice }, actions: [{ type: "fakesub.record_item", field_id: col.subInvoice }] }))
      .toBe("Invalid: 'Record column': choose an integration record column on this board");
    expect(save({ trigger: { type: SUB, field_id: col.subInvoice }, actions: [{ type: "fakesub.record_update", field_id: col.otherInvoice, values: { memo: "x" } }] }))
      .toBe("Invalid: 'Record column': choose an integration record column on this board");
  });

  it("outside a subitem trigger, the subitem column is refused with today's message", () => {
    for (const trigger of [{ type: "row_updated" }, { type: "fakesub.record_changed", field_id: col.invoice }]) {
      expect(save({ trigger, actions: [{ type: "fakesub.record_update", field_id: col.subInvoice, values: { memo: "x" } }] }))
        .toBe("Invalid: 'Record column': choose an integration record column on this board");
    }
  });

  it("checkStep with subitems: true only widens remote steps; without it nothing changes", () => {
    const target = db.get<Board>("board", B.id)!;
    const update = { type: "fakesub.record_update", field_id: col.subInvoice, values: { memo: "x" } };
    const settings = ACTIONS.get(update.type)!.settings;
    expect(() => checkStep(ctx(), target, update, settings, admin, { writes: true })).toThrow("choose an integration record column on this board");
    expect(() => checkStep(ctx(), target, update, settings, admin, { writes: true, subitems: false })).toThrow("choose an integration record column on this board");
    expect(() => checkStep(ctx(), target, update, settings, admin, { writes: true, subitems: true })).not.toThrow();
    // A trigger's record_column setting is never widened.
    const trig = { type: "fakesub.record_changed", field_id: col.subInvoice };
    expect(() => checkStep(ctx(), target, trig, TRIGGERS.get(trig.type)!.settings, admin, { subitems: true })).toThrow("choose an integration record column on this board");
  });
});
