/** QuickBooks Online through its REST Accounting API (v3) (integrations/quickbooks). Intuit's GraphQL API covers only
 *  premium APIs (Projects, custom fields…) that need a paid partner tier; everything here is in the free tier, where
 *  writes are unmetered and reads are metered, so the record cache and Change Data Capture keep reads few.
 *
 *  Each workspace registers its own Intuit app (client id and secret), or uses the Worker's (`QUICKBOOKS_CLIENT_ID`,
 *  `QUICKBOOKS_CLIENT_SECRET`). Records are normalized through `TABLES`: a field's path in Intuit's JSON, the entity a
 *  reference names, and how values convert both ways. */
import type { Ctx } from "../../ctx";
import { ids } from "../../db/sql";
import { isBlank, toBool } from "../../formula/values";
import type { IntegrationConnection } from "../../models";
import { Invalid } from "../../services/errors";
import { type ChangeSet, EntitySpec, IntegrationError, Provider, type RecordData, type RemoteChange, type RemoteField, type Snapshot, importSpec,
  isoDay, isoSeconds, knownZone, parseWhen, recordData, remoteField, remoteNumber, roundTo, todayInZone, unsureWrite } from "../base";
import { base64, hmacSha256, sameText } from "../crypto";
import type { Api, ApiResponse } from "../http";
import { register } from "../registry";

const MINOR_VERSION = "75";
const API_BASE: Record<string, string> = { production: "https://quickbooks.api.intuit.com", sandbox: "https://sandbox-quickbooks.api.intuit.com" };
const APP_BASE: Record<string, string> = { production: "https://app.qbo.intuit.com/app", sandbox: "https://app.sandbox.qbo.intuit.com/app" };
/** Intuit keeps 30 days of changes. */
const CDC_LOOKBACK_MS = 29 * 86_400_000;
/** Objects per entity per response; a full page means there's more. */
const CDC_PAGE = 1000;
const FETCH_CHUNK = 100;
/** Intuit's largest page. */
const IMPORT_PAGE = 1000;
/** Kinds with Active: queries leave inactive ones out unless asked. */
const ACTIVE = ["Customer", "Vendor", "Item", "Employee"];
/** `since` reads this (else when created). */
const DATED: Record<string, string> = { Invoice: "TxnDate", Estimate: "TxnDate", Bill: "TxnDate", Payment: "TxnDate" };
const PARENT_REF: Record<string, string> = { customer_id: "CustomerRef", vendor_id: "VendorRef" };
/** Kinds whose lines may create the services they name (`create_items`). */
const NEW_SERVICES = ["Invoice", "Estimate"];

/** A RemoteField and where it lives in Intuit's JSON. `ref`: the value names a record of that kind (`CustomerRef`):
 *  `path` reads its name, writes resolve a name or id to `{"value": id}` at `path[0]`. */
interface Col {
  field: RemoteField;
  path: string[];
  ref?: string;
  /** The decimal places of a number or money value that Intuit gets (money: 2). Not in /meta. */
  decimals?: number;
}

interface Table {
  spec: EntitySpec;
  cols: Col[];
  /** The field names are searched by (LIKE). */
  search: string;
  /** App page: "invoice?txnId={id}". */
  web?: string;
  lines: Col[];
  lineType: string;
}

type Opts = Partial<RemoteField>;
const f = (key: string, label: string, kind = "text", opts: Opts = {}) => remoteField(key, label, kind, opts);
const w = (key: string, label: string, kind = "text", opts: Opts = {}) => remoteField(key, label, kind, { writable: true, ...opts });
const col = (field: RemoteField, path: string[], ref?: string): Col => ({ field, path, ref });
/** A unit price is not an amount: a price per piece often has more than 2 decimals (0.085). Intuit's own app keeps up
 *  to 5 decimal places of a rate. The line amount stays at 2 places. */
const UNIT_PRICE_DECIMALS = 5;
const unitPrice = (field: RemoteField, path: string[]): Col => ({ field, path, decimals: UNIT_PRICE_DECIMALS });
const fieldsOf = (cols: Col[]) => cols.map((c) => c.field);

const PARTY = [col(w("name", "Display name", "text", { required: true }), ["DisplayName"]), col(w("company", "Company"), ["CompanyName"]),
  col(w("given_name", "First name"), ["GivenName"]), col(w("family_name", "Last name"), ["FamilyName"]),
  col(w("email", "Email", "email"), ["PrimaryEmailAddr", "Address"]), col(w("phone", "Phone"), ["PrimaryPhone", "FreeFormNumber"]),
  col(f("balance", "Open balance", "money"), ["Balance"]), col(f("active", "Active", "bool"), ["Active"])];
const LINES = [col(w("item", "Product/service", "text", { hint: "Name or id" }), ["SalesItemLineDetail", "ItemRef", "name"], "Item"),
  col(w("description", "Description"), ["Description"]), col(w("quantity", "Qty", "number"), ["SalesItemLineDetail", "Qty"]),
  unitPrice(w("rate", "Rate", "money"), ["SalesItemLineDetail", "UnitPrice"]), col(w("amount", "Amount", "money", { hint: "Qty × rate when empty" }), ["Amount"])];
const SALES = [col(f("number", "Number"), ["DocNumber"]),
  col(w("customer", "Customer", "text", { required: true, hint: "Name or id" }), ["CustomerRef", "name"], "Customer"),
  col(w("date", "Date", "date"), ["TxnDate"]), col(f("total", "Total", "money"), ["TotalAmt"]),
  col(w("email", "Send to", "email"), ["BillEmail", "Address"]), col(w("memo", "Message to customer"), ["CustomerMemo", "value"]),
  col(w("note", "Internal note"), ["PrivateNote"]), col(f("currency", "Currency"), ["CurrencyRef", "value"])];
const BILL_LINES = [col(w("item", "Product/service"), ["ItemBasedExpenseLineDetail", "ItemRef", "name"], "Item"),
  col(w("description", "Description"), ["Description"]), col(w("quantity", "Qty", "number"), ["ItemBasedExpenseLineDetail", "Qty"]),
  unitPrice(w("rate", "Rate", "money"), ["ItemBasedExpenseLineDetail", "UnitPrice"]), col(w("amount", "Amount", "money"), ["Amount"])];
const SALES_LINE = "SalesItemLineDetail";

const EMPLOYEE = [col(f("name", "Name"), ["DisplayName"]), col(f("email", "Email", "email"), ["PrimaryEmailAddr", "Address"]), col(f("active", "Active", "bool"), ["Active"])];
const ITEM = [col(f("name", "Name"), ["Name"]), col(f("type", "Type"), ["Type"]), unitPrice(w("price", "Price", "money"), ["UnitPrice"]),
  col(w("description", "Description"), ["Description"]), col(f("quantity", "Quantity on hand", "number"), ["QtyOnHand"]), col(f("active", "Active", "bool"), ["Active"])];
const INVOICE = [...SALES, col(w("due_date", "Due date", "date"), ["DueDate"]), col(f("balance", "Balance due", "money"), ["Balance"]),
  col(f("email_status", "Email status"), ["EmailStatus"])];
const ESTIMATE = [...SALES, col(w("expires", "Expiration date", "date"), ["ExpirationDate"])];
const PAYMENT = [col(f("customer", "Customer"), ["CustomerRef", "name"], "Customer"), col(f("date", "Date", "date"), ["TxnDate"]),
  col(f("amount", "Amount", "money"), ["TotalAmt"]), col(f("unapplied", "Unapplied", "money"), ["UnappliedAmt"]),
  col(f("reference", "Reference no."), ["PaymentRefNum"])];
const BILL = [col(f("number", "Bill no."), ["DocNumber"]), col(w("vendor", "Vendor", "text", { required: true }), ["VendorRef", "name"], "Vendor"),
  col(w("date", "Date", "date"), ["TxnDate"]), col(w("due_date", "Due date", "date"), ["DueDate"]),
  col(f("total", "Total", "money"), ["TotalAmt"]), col(f("balance", "Balance due", "money"), ["Balance"]), col(w("note", "Memo"), ["PrivateNote"])];

export const TABLES: Record<string, Table> = {
  Customer: { spec: new EntitySpec("Customer", "Customer", { creatable: true, updatable: true, fields: fieldsOf(PARTY) }),
    cols: PARTY, search: "DisplayName", web: "customerdetail?nameId={id}", lines: [], lineType: SALES_LINE },
  Vendor: { spec: new EntitySpec("Vendor", "Vendor", { creatable: true, updatable: true, fields: fieldsOf(PARTY) }),
    cols: PARTY, search: "DisplayName", web: "vendordetail?nameId={id}", lines: [], lineType: SALES_LINE },
  Employee: { spec: new EntitySpec("Employee", "Employee", { fields: fieldsOf(EMPLOYEE) }), cols: EMPLOYEE, search: "DisplayName", web: "employees",
    lines: [], lineType: SALES_LINE },
  Item: { spec: new EntitySpec("Item", "Product/service", { updatable: true, fields: fieldsOf(ITEM) }), cols: ITEM, search: "Name", web: "items",
    lines: [], lineType: SALES_LINE },
  Invoice: { spec: new EntitySpec("Invoice", "Invoice", { creatable: true, updatable: true,
    fields: [...fieldsOf(SALES), w("due_date", "Due date", "date"), f("balance", "Balance due", "money"), f("status", "Status", "status"),
      f("email_status", "Email status")],
    statuses: { Open: "blue", "Partially paid": "orange", Overdue: "red", Paid: "green", Voided: "slate" },
    events: { sent: "Sent", partially_paid: "Partially paid", paid: "Paid", overdue: "Overdue", voided: "Voided" }, lines: fieldsOf(LINES) }),
    cols: INVOICE, search: "DocNumber", web: "invoice?txnId={id}", lines: LINES, lineType: SALES_LINE },
  Estimate: { spec: new EntitySpec("Estimate", "Estimate", { creatable: true, updatable: true,
    fields: [...fieldsOf(SALES), w("expires", "Expiration date", "date"), f("status", "Status", "status")],
    statuses: { Pending: "blue", Accepted: "green", Rejected: "red", Closed: "slate" },
    events: { accepted: "Accepted", rejected: "Rejected", closed: "Closed" }, lines: fieldsOf(LINES) }),
    cols: ESTIMATE, search: "DocNumber", web: "estimate?txnId={id}", lines: LINES, lineType: SALES_LINE },
  Payment: { spec: new EntitySpec("Payment", "Payment", { fields: [f("customer", "Customer"), f("date", "Date", "date"), f("amount", "Amount", "money"),
    f("unapplied", "Unapplied", "money"), f("reference", "Reference no.")] }),
    cols: PAYMENT, search: "PaymentRefNum", web: "recvpayment?txnId={id}", lines: [], lineType: SALES_LINE },
  Bill: { spec: new EntitySpec("Bill", "Bill", { creatable: true, updatable: true,
    fields: [f("number", "Bill no."), w("vendor", "Vendor", "text", { required: true, hint: "Name or id" }), w("date", "Date", "date"),
      w("due_date", "Due date", "date"), f("total", "Total", "money"), f("balance", "Balance due", "money"), w("note", "Memo"), f("status", "Status", "status")],
    statuses: { Open: "blue", "Partially paid": "orange", Overdue: "red", Paid: "green" },
    events: { partially_paid: "Partially paid", paid: "Paid", overdue: "Overdue" },
    lines: [w("item", "Product/service", "text", { hint: "Name or id" }), w("description", "Description"), w("quantity", "Qty", "number"),
      w("rate", "Rate", "money"), w("amount", "Amount", "money", { hint: "Qty × rate when empty" })] }),
    cols: BILL, search: "DocNumber", web: "bill?txnId={id}", lines: BILL_LINES, lineType: "ItemBasedExpenseLineDetail" },
};
const DISPLAY_REF: Record<string, string> = { Invoice: "CustomerRef", Estimate: "CustomerRef", Payment: "CustomerRef", Bill: "VendorRef" };

const INVOICE_KIDS = ["number", "date", "due_date", "total", "balance", "status"];
const IMPORTS = [
  importSpec("customers", "Customers", "One item per customer, optionally with their invoices or estimates as subitems.", "Customer", {
    fields: ["company", "email", "phone", "balance"], filters: ["active", "since"],
    children: [{ key: "invoices", label: "Their invoices", entity: "Invoice", parentField: "customer_id", fields: INVOICE_KIDS },
      { key: "estimates", label: "Their estimates", entity: "Estimate", parentField: "customer_id", fields: ["number", "date", "total", "status"] }] }),
  importSpec("invoices", "Invoices", "One item per invoice, with its customer, amounts and status.", "Invoice", {
    fields: ["number", "date", "due_date", "total", "balance", "status"], groupBy: ["status", "customer", "date"], filters: ["statuses", "since"],
    sinceLabel: "Dated on or after", defaultStatuses: ["Open", "Partially paid", "Overdue"],
    related: [{ field: "customer_id", entity: "Customer", label: "Customer" }] }),
  importSpec("estimates", "Estimates", "One item per estimate, with its customer, total and status.", "Estimate", {
    fields: ["number", "date", "expires", "total", "status"], groupBy: ["status", "customer", "date"], filters: ["statuses", "since"],
    sinceLabel: "Dated on or after", defaultStatuses: ["Pending"], related: [{ field: "customer_id", entity: "Customer", label: "Customer" }] }),
  importSpec("bills", "Bills", "One item per bill, with its vendor, amounts and status.", "Bill", {
    fields: ["number", "date", "due_date", "total", "balance", "status"], groupBy: ["status", "vendor", "date"], filters: ["statuses", "since"],
    sinceLabel: "Dated on or after", defaultStatuses: ["Open", "Partially paid", "Overdue"],
    related: [{ field: "vendor_id", entity: "Vendor", label: "Vendor" }] }),
  importSpec("vendors", "Vendors", "One item per vendor, optionally with their bills as subitems.", "Vendor", {
    fields: ["company", "email", "phone", "balance"], filters: ["active", "since"],
    children: [{ key: "bills", label: "Their bills", entity: "Bill", parentField: "vendor_id", fields: INVOICE_KIDS }] }),
  importSpec("items", "Products and services", "One item per product or service.", "Item", {
    fields: ["type", "price", "description", "quantity"], groupBy: ["type"], filters: ["active"] }),
];

const SETUP = `1. Sign in at [developer.intuit.com](https://developer.intuit.com/app/developer/dashboard) and create an app for
   **QuickBooks Online and Payments** with the **Accounting** scope (\`com.intuit.quickbooks.accounting\`).
2. Under *Keys & credentials*, add this **redirect URI**: \`{redirect_uri}\`
   (Intuit's production keys need an HTTPS address; development keys connect sandbox companies and accept \`localhost\`).
3. Copy the **Client ID** and **Client secret** here, and pick the environment the keys are for.
4. Optional, for changes within seconds instead of minutes: once connected, open this connection's *Settings*, copy its
   **Webhook URL** into the app's *Webhooks* page, tick the entities you use, and paste Intuit's **Verifier token** there.
   Plugboard must be reachable from the internet for this.`;

/** No record has that name or id (`ref`), as opposed to a request failing. */
class Missing extends IntegrationError {}
/** Intuit has no record with that id any more (HTTP 404, or its fault code 610 "Object Not Found"). */
class Gone extends IntegrationError {}

function get(obj: any, path: string[]): any {
  for (const p of path) {
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
    obj = obj[p];
  }
  return obj ?? null;
}

function set(obj: Record<string, any>, path: string[], value: unknown): void {
  for (const p of path.slice(0, -1)) obj = obj[p] ??= {};
  obj[path[path.length - 1]] = value;
}

function read(value: unknown, kind: string): unknown {
  if (value === null || value === undefined || value === "") return null;
  if (kind === "number" || kind === "money") {
    const n = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
    return Number.isFinite(n) ? n : null;
  }
  if (kind === "bool") return Boolean(value);
  return String(value);
}

/** A rendered template (text) as Intuit takes it; null leaves the field alone. `decimals`: the places a number keeps
 *  (default: money 2, number 6). */
export function write(value: unknown, field: RemoteField, decimals?: number): unknown {
  if (isBlank(value)) return null;
  try {
    if (field.kind === "number" || field.kind === "money") return roundTo(remoteNumber(value), decimals ?? (field.kind === "money" ? 2 : 6));
    if (field.kind === "date") return isoDay(value);
  } catch {
    throw new IntegrationError(`${field.label}: “${value}” isn't a ${field.kind !== "date" ? "number" : "date"}`);
  }
  if (field.kind === "bool") return toBool(value);
  return String(value).trim();
}

/** A string literal in Intuit's query language: backslash escapes quotes. */
const q = (value: unknown): string => "'" + String(value).replaceAll("\\", "\\\\").replaceAll("'", "\\'") + "'";
/** A LIKE pattern matching names containing `text`; `%` (the wildcard) can't be escaped, so it's left out. */
const like = (text: string): string => q("%" + text.replaceAll("%", "") + "%");
const env = (settings: Record<string, any>): string => (settings.environment === "production" ? "production" : "sandbox");
const digits = (s: string): boolean => /^\d+$/.test(s);
/** A reference written as an id: "#1042". Text of digits alone is a name first, and an id only when no name matches. */
const ID_FORM = /^#(\d+)$/;
/** Kinds whose records can sit under a parent ("Parent:Child", `FullyQualifiedName`): a sub-customer, a sub-item. */
const NESTED = ["Customer", "Item", "Account"];

function fault(r: ApiResponse): string {
  const body = r.jsonOr(undefined);
  if (!body || typeof body !== "object") return `HTTP ${r.status}`;
  const errors = (body.Fault ?? body.fault ?? {}).Error ?? (body.fault ?? {}).error ?? [];
  if (errors.length) {
    const e = errors[0];
    return String(e.Detail || e.detail || e.Message || e.message || "error").slice(0, 400);
  }
  return `HTTP ${r.status}`;
}

/** Whether Intuit's answer says that the record does not exist (fault code 610, or HTTP 404). */
function notFound(r: ApiResponse): boolean {
  if (r.status === 404) return true;
  const body = r.jsonOr(undefined);
  const errors = body && typeof body === "object" ? (body.Fault ?? body.fault ?? {}).Error ?? (body.fault ?? {}).error ?? [] : [];
  return errors.some((e: Record<string, unknown>) => String(e.code ?? e.Code ?? "") === "610");
}

type Refs = (api: Api, entity: string, value: unknown) => Promise<Record<string, string>>;

/** Whether Intuit's invoice is voided: a total of 0 and "voided" in its internal note. */
const isVoided = (raw: Record<string, any>): boolean => raw.TotalAmt === 0 && String(raw.PrivateNote ?? "").toLowerCase().includes("voided");

/** A copy of an Intuit value without the ids of its parts (`Id`, `LineNum`): a new record gets its own. */
function withoutIds(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutIds);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).filter(([k]) => k !== "Id" && k !== "LineNum")
    .map(([k, v]) => [k, withoutIds(v)]));
}

/** An estimate's lines as an invoice takes them: every line (items, discounts, bundles with their own lines, text
 *  lines), without ids. A subtotal line is left out: Intuit computes it. */
function estimateLines(lines: Record<string, any>[]): Record<string, any>[] {
  return lines.filter((l) => l.DetailType !== "SubTotalLineDetail").map((l) => withoutIds(l) as Record<string, any>);
}

/** The header values of an estimate that its invoice keeps, besides the customer and the lines. */
const ESTIMATE_HEADER = ["BillEmail", "CustomerMemo", "CurrencyRef", "ApplyTaxAfterDiscount", "ShipAddr", "BillAddr", "SalesTermRef", "ClassRef",
  "DepartmentRef"];

export class QuickBooks extends Provider {
  key = "quickbooks";
  label = "QuickBooks";
  description = "Link items to customers, invoices, estimates and bills; act when invoices are paid; create and send them.";
  icon = "calculator-variant-outline";
  docsUrl = "https://developer.intuit.com/app/developer/qbo/docs/get-started";
  setupHelp = SETUP;
  credentialFields = [
    { key: "client_id", type: "text", label: "Client ID", required: true },
    { key: "client_secret", type: "password", label: "Client secret", required: true, secret: true },
    { key: "environment", type: "select", label: "Environment", options: ["sandbox", "production"], required: true,
      labels: { sandbox: "Sandbox", production: "Production" }, fixed: true,
      help: "Development keys connect sandbox companies; production keys connect real ones." },
    { key: "webhook_verifier", type: "password", label: "Webhook verifier token", secret: true, after_connect: true,
      help: "From the app's Webhooks page, so changes arrive within seconds." },
    { key: "income_account", type: "text", label: "Income account for new services", after_connect: true,
      help: "The income account (name or id) of products/services automations create. Empty: “Services”, else “Sales”, else the first income account." },
  ];
  /** The server's app names the environment, and the server receives the app's webhooks. */
  platformFields = ["client_id", "client_secret", "environment", "webhook_verifier"];
  createSettings = [{ key: "create_items", type: "toggle", label: "Create products/services that don't exist (as services)", default: false,
    entities: [...NEW_SERVICES] }];
  oauth = { authorizeUrl: "https://appcenter.intuit.com/connect/oauth2", tokenUrl: "https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer",
    revokeUrl: "https://developer.api.intuit.com/v2/oauth2/tokens/revoke", scopes: ["com.intuit.quickbooks.accounting"], accountParam: "realmId" };
  entities = Object.fromEntries(Object.entries(TABLES).map(([k, t]) => [k, t.spec]));
  limitNote = "Intuit allows 500 requests a minute for each company, 10 at a time, and meters reads under its partner program. A sync is one Change Data Capture request when nothing is missing; webhooks make the polls rarer.";
  imports = IMPORTS;
  webhooks = true;
  /** Intuit allows 10 concurrent requests per company. */
  maxConcurrency = 5;
  /** A slice of a refresh is one query. */
  refreshGap = 10;
  /** Intuit's due dates are days in the company's time zone: an invoice falls overdue when its due day ends there. */
  connectionFields = [{ key: "timezone", type: "text", label: "Time zone", placeholder: "America/New_York",
    help: "The company's time zone (an IANA name). An invoice or a bill becomes overdue when its due day ends in this time zone. Empty: UTC" }];

  connectionSettings(_ctx: Ctx, _conn: Pick<IntegrationConnection, "id" | "workspace_id">, values: Record<string, any>, current: Record<string, any>,
    _creating: boolean): Record<string, any> {
    if (!("timezone" in values)) return current;
    const zone = String(values.timezone ?? "").trim();
    const { timezone: _old, ...rest } = current;
    if (!zone) return rest;
    if (!knownZone(zone)) throw new Invalid("Unknown time zone", { details: { fields: { timezone: "Unknown time zone" } } });
    return { ...rest, timezone: zone };
  }

  today(conn: Pick<IntegrationConnection, "settings">, now: Date = new Date()): string {
    return todayInZone((conn.settings ?? {}).timezone, now);
  }

  /** `record` with today's date in the connection's time zone. */
  private rec(api: Api, entity: string, raw: Record<string, any>): RecordData {
    return this.record(entity, raw, this.today({ settings: api.creds }));
  }

  /** Intuit marks a voided invoice only by a total of 0 and the word "Voided" in its internal note. A note changed
   *  after the void loses the word, and the invoice would turn "Paid" (and fire "paid"). An invoice that the cache holds
   *  as voided and that still has a total of 0 stays voided. */
  settle(ctx: Ctx, connectionId: string, changes: RemoteChange[]): RemoteChange[] {
    const zero = changes.filter((c) => c.entity === "Invoice" && !c.record.deleted && (c.record.fields ?? {}).voided === false
      && Number((c.record.fields ?? {}).total) === 0);
    if (!zero.length) return changes;
    const voided = new Set(ctx.db.raw<{ external_id: string }>(
      `SELECT external_id FROM external_record WHERE connection_id = ? AND entity = 'Invoice' AND external_id IN (SELECT value FROM json_each(?))
         AND json_extract(fields, '$.voided') = 1`, connectionId, ids(zero.map((c) => c.record.id))).map((r) => r.external_id));
    for (const c of zero) {
      if (!voided.has(c.record.id)) continue;
      c.record = { ...c.record, status: "Voided", fields: { ...c.record.fields, voided: true, status: "Voided" } };
    }
    return changes;
  }

  // ── requests ──
  private url(api: Api, path: string): string {
    if (!api.accountId) throw new IntegrationError("QuickBooks isn't connected to a company");
    return `${API_BASE[env(api.creds)]}/v3/company/${api.accountId}/${path.replace(/^\/+/, "")}`;
  }

  private async send_(api: Api, method: string, path: string, opts: { params?: Record<string, unknown> | null; json?: unknown; accept?: string;
    content?: string; contentType?: string }): Promise<ApiResponse> {
    const headers: Record<string, string> = { Accept: opts.accept ?? "application/json" };
    if (opts.contentType) headers["Content-Type"] = opts.contentType;
    const r = await api.request(method, this.url(api, path), { params: { minorversion: MINOR_VERSION, ...(opts.params ?? {}) },
      ...(opts.json !== undefined ? { json: opts.json } : {}), ...(opts.content !== undefined ? { content: opts.content } : {}), headers });
    if (r.status >= 400) {
      if (r.status === 429) throw new IntegrationError("QuickBooks is busy (rate limit); try again in a minute");
      // 401 after the token refresh (Api.request), or 403 on a read: the sign-in no longer gives access to the company.
      // The connection then needs a new sign-in, and its syncs stop. A 403 on a write can be a limit of that one change.
      if (r.status === 401 || (r.status === 403 && method.toUpperCase() === "GET")) {
        await api.refused(`QuickBooks refused the sign-in (${fault(r)}): reconnect in Settings → Integrations`);
      }
      // A server error to a write: Intuit can have saved it before it failed (http.ts does not send it again).
      if (r.status >= 500 && this.isWrite(method, path)) throw unsureWrite("QuickBooks", fault(r));
      if (notFound(r)) throw new Gone(`QuickBooks: ${fault(r)}`);
      throw new IntegrationError(`QuickBooks: ${fault(r)}`);
    }
    return r;
  }

  /** A v3 request; the parsed JSON. IntegrationError with Intuit's message on failure. */
  async call(api: Api, method: string, path: string, opts: { params?: Record<string, unknown> | null; json?: unknown; content?: string;
    contentType?: string } = {}): Promise<Record<string, any>> {
    const r = await this.send_(api, method, path, opts);
    let body: any;
    try {
      body = r.json();
    } catch {
      throw new IntegrationError("QuickBooks sent an unreadable answer");
    }
    if (body?.Fault) throw new (notFound(r) ? Gone : IntegrationError)(`QuickBooks: ${fault(r)}`);
    return body ?? {};
  }

  async query(api: Api, entity: string, where = "", opts: { order?: string; limit?: number; start?: number } = {}): Promise<Record<string, any>[]> {
    const start = Math.trunc(opts.start ?? 1);
    const sql = `select * from ${entity}` + (where ? ` where ${where}` : "") + (opts.order ? ` orderby ${opts.order}` : "")
      + (start > 1 ? ` startposition ${start}` : "") + ` maxresults ${Math.trunc(opts.limit ?? 100)}`;
    const body = await this.call(api, "GET", "query", { params: { query: sql } });
    return [...((body.QueryResponse ?? {})[entity] ?? [])];
  }

  async read(api: Api, entity: string, externalId: string): Promise<Record<string, any>> {
    return (await this.call(api, "GET", `${entity.toLowerCase()}/${externalId}`))[entity] ?? {};
  }

  // ── normalizing ──
  record(entity: string, raw: Record<string, any>, today: string | null = null): RecordData {
    const table = TABLES[entity];
    const fields: Record<string, any> = Object.fromEntries(table.cols.map((c) => [c.field.key, read(get(raw, c.path), c.field.kind)]));
    const ref = DISPLAY_REF[entity];
    if (ref) fields[`${ref.slice(0, -3).toLowerCase()}_id`] = get(raw, [ref, "value"]);
    const txn = ["Invoice", "Estimate", "Bill"].includes(entity);
    if (txn) fields.txn_status = raw.TxnStatus ?? null;
    if (entity === "Invoice") fields.voided = isVoided(raw);
    const status = this.status(entity, fields, today ?? new Date().toISOString().slice(0, 10));
    if (status !== null && table.spec.field("status")) fields.status = status;
    let display: string;
    if (txn) {
      display = [fields.number ? `#${fields.number}` : `${table.spec.label} ${raw.Id}`, fields.customer || fields.vendor].filter(Boolean).join(" · ");
    } else if (entity === "Payment") display = [`Payment ${fields.reference || raw.Id}`, fields.customer].filter(Boolean).join(" · ");
    else display = String(fields.name || raw.Id);
    return recordData(String(raw.Id), display, { fields, status, version: raw.SyncToken ?? null, deleted: raw.status === "Deleted" });
  }

  status(entity: string, fields: Record<string, any>, today: string): string | null {
    if (entity === "Estimate") {
      return ({ Accepted: "Accepted", Rejected: "Rejected", Closed: "Closed", Converted: "Closed" } as Record<string, string>)[String(fields.txn_status)] ?? "Pending";
    }
    if (entity !== "Invoice" && entity !== "Bill") return null;
    if (fields.voided) return "Voided";
    const total = fields.total || 0, balance = fields.balance || 0;
    if (balance <= 0) return "Paid"; // nothing due, a $0 one too
    const due = fields.due_date;
    if (due && due < today) return "Overdue";
    if (balance < total) return "Partially paid";
    return "Open";
  }

  transitions(entity: string, old: Snapshot | null, nw: Snapshot): string[] {
    const out = super.transitions(entity, old, nw);
    if (entity === "Invoice" && (nw.fields ?? {}).email_status === "EmailSent" && ((old ?? {}).fields ?? {}).email_status !== "EmailSent") out.push("sent");
    return out;
  }

  // ── connecting ──
  async accountInfo(api: Api, params: Record<string, string>): Promise<[string | null, string]> {
    const realm = String(params.realmId ?? "").trim();
    if (!digits(realm)) throw new IntegrationError("QuickBooks didn't say which company was connected");
    api.accountId = realm;
    const info = (await this.call(api, "GET", `companyinfo/${realm}`)).CompanyInfo ?? {};
    return [realm, String(info.CompanyName || info.LegalName || `Company ${realm}`)];
  }

  async startCursor(_api: Api): Promise<Record<string, any>> {
    return { since: isoSeconds() };
  }

  // ── reading ──
  async search(api: Api, entity: string, text: string, limit: number): Promise<RecordData[]> {
    const table = TABLES[entity];
    text = text.trim();
    let raws: Record<string, any>[];
    if (!text) raws = await this.query(api, entity, "", { order: "MetaData.LastUpdatedTime DESC", limit });
    else {
      const ref = DISPLAY_REF[entity];
      // Transactions are found by their party's name, too. The two searches do not depend on each other.
      const [own, parties] = await Promise.all([
        this.query(api, entity, `${table.search} LIKE ${like(text)}`, { limit }),
        ref ? this.query(api, ref === "VendorRef" ? "Vendor" : "Customer", `DisplayName LIKE ${like(text)}`, { limit: 10 }) : [],
      ]);
      raws = own;
      if (ref) {
        const found = parties.map((p) => p.Id);
        if (found.length) {
          const seen = new Set(raws.map((r) => r.Id));
          const more = await this.query(api, entity, `${ref} IN (${found.map(q).join(", ")})`, { order: "MetaData.LastUpdatedTime DESC", limit });
          raws.push(...more.filter((r) => !seen.has(r.Id)));
        }
      }
    }
    return raws.slice(0, limit).map((r) => this.rec(api, entity, r));
  }

  async fetch(api: Api, entity: string, ids: string[]): Promise<RecordData[]> {
    const out: RecordData[] = [];
    const clean = [...new Set(ids.map(String))].filter(digits);
    for (let n = 0; n < clean.length; n += FETCH_CHUNK) {
      const chunk = clean.slice(n, n + FETCH_CHUNK);
      // Without the condition, Intuit leaves an inactive customer, vendor, item or employee out, and the sync would
      // store a linked one as deleted.
      const active = ACTIVE.includes(entity) ? " AND Active IN (true, false)" : "";
      for (const r of await this.query(api, entity, `Id IN (${chunk.map(q).join(", ")})${active}`, { limit: FETCH_CHUNK })) out.push(this.rec(api, entity, r));
    }
    return out;
  }

  async changes(api: Api, entities: Set<string>, cursor: Record<string, any>, linked: Map<string, Set<string>>): Promise<ChangeSet> {
    const now = new Date();
    const wanted = [...entities].filter((e) => e in TABLES).sort();
    const since = parseWhen(cursor.since) ?? now;
    if (!wanted.length) return { changes: [], cursor: { since: isoSeconds(now) }, more: false };
    if (now.getTime() - since.getTime() > CDC_LOOKBACK_MS) {
      // Out of reach of Change Data Capture (a long outage): re-read what rows link to, as updates.
      const changes: RemoteChange[] = [];
      for (const e of wanted) for (const rec of await this.fetch(api, e, [...(linked.get(e) ?? [])].sort())) changes.push({ entity: e, record: rec, op: "updated" });
      return { changes, cursor: { since: isoSeconds(now) }, more: false };
    }
    const body = await this.call(api, "GET", "cdc", { params: { entities: wanted.join(","), changedSince: isoSeconds(since) } });
    const changes: RemoteChange[] = [];
    const resume: Date[] = []; // per entity that filled a page: the last change it reached
    for (const block of ((body.CDCResponse ?? [{}])[0] ?? {}).QueryResponse ?? []) {
      for (const [entity, raws] of Object.entries(block as Record<string, unknown>)) {
        if (!(entity in TABLES) || !Array.isArray(raws)) continue;
        let latest = since;
        for (const raw of raws as Record<string, any>[]) {
          const meta = raw.MetaData ?? {};
          const updated = parseWhen(meta.LastUpdatedTime);
          if (updated && updated > latest) latest = updated;
          const rec = this.rec(api, entity, raw);
          if (rec.deleted) {
            changes.push({ entity, record: rec, op: "deleted" });
            continue;
          }
          const created = parseWhen(meta.CreateTime);
          changes.push({ entity, record: rec, op: created && created >= since ? "created" : "updated" });
        }
        // A full page whose changes all have the time of `since` (1,000 or more changes in one second) would give the
        // same cursor again for ever: Change Data Capture has no offset inside a second. So the cursor moves one second
        // on. The trade-off: changes of that second past the page are not read until the record changes again (or a
        // row that links it reads it again).
        if (raws.length >= CDC_PAGE) resume.push(Math.floor(latest.getTime() / 1000) > Math.floor(since.getTime() / 1000) ? latest
          : new Date(since.getTime() + 1000));
      }
    }
    // A full page: continue from the last change its entity reached (the earliest such, so no entity skips any; records
    // sharing that second, or other entities' later ones, come again unchanged and the sync drops them). Otherwise from
    // when this ran, a little earlier for Intuit's clock.
    const next = resume.length ? new Date(Math.min(...resume.map((d) => d.getTime()))) : new Date(Math.max(since.getTime(), now.getTime() - 30_000));
    return { changes, cursor: { since: isoSeconds(next) }, more: resume.length > 0 };
  }

  // ── imports ──
  /** What Intuit can filter. Statuses are derived (overdue, partially paid…), so they're narrowed by balance here and
   *  checked on each page. */
  private conditions(entity: string, where: Record<string, any>): string {
    const out: string[] = [];
    if (where.since) out.push(`${DATED[entity] ?? "MetaData.CreateTime"} >= ${q(where.since)}`);
    if (ACTIVE.includes(entity)) out.push(where.active ? "Active = true" : "Active IN (true, false)");
    if (where.parents?.length) {
      const ref = PARENT_REF[String(where.parent_field)];
      if (!ref) throw new IntegrationError(`QuickBooks records can't be listed by ${where.parent_field}`);
      out.push(`${ref} IN (${(where.parents as string[]).map(q).join(", ")})`);
    }
    const statuses: string[] = where.statuses ?? [];
    if (statuses.length && ["Invoice", "Bill"].includes(entity) && !statuses.includes("Paid") && !statuses.includes("Voided")) out.push("Balance > '0'");
    return out.join(" AND ");
  }

  async listRecords(api: Api, entity: string, where: Record<string, any>, after: any = null): Promise<[RecordData[], any]> {
    const start = Math.trunc(Number(after || 1));
    const raws = await this.query(api, entity, this.conditions(entity, where), { order: "MetaData.CreateTime DESC", limit: IMPORT_PAGE, start });
    let recs = raws.map((r) => this.rec(api, entity, r));
    if (where.statuses?.length) recs = recs.filter((r) => where.statuses.includes(r.status));
    return [recs, raws.length >= IMPORT_PAGE ? start + raws.length : null];
  }

  async countRecords(api: Api, entity: string, where: Record<string, any>): Promise<number | null> {
    const cond = this.conditions(entity, where);
    const body = await this.call(api, "GET", "query", { params: { query: `select count(*) from ${entity}` + (cond ? ` where ${cond}` : "") } });
    const total = (body.QueryResponse ?? {}).totalCount;
    return Number.isInteger(total) ? total : null;
  }

  // ── writing ──
  /** A reference from a name or an id. One `Api` (a step, a request) asks QuickBooks once for each name: the lines of
   *  an invoice often name the same product. A name that QuickBooks lacks is asked again, because a step can make it. */
  ref(api: Api, entity: string, value: unknown): Promise<Record<string, string>> {
    const key = `quickbooks_ref:${entity}:${String(value).trim()}`;
    let asked = api.scratch.get(key) as Promise<Record<string, string>> | undefined;
    if (!asked) {
      asked = this.findRef(api, entity, value);
      api.scratch.set(key, asked);
      asked.catch(() => api.scratch.delete(key));
    }
    return asked.then((r) => ({ ...r }));
  }

  /** The rules: a name first. "Parent:Child" names a record under its parent (`FullyQualifiedName`). "#1042" is always
   *  an id. Text of digits alone is a name first (a job number can name a customer, and Intuit's ids are small numbers
   *  that another record has); only when no name matches is it an id. Two records with the name (products under two
   *  categories) are refused. */
  private async findRef(api: Api, entity: string, value: unknown): Promise<Record<string, string>> {
    const text = String(value).trim();
    const label = entity in TABLES ? TABLES[entity].spec.label.toLowerCase() : entity.toLowerCase();
    const asId = ID_FORM.exec(text);
    if (asId) {
      const byId = await this.query(api, entity, `Id = ${q(asId[1])}`, { limit: 1 });
      if (!byId.length) throw new Missing(`QuickBooks has no ${label} with the id ${asId[1]}`);
      return { value: byId[0].Id };
    }
    const nameCol = text.includes(":") && NESTED.includes(entity) ? "FullyQualifiedName"
      : entity === "Item" || entity === "Account" ? "Name" : "DisplayName";
    const found = await this.query(api, entity, `${nameCol} = ${q(text)}`, { limit: 2 });
    if (found.length > 1) {
      const full = entity === "Item" ? " (Category:Name)" : NESTED.includes(entity) ? " (Parent:Name)" : "";
      throw new IntegrationError(`QuickBooks has more than one ${label} named “${text}”: use the full name${full} or the id (#${found[0].Id})`);
    }
    if (found.length) return { value: found[0].Id };
    // Digits that no name matches: an id, as before (a saved automation can give `{$record.id}`).
    if (digits(text)) {
      const byId = await this.query(api, entity, `Id = ${q(text)}`, { limit: 1 });
      if (byId.length) return { value: byId[0].Id };
    }
    throw new Missing(`QuickBooks has no ${label} named “${text}”`);
  }

  /** A `ref` for one invoice's or estimate's lines that creates the services they name and QuickBooks lacks, once each,
   *  under one income account. */
  private creatingServices(): Refs {
    const made = new Map<string, Record<string, string>>();
    let account: Record<string, string> | null = null;
    return async (api, entity, value) => {
      if (entity !== "Item") return this.ref(api, entity, value);
      const name = String(value).trim();
      if (!made.has(name.toLowerCase())) {
        try {
          return await this.ref(api, entity, value);
        } catch (e) {
          // An id ("#5") that QuickBooks lacks makes no service of that name. Digits alone reach here only when no
          // item has that name or that id (`findRef`), so an existing item with that id is used, never a new "1042".
          if (!(e instanceof Missing) || ID_FORM.test(name)) throw e;
        }
        if ((await this.query(api, "Item", `Name = ${q(name)} AND Active = false`, { limit: 1 })).length) {
          throw new IntegrationError(`QuickBooks' product/service “${name}” is inactive: make it active again`);
        }
        account ??= await this.incomeAccount(api);
        made.set(name.toLowerCase(), await this.newService(api, name, account));
      }
      return made.get(name.toLowerCase())!;
    };
  }

  /** New services' income account: the connection's `income_account`, else "Services", else "Sales", else the first. */
  private async incomeAccount(api: Api): Promise<Record<string, string>> {
    const named = String(api.creds.income_account ?? "").trim();
    if (named) {
      try {
        return await this.ref(api, "Account", named);
      } catch (e) {
        if (!(e instanceof Missing)) throw e;
        throw new IntegrationError(`QuickBooks has no account named “${named}” (the connection's income account for new services)`);
      }
    }
    const accounts = await this.query(api, "Account", "AccountType = 'Income' AND Active = true", { limit: 100 });
    const byName = new Map(accounts.map((a) => [String(a.Name ?? "").trim().toLowerCase(), a]));
    const chosen = byName.get("services") ?? byName.get("sales") ?? accounts[0];
    if (!chosen) throw new IntegrationError("QuickBooks has no income account for new services: add one, or name one in the connection's Settings");
    return { value: chosen.Id };
  }

  private async newService(api: Api, name: string, account: Record<string, string>): Promise<Record<string, string>> {
    if (name.length > 100 || /[:\t\n\r]/.test(name)) {
      throw new IntegrationError(`“${name.slice(0, 100)}” can't name a QuickBooks product/service (at most 100 characters, no colons or line breaks)`);
    }
    const res = await this.call(api, "POST", "item", { json: { Name: name, Type: "Service", IncomeAccountRef: account } });
    return { value: String((res.Item ?? {}).Id) };
  }

  private async body(api: Api, cols: Col[], values: Record<string, any>, creating: boolean, refs: Refs | null = null): Promise<Record<string, any>> {
    const body: Record<string, any> = {};
    for (const c of cols) {
      if (!c.field.writable) continue;
      const v = write(values[c.field.key], c.field, c.decimals);
      if (v === null) {
        if (creating && c.field.required) throw new IntegrationError(`${c.field.label} is required`);
        continue;
      }
      // The path reads the reference's name: the reference itself goes one level up.
      if (c.ref) set(body, c.path.slice(0, -1), await (refs ?? ((a, e, x) => this.ref(a, e, x)))(api, c.ref, v));
      else set(body, c.path, v);
    }
    return body;
  }

  private async lines(api: Api, table: Table, lines: Record<string, any>[], refs: Refs | null = null): Promise<Record<string, any>[]> {
    const out: Record<string, any>[] = [];
    for (const line of lines) {
      const body = await this.body(api, table.lines, line, false, refs);
      const detail = (body[table.lineType] ??= {});
      const qty = detail.Qty ?? null, rate = detail.UnitPrice ?? null;
      if (body.Amount === null || body.Amount === undefined) {
        if (qty === null && rate === null) continue; // nothing priced on this line
        body.Amount = roundTo((qty !== null ? qty : 1) * (rate || 0), 2);
      }
      body.DetailType = table.lineType;
      out.push(body);
    }
    return out;
  }

  async create(api: Api, entity: string, values: Record<string, any>, lines: Record<string, any>[], options: Record<string, any> | null = null): Promise<RecordData> {
    const table = TABLES[entity];
    if (!table || !table.spec.creatable) return super.create(api, entity, values, lines, options);
    const body = await this.body(api, table.cols, values, true);
    if (table.lines.length) {
      const refs = (options ?? {}).create_items && NEW_SERVICES.includes(entity) ? this.creatingServices() : null;
      body.Line = await this.lines(api, table, lines, refs);
      if (!body.Line.length) throw new IntegrationError(`A QuickBooks ${table.spec.label.toLowerCase()} needs at least one line with an amount`);
    }
    const res = await this.call(api, "POST", entity.toLowerCase(), { json: body });
    return this.rec(api, entity, res[entity] ?? {});
  }

  async update(api: Api, entity: string, externalId: string, values: Record<string, any>): Promise<RecordData> {
    const table = TABLES[entity];
    if (!table || !table.spec.updatable) return super.update(api, entity, externalId, values);
    const changes = await this.body(api, table.cols, values, false);
    if (!Object.keys(changes).length) throw new IntegrationError("Nothing to change: every value was empty");
    for (let attempt = 0; attempt < 2; attempt++) {
      const current = await this.read(api, entity, externalId);
      const body: Record<string, any> = { ...changes, Id: externalId, SyncToken: current.SyncToken ?? null, sparse: true };
      // A voided invoice is known only by its total of 0 and "Voided" in its internal note: a new note keeps the word.
      if (entity === "Invoice" && typeof body.PrivateNote === "string" && isVoided(current) && !/voided/i.test(body.PrivateNote)) {
        body.PrivateNote = `Voided - ${body.PrivateNote}`;
      }
      let res: Record<string, any>;
      try {
        res = await this.call(api, "POST", entity.toLowerCase(), { json: body });
      } catch (e) {
        // Someone saved it meanwhile: retry on the new SyncToken.
        if (attempt === 0 && e instanceof IntegrationError && e.message.toLowerCase().includes("stale")) continue;
        throw e;
      }
      return this.rec(api, entity, res[entity] ?? {});
    }
    throw new IntegrationError("QuickBooks kept changing the record; try again");
  }

  async send(api: Api, entity: string, externalId: string, to: string | null): Promise<RecordData> {
    const res = await this.call(api, "POST", `${entity.toLowerCase()}/${externalId}/send`, { params: to ? { sendTo: to } : null,
      contentType: "application/octet-stream", content: "" });
    return this.rec(api, entity, res[entity] ?? {});
  }

  async void(api: Api, entity: string, externalId: string): Promise<RecordData> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const current = await this.read(api, entity, externalId);
      let res: Record<string, any>;
      try {
        res = await this.call(api, "POST", entity.toLowerCase(), { params: { operation: "void" }, json: { Id: externalId, SyncToken: current.SyncToken ?? null } });
      } catch (e) {
        // Someone saved it meanwhile: retry on the new SyncToken, as `update` does.
        if (attempt === 0 && e instanceof IntegrationError && e.message.toLowerCase().includes("stale")) continue;
        throw e;
      }
      return this.rec(api, entity, res[entity] ?? { ...current, TotalAmt: 0, PrivateNote: "Voided" });
    }
    throw new IntegrationError("QuickBooks kept changing the record; try again");
  }

  async pdf(api: Api, entity: string, externalId: string): Promise<Uint8Array> {
    return (await this.send_(api, "GET", `${entity.toLowerCase()}/${externalId}/pdf`, { accept: "application/pdf" })).content;
  }

  async receivePayment(api: Api, invoiceId: string, amount: number | null, reference: string | null): Promise<RecordData> {
    const inv = await this.read(api, "Invoice", invoiceId);
    const due = Number(inv.Balance || 0);
    const pay = amount === null ? due : amount;
    if (pay <= 0 || due <= 0) throw new IntegrationError(due <= 0 ? "This invoice has nothing left to pay" : "The amount must be above 0");
    // More than is due applies the balance; Intuit keeps the rest as the customer's credit (unapplied).
    const body: Record<string, any> = { CustomerRef: { value: get(inv, ["CustomerRef", "value"]) }, TotalAmt: roundTo(pay, 2),
      Line: [{ Amount: roundTo(Math.min(pay, due), 2), LinkedTxn: [{ TxnId: invoiceId, TxnType: "Invoice" }] }] };
    if (reference) body.PaymentRefNum = reference.slice(0, 21);
    const res = await this.call(api, "POST", "payment", { json: body });
    return this.rec(api, "Payment", res.Payment ?? {});
  }

  /** The invoice of an estimate. An estimate that Intuit links to an invoice already (`LinkedTxn`, after a first
   *  conversion) gives that invoice (`already`; a voided one too, so the run log can name it): a second one would be a
   *  second open invoice for one estimate. A linked invoice that no longer exists gives a new one. `difference`: the
   *  invoice's total less the estimate's, when they differ (for the run log). */
  async convertEstimate(api: Api, estimateId: string): Promise<{ invoice: RecordData; already: boolean; difference: number | null }> {
    const est = await this.read(api, "Estimate", estimateId);
    const linked = ((est.LinkedTxn ?? []) as Record<string, any>[]).find((t) => t.TxnType === "Invoice" && t.TxnId);
    if (linked) {
      let invoice: Record<string, any> = {};
      try {
        invoice = await this.read(api, "Invoice", String(linked.TxnId));
      } catch (e) {
        if (!(e instanceof Gone)) throw e; // a failed read must not make a second invoice
      }
      if (invoice.Id && invoice.status !== "Deleted") return { invoice: this.rec(api, "Invoice", invoice), already: true, difference: null };
    }
    const body: Record<string, any> = { CustomerRef: est.CustomerRef ?? null, Line: estimateLines(est.Line ?? []),
      LinkedTxn: [{ TxnId: estimateId, TxnType: "Estimate" }] };
    for (const k of ESTIMATE_HEADER) if (est[k] !== undefined && est[k] !== null) body[k] = withoutIds(est[k]);
    const taxCode = get(est, ["TxnTaxDetail", "TxnTaxCodeRef"]);
    if (taxCode) body.TxnTaxDetail = { TxnTaxCodeRef: taxCode };
    const res = await this.call(api, "POST", "invoice", { json: body });
    const raw = res.Invoice ?? {};
    const total = Number(raw.TotalAmt), wanted = Number(est.TotalAmt);
    const difference = Number.isFinite(total) && Number.isFinite(wanted) && roundTo(total - wanted, 2) !== 0 ? roundTo(total - wanted, 2) : null;
    return { invoice: this.rec(api, "Invoice", raw), already: false, difference };
  }

  async logTime(api: Api, values: Record<string, any>): Promise<string> {
    const who = String(values.worker ?? "").trim();
    if (!who) throw new IntegrationError("Say who worked (an employee or vendor name)");
    let body: Record<string, any>;
    try {
      body = { NameOf: "Employee", EmployeeRef: await this.ref(api, "Employee", who) };
    } catch (e) {
      // Only "no such employee" tries the vendors: a refused or failed request keeps its own message.
      if (!(e instanceof Missing)) throw e;
      body = { NameOf: "Vendor", VendorRef: await this.ref(api, "Vendor", who) };
    }
    let hours: number;
    try {
      hours = !isBlank(values.hours) ? remoteNumber(values.hours) : 0;
    } catch {
      hours = 0;
    }
    if (!hours || hours <= 0) throw new IntegrationError("Hours must be a number above 0");
    // Whole minutes first: 1.995 hours is 2 hours 0 minutes, never 1 hour 60 minutes.
    const minutes = Math.round(hours * 60);
    if (minutes < 1) throw new IntegrationError("Hours: the time must be at least 1 minute");
    Object.assign(body, { Hours: Math.floor(minutes / 60), Minutes: minutes % 60,
      TxnDate: write(values.date, w("d", "Date", "date")) || new Date().toISOString().slice(0, 10) });
    if (!isBlank(values.customer)) body.CustomerRef = await this.ref(api, "Customer", values.customer);
    if (!isBlank(values.item)) body.ItemRef = await this.ref(api, "Item", values.item);
    if (!isBlank(values.description)) body.Description = String(values.description).slice(0, 4000);
    body.BillableStatus = toBool(values.billable) && "CustomerRef" in body ? "Billable" : "NotBillable";
    if (body.BillableStatus === "Billable" && !isBlank(values.rate)) {
      let rate: number;
      try {
        rate = remoteNumber(values.rate);
      } catch {
        throw new IntegrationError(`Hourly rate: “${values.rate}” isn't a number`);
      }
      body.HourlyRate = roundTo(rate, UNIT_PRICE_DECIMALS);
    }
    const res = await this.call(api, "POST", "timeactivity", { json: body });
    return String((res.TimeActivity ?? {}).Id ?? "");
  }

  // ── webhooks and links ──
  /** `intuit-signature`: base64 of HMAC-SHA256 over the raw body, keyed by the app's verifier token. */
  async verifyWebhook(creds: Record<string, any>, headers: Record<string, string>, body: Uint8Array): Promise<boolean> {
    const token = String(creds.webhook_verifier ?? ""), sig = String(headers["intuit-signature"] ?? "");
    if (!token || !sig) return false;
    return sameText(base64(await hmacSha256(token, body)), sig.trim());
  }

  webUrl(conn: IntegrationConnection, entity: string, externalId: string, _fields: Record<string, any> | null = null): string | null {
    const table = TABLES[entity];
    if (!table || !table.web) return null;
    return `${APP_BASE[env(conn.settings ?? {})]}/${table.web.replace("{id}", externalId)}`;
  }
}
register(new QuickBooks());
