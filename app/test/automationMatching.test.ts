/** Baseline of the engine's matching (github-integration-plan.md, section 7.1, step 1): which saved automations an event
 *  of an item's board and an event of its subitems board start today (`matchingAutomations`, src/automations/engine.ts),
 *  and which events queue a `run_automations` job (`publish`, src/services/events.ts). After F11 the same events start
 *  the same automations, when no automation uses the new trigger. */
import { beforeEach, describe, expect, it } from "vitest";
import "../src/automations";
import { MAX_DEPTH, matchingAutomations } from "../src/automations/engine";
import "../src/integrations";
import { type Actor, actor } from "../src/services/actor";
import { type DomainEvent, RECORD_CHANGED, ROW_CREATED, ROW_UPDATED, domainEvent, publish } from "../src/services/events";
import { USER, WS, admin, automation, board, connection, ctx, db, field, fresh, recordColumn, row, subitems } from "./integrationBaselineWorld";

let B: ReturnType<typeof board>;
let S: ReturnType<typeof subitems>;
const col: Record<string, string> = {};
/** Automation ids by name. */
const A: Record<string, string> = {};
let item = "", sub = "";

beforeEach(() => {
  fresh();
  const qb = connection("quickbooks", "QuickBooks");
  B = board("Orders");
  S = subitems(B);
  col.invoice = recordColumn(B, qb, "Invoice", "Invoice").id;
  col.notes = field(B, "Notes", "text").id;
  col.subQty = field(S, "Qty", "number").id;
  col.subInvoice = recordColumn(S, qb, "Invoice", "Line invoice").id;
  const step = [{ type: "add_comment", body: "x" }];
  const sAdd = [{ type: "set_subitem_field", field_id: col.subQty, value: "1" }];
  A.rowUpdated = automation(B, "rowUpdated", { type: "row_updated" }, step);
  A.notesChanged = automation(B, "notesChanged", { type: "field_changed", field_id: col.notes }, step);
  A.subitemCreated = automation(B, "subitemCreated", { type: "subitem_created" }, sAdd);
  A.subQtyChanged = automation(B, "subQtyChanged", { type: "subitem_field_changed", field_id: col.subQty }, sAdd);
  A.invoiceAny = automation(B, "invoiceAny", { type: "quickbooks.record_changed", field_id: col.invoice, event: "any" }, step);
  A.invoicePaid = automation(B, "invoicePaid", { type: "quickbooks.record_changed", field_id: col.invoice, event: "paid" }, step);
  A.invoiceNoEvent = automation(B, "invoiceNoEvent", { type: "quickbooks.record_changed", field_id: col.invoice }, step);
  A.addNew = automation(B, "addNew", { type: "quickbooks.record_created", field_id: col.invoice }, []);
  // Saved through the API before the editor refused it: a record trigger of the item's board on a subitems column.
  A.subInvoiceOnItemBoard = automation(B, "subInvoiceOnItemBoard", { type: "quickbooks.record_changed", field_id: col.subInvoice, event: "any" }, step);
  A.disabled = automation(B, "disabled", { type: "row_updated" }, step, { enabled: false });
  A.groupChanged = automation(B, "groupChanged", { type: "group_changed" }, step);
  // Automations of the subitems board itself (the API accepts a subitems board's id).
  A.subBoardRowUpdated = automation(S, "subBoardRowUpdated", { type: "row_updated" }, step);
  A.subBoardInvoice = automation(S, "subBoardInvoice", { type: "quickbooks.record_changed", field_id: col.subInvoice, event: "any" }, step);
  A.subBoardSubitemTrigger = automation(S, "subBoardSubitemTrigger", { type: "subitem_created" }, sAdd);
  item = row(B, { [col.invoice]: "i1" }, { group_id: B.group_id }).id;
  sub = row(S, { [col.subInvoice]: "i2" }, { parent_row_id: item }).id;
});

const by: Actor = admin;
const names = (event: DomainEvent) => {
  const ids = new Map(Object.entries(A).map(([k, v]) => [v, k]));
  return matchingAutomations(ctx(), event).map((a) => ids.get(a.id));
};
const ev = (type: string, boardId: string, rowId: string, data: Record<string, unknown>, who: Actor = by) =>
  domainEvent({ type, workspace_id: WS, board_id: boardId, row_id: rowId, actor: who, data });
const recordData = (fieldId: string, extra: Record<string, unknown> = {}) => ({ field_id: fieldId, connection_id: "c", provider: "quickbooks",
  entity: "Invoice", external_id: "i1", name: "#1", status: "Paid", op: "updated", events: ["updated", "paid"], changes: [], ...extra });

describe("an event of the item's board", () => {
  it("row.updated of a column", () => {
    expect(names(ev(ROW_UPDATED, B.id, item, { changes: [{ field_id: col.notes, old: null, new: "a", old_text: "", new_text: "a" }] })))
      .toEqual(["rowUpdated", "notesChanged"]);
  });

  it("row.updated of the group", () => {
    expect(names(ev(ROW_UPDATED, B.id, item, { changes: [{ field_id: "$group", old: "g0", new: B.group_id }] })))
      .toEqual(["rowUpdated", "groupChanged"]);
  });

  it("record.changed of the item's record", () => {
    expect(names(ev(RECORD_CHANGED, B.id, item, recordData(col.invoice)))).toEqual(["invoiceAny", "invoicePaid", "invoiceNoEvent"]);
    expect(names(ev(RECORD_CHANGED, B.id, item, recordData(col.invoice, { events: ["updated"] })))).toEqual(["invoiceAny", "invoiceNoEvent"]);
  });

  it("record.changed of an item just added for a new record", () => {
    expect(names(ev(RECORD_CHANGED, B.id, item, recordData(col.invoice, { op: "created", events: ["created"], added: true })))).toEqual(["addNew"]);
  });

  it("row.created starts no subitem trigger", () => {
    expect(names(ev(ROW_CREATED, B.id, item, { changes: [] }))).toEqual([]);
  });
});

describe("an event of the subitems board", () => {
  it("row.updated of a subitem column", () => {
    expect(names(ev(ROW_UPDATED, S.id, sub, { changes: [{ field_id: col.subQty, old: 1, new: 2, old_text: "1", new_text: "2" }] })))
      .toEqual(["subQtyChanged", "subBoardRowUpdated"]);
  });

  it("row.created of a subitem", () => {
    expect(names(ev(ROW_CREATED, S.id, sub, { changes: [{ field_id: col.subQty, old: null, new: 2, old_text: "", new_text: "2" }] })))
      .toEqual(["subitemCreated"]);
  });

  it("record.changed of a subitem's record starts only the subitems board's own record trigger", () => {
    expect(names(ev(RECORD_CHANGED, S.id, sub, recordData(col.subInvoice)))).toEqual(["subBoardInvoice"]);
    expect(names(ev(RECORD_CHANGED, S.id, sub, recordData(col.subInvoice, { op: "created", events: ["created"], added: true })))).toEqual([]);
  });
});

describe("guards", () => {
  it("an automation does not start itself, and an event past the depth limit starts nothing", () => {
    const self = actor({ type: "automation", user_id: USER, label: "⚡", depth: 1, automation_id: A.invoiceAny });
    expect(names(ev(RECORD_CHANGED, B.id, item, recordData(col.invoice), self))).toEqual(["invoicePaid", "invoiceNoEvent"]);
    const deep = actor({ type: "automation", user_id: USER, label: "⚡", depth: MAX_DEPTH, automation_id: null });
    expect(names(ev(RECORD_CHANGED, B.id, item, recordData(col.invoice), deep))).toEqual([]);
    expect(matchingAutomations(ctx(), domainEvent({ type: RECORD_CHANGED, workspace_id: WS, board_id: B.id, row_id: null, actor: by }))).toEqual([]);
  });
});

describe("the jobs that publishing queues", () => {
  const jobs = () => db.raw<{ payload: string; row_id: string }>("SELECT payload, row_id FROM job WHERE kind = 'run_automations' ORDER BY id")
    .map((j) => ({ type: JSON.parse(j.payload).event.type, board: JSON.parse(j.payload).event.board_id, row: j.row_id }));

  it("an event of either board queues one run_automations job when an automation listens for its type", () => {
    publish(ctx(), ev(RECORD_CHANGED, S.id, sub, recordData(col.subInvoice)));
    publish(ctx(), ev(RECORD_CHANGED, B.id, item, recordData(col.invoice)));
    publish(ctx(), ev(ROW_UPDATED, S.id, sub, { changes: [] }));
    publish(ctx(), ev(ROW_CREATED, S.id, sub, { changes: [] }));
    expect(jobs()).toEqual([
      { type: RECORD_CHANGED, board: S.id, row: sub },
      { type: RECORD_CHANGED, board: B.id, row: item },
      { type: ROW_UPDATED, board: S.id, row: sub },
      { type: ROW_CREATED, board: S.id, row: sub },
    ]);
  });

  it("without the subitems board's own automations, a subitem's record.changed queues no job", () => {
    db.run("DELETE FROM automation WHERE board_id = ?", S.id);
    publish(ctx(), ev(RECORD_CHANGED, S.id, sub, recordData(col.subInvoice)));
    publish(ctx(), ev(ROW_UPDATED, S.id, sub, { changes: [] }));
    expect(jobs()).toEqual([{ type: ROW_UPDATED, board: S.id, row: sub }]);
  });
});
