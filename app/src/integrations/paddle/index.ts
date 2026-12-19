/** Paddle Billing through its REST API (version 1, pinned with `Paddle-Version`) (integrations/paddle). An API key is the
 *  sign-in: its prefix says sandbox (`pdl_sdbx_`) or live, and `GET /` names the account and the key's permissions.
 *  Changes come from the event stream (`GET /events`, kept 90 days), whose events carry the whole record; Paddle's
 *  webhooks, when set up, only wake the sync.
 *
 *  Paddle rate-limits by IP address (240 requests a minute, then a minute's lockout), so requests are few: a page of
 *  events per sync, ids in lists, customers' names fetched once per page. Amounts come as text in the currency's smallest
 *  unit (`"1999"`). Lists of customers and products leave archived ones out unless asked (`allStatuses`), which reading
 *  linked records must, or the sync would think them deleted. Subscriptions carry signed customer-portal links that
 *  change on every read; they're never kept. Paddle's customer search matches whole words of names and emails; subscriptions
 *  and transactions are found by their customer's.
 *
 *  Port note: `webUrl` can't unseal the key (sealing is asynchronous here), so it reads the environment from the
 *  account's name, which `accountInfo` ends with " (sandbox)" for a sandbox key. */
import { isBlank } from "../../formula/values";
import type { IntegrationConnection } from "../../models";
import { type ChangeSet, EntitySpec, IntegrationError, Provider, type RecordData, type RemoteChange, type RemoteField, type Snapshot, importSpec,
  isoSeconds, parseWhen, recordData, remoteField, remoteNumber, sinceAt, unsureWrite } from "../base";
import { hex, hmacSha256, sameText } from "../crypto";
import type { Api, ApiResponse } from "../http";
import { register } from "../registry";

const VERSION = "1";
const API_BASE: Record<string, string> = { live: "https://api.paddle.com", sandbox: "https://sandbox-api.paddle.com" };
const APP_BASE: Record<string, string> = { live: "https://vendors.paddle.com", sandbox: "https://sandbox-vendors.paddle.com" };
/** notification: events. */
const READS = ["customer.read", "subscription.read", "transaction.read", "product.read", "notification.read"];
/** Most lists' largest page. */
const PAGE = 200;
/** Pages of the catalog a product search reads. */
const PRODUCT_PAGES = 5;
/** Pages of prices that a line's price name is looked for in (25 pages: 5,000 prices). */
const PRICE_PAGES = 25;
/** Paddle keeps 90 days of events. */
const EVENT_REACH_MS = 89 * 86_400_000;
/** Seconds a webhook's timestamp may be off (a replay only wakes a sync). */
const SIGNATURE_TOLERANCE = 300;
/** Paddle's currencies without minor units (GET /currencies). */
const ZERO_DECIMALS = ["JPY", "KRW", "VND", "CLP"];
/** Invoices (manual collection) take only these. */
const MANUAL_CURRENCIES = ["USD", "EUR", "GBP"];
/** An invoice's PDF exists a few seconds after it's billed. */
const PDF_TRIES = 4, PDF_WAIT = 3.0;

/** How an entity is listed: its path, page size, which statuses lists return unless asked, and the event types of it. */
interface Kind {
  path: string;
  page: number;
  allStatuses: string | null;
  events: string[];
}

const KINDS: Record<string, Kind> = {
  Customer: { path: "customers", page: PAGE, allStatuses: "active,archived", events: ["created", "updated", "imported"] },
  Subscription: { path: "subscriptions", page: PAGE, allStatuses: null,
    events: ["created", "updated", "imported", "activated", "trialing", "past_due", "paused", "resumed", "canceled"] },
  Transaction: { path: "transactions", page: 30, allStatuses: null,
    events: ["created", "updated", "ready", "billed", "paid", "completed", "past_due", "payment_failed", "canceled", "revised"] },
  Product: { path: "products", page: PAGE, allStatuses: "active,archived", events: ["created", "updated", "imported"] },
};
const EVENT_ENTITY: Record<string, string> = { customer: "Customer", subscription: "Subscription", transaction: "Transaction", product: "Product" };
/** Paddle's statuses → the labels Plugboard shows (subscriptions also have Canceling: active with a cancel scheduled). */
const STATUSES: Record<string, Record<string, string>> = {
  Customer: { active: "Active", archived: "Archived" },
  Product: { active: "Active", archived: "Archived" },
  Subscription: { trialing: "Trialing", active: "Active", past_due: "Past due", paused: "Paused", canceled: "Canceled" },
  Transaction: { draft: "Draft", ready: "Ready", billed: "Billed", past_due: "Past due", paid: "Paid", completed: "Paid", canceled: "Canceled" },
};
const ORIGINS: Record<string, string> = { web: "Checkout", api: "API", subscription_recurring: "Renewal", subscription_charge: "One-time charge",
  subscription_update: "Subscription change", subscription_payment_method_change: "Payment method change" };
const INTERVALS: Record<string, [string, string]> = { day: ["Daily", "days"], week: ["Weekly", "weeks"], month: ["Monthly", "months"], year: ["Yearly", "years"] };

type Opts = Partial<RemoteField>;
const f = (key: string, label: string, kind = "text", opts: Opts = {}) => remoteField(key, label, kind, opts);
const w = (key: string, label: string, kind = "text", opts: Opts = {}) => remoteField(key, label, kind, { writable: true, ...opts });

const CUSTOMER = new EntitySpec("Customer", "Customer", { creatable: true, updatable: true,
  fields: [w("name", "Name"), w("email", "Email", "email", { required: true }), f("locale", "Locale"), f("status", "Status", "status"),
    f("created", "Created", "date"), f("id", "Customer ID")],
  statuses: { Active: "green", Archived: "slate" }, events: { archived: "Archived" } });
const SUBSCRIPTION = new EntitySpec("Subscription", "Subscription", {
  fields: [f("plan", "Plan"), f("customer", "Customer"), f("status", "Status", "status"), f("amount", "Recurring amount", "money"),
    f("currency", "Currency"), f("interval", "Billed"), f("next_billed", "Next billed", "date"), f("period_start", "Period start", "date"),
    f("period_end", "Period end", "date"), f("started", "Started", "date"), f("scheduled_change", "Scheduled change"),
    f("canceled", "Canceled on", "date"), f("collection", "Collection"), f("id", "Subscription ID")],
  statuses: { Trialing: "violet", Active: "green", Canceling: "amber", "Past due": "red", Paused: "orange", Canceled: "slate" },
  events: { trial_started: "Trialing", activated: "Active", cancel_scheduled: "Canceling", past_due: "Past due", paused: "Paused", canceled: "Canceled",
    renewed: "Renewed" } });
const TRANSACTION = new EntitySpec("Transaction", "Transaction", { creatable: true,
  fields: [f("number", "Invoice no."), w("customer", "Customer", "text", { required: true, hint: "Name, email or id" }), f("status", "Status", "status"),
    f("items", "Items"), f("total", "Total", "money"), f("balance", "Balance due", "money"), f("earnings", "Earnings", "money"),
    w("currency", "Currency", "text", { hint: "USD, EUR or GBP (USD when empty)" }), f("created", "Created", "date"), f("billed", "Billed", "date"),
    f("due_date", "Due date", "date"), w("payment_terms", "Days to pay", "number", { hint: "30 when empty" }), w("po_number", "Purchase order no."),
    w("note", "Note on the invoice"), f("origin", "Origin"), f("collection", "Collection"), f("payment_link", "Payment link", "url"),
    f("id", "Transaction ID")],
  statuses: { Draft: "slate", Ready: "blue", Billed: "violet", "Past due": "red", Paid: "green", Canceled: "slate" },
  events: { billed: "Billed", paid: "Paid", past_due: "Past due", canceled: "Canceled", payment_failed: "Payment failed" },
  lines: [w("price", "Price", "text", { hint: "A price id, or a catalog price's name; empty for a custom line" }), w("description", "Description"),
    w("quantity", "Qty", "number", { hint: "1 when empty" }), w("amount", "Unit price", "money", { hint: "For a custom line" })] });
const PRODUCT = new EntitySpec("Product", "Product", {
  fields: [f("name", "Name"), f("description", "Description"), f("tax_category", "Tax category"), f("type", "Type"), f("status", "Status", "status"),
    f("created", "Created", "date"), f("id", "Product ID")],
  statuses: { Active: "green", Archived: "slate" } });

const ALL_BUT_CANCELED = ["Trialing", "Active", "Canceling", "Past due", "Paused"];
const IMPORTS = [
  importSpec("subscriptions", "Subscriptions", "One item per subscription, with its customer, plan and next bill.", "Subscription", {
    fields: ["status", "plan", "amount", "currency", "interval", "next_billed", "scheduled_change"], groupBy: ["status", "plan", "interval", "started"],
    filters: ["statuses", "since"], sinceLabel: "Started on or after", defaultStatuses: ALL_BUT_CANCELED,
    related: [{ field: "customer_id", entity: "Customer", label: "Customer" }] }),
  importSpec("customers", "Customers", "One item per customer, optionally with their subscriptions or transactions as subitems.", "Customer", {
    fields: ["email", "status"], filters: ["active", "since"],
    children: [{ key: "subscriptions", label: "Their subscriptions", entity: "Subscription", parentField: "customer_id", fields: ["status", "plan", "amount", "next_billed"] },
      { key: "transactions", label: "Their transactions", entity: "Transaction", parentField: "customer_id", fields: ["status", "billed", "total", "currency"] }] }),
  importSpec("transactions", "Transactions and invoices", "One item per transaction (checkouts, renewals, invoices), with its customer and totals.",
    "Transaction", { fields: ["number", "status", "billed", "total", "balance", "currency", "origin"], groupBy: ["status", "billed", "customer", "origin"],
      filters: ["statuses", "since"], defaultStatuses: ["Billed", "Past due", "Paid"],
      related: [{ field: "customer_id", entity: "Customer", label: "Customer" }, { field: "subscription_id", entity: "Subscription", label: "Subscription" }] }),
  importSpec("products", "Products", "One item per product in the catalog.", "Product", { fields: ["description", "tax_category", "status"],
    groupBy: ["tax_category", "type"], filters: ["active"] }),
];

const SETUP = `1. In Paddle, open **Developer tools → Authentication** and create an API key with read permission for **customers,
   subscriptions, transactions, products** and **notifications** (the event stream). Add **write** permission for customers,
   subscriptions and transactions to let automations act, and read permission for **addresses** to create invoices.
2. Paste the key here. A sandbox key (\`pdl_sdbx_…\`) connects your sandbox account; a live one, your real account.
3. Optional, for changes within seconds instead of minutes: once connected, open this connection's *Settings* and copy its
   **Webhook URL** into a new notification destination (**Developer tools → Notifications**) subscribed to customer,
   subscription and transaction events, then paste the destination's **secret key** there. Plugboard must be reachable from the
   internet for this.`;

export function environment(key: string): string {
  return key.startsWith("pdl_sdbx_") ? "sandbox" : "live";
}

const SANDBOX_SUFFIX = " (sandbox)";

/** Paddle's amounts are text in the currency's smallest unit. */
export function minorToAmount(value: unknown, currency: string | null | undefined): number | null {
  const s = String(value ?? "").trim();
  if (!/^[+-]?\d+$/.test(s)) return null;
  return Number(s) / (ZERO_DECIMALS.includes((currency ?? "").toUpperCase()) ? 1 : 100);
}

export function amountToMinor(value: number, currency: string): string {
  return String(Math.round(value * (ZERO_DECIMALS.includes(currency.toUpperCase()) ? 1 : 100)));
}

const day = (value: unknown): string | null => (value ? String(value).slice(0, 10) : null);
const capitalize = (s: string): string => (s ? s[0].toUpperCase() + s.slice(1).toLowerCase() : s);
const int = (v: unknown, fallback: number): number => Math.trunc(Number(v || fallback)) || fallback;

function cycle(c: Record<string, any> | null | undefined): string | null {
  if (!c || !(c.interval in INTERVALS)) return null;
  const [every, unit] = INTERVALS[c.interval];
  const n = int(c.frequency, 1);
  return n === 1 ? every : `Every ${n} ${unit}`;
}

function errorOf(r: ApiResponse): string {
  const body = r.jsonOr(undefined);
  if (body === undefined) return `HTTP ${r.status}`;
  const err = (body ?? {}).error ?? {};
  const detail = String(err.detail || err.code || `HTTP ${r.status}`);
  const fields = ((err.errors ?? []) as any[]).filter((e) => e && typeof e === "object").map((e) => `${e.field}: ${e.message}`).join("; ");
  return (fields ? `${detail} (${fields})` : detail).slice(0, 400);
}

function itemName(item: Record<string, any>): string {
  const price = item.price ?? {};
  const product = (item.product ?? {}).name;
  const shown = price.name; // what customers see ("Monthly", "Linux"); `description` is the seller's own
  const name = product ? (shown && shown !== product ? `${product} (${shown})` : product) : shown || price.description || "Item";
  const qty = item.quantity || 1;
  return qty && qty !== 1 ? `${name} × ${qty}` : String(name);
}

export class Paddle extends Provider {
  key = "paddle";
  label = "Paddle";
  description = "Link items to customers, subscriptions and transactions; act when they renew, fail or cancel; invoice customers.";
  icon = "credit-card-outline";
  docsUrl = "https://developer.paddle.com/api-reference/overview";
  setupHelp = SETUP;
  credentialFields = [
    { key: "api_key", type: "password", label: "API key", required: true, secret: true, help: "Developer tools → Authentication. pdl_sdbx_… keys connect the sandbox." },
    { key: "webhook_secret", type: "password", label: "Webhook secret key", secret: true, after_connect: true,
      help: "The notification destination's secret key, so changes arrive within seconds." },
  ];
  entities = { Customer: CUSTOMER, Subscription: SUBSCRIPTION, Transaction: TRANSACTION, Product: PRODUCT };
  limitNote = "Paddle allows 240 requests a minute from one IP address, then refuses requests for a minute. Plugboard's requests leave from shared addresses, so keep the polls rare and set up the webhook. A sync is one page of events.";
  imports = IMPORTS;
  webhooks = true;
  /** Paddle's rate limit is per IP address. */
  maxConcurrency = 2;
  /** A slice of a refresh is one list request (two with the customers' names). */
  refreshGap = 10;

  // ── requests ──
  async authHeaders(api: Api): Promise<Record<string, string>> {
    return { Authorization: `Bearer ${api.creds.api_key ?? ""}`, "Paddle-Version": VERSION };
  }

  private base(api: Api): string {
    return API_BASE[environment(String(api.creds.api_key ?? ""))];
  }

  /** A request; the parsed body. IntegrationError with Paddle's message on failure. */
  async call(api: Api, method: string, path: string, opts: { params?: Record<string, unknown>; json?: unknown; headers?: Record<string, string> } = {}): Promise<Record<string, any>> {
    const params = Object.fromEntries(Object.entries(opts.params ?? {}).filter(([, v]) => v !== null && v !== undefined && v !== ""));
    const r = await api.request(method, this.base(api) + path, { params, ...(opts.json !== undefined ? { json: opts.json } : {}),
      headers: { Accept: "application/json", ...(opts.headers ?? {}) } });
    if (r.status >= 400) {
      if (r.status === 429) throw new IntegrationError("Paddle is busy (rate limit); try again in a minute");
      if ((r.status === 401 || r.status === 403) && path === "/") throw new IntegrationError("Paddle refused the API key");
      // 401, or 403 on a read: the key was revoked or lost the permission to read. The connection then needs a new key,
      // and its syncs stop. A 403 on a write can be a limit of that one change.
      if (r.status === 401 || (r.status === 403 && method.toUpperCase() === "GET")) {
        const message = `Paddle refused the API key (${errorOf(r)})`;
        await api.refused(`${message}: enter a new one in Settings → Integrations`);
        throw new IntegrationError(message);
      }
      // A server error to a write: Paddle can have made the change before it failed (http.ts does not send it again).
      if (r.status >= 500 && this.isWrite(method, path)) throw unsureWrite("Paddle", errorOf(r));
      throw new IntegrationError(`Paddle: ${errorOf(r)}`);
    }
    try {
      return r.json() || {};
    } catch {
      throw new IntegrationError("Paddle sent an unreadable answer");
    }
  }

  private async list(api: Api, entity: string, params: Record<string, unknown>): Promise<[Record<string, any>[], Record<string, any>]> {
    const body = await this.call(api, "GET", `/${KINDS[entity].path}`, { params, headers: { "Skip-Count": "true" } });
    return [[...(body.data ?? [])], (body.meta ?? {}).pagination ?? {}];
  }

  /** Customers' current names (or emails), read from the customers: a transaction's `include=customer` is the customer
   *  as it was when the transaction was made, so a renamed customer would never reach it. */
  private async names(api: Api, raws: Record<string, any>[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const ids = [...new Set(raws.filter((r) => r.customer_id).map((r) => String(r.customer_id)))].sort();
    for (let n = 0; n < ids.length; n += PAGE) {
      const [found] = await this.list(api, "Customer", { id: ids.slice(n, n + PAGE).join(","), status: KINDS.Customer.allStatuses, per_page: PAGE });
      for (const c of found) out.set(c.id, c.name || c.email || c.id);
    }
    return out;
  }

  async records(api: Api, entity: string, raws: Record<string, any>[]): Promise<RecordData[]> {
    const names = entity === "Subscription" || entity === "Transaction" ? await this.names(api, raws) : new Map<string, string>();
    return raws.map((r) => this.record(entity, r, names));
  }

  // ── normalizing ──
  record(entity: string, raw: Record<string, any>, names: Map<string, string> | null = null): RecordData {
    const rid = String(raw.id ?? "");
    const customer = raw.customer_id ? names?.get(String(raw.customer_id)) ?? null : null;
    const fields: Record<string, any> = { id: rid || null, paddle_status: String(raw.status ?? ""), created: day(raw.created_at) };
    let display: string;
    if (entity === "Customer" || entity === "Product") {
      for (const k of entity === "Customer" ? ["name", "email", "locale"] : ["name", "description", "tax_category", "type"]) fields[k] = raw[k] ?? null;
      display = String(raw.name || raw.email || rid);
    } else if (entity === "Subscription") {
      const cur = raw.currency_code ?? null;
      const items = ((raw.items ?? []) as any[]).filter((i) => i && typeof i === "object");
      const total = items.reduce((s, i) => s + int(((i.price ?? {}).unit_price ?? {}).amount, 0) * int(i.quantity, 1), 0);
      const period = raw.current_billing_period ?? {};
      const change = raw.scheduled_change ?? {};
      const plan = items.map(itemName).join(", ") || null;
      Object.assign(fields, { plan, customer, amount: items.length ? minorToAmount(total, cur) : null, currency: cur, interval: cycle(raw.billing_cycle),
        next_billed: day(raw.next_billed_at), period_start: day(period.starts_at), period_end: day(period.ends_at), started: day(raw.started_at),
        canceled: day(raw.canceled_at),
        scheduled_change: change.action ? `${capitalize(String(change.action))}s on ${day(change.effective_at)}` : null,
        scheduled_action: change.action ?? null, period_started_at: period.starts_at ?? null, customer_id: raw.customer_id ?? null,
        collection: capitalize(String(raw.collection_mode ?? "")) || null });
      display = [plan || "Subscription", customer].filter(Boolean).join(" · ");
    } else { // Transaction
      const cur = raw.currency_code ?? null;
      const totals = (raw.details ?? {}).totals ?? {};
      const billing = raw.billing_details ?? {};
      const terms = billing.payment_terms ?? {};
      const billed = parseWhen(String(raw.billed_at ?? ""));
      let due: string | null = null;
      if (billed && raw.collection_mode === "manual" && terms.interval in INTERVALS) {
        const n = int(terms.frequency, 0);
        const days = ({ day: n, week: 7 * n, month: 30 * n, year: 365 * n } as Record<string, number>)[terms.interval];
        due = new Date(billed.getTime() + days * 86_400_000).toISOString().slice(0, 10);
      }
      const lines: Record<string, any>[] = (raw.details ?? {}).line_items || raw.items || [];
      Object.assign(fields, { number: raw.invoice_number ?? null, customer, items: lines.map(itemName).join(", ") || null,
        total: minorToAmount(totals.grand_total, cur), balance: minorToAmount(totals.balance, cur), earnings: minorToAmount(totals.earnings, cur),
        currency: cur, billed: day(raw.billed_at), due_date: due, payment_terms: terms.interval === "day" ? terms.frequency ?? null : null,
        po_number: billing.purchase_order_number || null, note: billing.additional_information || null,
        origin: ORIGINS[String(raw.origin)] ?? raw.origin ?? null, collection: capitalize(String(raw.collection_mode ?? "")) || null,
        payment_link: (raw.checkout ?? {}).url ?? null, customer_id: raw.customer_id ?? null, subscription_id: raw.subscription_id ?? null,
        failed_payments: ((raw.payments ?? []) as any[]).filter((p) => p && typeof p === "object" && p.status === "error").length });
      const number = raw.invoice_number ? `#${raw.invoice_number}` : null;
      display = [number || (!customer ? fields.items : null) || "Transaction", customer].filter(Boolean).join(" · ");
    }
    const status = this.status(entity, fields, "");
    if (status !== null) fields.status = status;
    return recordData(rid, display, { fields, status, version: raw.updated_at ?? null });
  }

  status(entity: string, fields: Record<string, any>, _today: string): string | null {
    const label = (STATUSES[entity] ?? {})[String(fields.paddle_status ?? "")] ?? null;
    if (entity === "Subscription" && label === "Active" && fields.scheduled_action === "cancel") return "Canceling";
    return label;
  }

  transitions(entity: string, old: Snapshot | null, nw: Snapshot): string[] {
    const out = super.transitions(entity, old, nw);
    if (old === null) return out;
    const before = old.fields ?? {}, after = nw.fields ?? {};
    if (entity === "Subscription" && before.period_started_at && after.period_started_at && String(after.period_started_at) > String(before.period_started_at)) {
      out.push("renewed");
    }
    if (entity === "Transaction" && int(after.failed_payments, 0) > int(before.failed_payments, 0)) out.push("payment_failed");
    return out;
  }

  // ── connecting ──
  async accountInfo(api: Api, _params: Record<string, string>): Promise<[string | null, string]> {
    const key = String(api.creds.api_key ?? "");
    if (!key.startsWith("pdl_")) throw new IntegrationError("That isn't a Paddle Billing API key (they start with pdl_)");
    const caller = ((await this.call(api, "GET", "/")).data ?? {}).caller ?? {};
    const account = caller.account;
    if (!account) throw new IntegrationError("Paddle refused the API key");
    const missing = READS.filter((p) => !(caller.permissions ?? []).includes(p));
    if (missing.length) throw new IntegrationError(`The API key needs these permissions: ${missing.join(", ")}`);
    return [String(account.id), String(account.name || account.id) + (environment(key) === "sandbox" ? SANDBOX_SUFFIX : "")];
  }

  async startCursor(api: Api): Promise<Record<string, any>> {
    const now = isoSeconds();
    const latest = (await this.call(api, "GET", "/events", { params: { per_page: 1 } })).data ?? [];
    return latest.length ? { after: latest[0].event_id, at: now } : { from: now, at: now };
  }

  // ── reading ──
  async search(api: Api, entity: string, text: string, limit: number): Promise<RecordData[]> {
    text = text.trim();
    const kind = KINDS[entity];
    const params: Record<string, unknown> = { per_page: Math.min(limit, kind.page) };
    const prefix = text.includes("_") ? text.split("_", 1)[0] + "_" : "";
    let raws: Record<string, any>[] = [];
    if (entity === "Product") {
      // Paddle can't search products: a few pages of the catalog (archived ones too), matched by name here.
      let after: string | null = null;
      for (let n = 0; n < PRODUCT_PAGES; n++) {
        const [page, meta]: [Record<string, any>[], Record<string, any>] = await this.list(api, entity, { per_page: PAGE, status: kind.allStatuses, after });
        raws.push(...page.filter((r) => String(r.name ?? "").toLowerCase().includes(text.toLowerCase())));
        if (raws.length >= limit || !page.length || !meta.has_more) break;
        after = page[page.length - 1].id;
      }
    } else if (["ctm_", "sub_", "txn_", "pro_"].includes(prefix)) {
      let key = ({ ctm_: "customer_id", sub_: "subscription_id" } as Record<string, string>)[prefix] ?? "id";
      if ((key === "customer_id" && entity === "Customer") || prefix === "txn_" || prefix === "pro_") key = "id";
      params[key] = text;
      if (kind.allStatuses) params.status = kind.allStatuses;
      [raws] = await this.list(api, entity, params);
    } else if (entity === "Customer") [raws] = await this.list(api, entity, { ...params, ...(text ? { search: text } : {}) });
    else if (!text) [raws] = await this.list(api, entity, params);
    else {
      // The invoice number and the customers' names are two searches that do not depend on each other.
      const [byNumber, [people]] = await Promise.all([
        entity === "Transaction" ? this.list(api, entity, { ...params, invoice_number: text }) : null,
        this.list(api, "Customer", { search: text, per_page: 10 }),
      ]);
      if (byNumber) [raws] = byNumber;
      if (people.length) {
        const seen = new Set(raws.map((r) => r.id));
        const [more] = await this.list(api, entity, { ...params, customer_id: people.map((p) => p.id).join(",") });
        raws.push(...more.filter((r) => !seen.has(r.id)));
      }
    }
    return this.records(api, entity, raws.slice(0, limit));
  }

  async fetch(api: Api, entity: string, ids: string[]): Promise<RecordData[]> {
    const kind = KINDS[entity];
    const clean = [...new Set(ids.map(String).filter((i) => i.trim()))];
    const raws: Record<string, any>[] = [];
    for (let n = 0; n < clean.length; n += kind.page) {
      raws.push(...(await this.list(api, entity, { id: clean.slice(n, n + kind.page).join(","), per_page: kind.page, status: kind.allStatuses }))[0]);
    }
    return this.records(api, entity, raws);
  }

  async changes(api: Api, entities: Set<string>, cursor: Record<string, any>, linked: Map<string, Set<string>>): Promise<ChangeSet> {
    const now = new Date();
    const wanted = [...entities].filter((e) => e in KINDS).sort();
    const at = parseWhen(cursor.at) ?? now;
    if (!wanted.length) return { changes: [], cursor: { ...cursor, at: isoSeconds(now) }, more: false };
    if (now.getTime() - at.getTime() > EVENT_REACH_MS || !(cursor.after || cursor.from)) {
      // Out of the event stream's reach (a long outage): re-read what rows link to, as updates, and start again from now.
      const changes: RemoteChange[] = [];
      for (const e of wanted) for (const rec of await this.fetch(api, e, [...(linked.get(e) ?? [])].sort())) changes.push({ entity: e, record: rec, op: "updated" });
      return { changes, cursor: await this.startCursor(api), more: false };
    }
    const types = Object.entries(EVENT_ENTITY).filter(([, e]) => wanted.includes(e)).flatMap(([p, e]) => KINDS[e].events.map((t) => `${p}.${t}`));
    const body = await this.call(api, "GET", "/events", { headers: { "Skip-Count": "true" }, params: { order_by: "id[ASC]", per_page: PAGE,
      event_type: types.join(","), after: cursor.after, from: cursor.after ? null : cursor.from } });
    const events = ((body.data ?? []) as any[]).filter((e) => e && typeof e === "object");
    const more = Boolean(((body.meta ?? {}).pagination ?? {}).has_more);
    // One change per record: its last state in the page, created when the page saw it created.
    const latest = new Map<string, [string, Record<string, any>]>();
    const created = new Set<string>();
    for (const e of events) {
      const type = String(e.event_type ?? "");
      const entity = EVENT_ENTITY[type.split(".")[0]];
      const data = e.data;
      if (!entity || !wanted.includes(entity) || !data || typeof data !== "object" || !data.id) continue;
      const k = `${entity}|${data.id}`;
      latest.delete(k);
      latest.set(k, [entity, data]);
      if (type.endsWith(".created") || type.endsWith(".imported")) created.add(k);
    }
    const changes: RemoteChange[] = [];
    for (const entity of wanted) {
      const raws = [...latest.values()].filter(([e]) => e === entity).map(([, data]) => data);
      for (const rec of await this.records(api, entity, raws)) changes.push({ entity, record: rec, op: created.has(`${entity}|${rec.id}`) ? "created" : "updated" });
    }
    const next: Record<string, any> = events.length ? { after: events[events.length - 1].event_id }
      : Object.fromEntries(["after", "from"].filter((k) => cursor[k]).map((k) => [k, cursor[k]]));
    return { changes, cursor: { ...next, at: isoSeconds(now) }, more };
  }

  // ── imports ──
  /** List parameters for what Paddle can filter; the rest (`keep`) is checked on each page. */
  private where(entity: string, where: Record<string, any>): Record<string, unknown> {
    const kind = KINDS[entity];
    const params: Record<string, unknown> = { per_page: kind.page, order_by: "id[DESC]", status: kind.allStatuses };
    if (where.statuses?.length) {
      const labels: string[] = where.statuses;
      params.status = Object.entries(STATUSES[entity]).filter(([, label]) => labels.includes(label) || (label === "Active" && labels.includes("Canceling")))
        .map(([raw]) => raw).join(",");
    }
    if (where.active) params.status = "active";
    // The reader's local midnight when the web app sent it, else the UTC midnight of the day.
    if (where.since && entity === "Transaction") params["created_at[GTE]"] = sinceAt(where) ?? `${where.since}T00:00:00Z`;
    if (where.parents?.length) params[String(where.parent_field || "customer_id")] = (where.parents as string[]).join(",");
    return params;
  }

  async listRecords(api: Api, entity: string, where: Record<string, any>, after: any = null): Promise<[RecordData[], any]> {
    const [raws, page] = await this.list(api, entity, { ...this.where(entity, where), after });
    const since = String(where.since ?? "");
    const from = since ? Date.parse(sinceAt(where) ?? `${since}T00:00:00Z`) : NaN;
    // Pages run newest first, so the first record created before `since` ends the list (one without a time too).
    const old = since ? raws.findIndex((r) => !(Date.parse(String(r.created_at ?? "")) >= from)) : -1;
    const recs = (await this.records(api, entity, old < 0 ? raws : raws.slice(0, old)))
      .filter((r) => !where.statuses?.length || where.statuses.includes(r.status));
    return [recs, page.has_more && raws.length && old < 0 ? raws[raws.length - 1].id : null];
  }

  async countRecords(api: Api, entity: string, where: Record<string, any>): Promise<number | null> {
    const body = await this.call(api, "GET", `/${KINDS[entity].path}`, { params: { ...this.where(entity, where), per_page: 1 } });
    const total = ((body.meta ?? {}).pagination ?? {}).estimated_total;
    return Number.isInteger(total) && total >= 0 ? total : null;
  }

  // ── writing ──
  private async customer(api: Api, value: unknown): Promise<Record<string, any>> {
    const text = String(value).trim();
    let found: Record<string, any>[];
    if (text.startsWith("ctm_")) [found] = await this.list(api, "Customer", { id: text, status: KINDS.Customer.allStatuses });
    else if (text.includes("@")) [found] = await this.list(api, "Customer", { email: text });
    else found = (await this.list(api, "Customer", { search: text, per_page: 50 }))[0].filter((c) => String(c.name ?? "").toLowerCase() === text.toLowerCase());
    if (!found.length) throw new IntegrationError(`Paddle has no customer “${text}”`);
    // Names are not unique in Paddle (two legal entities can share one); emails and ids are.
    if (found.length > 1) throw new IntegrationError(`Paddle has ${found.length} customers named “${text}”: use the email or the customer id (ctm_…)`);
    return found[0];
  }

  /** The address of a new invoice: the customer's only active address. With more than one, the address of the
   *  customer's latest transaction, when it is still active (the address decides the tax). */
  private async address(api: Api, customer: Record<string, any>): Promise<Record<string, any>> {
    const who = customer.name || customer.email;
    const addresses: Record<string, any>[] = (await this.call(api, "GET", `/customers/${customer.id}/addresses`, { params: { status: "active" } })).data ?? [];
    if (!addresses.length) throw new IntegrationError(`${who} has no address in Paddle, which invoices need`);
    if (addresses.length === 1) return addresses[0];
    const latest = ((await this.call(api, "GET", "/transactions", { params: { customer_id: customer.id, order_by: "created_at[DESC]", per_page: 1 } })).data ?? [])[0];
    const used = latest ? addresses.find((a) => a.id === latest.address_id) : undefined;
    if (!used) {
      throw new IntegrationError(`${who} has ${addresses.length} active addresses in Paddle, and no earlier transaction names one of them: ` +
        "archive the addresses that this customer does not use");
    }
    return used;
  }

  private async items(api: Api, lines: Record<string, any>[], currency: string): Promise<Record<string, any>[]> {
    const out: Record<string, any>[] = [];
    // The prices read so far, for every line. A name that they do not hold reads the next page, up to PRICE_PAGES:
    // one page is not the whole catalog.
    const prices: Record<string, any>[] = [];
    let pages = 0, after: string | null = null, whole = false;
    const named = async (want: string): Promise<Record<string, any> | undefined> => {
      const is = (p: Record<string, any>) => [p.name, p.description, (p.product ?? {}).name].some((n) => String(n ?? "").toLowerCase() === want);
      let match = prices.find(is);
      while (!match && !whole && pages < PRICE_PAGES) {
        const body: Record<string, any> = await this.call(api, "GET", "/prices", { params: { per_page: PAGE, include: "product", after } });
        const page: Record<string, any>[] = [...(body.data ?? [])];
        pages++;
        prices.push(...page);
        whole = !page.length || !((body.meta ?? {}).pagination ?? {}).has_more;
        if (page.length) after = String(page[page.length - 1].id);
        match = page.find(is);
      }
      return match;
    };
    for (const line of lines) {
      let price = String(line.price ?? "").trim();
      const description = String(line.description ?? "").trim();
      let qty: number, amount: number | null;
      try {
        qty = !isBlank(line.quantity) ? remoteNumber(line.quantity) : 1;
        amount = isBlank(line.amount) ? null : remoteNumber(line.amount);
      } catch {
        throw new IntegrationError(`“${line.quantity}” or “${line.amount}” isn't a number`);
      }
      // Paddle counts whole units: "2.5" would become 2 without a word.
      if (!Number.isInteger(qty)) throw new IntegrationError(`Quantity: “${line.quantity}” isn't a whole number`);
      if (qty < 1) continue;
      if (price) {
        if (!price.startsWith("pri_")) {
          const match = await named(price.toLowerCase());
          if (!match) throw new IntegrationError(`Paddle has no price named “${price}”`);
          price = match.id;
        }
        out.push({ price_id: price, quantity: qty });
      } else if (amount !== null && description) {
        out.push({ quantity: qty, price: { description: description.slice(0, 500), name: description.slice(0, 150),
          unit_price: { amount: amountToMinor(amount, currency), currency_code: currency },
          product: { name: description.slice(0, 200), tax_category: "standard" } } });
      } else if (description || amount !== null) throw new IntegrationError("A custom line needs a description and a unit price");
    }
    return out;
  }

  async create(api: Api, entity: string, values: Record<string, any>, lines: Record<string, any>[], options: Record<string, any> | null = null): Promise<RecordData> {
    if (entity === "Customer") {
      const body: Record<string, string> = {};
      for (const k of ["name", "email"]) if (!isBlank(values[k])) body[k] = String(values[k]).trim();
      if (!body.email) throw new IntegrationError("Email is required");
      return this.record("Customer", (await this.call(api, "POST", "/customers", { json: body })).data ?? {});
    }
    if (entity !== "Transaction") return super.create(api, entity, values, lines, options);
    // An invoice: a manually collected transaction, left ready (the "issue the invoice" step bills it).
    if (isBlank(values.customer)) throw new IntegrationError("Customer is required");
    const customer = await this.customer(api, values.customer);
    const currency = String(values.currency || "USD").trim().toUpperCase();
    if (!MANUAL_CURRENCIES.includes(currency)) throw new IntegrationError(`Paddle invoices are in ${MANUAL_CURRENCIES.join(", ")}, not ${currency}`);
    const address = await this.address(api, customer);
    let days: number;
    try {
      days = !isBlank(values.payment_terms) ? Math.trunc(remoteNumber(values.payment_terms)) : 30;
    } catch {
      throw new IntegrationError(`Days to pay: “${values.payment_terms}” isn't a number`);
    }
    const items = await this.items(api, lines, currency);
    if (!items.length) throw new IntegrationError("A Paddle invoice needs at least one line with a price, or a description and a unit price");
    const details: Record<string, any> = { enable_checkout: true, payment_terms: { interval: "day", frequency: Math.max(1, days) } };
    if (!isBlank(values.po_number)) details.purchase_order_number = String(values.po_number).slice(0, 100);
    if (!isBlank(values.note)) details.additional_information = String(values.note).slice(0, 1500);
    const body = { customer_id: customer.id, address_id: address.id, currency_code: currency, collection_mode: "manual", billing_details: details, items };
    const res = await this.call(api, "POST", "/transactions", { json: body });
    return this.record("Transaction", res.data ?? {}, new Map([[customer.id, customer.name || customer.email]]));
  }

  async update(api: Api, entity: string, externalId: string, values: Record<string, any>): Promise<RecordData> {
    if (entity !== "Customer") return super.update(api, entity, externalId, values);
    const body: Record<string, string> = {};
    for (const k of ["name", "email"]) if (!isBlank(values[k])) body[k] = String(values[k]).trim();
    if (!Object.keys(body).length) throw new IntegrationError("Nothing to change: every value was empty");
    return this.record("Customer", (await this.call(api, "PATCH", `/customers/${externalId}`, { json: body })).data ?? {});
  }

  /** cancel, pause, resume (POST) or `undo` (PATCH: drop the scheduled change). */
  async subscriptionAction(api: Api, externalId: string, action: string, body: Record<string, any> | null = null): Promise<RecordData> {
    const res = action === "undo" ? await this.call(api, "PATCH", `/subscriptions/${externalId}`, { json: { scheduled_change: null } })
      : await this.call(api, "POST", `/subscriptions/${externalId}/${action}`, { json: body ?? {} });
    return (await this.records(api, "Subscription", [res.data ?? {}]))[0];
  }

  async setTransactionStatus(api: Api, externalId: string, status: string): Promise<RecordData> {
    const res = await this.call(api, "PATCH", `/transactions/${externalId}`, { json: { status } });
    return (await this.records(api, "Transaction", [res.data ?? {}]))[0];
  }

  /** The invoice PDF. Paddle makes it a few seconds after billing, so a just-issued invoice is waited for a little. */
  async invoicePdf(api: Api, externalId: string): Promise<Uint8Array> {
    let url: unknown = null;
    for (let attempt = 0; attempt < PDF_TRIES; attempt++) {
      try {
        url = ((await this.call(api, "GET", `/transactions/${externalId}/invoice`)).data ?? {}).url;
        break;
      } catch (e) {
        if (!(e instanceof IntegrationError) || attempt === PDF_TRIES - 1 || !e.message.toLowerCase().includes("not found")) throw e;
        await api.sleep(PDF_WAIT);
      }
    }
    if (!url) throw new IntegrationError("Paddle has no invoice PDF for this transaction yet");
    const r = await api.request("GET", String(url), { auth: false });
    if (r.status >= 400) throw new IntegrationError(`Couldn't download the invoice PDF (HTTP ${r.status})`);
    return r.content;
  }

  // ── webhooks and links ──
  /** `Paddle-Signature: ts=…;h1=…` (several h1 while a secret rotates): HMAC-SHA256 of `ts:body` under the destination's
   *  secret key, with a timestamp near now. */
  async verifyWebhook(creds: Record<string, any>, headers: Record<string, string>, body: Uint8Array): Promise<boolean> {
    const secret = String(creds.webhook_secret ?? ""), header = headers["paddle-signature"] ?? "";
    if (!secret || !header) return false;
    const parts = header.split(";").filter((p) => p.includes("=")).map((p) => [p.slice(0, p.indexOf("=")).trim(), p.slice(p.indexOf("=") + 1).trim()]);
    const ts = parts.find(([k]) => k === "ts")?.[1] ?? "";
    const sigs = parts.filter(([k]) => k === "h1").map(([, v]) => v);
    if (!/^\d+$/.test(ts) || !sigs.length || Math.abs(Date.now() / 1000 - Number(ts)) > SIGNATURE_TOLERANCE) return false;
    const signed = new Uint8Array(ts.length + 1 + body.length);
    signed.set(new TextEncoder().encode(`${ts}:`));
    signed.set(body, ts.length + 1);
    const expected = hex(await hmacSha256(secret, signed));
    return sigs.some((s) => sameText(expected, s));
  }

  webUrl(conn: IntegrationConnection, entity: string, externalId: string, _fields: Record<string, any> | null = null): string | null {
    const kind = KINDS[entity];
    if (!kind) return null;
    const env = String(conn.account_name ?? "").endsWith(SANDBOX_SUFFIX) ? "sandbox" : "live";
    return `${APP_BASE[env]}/${kind.path}-v2/${externalId}`;
  }
}
register(new Paddle());
