/** Baseline of the sync's dispatch (github-integration-plan.md, section 7.1, step 1): one fixed change set of QuickBooks
 *  records through `sync.sync` and `dispatch` (src/integrations/sync.ts) gives exact events, rows and cached data. The
 *  provider is the real QuickBooks provider (its kinds, statuses, transitions and links), with its feed and its reads
 *  replaced, so nothing goes to the network. QuickBooks has no `mentions` (F7): after F7 this must not change.
 *
 *  The events are read from the `fan_out_webhooks` jobs of a webhook that takes every event, and from the live feed. */
import { beforeEach, describe, expect, it } from "vitest";
import "../src/automations";
import "../src/integrations";
import { type ChangeSet, type RecordData, type RemoteChange, recordData } from "../src/integrations/base";
import type { Api } from "../src/integrations/http";
import { QuickBooks } from "../src/integrations/quickbooks";
import * as records from "../src/integrations/records";
import * as sync from "../src/integrations/sync";
import type { Ctx } from "../src/ctx";
import type { ExternalRecord, IntegrationConnection, Row } from "../src/models";
import { actor } from "../src/services/actor";
import { T0, USER, WS, automation, board, connection, ctx, db, field, fresh, id, recordColumn, row, subitems } from "./integrationBaselineWorld";

/** QuickBooks with a feed that the test writes (`feed`) and reads by id from `remote`. `fetched` lists the reads. */
class FedQuickBooks extends QuickBooks {
  feed: RemoteChange[] = [];
  remote = new Map<string, RecordData>();
  fetched: string[] = [];
  async authHeaders(): Promise<Record<string, string>> {
    return {};
  }
  async changes(_api: Api, entities: Set<string>, cursor: Record<string, any>): Promise<ChangeSet> {
    this.fetched.push(`changes:${[...entities].sort().join(",")}`);
    const changes = this.feed;
    this.feed = [];
    return { changes, cursor: { since: "2026-01-02T00:00:00+00:00", ...(cursor.extra ? { extra: cursor.extra } : {}) }, more: false };
  }
  async fetch(_api: Api, entity: string, ids: string[]): Promise<RecordData[]> {
    this.fetched.push(`${entity}|${ids.join(",")}`);
    return ids.flatMap((i) => this.remote.get(`${entity}|${i}`) ?? []);
  }
}

const invoice = (rid: string, number: string, customer: string, customerId: string, total: number, balance: number) =>
  recordData(rid, `#${number} · ${customer}`, { status: balance <= 0 ? "Paid" : "Open",
    fields: { number, customer, customer_id: customerId, total, balance, status: balance <= 0 ? "Paid" : "Open" } });
const customer = (rid: string, name: string) => recordData(rid, name, { fields: { name, balance: 0, active: true } });

let qb: FedQuickBooks;
let conn: IntegrationConnection;
let B: ReturnType<typeof board>;
let C: ReturnType<typeof board>;
let CS: ReturnType<typeof subitems>;
const col: Record<string, string> = {};
const group: Record<string, string> = {};
const rows: Record<string, string> = {};

beforeEach(() => {
  fresh();
  qb = new FedQuickBooks();
  conn = connection("quickbooks", "QuickBooks", { poll_minutes: 10 }, { cursor: { since: "2026-01-01T00:00:00+00:00" } });
  B = board("Invoices");
  col.name = B.name_id;
  col.invoice = recordColumn(B, conn, "Invoice", "Invoice").id;
  col.customer = recordColumn(B, conn, "Customer", "Customer").id;
  col.status = field(B, "Status", "record_field", { record_field_id: col.invoice, field: "status" }).id;
  for (const [i, name] of ["Open", "Paid"].entries()) {
    group[name] = id();
    db.insert("board_group", { id: group[name], board_id: B.id, name, position: i + 1, color: name === "Paid" ? "green" : "blue", created_at: T0, updated_at: T0 });
  }
  group.G = B.group_id;
  automation(B, "Keep invoices in their status's group", { type: "quickbooks.record_changed", field_id: col.invoice, event: "any" },
    [{ type: "branch", paths: ["Open", "Paid"].map((s) => ({ name: s, conditions: [{ field_id: col.status, op: "eq", value: s }],
      actions: [{ type: "move_to_group", group_id: group[s] }] })) }]);
  automation(B, "Add new invoices", { type: "quickbooks.record_created", field_id: col.invoice },
    [{ type: "quickbooks.record_item", field_id: col.invoice, name_field: "number", group_by: "status", related: { customer_id: col.customer } }]);
  C = board("Customers");
  col.cCustomer = recordColumn(C, conn, "Customer", "Customer").id;
  CS = subitems(C);
  col.csInvoice = recordColumn(CS, conn, "Invoice", "Invoice").id;
  rows.inv1 = row(B, { [B.name_id]: "1", [col.invoice]: "i1", [col.customer]: "c1" }, { group_id: group.Open }).id;
  rows.inv3 = row(B, { [B.name_id]: "3", [col.invoice]: "i3", [col.customer]: "c1" }, { group_id: group.Open }).id;
  rows.acme = row(C, { [C.name_id]: "Acme", [col.cCustomer]: "c1" }, { group_id: C.group_id }).id;
  rows.acmeInv1 = row(CS, { [CS.name_id]: "#1", [col.csInvoice]: "i1" }, { parent_row_id: rows.acme }).id;
  db.tx(() => {
    records.store(ctx(), conn.id, "Customer", [customer("c1", "Acme")], { fed: true });
    records.store(ctx(), conn.id, "Invoice", [invoice("i1", "1", "Acme", "c1", 100, 100), invoice("i3", "3", "Acme", "c1", 50, 50)], { fed: true });
  });
  // A webhook that takes every event, so each public event leaves a job with its whole body.
  db.insert("webhook_subscription", { id: id(), workspace_id: WS, board_id: null, name: "All", url: "https://hooks.example/all", events: ["*"],
    secret: "s", enabled: true, created_by: USER, created_at: T0, updated_at: T0 });
});

/** The row ids as names, so the expected values do not hold random ids. */
function label(rowId: unknown): unknown {
  const known = Object.entries(rows).find(([, v]) => v === rowId);
  if (known) return known[0];
  const r = db.get<Row>("row", String(rowId));
  return r ? `new:${String(r.data[B.name_id] ?? r.data[C.name_id] ?? "")}` : rowId;
}
const colName = (fid: unknown) => Object.entries(col).find(([, v]) => v === fid)?.[0] ?? fid;
const boardName = (bid: unknown) => (bid === B.id ? "Invoices" : bid === C.id ? "Customers" : bid === CS.id ? "Customers subitems" : bid);

/** Each public event, in the order it was published: from the webhook's fan-out jobs. */
function published(): Record<string, unknown>[] {
  return db.raw<{ payload: string }>("SELECT payload FROM job WHERE kind = 'fan_out_webhooks' ORDER BY id").map((j) => {
    const e = JSON.parse(j.payload).event;
    const data = { ...e.data };
    if ("field_id" in data) data.field_id = colName(data.field_id);
    if ("changes" in data && e.type !== "record.changed") data.changes = (data.changes as Record<string, unknown>[]).map((c) => ({ ...c, field_id: colName(c.field_id) }));
    if ("connection_id" in data) data.connection_id = data.connection_id === conn.id ? "conn" : data.connection_id;
    return { type: e.type, board: boardName(e.board_id), row: label(e.row_id), actor: e.actor, data };
  });
}

const live = (c: Ctx) => c.live.map((m): Record<string, unknown> => ({ ...m, w: m.w === WS ? "WS" : m.w, b: boardName(m.b), r: label(m.r) }));
const cache = () => db.all<ExternalRecord>("external_record", "SELECT * FROM external_record ORDER BY entity, external_id")
  .map((r) => ({ entity: r.entity, id: r.external_id, display: r.display, status: r.status, fields: r.fields, deleted: Boolean(r.deleted), pending: r.pending }));
const boardRows = (boardId: string) => db.all<Row>("row", `SELECT * FROM "row" WHERE board_id = ? ORDER BY number`, boardId).map((r) => ({
  row: label(r.id), group: Object.entries(group).find(([, g]) => g === r.group_id)?.[0] ?? r.group_id,
  data: Object.fromEntries(Object.entries(r.data).map(([k, v]) => [colName(k), v])),
  deleted: r.deleted_at !== null }));
const summary = (changed: sync.Changed[]) => changed.map((c) => ({ entity: c.entity, id: c.rec.external_id, op: c.op, events: c.events,
  changes: c.changes, ...(c.quiet ? { quiet: true } : {}), ...(c.renamed ? { renamed: true } : {}) }));

const SYSTEM = { type: "system", user_id: null, label: "QuickBooks", depth: 0, automation_id: null };
const FEED: RemoteChange[] = [
  { entity: "Customer", record: customer("c1", "Acme Inc"), op: "updated" },
  { entity: "Invoice", record: invoice("i1", "1", "Acme Inc", "c1", 100, 0), op: "updated" },
  { entity: "Invoice", record: invoice("i2", "2", "Bolt", "c2", 70, 70), op: "created" },
  { entity: "Customer", record: customer("c2", "Bolt"), op: "created" },
  { entity: "Invoice", record: recordData("i3", "", { deleted: true }), op: "deleted" },
];

describe("one QuickBooks change set through the sync", () => {
  it("stores the records, tells the rows that link them, and adds the item of the new invoice", async () => {
    qb.feed = FEED.map((c) => ({ ...c, record: { ...c.record, fields: { ...c.record.fields } } }));
    const c = ctx();
    const changed = await sync.sync(c, conn, qb);
    expect(qb.fetched).toEqual(["changes:Customer,Invoice"]);
    expect(summary(changed)).toEqual([
      { entity: "Customer", id: "c1", op: "updated", events: ["updated"], renamed: true, changes: [
        { field_id: "name", field_name: "Display name", old: "Acme", new: "Acme Inc", old_text: "Acme", new_text: "Acme Inc" }] },
      { entity: "Customer", id: "c2", op: "created", events: ["created"], changes: [] },
      { entity: "Invoice", id: "i1", op: "updated", events: ["updated", "paid"], renamed: true, changes: [
        { field_id: "customer", field_name: "Customer", old: "Acme", new: "Acme Inc", old_text: "Acme", new_text: "Acme Inc" },
        { field_id: "balance", field_name: "Balance due", old: 100, new: 0, old_text: "100", new_text: "0" },
        { field_id: "status", field_name: "Status", old: "Open", new: "Paid", old_text: "Open", new_text: "Paid" }] },
      { entity: "Invoice", id: "i2", op: "created", events: ["created"], changes: [] },
      { entity: "Invoice", id: "i3", op: "deleted", events: ["deleted"], changes: [] },
    ]);
    expect(cache()).toEqual([
      { entity: "Customer", id: "c1", display: "Acme Inc", status: null, fields: { name: "Acme Inc", balance: 0, active: true }, deleted: false, pending: 0 },
      { entity: "Customer", id: "c2", display: "Bolt", status: null, fields: { name: "Bolt", balance: 0, active: true }, deleted: false, pending: 0 },
      { entity: "Invoice", id: "i1", display: "#1 · Acme Inc", status: "Paid",
        fields: { number: "1", customer: "Acme Inc", customer_id: "c1", total: 100, balance: 0, status: "Paid" }, deleted: false, pending: 0 },
      { entity: "Invoice", id: "i2", display: "#2 · Bolt", status: "Open",
        fields: { number: "2", customer: "Bolt", customer_id: "c2", total: 70, balance: 70, status: "Open" }, deleted: false, pending: 0 },
      { entity: "Invoice", id: "i3", display: "#3 · Acme", status: "Open",
        fields: { number: "3", customer: "Acme", customer_id: "c1", total: 50, balance: 50, status: "Open" }, deleted: true, pending: 0 },
    ]);
    expect(boardRows(B.id)).toEqual([
      { row: "inv1", group: "Open", data: { name: "1", invoice: "i1", customer: "c1" }, deleted: false },
      { row: "inv3", group: "Open", data: { name: "3", invoice: "i3", customer: "c1" }, deleted: false },
      { row: "new:2", group: "Open", data: { name: "2", invoice: "i2", customer: "c2" }, deleted: false },
    ]);
    const addNew = db.value<string>("SELECT id FROM automation WHERE name = 'Add new invoices'");
    const byAddNew = { type: "automation", user_id: USER, label: "⚡ Add new invoices", depth: 0, automation_id: addNew };
    const rec = (fieldName: string, externalId: string, name: string, status: string | null, op: string, events: string[], changes: unknown[] = [],
      extra: Record<string, unknown> = {}) => ({ field_id: fieldName, connection_id: "conn", provider: "quickbooks",
      entity: fieldName.toLowerCase().includes("customer") ? "Customer" : "Invoice", external_id: externalId, name, status, op, events, changes, ...extra });
    const i1Changes = summary(changed)[2].changes;
    const c1Changes = summary(changed)[0].changes;
    expect(published()).toEqual([
      { type: "row.created", board: "Invoices", row: "new:2", actor: byAddNew, data: { changes: [
        { field_id: "invoice", field_name: "Invoice", field_type: "record", old: null, new: "i2", old_text: "", new_text: "#2 · Bolt" },
        { field_id: "name", field_name: "Name", field_type: "text", old: null, new: "2", old_text: "", new_text: "2" },
        { field_id: "customer", field_name: "Customer", field_type: "record", old: null, new: "c2", old_text: "", new_text: "Bolt" },
      ], parent_row_id: null } },
      { type: "record.changed", board: "Invoices", row: "inv1", actor: SYSTEM, data: rec("customer", "c1", "Acme Inc", null, "updated", ["updated"], c1Changes) },
      { type: "record.changed", board: "Invoices", row: "inv3", actor: SYSTEM, data: rec("customer", "c1", "Acme Inc", null, "updated", ["updated"], c1Changes) },
      { type: "record.changed", board: "Customers", row: "acme", actor: SYSTEM, data: rec("cCustomer", "c1", "Acme Inc", null, "updated", ["updated"], c1Changes) },
      { type: "record.changed", board: "Invoices", row: "inv1", actor: SYSTEM, data: rec("invoice", "i1", "#1 · Acme Inc", "Paid", "updated", ["updated", "paid"], i1Changes) },
      { type: "record.changed", board: "Customers subitems", row: "acmeInv1", actor: SYSTEM,
        data: rec("csInvoice", "i1", "#1 · Acme Inc", "Paid", "updated", ["updated", "paid"], i1Changes) },
      { type: "record.changed", board: "Invoices", row: "new:2", actor: SYSTEM, data: rec("invoice", "i2", "#2 · Bolt", "Open", "created", ["created"], [], { added: true }) },
      { type: "record.changed", board: "Invoices", row: "inv3", actor: SYSTEM, data: rec("invoice", "i3", "#3 · Acme", "Open", "deleted", ["deleted"]) },
    ]);
    expect(live(c)).toEqual([
      { t: "row.created", w: "WS", b: "Invoices", r: "new:2", u: USER },
      { t: "record.changed", w: "WS", b: "Invoices", r: "inv1", u: null },
      { t: "record.changed", w: "WS", b: "Invoices", r: "inv3", u: null },
      { t: "record.changed", w: "WS", b: "Customers", r: "acme", u: null },
      { t: "record.changed", w: "WS", b: "Invoices", r: "inv1", u: null },
      { t: "record.changed", w: "WS", b: "Customers subitems", r: "acmeInv1", u: null },
      { t: "record.changed", w: "WS", b: "Invoices", r: "new:2", u: null },
      { t: "record.changed", w: "WS", b: "Invoices", r: "inv3", u: null },
    ]);
    // The jobs that start automations: only the board whose automations listen for record.changed and row.created.
    const runJobs = db.raw<{ payload: string }>("SELECT payload FROM job WHERE kind = 'run_automations' ORDER BY id")
      .map((j) => JSON.parse(j.payload).event).map((e) => [e.type, boardName(e.board_id), label(e.row_id)]);
    expect(runJobs).toEqual([
      ["record.changed", "Invoices", "inv1"],
      ["record.changed", "Invoices", "inv3"],
      ["record.changed", "Invoices", "inv1"],
      ["record.changed", "Invoices", "new:2"],
      ["record.changed", "Invoices", "inv3"],
    ]);
    const now = db.get<IntegrationConnection>("integration_connection", conn.id)!;
    expect(now.cursor).toEqual({ since: "2026-01-02T00:00:00+00:00", restatus: new Date().toISOString().slice(0, 10) });
    expect(now.last_error).toBeNull();
  });

  it("the same change set again is no news: no event, no item", async () => {
    qb.feed = FEED.map((c) => ({ ...c }));
    await sync.sync(ctx(), conn, qb);
    db.run("DELETE FROM job");
    qb.feed = FEED.filter((c) => c.op !== "deleted").map((c) => ({ ...c }));
    const c = ctx();
    const changed = await sync.sync(c, conn, qb);
    expect(summary(changed)).toEqual([
      { entity: "Customer", id: "c2", op: "created", events: ["created"], changes: [], quiet: true },
      { entity: "Invoice", id: "i2", op: "created", events: ["created"], changes: [], quiet: true },
    ]);
    expect(published()).toEqual([]);
    expect(c.live).toEqual([]);
    expect(boardRows(B.id).map((r) => r.row)).toEqual(["inv1", "inv3", "new:2"]);
  });
});

describe("dispatch called with records from outside the feed (a step, a picker)", () => {
  it("tells the rows from the step's actor and adds no item", () => {
    const step = actor({ type: "automation", user_id: USER, label: "⚡ Pay", depth: 1, automation_id: "a-pay" });
    const c = ctx();
    db.tx(() => {
      sync.written(c, conn, "Invoice", invoice("i1", "1", "Acme", "c1", 100, 0), step);
      sync.observed(c, conn, "Invoice", [invoice("i9", "9", "Acme", "c1", 10, 10)]);
    });
    expect(published()).toEqual([
      { type: "record.changed", board: "Invoices", row: "inv1", actor: { type: "automation", user_id: USER, label: "⚡ Pay", depth: 1, automation_id: "a-pay" },
        data: { field_id: "invoice", connection_id: "conn", provider: "quickbooks", entity: "Invoice", external_id: "i1", name: "#1 · Acme", status: "Paid",
          op: "updated", events: ["updated", "paid"], changes: [
            { field_id: "balance", field_name: "Balance due", old: 100, new: 0, old_text: "100", new_text: "0" },
            { field_id: "status", field_name: "Status", old: "Open", new: "Paid", old_text: "Open", new_text: "Paid" }] } },
      { type: "record.changed", board: "Customers subitems", row: "acmeInv1", actor: { type: "automation", user_id: USER, label: "⚡ Pay", depth: 1, automation_id: "a-pay" },
        data: { field_id: "csInvoice", connection_id: "conn", provider: "quickbooks", entity: "Invoice", external_id: "i1", name: "#1 · Acme", status: "Paid",
          op: "updated", events: ["updated", "paid"], changes: [
            { field_id: "balance", field_name: "Balance due", old: 100, new: 0, old_text: "100", new_text: "0" },
            { field_id: "status", field_name: "Status", old: "Open", new: "Paid", old_text: "Open", new_text: "Paid" }] } },
    ]);
    expect(boardRows(B.id).map((r) => r.row)).toEqual(["inv1", "inv3"]);
    expect(cache().find((r) => r.id === "i9")).toMatchObject({ pending: records.NEW_TO_FEED });
  });

  it("dispatch with no change and no board to refresh does nothing", () => {
    const c = ctx();
    expect(db.tx(() => sync.dispatch(c, conn, qb, sync.usage(c, conn), []))).toBe(0);
    expect(c.live).toEqual([]);
  });

  it("dispatch of more than BULK_ROWS rows of one board sends one rows.bulk to the live feed", () => {
    for (let i = 0; i < sync.BULK_ROWS; i++) row(B, { [col.invoice]: "i1" }, { group_id: group.Open });
    db.run("DELETE FROM job");
    const c = ctx();
    db.tx(() => sync.written(c, conn, "Invoice", invoice("i1", "1", "Acme", "c1", 100, 0), actor({ type: "system", label: "x" })));
    expect(live(c).map((m) => [m.t, m.b])).toEqual([["record.changed", "Customers subitems"], ["rows.bulk", "Invoices"]]);
    expect(published().filter((e) => e.board === "Invoices")).toHaveLength(sync.BULK_ROWS + 1);
  });
});
