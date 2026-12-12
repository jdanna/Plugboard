/** The write steps of QuickBooks and Paddle (the audit's QBP and GAPE findings): unit prices with more than 2 decimals,
 *  references by name first and by "#id", a decimal comma refused, the clear text for a server error to a write, the
 *  invoice of an estimate converted before, every line of an estimate, a voided invoice that stays voided, the stale
 *  retry of "void", inactive records read by id, the due day in the company's time zone, whole minutes of a time entry,
 *  and Paddle's customers and addresses. A fake `fetch` answers; nothing goes to the network. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../src/automations";
import { runAutomation } from "../src/automations/engine";
import "../src/integrations";
import { type RemoteChange, type RecordData, recordData, remoteNumber } from "../src/integrations/base";
import * as connections from "../src/integrations/connections";
import * as crypto from "../src/integrations/crypto";
import { getProvider } from "../src/integrations/registry";
import * as sync from "../src/integrations/sync";
import type { IntegrationConnection } from "../src/models";
import { ROW_UPDATED, domainEvent } from "../src/services/events";
import { getRow } from "../src/services/rows";
import { WS, admin, automation, board, connection, ctx, db, fresh, recordColumn, row } from "./integrationBaselineWorld";

type Call = { method: string; url: URL; body: string };
let calls: Call[] = [];

function serve(handler: (c: Call) => unknown): void {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const call = { method: init.method ?? "GET", url: new URL(String(input)), body: typeof init.body === "string" ? init.body : "" };
    calls.push(call);
    const out = handler(call);
    return out instanceof Response ? out : new Response(JSON.stringify(out), { status: 200, headers: { "content-type": "application/json" } });
  });
}

async function ready(provider: string, settings: Record<string, unknown> = {}, values: Record<string, unknown> = {}): Promise<IntegrationConnection> {
  const c = connection(provider, provider, settings, values);
  db.run("UPDATE integration_connection SET credentials = ?, tokens = ? WHERE id = ?", await crypto.seal(ctx(), {}),
    await crypto.seal(ctx(), { access_token: "tok", expires_at: Math.floor(Date.now() / 1000) + 3000 }), c.id);
  return db.get<IntegrationConnection>("integration_connection", c.id)!;
}
const apiOf = async (c: IntegrationConnection) => {
  const api = await connections.api(ctx(), c);
  api.sleeper = async () => undefined;
  return api;
};
const company = (settings: Record<string, unknown> = {}) => ready("quickbooks", { environment: "sandbox", ...settings }, { account_id: "123" });
const queryOf = (c: Call) => c.url.searchParams.get("query") ?? "";
const posted = () => JSON.parse(calls.find((x) => x.method === "POST")!.body);

/** The QuickBooks provider's methods that these tests call. */
interface QB {
  create(api: unknown, entity: string, values: Record<string, unknown>, lines: Record<string, unknown>[], options?: Record<string, unknown>): Promise<RecordData>;
  update(api: unknown, entity: string, id: string, values: Record<string, unknown>): Promise<RecordData>;
  void(api: unknown, entity: string, id: string): Promise<RecordData>;
  fetch(api: unknown, entity: string, ids: string[]): Promise<RecordData[]>;
  ref(api: unknown, entity: string, value: unknown): Promise<Record<string, string>>;
  logTime(api: unknown, values: Record<string, unknown>): Promise<string>;
  convertEstimate(api: unknown, id: string): Promise<{ invoice: RecordData; already: boolean; difference: number | null }>;
  status(entity: string, fields: Record<string, unknown>, today: string): string | null;
  today(conn: { settings: Record<string, unknown> }, now?: Date): string;
  settle(ctx: unknown, connectionId: string, changes: RemoteChange[]): RemoteChange[];
  connectionSettings(ctx: unknown, conn: unknown, values: Record<string, unknown>, current: Record<string, unknown>, creating: boolean): Record<string, unknown>;
}
const qb = () => getProvider("quickbooks") as unknown as QB;

beforeEach(() => {
  fresh();
  calls = [];
});
afterEach(() => vi.unstubAllGlobals());

describe("numbers of remote steps", () => {
  it("refuse a decimal comma and take commas that group thousands", () => {
    expect(remoteNumber("1,250.00")).toBe(1250);
    expect(remoteNumber("$12,345,678.5")).toBe(12345678.5);
    expect(remoteNumber(" 12.5 ")).toBe(12.5);
    expect(() => remoteNumber("12,50")).toThrow();
    expect(() => remoteNumber("1,2")).toThrow();
    expect(() => remoteNumber("1,2345")).toThrow();
    expect(() => remoteNumber("inf")).toThrow();
  });
});

describe("QuickBooks lines", () => {
  const answer = (call: Call) => {
    if (call.method === "POST") return { Invoice: { Id: "9", DocNumber: "1009", CustomerRef: { value: "1", name: "Acme" }, TotalAmt: 425, Balance: 425 } };
    if (/from Customer/.test(queryOf(call))) return { QueryResponse: { Customer: [{ Id: "1", DisplayName: "Acme" }] } };
    return { QueryResponse: { Item: [{ Id: "5", Name: "Labels" }] } };
  };

  it("keep a unit price of 0.085 and compute the amount from it", async () => {
    const c = await company();
    serve(answer);
    await qb().create(await apiOf(c), "Invoice", { customer: "Acme" }, [{ item: "Labels", quantity: "5000", rate: "0.085" }]);
    const line = posted().Line[0];
    expect(line.SalesItemLineDetail.UnitPrice).toBe(0.085);
    expect(line.Amount).toBe(425);
  });

  it("refuse a rate with a decimal comma before any write", async () => {
    const c = await company();
    serve(answer);
    await expect(qb().create(await apiOf(c), "Invoice", { customer: "Acme" }, [{ item: "Labels", quantity: "1", rate: "12,50" }]))
      .rejects.toThrow(/isn't a number/);
    expect(calls.some((x) => x.method === "POST")).toBe(false);
  });

  it("a server error to a write says that the change may have been made", async () => {
    const c = await company();
    serve((call) => (call.method === "POST" ? new Response(JSON.stringify({ Fault: { Error: [{ Message: "Service down" }] } }), { status: 503 }) : answer(call)));
    await expect(qb().create(await apiOf(c), "Invoice", { customer: "Acme" }, [{ item: "Labels", quantity: "1", rate: "1" }]))
      .rejects.toThrow(/may or may not have been made/);
    expect(calls.filter((x) => x.method === "POST")).toHaveLength(1);
  });
});

describe("QuickBooks references", () => {
  it("read text of digits as a name first, also when another record has that id", async () => {
    const c = await company();
    serve((call) => ({ QueryResponse: /DisplayName = '1042'/.test(queryOf(call)) ? { Customer: [{ Id: "77", DisplayName: "1042" }] }
      : /Id = '1042'/.test(queryOf(call)) ? { Customer: [{ Id: "1042", DisplayName: "Other" }] } : {} }));
    expect(await qb().ref(await apiOf(c), "Customer", "1042")).toEqual({ value: "77" });
    expect(calls.some((x) => /\bId = /.test(queryOf(x)))).toBe(false);
  });

  it("read text of digits as an id when no record has that name", async () => {
    const c = await company();
    serve((call) => ({ QueryResponse: /\bId = '1042'/.test(queryOf(call)) ? { Customer: [{ Id: "1042", DisplayName: "Other" }] } : {} }));
    expect(await qb().ref(await apiOf(c), "Customer", "1042")).toEqual({ value: "1042" });
  });

  it("refuse text of digits that is no name and no id", async () => {
    const c = await company();
    serve(() => ({ QueryResponse: {} }));
    await expect(qb().ref(await apiOf(c), "Customer", "1042")).rejects.toThrow(/no customer named “1042”/);
  });

  it("with create_items, digits that are an item's id use that item and make no service", async () => {
    const c = await company();
    serve((call) => {
      if (call.method === "POST") return { Invoice: { Id: "9", TotalAmt: 10, Balance: 10 } };
      if (/from Customer/.test(queryOf(call))) return { QueryResponse: { Customer: [{ Id: "1", DisplayName: "Acme" }] } };
      return { QueryResponse: /\bId = '1042'/.test(queryOf(call)) ? { Item: [{ Id: "1042", Name: "Widget" }] } : {} };
    });
    await qb().create(await apiOf(c), "Invoice", { customer: "Acme" }, [{ item: "1042", quantity: "1", rate: "10" }], { create_items: true });
    const posts = calls.filter((x) => x.method === "POST");
    expect(posts.map((x) => x.url.pathname.split("/").pop())).toEqual(["invoice"]);
    expect(JSON.parse(posts[0].body).Line[0].SalesItemLineDetail.ItemRef).toEqual({ value: "1042" });
  });

  it("read #1042 as an id", async () => {
    const c = await company();
    serve((call) => ({ QueryResponse: /Id = '1042'/.test(queryOf(call)) ? { Customer: [{ Id: "1042", DisplayName: "Other" }] } : {} }));
    expect(await qb().ref(await apiOf(c), "Customer", "#1042")).toEqual({ value: "1042" });
  });

  it("refuse a product name that two products have, and find Category:Name by its full name", async () => {
    const c = await company();
    serve((call) => /FullyQualifiedName = 'Print:Setup'/.test(queryOf(call)) ? { QueryResponse: { Item: [{ Id: "3", Name: "Setup" }] } }
      : { QueryResponse: { Item: [{ Id: "3", Name: "Setup" }, { Id: "4", Name: "Setup" }] } });
    const api = await apiOf(c);
    await expect(qb().ref(api, "Item", "Setup")).rejects.toThrow(/more than one product\/service named “Setup”: use the full name \(Category:Name\)/);
    expect(await qb().ref(api, "Item", "Print:Setup")).toEqual({ value: "3" });
    expect(calls.every((x) => /maxresults 2/.test(queryOf(x)))).toBe(true);
  });
});

describe("QuickBooks reads", () => {
  it("read linked customers by id with the inactive ones, and invoices without the condition", async () => {
    const c = await company();
    serve(() => ({ QueryResponse: {} }));
    const api = await apiOf(c);
    await qb().fetch(api, "Customer", ["1"]);
    await qb().fetch(api, "Invoice", ["2"]);
    expect(queryOf(calls[0])).toMatch(/Id IN \('1'\) AND Active IN \(true, false\)/);
    expect(queryOf(calls[1])).not.toMatch(/Active/);
  });

  it("an invoice falls overdue when its due day ends in the company's time zone", () => {
    const at = new Date("2026-12-11T01:00:00Z"); // 17:00 on 10 December in Los Angeles
    const la = qb().today({ settings: { timezone: "America/Los_Angeles" } }, at);
    const utc = qb().today({ settings: {} }, at);
    expect(la).toBe("2026-12-10");
    expect(utc).toBe("2026-12-11");
    const due = { total: 100, balance: 100, due_date: "2026-12-10" };
    expect(qb().status("Invoice", due, la)).toBe("Open");
    expect(qb().status("Invoice", due, utc)).toBe("Overdue");
  });

  it("the connection's time zone must be one that the runtime knows; empty removes it", () => {
    expect(qb().connectionSettings(ctx(), {}, { timezone: "Europe/Paris" }, { a: 1 }, false)).toEqual({ a: 1, timezone: "Europe/Paris" });
    expect(qb().connectionSettings(ctx(), {}, { timezone: "" }, { a: 1, timezone: "Europe/Paris" }, false)).toEqual({ a: 1 });
    expect(qb().connectionSettings(ctx(), {}, {}, { a: 1 }, false)).toEqual({ a: 1 });
    expect(() => qb().connectionSettings(ctx(), {}, { timezone: "Mars/Olympus" }, {}, false)).toThrow(/Unknown time zone/);
  });
});

describe("QuickBooks voided invoices", () => {
  it("an invoice cached as voided stays voided when its note loses the word, and no 'paid' event fires", async () => {
    const c = await company();
    db.run(`INSERT INTO external_record (connection_id, entity, external_id, display, status, fields, version, deleted, fetched_at, pending)
      VALUES (?, 'Invoice', '9', '#1009', 'Voided', ?, '2', 0, '2026-01-01T00:00:00.000Z', 0)`, c.id,
    JSON.stringify({ total: 0, balance: 0, voided: true, status: "Voided" }));
    const fields = { total: 0, balance: 0, voided: false, status: "Paid" };
    const [settled] = qb().settle(ctx(), c.id, [{ entity: "Invoice", op: "updated", record: recordData("9", "#1009", { fields, status: "Paid" }) }]);
    expect(settled.record.status).toBe("Voided");
    expect(settled.record.fields.voided).toBe(true);
    const p = getProvider("quickbooks");
    expect(p.transitions("Invoice", { status: "Voided", fields: {} }, { status: settled.record.status, fields: settled.record.fields })).toEqual([]);
  });

  it("a record that the cache does not hold as voided is left alone", async () => {
    const c = await company();
    const change: RemoteChange = { entity: "Invoice", op: "updated", record: recordData("8", "#8", { fields: { total: 0, balance: 0, voided: false }, status: "Paid" }) };
    expect(qb().settle(ctx(), c.id, [change])[0].record.status).toBe("Paid");
  });

  it("a new internal note on a voided invoice keeps the word Voided", async () => {
    const c = await company();
    serve((call) => (call.method === "POST" ? { Invoice: { Id: "9", TotalAmt: 0, Balance: 0, PrivateNote: JSON.parse(call.body).PrivateNote } }
      : { Invoice: { Id: "9", SyncToken: "3", TotalAmt: 0, Balance: 0, PrivateNote: "Voided" } }));
    const rec = await qb().update(await apiOf(c), "Invoice", "9", { note: "Job cancelled by customer" });
    expect(posted().PrivateNote).toBe("Voided - Job cancelled by customer");
    expect(rec.status).toBe("Voided");
  });

  it("void tries again once on a stale SyncToken", async () => {
    const c = await company();
    let posts = 0;
    serve((call) => {
      if (call.method === "GET") return { Invoice: { Id: "9", SyncToken: String(posts), TotalAmt: 50, Balance: 50 } };
      posts++;
      if (posts === 1) return new Response(JSON.stringify({ Fault: { Error: [{ Message: "Stale Object Error" }] } }), { status: 400 });
      return { Invoice: { Id: "9", SyncToken: "5", TotalAmt: 0, Balance: 0, PrivateNote: "Voided" } };
    });
    const rec = await qb().void(await apiOf(c), "Invoice", "9");
    expect(posts).toBe(2);
    expect(JSON.parse(calls.filter((x) => x.method === "POST")[1].body).SyncToken).toBe("1");
    expect(rec.status).toBe("Voided");
  });
});

describe("QuickBooks time entries", () => {
  const entry = async (hours: unknown) => {
    const c = await company();
    calls = [];
    serve((call) => (call.method === "POST" ? { TimeActivity: { Id: "3" } } : { QueryResponse: { Employee: [{ Id: "4", DisplayName: "Sam" }] } }));
    await qb().logTime(await apiOf(c), { worker: "Sam", hours });
    return posted();
  };

  it("send whole minutes, never 60 of them", async () => {
    expect(await entry("1.995")).toMatchObject({ Hours: 2, Minutes: 0 });
    expect(await entry(2.9999)).toMatchObject({ Hours: 3, Minutes: 0 });
    expect(await entry("1.5")).toMatchObject({ Hours: 1, Minutes: 30 });
  });

  it("refuse a time under one minute, and a decimal comma", async () => {
    await expect(entry("0.004")).rejects.toThrow(/at least 1 minute/);
    await expect(entry("1,5")).rejects.toThrow(/above 0/);
  });
});

describe("QuickBooks estimates", () => {
  const estimate = {
    Id: "20", TotalAmt: 900, CustomerRef: { value: "1", name: "Acme" }, SalesTermRef: { value: "3" },
    BillAddr: { Id: "55", Line1: "1 Main St" }, TxnTaxDetail: { TxnTaxCodeRef: { value: "2" }, TotalTax: 0 },
    Line: [
      { Id: "1", LineNum: 1, Amount: 500, DetailType: "SalesItemLineDetail", SalesItemLineDetail: { ItemRef: { value: "5" }, Qty: 1, UnitPrice: 500 } },
      { Id: "2", LineNum: 2, DetailType: "GroupLineDetail", GroupLineDetail: { GroupItemRef: { value: "8" }, Quantity: 1,
        Line: [{ Id: "3", LineNum: 1, Amount: 500, DetailType: "SalesItemLineDetail", SalesItemLineDetail: { ItemRef: { value: "6" } } }] } },
      { Amount: 1000, DetailType: "SubTotalLineDetail", SubTotalLineDetail: {} },
      { Id: "4", LineNum: 4, Amount: 100, DetailType: "DiscountLineDetail", DiscountLineDetail: { PercentBased: true, DiscountPercent: 10 } },
      { Id: "5", LineNum: 5, Description: "Thank you", DetailType: "DescriptionOnly", DescriptionOnly: {} },
    ],
  };

  it("an invoice gets every line but the subtotal, without ids, and the estimate's terms, address and tax code", async () => {
    const c = await company();
    serve((call) => (call.method === "POST" ? { Invoice: { Id: "30", DocNumber: "1030", TotalAmt: 900, Balance: 900 } } : { Estimate: estimate }));
    const out = await qb().convertEstimate(await apiOf(c), "20");
    const body = posted();
    expect(body.Line.map((l: any) => l.DetailType)).toEqual(["SalesItemLineDetail", "GroupLineDetail", "DiscountLineDetail", "DescriptionOnly"]);
    expect(JSON.stringify(body.Line)).not.toMatch(/"Id"|"LineNum"/);
    expect(body.Line[1].GroupLineDetail.Line[0].SalesItemLineDetail.ItemRef).toEqual({ value: "6" });
    expect(body.SalesTermRef).toEqual({ value: "3" });
    expect(body.BillAddr).toEqual({ Line1: "1 Main St" });
    expect(body.TxnTaxDetail).toEqual({ TxnTaxCodeRef: { value: "2" } });
    expect(body.LinkedTxn).toEqual([{ TxnId: "20", TxnType: "Estimate" }]);
    expect(out).toMatchObject({ already: false, difference: null });
  });

  it("names a total that differs from the estimate's", async () => {
    const c = await company();
    serve((call) => (call.method === "POST" ? { Invoice: { Id: "30", TotalAmt: 1000, Balance: 1000 } } : { Estimate: estimate }));
    expect((await qb().convertEstimate(await apiOf(c), "20")).difference).toBe(100);
  });

  it("an estimate converted before gives its invoice, and no second invoice is made", async () => {
    const c = await company();
    serve((call) => /\/invoice\/31/.test(call.url.pathname) ? { Invoice: { Id: "31", DocNumber: "1031", TotalAmt: 900, Balance: 900 } }
      : { Estimate: { ...estimate, TxnStatus: "Closed", LinkedTxn: [{ TxnId: "31", TxnType: "Invoice" }] } });
    const out = await qb().convertEstimate(await apiOf(c), "20");
    expect(out.already).toBe(true);
    expect(out.invoice.id).toBe("31");
    expect(calls.some((x) => x.method === "POST")).toBe(false);
  });

  const gone = () => new Response(JSON.stringify({ Fault: { Error: [{ Message: "Object Not Found", Detail: "Object Not Found", code: "610" }], type: "ValidationFault" } }), { status: 400 });

  it("an estimate whose linked invoice no longer exists gets a new invoice", async () => {
    const c = await company();
    serve((call) => call.method === "POST" ? { Invoice: { Id: "32", DocNumber: "1032", TotalAmt: 900, Balance: 900 } }
      : /\/invoice\/31/.test(call.url.pathname) ? gone() : { Estimate: { ...estimate, LinkedTxn: [{ TxnId: "31", TxnType: "Invoice" }] } });
    const out = await qb().convertEstimate(await apiOf(c), "20");
    expect(out.already).toBe(false);
    expect(out.invoice.id).toBe("32");
    expect(calls.filter((x) => x.method === "POST")).toHaveLength(1);
  });

  it("a failed read of the linked invoice makes no second invoice", async () => {
    const c = await company();
    serve((call) => /\/invoice\/31/.test(call.url.pathname) ? new Response(JSON.stringify({ Fault: { Error: [{ Message: "Busy" }] } }), { status: 500 })
      : { Estimate: { ...estimate, LinkedTxn: [{ TxnId: "31", TxnType: "Invoice" }] } });
    await expect(qb().convertEstimate(await apiOf(c), "20")).rejects.toThrow(/Busy/);
    expect(calls.some((x) => x.method === "POST")).toBe(false);
  });

  it("the step gives the voided invoice that the estimate links, and names it as voided", async () => {
    const c = await company();
    const B = board("Jobs");
    const est = recordColumn(B, c, "Estimate", "Estimate");
    const inv = recordColumn(B, c, "Invoice", "Invoice");
    const item = row(B, { [B.name_id]: "Job", [est.id]: "20" }, { group_id: B.group_id });
    serve((call) => /\/invoice\/31/.test(call.url.pathname)
      ? { Invoice: { Id: "31", DocNumber: "1031", CustomerRef: { value: "1", name: "Acme" }, TotalAmt: 0, Balance: 0, PrivateNote: "Voided" } }
      : { Estimate: { ...estimate, LinkedTxn: [{ TxnId: "31", TxnType: "Invoice" }] } });
    const auto = automation(B, "Convert", { type: "row_updated" }, [{ type: "quickbooks.convert_estimate", field_id: est.id, invoice_field_id: inv.id }]);
    const run = await runAutomation(ctx(), auto, domainEvent({ type: ROW_UPDATED, workspace_id: WS, board_id: B.id, row_id: item.id, actor: admin, data: { changes: [] } }));
    expect(run.status).toBe("success");
    const step = (run.log as Record<string, any>[]).find((s) => s.action === "quickbooks.convert_estimate")!;
    expect(step.result).toEqual({ invoice: "#1031 · Acme", converted_before: true, voided: true });
    expect(calls.some((x) => x.method === "POST")).toBe(false);
  });

  it("the step links the invoice, says it was converted before, and names the invoice it replaced", async () => {
    const c = await company();
    const B = board("Jobs");
    const est = recordColumn(B, c, "Estimate", "Estimate");
    const inv = recordColumn(B, c, "Invoice", "Invoice");
    db.run(`INSERT INTO external_record (connection_id, entity, external_id, display, status, fields, version, deleted, fetched_at, pending)
      VALUES (?, 'Invoice', '12', '#1012 · Acme', 'Open', '{}', '1', 0, '2026-01-01T00:00:00.000Z', 0)`, c.id);
    const item = row(B, { [B.name_id]: "Job", [est.id]: "20", [inv.id]: "12" }, { group_id: B.group_id });
    serve((call) => /\/invoice\/31/.test(call.url.pathname) ? { Invoice: { Id: "31", DocNumber: "1031", CustomerRef: { value: "1", name: "Acme" }, TotalAmt: 900, Balance: 900 } }
      : { Estimate: { ...estimate, LinkedTxn: [{ TxnId: "31", TxnType: "Invoice" }] } });
    const auto = automation(B, "Convert", { type: "row_updated" }, [{ type: "quickbooks.convert_estimate", field_id: est.id, invoice_field_id: inv.id }]);
    const run = await runAutomation(ctx(), auto, domainEvent({ type: ROW_UPDATED, workspace_id: WS, board_id: B.id, row_id: item.id, actor: admin, data: { changes: [] } }));
    expect(run.status).toBe("success");
    const step = (run.log as Record<string, any>[]).find((s) => s.action === "quickbooks.convert_estimate")!;
    expect(step.result).toEqual({ invoice: "#1031 · Acme", converted_before: true, replaced: { record: "#1012 · Acme", id: "12" } });
    expect(getRow(ctx(), item.id)!.data[inv.id]).toBe("31");
  });
});

describe("Paddle invoices", () => {
  /** A Paddle API with the customers, their addresses and their latest transaction given. */
  const paddle = (customers: Record<string, unknown>[], addresses: Record<string, unknown>[], latest: Record<string, unknown> | null = null) =>
    serve(({ method, url }) => {
      if (method === "POST") return { data: { id: "txn_1", status: "ready", customer_id: "ctm_1", currency_code: "USD", details: { totals: { total: "1000" } } } };
      if (url.pathname.endsWith("/addresses")) return { data: addresses };
      if (url.pathname.endsWith("/transactions")) return { data: latest ? [latest] : [], meta: { pagination: { has_more: false } } };
      if (url.pathname.endsWith("/customers")) return { data: customers, meta: { pagination: { has_more: false } } };
      return { data: [], meta: { pagination: { has_more: false } } };
    });
  const invoice = async (values: Record<string, unknown>, lines: Record<string, unknown>[] = [{ description: "Work", amount: "10" }]) => {
    const c = await ready("paddle");
    return getProvider("paddle").create(await apiOf(c), "Transaction", values, lines);
  };
  const acme = { id: "ctm_1", name: "Acme", email: "a@x.test" };

  it("refuses a name that two customers have", async () => {
    paddle([acme, { id: "ctm_2", name: "Acme", email: "b@x.test" }], [{ id: "add_1" }]);
    await expect(invoice({ customer: "Acme" })).rejects.toThrow(/2 customers named “Acme”/);
  });

  it("with two addresses, takes the address of the customer's latest transaction", async () => {
    paddle([acme], [{ id: "add_1" }, { id: "add_2" }], { id: "txn_0", address_id: "add_2" });
    await invoice({ customer: "Acme" });
    expect(posted().address_id).toBe("add_2");
  });

  it("with two addresses and no transaction that names one, says what to do", async () => {
    paddle([acme], [{ id: "add_1" }, { id: "add_2" }]);
    await expect(invoice({ customer: "Acme" })).rejects.toThrow(/2 active addresses/);
    expect(calls.some((x) => x.method === "POST")).toBe(false);
  });

  it("refuses a quantity that is not a whole number, and a decimal comma", async () => {
    paddle([acme], [{ id: "add_1" }]);
    await expect(invoice({ customer: "Acme" }, [{ description: "Work", amount: "10", quantity: "2.5" }])).rejects.toThrow(/whole number/);
    await expect(invoice({ customer: "Acme" }, [{ description: "Work", amount: "12,50" }])).rejects.toThrow(/isn't a number/);
  });

  it("a server error to a write says that the change may have been made", async () => {
    serve(({ method, url }) => {
      if (method === "POST") return new Response(JSON.stringify({ error: { detail: "down" } }), { status: 502 });
      if (url.pathname.endsWith("/addresses")) return { data: [{ id: "add_1" }] };
      return { data: [acme], meta: { pagination: { has_more: false } } };
    });
    await expect(invoice({ customer: "Acme" })).rejects.toThrow(/may or may not have been made/);
  });
});

describe("the sync in the company's time zone", () => {
  it("uses the provider's day for the daily restatus", async () => {
    const c = await company({ timezone: "Pacific/Kiritimati" }); // UTC+14
    const spy = vi.spyOn(getProvider("quickbooks"), "today");
    serve(() => ({ CDCResponse: [{ QueryResponse: [] }] }));
    await sync.sync(ctx(), c, getProvider("quickbooks"));
    expect(spy).toHaveBeenCalled();
    const cursor = db.get<IntegrationConnection>("integration_connection", c.id)!.cursor as Record<string, unknown>;
    expect(cursor.restatus).toBe(getProvider("quickbooks").today(c));
    spy.mockRestore();
  });
});
