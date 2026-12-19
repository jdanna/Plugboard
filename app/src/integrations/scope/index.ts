/** Scope (tryscope.studio: proposals, called scopes, that clients sign, and their invoices) through its REST API v1
 *  (integrations/scope). An API key (`scope_live_…`) is the sign-in: `GET /account` names the account and the key's
 *  permissions, of which Plugboard needs the four read ones; `contacts:write` and `scopes:write` let steps add and update
 *  contacts and start draft scopes (`writeAccess`). A draft scope is only a title and a contact, whose name, company and
 *  email the step writes to Scope first: Scope fills the rest in, and it is sent and signed only in Scope.
 *
 *  Changes come from the event feed (`GET /events`, oldest first after an opaque cursor, kept 90 days; `include=resource`
 *  adds each record as it is now), so a page of events is the change set; an older cursor (`invalid_cursor`) re-reads
 *  linked records. Scope's webhooks only wake the sync: with `webhooks:manage`, Plugboard registers the connection's webhook
 *  URL as an endpoint at each sign-in and keeps the secret Scope gives for it (once, so an endpoint of that URL whose
 *  secret was lost is rotated), and removes it on disconnecting. Plugboard keeps the id of the key that registered its
 *  endpoint (`key_id`), since Scope revokes a key's endpoints with the key. Schedule items and payment milestones have no
 *  events: they change with their scope, so a changed scope's linked ones are read again. A payment milestone's id is its
 *  scope's and its position (`pms_<scope>_<n>`). Lists page with a cursor (`after`) and take up to 100 ids (`ids`); search
 *  (`q`) may return a short page with more to come. Money is text with two decimals; errors are RFC 9457 problems with a
 *  stable `code`. */
import { uuid } from "../../db/sql";
import { isBlank } from "../../formula/values";
import type { IntegrationConnection } from "../../models";
import { type ChangeSet, EntitySpec, IntegrationError, Provider, type RecordData, type RemoteChange, type RemoteField, type Snapshot, importSpec,
  isoSeconds, parseWhen, recordData, remoteField } from "../base";
import { hex, hmacSha256, sameText } from "../crypto";
import type { Api, ApiResponse } from "../http";
import { register } from "../registry";

const API_BASE = "https://api.tryscope.studio/v1";
const APP_BASE = "https://tryscope.studio";
const KEY_PREFIX = "scope_live_";
const READS = ["contacts:read", "scopes:read", "invoices:read", "events:read"];
/** Entity → the key permission that lets steps change it. */
const WRITE_PERMISSIONS: Record<string, string> = { Contact: "contacts:write", Scope: "scopes:write" };
const MANAGE_WEBHOOKS = "webhooks:manage";
/** The `source` contacts and scopes Plugboard writes carry, with the item's id as their `external_id`. */
const SOURCE = "plugboard";
/** Lists' largest page, and the most `ids` one request takes. */
const PAGE = 100;
/** A search page can hold fewer matches than asked while more follow. */
const SEARCH_PAGES = 3;
/** Parents whose records an import asks for together. */
const CHILD_PARENTS = 5;
/** Scope keeps 90 days of events. */
const EVENT_REACH_MS = 89 * 86_400_000;
/** Seconds a webhook's timestamp may be off (a replay only wakes a sync). */
const SIGNATURE_TOLERANCE = 300;
const PREFIX: Record<string, string> = { Contact: "ctc_", Scope: "scp_", Invoice: "inv_", ScheduleItem: "sch_", PaymentMilestone: "pms_" };
const PATH: Record<string, string> = { Contact: "contacts", Scope: "scopes", Invoice: "invoices", ScheduleItem: "schedule-items",
  PaymentMilestone: "payment-milestones" };
/** Events' resource types. */
const RESOURCE: Record<string, string> = { contact: "Contact", scope: "Scope", invoice: "Invoice" };
/** The event types read per resource (the feed's `types`); unknown ones are ignored, so a new type needs adding here. */
const EVENT_TYPES: Record<string, string[]> = {
  contact: ["created", "updated", "deleted"],
  scope: ["created", "updated", "sent", "estimate_shared", "signed", "declined", "reopened", "deleted"],
  invoice: ["created", "updated", "sent", "viewed", "paid", "voided", "deleted"],
};
/** Scope's statuses. Scope may add more: one Plugboard doesn't know reads as Draft, as Scope asks. */
const SCOPE_STATUSES: Record<string, string> = { draft: "Draft", estimate: "Estimate", sent: "Sent", signed: "Signed", declined: "Declined" };
const INVOICE_STATUSES: Record<string, string> = { draft: "Draft", sent: "Sent", paid: "Paid", void: "Void" };
const flip = (m: Record<string, string>) => Object.fromEntries(Object.entries(m).map(([k, v]) => [v, k]));
/** Labels → Scope's statuses, for filtering lists (Link expired and Overdue are worked out here, so they read sent ones). */
const RAW: Record<string, Record<string, string>> = { Scope: { ...flip(SCOPE_STATUSES), "Link expired": "sent" },
  Invoice: { ...flip(INVOICE_STATUSES), Overdue: "sent" } };
/** What steps write (an empty value leaves it alone). */
const CONTACT_TEXT = ["name", "email", "company", "phone", "notes"];
const TITLE_MAX = 200;
/** The create step's toggle: a scope keyed by the item, so running the step again links the one it made. */
const ONCE = "once_per_item";
/** …and one writing the contact (added or updated); off, an existing contact is used as it is. */
const ADD_CONTACT = "add_contact";
const MAIN = ["Contact", "Scope", "Invoice"];

type Opts = Partial<RemoteField>;
const f = (key: string, label: string, kind = "text", opts: Opts = {}) => remoteField(key, label, kind, opts);
const w = (key: string, label: string, kind = "text", opts: Opts = {}) => remoteField(key, label, kind, { writable: true, ...opts });
/** A value a create step passes on that the record doesn't carry (a draft scope's contact details). */
const input = (key: string, label: string, kind = "text", opts: Opts = {}) => remoteField(key, label, kind, { writable: true, readable: false, ...opts });

const CONTACT = new EntitySpec("Contact", "Contact", { creatable: true, updatable: true,
  fields: [w("name", "Name"), w("email", "Email", "email"), w("company", "Company"), w("phone", "Phone"), w("notes", "Notes"),
    f("client", "Client", "bool"), f("commenter", "Commenter", "bool"), f("scopes", "Scopes", "number"), f("source", "Source"),
    f("external_id", "External ID"), f("created", "Created", "date"), f("updated", "Changed", "date"), f("id", "Contact ID")] });
const SCOPE = new EntitySpec("Scope", "Scope", { creatable: true,
  fields: [w("title", "Title", "text", { required: true }), w("client", "Contact name", "text", { hint: "Written to the contact" }),
    input("email", "Contact email", "email", { hint: "Finds the contact, or adds it; without one, the contact of that name" }),
    input("company", "Company", "text", { hint: "Written to the contact" }),
    f("contact_id", "Contact ID"), f("status", "Status", "status"), f("total", "Total", "money"), f("total_low", "Lowest total", "money"),
    f("total_high", "Highest total", "money"), f("currency", "Currency"), f("billing", "Billing"), f("estimate_shared", "Estimate shared", "date"),
    f("estimate_expires", "Estimate expires", "date"), f("sent", "Sent", "date"), f("link_expires", "Link expires", "date"), f("signed", "Signed", "date"),
    f("signer", "Signed by"), f("declined", "Declined", "date"), f("declined_reason", "Reason declined"), f("open_comments", "Open comments", "number"),
    f("source", "Source"), f("external_id", "External ID"), f("created", "Created", "date"), f("updated", "Changed", "date"), f("id", "Scope ID")],
  statuses: { Draft: "slate", Estimate: "violet", Sent: "blue", "Link expired": "amber", Signed: "green", Declined: "red" },
  events: { sent: "Sent", signed: "Signed", declined: "Declined", link_expired: "Link expired", reopened: "Reopened", estimate_shared: "Estimate shared" } });
const INVOICE = new EntitySpec("Invoice", "Invoice", {
  fields: [f("number", "Invoice no."), f("client", "Client"), f("client_email", "Client email", "email"), f("client_company", "Client company"),
    f("status", "Status", "status"), f("total", "Total", "money"), f("currency", "Currency"), f("lines", "Lines"), f("issue_date", "Issued", "date"),
    f("due_date", "Due date", "date"), f("terms", "Terms"), f("sent", "Sent", "date"), f("viewed", "Viewed", "date"), f("paid", "Paid", "date"),
    f("voided", "Voided", "date"), f("milestone", "Payment milestone"), f("payment_link", "Payment link", "url"), f("notes", "Notes"),
    f("footer", "Footer notes"), f("created", "Created", "date"), f("updated", "Changed", "date"), f("id", "Invoice ID")],
  statuses: { Draft: "slate", Sent: "blue", Overdue: "red", Paid: "green", Void: "slate" },
  events: { sent: "Sent", viewed: "Viewed", overdue: "Overdue", paid: "Paid", voided: "Void" } });
const SCHEDULE_ITEM = new EntitySpec("ScheduleItem", "Schedule item", { searchable: false,
  fields: [f("label", "Label"), f("start", "Start", "date"), f("end", "End", "date"), f("position", "Position", "number"), f("id", "Schedule item ID")] });
const PAYMENT_MILESTONE = new EntitySpec("PaymentMilestone", "Payment milestone", { searchable: false,
  fields: [f("label", "Label"), f("percent", "Percent", "number"), f("amount", "Amount", "money"), f("invoiced", "Invoiced", "bool"),
    f("position", "Position", "number"), f("id", "Payment milestone ID")] });

const IMPORTS = [
  importSpec("scopes", "Scopes", "One item per scope, with its client, total and status; optionally its schedule or its payment " +
    "milestones (best from signed scopes: reordering an unsigned schedule renumbers them) as subitems.", "Scope", {
    fields: ["status", "client", "total", "currency", "sent", "signed"], groupBy: ["status", "client", "signed", "billing"],
    filters: ["statuses", "since"], defaultStatuses: ["Signed"],
    children: [{ key: "schedule", label: "Their schedule", entity: "ScheduleItem", parentField: "scope_id", fields: ["start", "end"] },
      { key: "milestones", label: "Their payment milestones", entity: "PaymentMilestone", parentField: "scope_id", fields: ["percent", "amount", "invoiced"] }],
    related: [{ field: "contact_id", entity: "Contact", label: "Contact" }] }),
  importSpec("contacts", "Contacts", "One item per contact, optionally with their scopes or invoices as subitems.", "Contact", {
    fields: ["email", "company", "phone", "client"], groupBy: ["company"], filters: ["since"],
    children: [{ key: "scopes", label: "Their scopes", entity: "Scope", parentField: "contact_id", fields: ["status", "total", "signed"] },
      { key: "invoices", label: "Their invoices", entity: "Invoice", parentField: "contact_id", fields: ["status", "total", "due_date"] }] }),
  importSpec("invoices", "Invoices", "One item per invoice, with its client, its scope and its amounts.", "Invoice", {
    fields: ["number", "status", "total", "currency", "due_date", "paid"], groupBy: ["status", "client", "issue_date"], filters: ["statuses", "since"],
    sinceLabel: "Created on or after", defaultStatuses: ["Sent", "Overdue", "Paid"],
    related: [{ field: "contact_id", entity: "Contact", label: "Contact" }, { field: "scope_id", entity: "Scope", label: "Scope" }] }),
];

const SETUP = `1. In Scope, open **Settings → API & webhooks** and choose **Create key**. Keep the four read permissions it ticks
   (contacts, scopes, invoices, events). Tick **contacts:write** to let automations add and update contacts, and
   **scopes:write** to let them start draft scopes.
2. Tick **webhooks:manage** too, for changes within seconds instead of minutes: Plugboard then adds its own webhook endpoint
   in Scope (and removes it when disconnected). This needs a paid Scope plan and Plugboard at a public https address.
3. Paste the key (\`scope_live_…\`) here. Scope shows it only once.

Have a Scope owner or admin create the key. Scope revokes a key, and the webhook endpoint Plugboard made with it, when the
member who created the key leaves the team.`;

/** Scope's problem `code` (`invalid_cursor`, `conflict`…) beside the message; `remoteStatus` is the HTTP status. */
export class ScopeError extends IntegrationError {
  constructor(message: string, readonly code = "", status = 0) {
    super(message);
    this.summary = code;
    this.remoteStatus = status;
  }
}

function money(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(String(value));
  return Number.isFinite(n) ? n : null;
}

const day = (value: unknown): string | null => (value ? String(value).slice(0, 10) : null);
const isNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const today = (): string => new Date().toISOString().slice(0, 10);

/** Scope's problem details: [code, the sentence for people]. */
function problem(r: ApiResponse): [string, string] {
  const body = r.jsonOr(undefined);
  if (body === undefined) return ["", `HTTP ${r.status}`];
  const b = body ?? {};
  const detail = String(b.detail || b.title || `HTTP ${r.status}`);
  const errors = ((b.errors ?? []) as any[]).filter((e) => e && typeof e === "object").map((e) => `${e.param}: ${e.message}`).join("; ");
  return [String(b.code ?? ""), (errors ? `${detail} (${errors})` : detail).slice(0, 400)];
}

/** The scope a payment milestone belongs to: `pms_<scope hex>_<n>` → `scp_<scope hex>`. */
export function scopeOf(milestoneId: string): string | null {
  const parts = String(milestoneId).split("_");
  return parts.length === 3 && parts[0] === "pms" && parts[1].length === 32 ? `scp_${parts[1]}` : null;
}

/** The UUID Scope's app opens a record by: the 32 hex digits after the id's prefix. */
function uuidOf(externalId: string): string | null {
  const h = String(externalId).includes("_") ? String(externalId).split("_")[1] : "";
  if (!/^[0-9a-fA-F]{32}$/.test(h)) return null;
  const x = h.toLowerCase();
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

const gone = (id: string): RecordData => recordData(id, "", { deleted: true });

export class Scope extends Provider {
  key = "scope";
  label = "Scope";
  description = "Link items to scopes, contacts and invoices; act when a scope is signed or an invoice paid; add contacts and draft scopes to Scope.";
  icon = "bullseye";
  logo = "scope.svg";
  docsUrl = "https://tryscope.studio/docs/api/";
  setupHelp = SETUP;
  credentialFields = [
    { key: "api_key", type: "password", label: "API key", required: true, secret: true,
      help: "Settings → API & webhooks → Create key. contacts:write lets automations add contacts, scopes:write start draft " +
        "scopes; webhooks:manage brings changes within seconds. Scope revokes a key when the team member who made it leaves." },
  ];
  createSettings = [
    { key: ONCE, type: "toggle", label: "One scope per item (running the step again links the scope it made)", default: true, entities: ["Scope"] },
    { key: ADD_CONTACT, type: "toggle", label: "Add the contact to Scope, or update it (needs contacts:write)", default: true, entities: ["Scope"] },
  ];
  entities = { Contact: CONTACT, Scope: SCOPE, Invoice: INVOICE, ScheduleItem: SCHEDULE_ITEM, PaymentMilestone: PAYMENT_MILESTONE };
  limitNote = "A sync reads one page of Scope's event feed. Plugboard registers a webhook with Scope, so the polls are rarer while it works.";
  imports = IMPORTS;
  webhooks = true;
  registersWebhooks = true;

  // ── requests ──
  async authHeaders(api: Api): Promise<Record<string, string>> {
    return { Authorization: `Bearer ${api.creds.api_key ?? ""}` };
  }

  /** A request; the parsed body. ScopeError with Scope's message (and code) on failure. A refused key outside a sign-in
   *  marks the connection as needing new credentials. */
  async call(api: Api, method: string, path: string, opts: { params?: Record<string, unknown>; json?: unknown; signingIn?: boolean } = {}): Promise<Record<string, any>> {
    const params = Object.fromEntries(Object.entries(opts.params ?? {}).filter(([, v]) => v !== null && v !== undefined && v !== ""));
    const r = await api.request(method, API_BASE + path, { params, ...(opts.json !== undefined ? { json: opts.json } : {}), headers: { Accept: "application/json" } });
    if (r.status >= 400) {
      const [code, detail] = problem(r);
      if (r.status === 401) {
        const message = "Scope refused the API key: it was revoked or mistyped, or the team member who created it left Scope";
        if (!opts.signingIn) await api.refused(`${message}: enter a new one in Settings`);
        throw new ScopeError(message, code, 401);
      }
      if (r.status === 402) throw new ScopeError("Scope: the account's plan isn't active, so its API is closed. Syncing catches up once it's paid", code, 402);
      if (r.status === 429) throw new ScopeError("Scope is busy (rate limit); try again in a minute", code, 429);
      throw new ScopeError(`Scope: ${detail}`, code, r.status);
    }
    try {
      return r.text ? r.json() || {} : {};
    } catch {
      throw new IntegrationError("Scope sent an unreadable answer");
    }
  }

  private list(api: Api, entity: string, params: Record<string, unknown>): Promise<Record<string, any>> {
    return this.call(api, "GET", `/${PATH[entity]}`, { params });
  }

  /** The account and the key's permissions; read once per sign-in (accountInfo, writeAccess, registerWebhook). */
  private async account(api: Api, signingIn = false): Promise<Record<string, any>> {
    const known = signingIn ? (api.scratch.get("scope_account") as Record<string, any> | undefined) : undefined;
    if (known) return known;
    const account = await this.call(api, "GET", "/account", { signingIn });
    if (signingIn) api.scratch.set("scope_account", account);
    return account;
  }

  /** Plugboard's own webhook endpoint isn't the account's data: a read-only connection registers and removes it too. */
  isWrite(method: string, url: string): boolean {
    return super.isWrite(method, url) && !url.startsWith(`${API_BASE}/webhook-endpoints`);
  }

  // ── normalizing ──
  record(entity: string, raw: Record<string, any>): RecordData {
    const rid = String(raw.id ?? "");
    const fields: Record<string, any> = { id: rid || null };
    const version = raw.version !== null && raw.version !== undefined ? String(raw.version) : null;
    const v = (k: string) => raw[k] ?? null;
    let display: string;
    if (entity === "Contact") {
      for (const k of CONTACT_TEXT) fields[k] = v(k);
      Object.assign(fields, { client: Boolean(raw.is_client), commenter: Boolean(raw.is_commenter), scopes: v("scope_count"), source: v("source"),
        external_id: v("external_id"), created: day(raw.created_at), updated: day(raw.updated_at) });
      const name = String(raw.name ?? "");
      display = ((name === "" || name === "Unknown") && raw.email ? String(raw.email) : name) || rid;
    } else if (entity === "Scope") {
      const signature = raw.signature ?? {};
      const span = raw.total_range ?? {};
      Object.assign(fields, { title: v("title"), client: v("client_name"), scope_status: v("status"), total: money(raw.total), total_low: money(span.low),
        total_high: money(span.high), currency: v("currency"), billing: v("billing_mode"), estimate_shared: day(raw.estimate_shared_at),
        estimate_shared_at: v("estimate_shared_at"), estimate_expires: day(raw.estimate_expires_at), sent: day(raw.sent_at),
        link_expires: day(raw.link_expires_at), link_expired: Boolean(raw.link_expired), signed: day(raw.signed_at), signer: signature.signer_name ?? null,
        declined: day(raw.declined_at), declined_reason: v("declined_reason"), open_comments: v("unresolved_comment_count"), source: v("source"),
        external_id: v("external_id"), created: day(raw.created_at), updated: day(raw.updated_at), contact_id: v("contact_id") });
      display = [raw.title || "Scope", raw.client_name].filter(Boolean).map(String).join(" · ");
    } else if (entity === "Invoice") {
      const lines = ((raw.lines ?? []) as any[]).filter((x) => x && typeof x === "object");
      Object.assign(fields, { number: v("number"), client: v("client_name"), client_email: v("client_email"), client_company: v("client_company"),
        invoice_status: v("status"), total: money(raw.total), currency: v("currency"),
        lines: lines.map((x) => (isNumber(x.quantity) && x.quantity !== 1 ? `${x.name} × ${x.quantity}` : String(x.name ?? ""))).join(", ") || null,
        issue_date: day(raw.issue_date), due_date: day(raw.due_date), terms: v("due_term"), sent: day(raw.sent_at), viewed: day(raw.viewed_at),
        paid: day(raw.paid_at), voided: day(raw.voided_at), milestone: v("milestone_label"), payment_link: v("payment_link"), notes: v("notes"),
        footer: v("footer_notes"), created: day(raw.created_at), updated: day(raw.updated_at), contact_id: v("contact_id"), scope_id: v("scope_id") });
      display = [raw.number || "Invoice", raw.client_name].filter(Boolean).map(String).join(" · ");
    } else if (entity === "ScheduleItem") {
      Object.assign(fields, { label: v("label"), start: day(raw.start_date), end: day(raw.end_date), position: v("position"), scope_id: v("scope_id") });
      display = String(raw.label || `Milestone ${Math.trunc(Number(raw.position || 0)) + 1}`);
    } else { // PaymentMilestone
      Object.assign(fields, { label: v("label"), percent: v("percent"), amount: money(raw.amount), invoiced: Boolean(raw.invoiced), invoice_id: v("invoice_id"),
        position: v("index"), scope_id: v("scope_id") });
      display = String(raw.label || `Payment ${Math.trunc(Number(raw.index || 0)) + 1}`) + (isNumber(raw.percent) ? ` (${raw.percent}%)` : "");
    }
    const status = this.status(entity, fields, today());
    if (status !== null) fields.status = status;
    return recordData(rid, display, { fields, status, version });
  }

  status(entity: string, fields: Record<string, any>, todayIso: string): string | null {
    if (entity === "Scope") {
      const raw = String(fields.scope_status ?? "");
      const expires = String(fields.link_expires ?? "");
      // Sent for signature only: an expired estimate stays Estimate, as in Scope.
      if (raw === "sent" && (fields.link_expired || (expires && expires < todayIso))) return "Link expired";
      if (raw === "draft" && fields.estimate_shared) return "Estimate";
      return raw ? SCOPE_STATUSES[raw] ?? "Draft" : null;
    }
    if (entity === "Invoice") {
      const raw = String(fields.invoice_status ?? "");
      const due = String(fields.due_date ?? "");
      if (raw === "sent" && due && due < todayIso) return "Overdue";
      return INVOICE_STATUSES[raw] ?? null;
    }
    return null;
  }

  transitions(entity: string, old: Snapshot | null, nw: Snapshot): string[] {
    const out = super.transitions(entity, old, nw);
    if (old === null) return out;
    const before = old.fields ?? {}, after = nw.fields ?? {};
    if (entity === "Scope") {
      if (before.scope_status === "declined" && ![null, undefined, "declined"].includes(after.scope_status)) out.push("reopened");
      if (after.estimate_shared_at && after.estimate_shared_at !== before.estimate_shared_at) out.push("estimate_shared");
    }
    if (entity === "Invoice") {
      // Sent past its due date shows as Overdue at once, so being sent is told from Scope's own status.
      if (before.invoice_status === "draft" && after.invoice_status === "sent" && !out.includes("sent")) out.push("sent");
      if (after.viewed && !before.viewed) out.push("viewed");
    }
    return out;
  }

  // ── connecting ──
  async accountInfo(api: Api, _params: Record<string, string>): Promise<[string | null, string]> {
    const key = String(api.creds.api_key ?? "");
    if (!key.startsWith(KEY_PREFIX)) throw new IntegrationError(`That isn't a Scope API key (they start with ${KEY_PREFIX})`);
    const account = await this.account(api, true);
    if (!account.id) throw new IntegrationError("Scope refused the API key");
    const perms: string[] = (account.key ?? {}).permissions ?? [];
    const missing = READS.filter((p) => !perms.includes(p));
    if (missing.length) throw new IntegrationError(`The API key needs these permissions: ${missing.join(", ")}. Create a key with them in Scope`);
    return [String(account.id), String(account.studio_name || account.owner_name || account.id)];
  }

  async writeAccess(api: Api): Promise<Set<string> | null> {
    const perms: string[] = ((await this.account(api, true)).key ?? {}).permissions ?? [];
    return new Set(Object.entries(WRITE_PERMISSIONS).filter(([, p]) => perms.includes(p)).map(([e]) => e));
  }

  async startCursor(api: Api): Promise<Record<string, any>> {
    const now = isoSeconds();
    const body = await this.call(api, "GET", "/events", { params: { order: "desc", limit: 1 } });
    return { after: body.next_cursor ?? null, at: now }; // null: an empty feed, read from its start
  }

  // ── reading ──
  async search(api: Api, entity: string, text: string, limit: number): Promise<RecordData[]> {
    text = text.trim();
    if (!MAIN.includes(entity)) return [];
    if (text.startsWith(PREFIX[entity])) return this.fetch(api, entity, [text]);
    const raws: Record<string, any>[] = [];
    let after: unknown = null;
    for (let n = 0; n < (text ? SEARCH_PAGES : 1); n++) {
      const body = await this.list(api, entity, { q: text || null, limit: Math.min(PAGE, limit), after });
      raws.push(...((body.data ?? []) as any[]).filter((r) => r && typeof r === "object"));
      after = body.next_cursor;
      if (raws.length >= limit || !body.has_more || !after) break;
    }
    return raws.slice(0, limit).map((r) => this.record(entity, r));
  }

  async fetch(api: Api, entity: string, ids: string[]): Promise<RecordData[]> {
    const clean = [...new Set(ids.map(String).filter((i) => i.startsWith(PREFIX[entity] ?? "?")))];
    const raws: any[] = [];
    if (entity === "PaymentMilestone") { // listed per scope only
      const wanted = new Set(clean);
      const scopes = [...new Set(clean.map(scopeOf).filter((s): s is string => Boolean(s)))].sort();
      // The scopes are asked together: the connection's slots limit the requests in flight.
      for (const list of await Promise.all(scopes.map((scopeId) => this.milestones(api, scopeId)))) raws.push(...list.filter((r) => wanted.has(r.id)));
    } else {
      for (let n = 0; n < clean.length; n += PAGE) raws.push(...((await this.list(api, entity, { ids: clean.slice(n, n + PAGE).join(",") })).data ?? []));
    }
    return raws.filter((r) => r && typeof r === "object").map((r) => this.record(entity, r));
  }

  private async milestones(api: Api, scopeId: string): Promise<Record<string, any>[]> {
    let body: Record<string, any>;
    try {
      body = await this.list(api, "PaymentMilestone", { scope_id: scopeId });
    } catch (e) {
      if (e instanceof ScopeError && e.remoteStatus === 404) return []; // the scope is gone, and its milestones with it
      throw e;
    }
    return ((body.data ?? []) as any[]).filter((r) => r && typeof r === "object");
  }

  async changes(api: Api, entities: Set<string>, cursor: Record<string, any>, linked: Map<string, Set<string>>): Promise<ChangeSet> {
    const now = new Date();
    const wanted = [...entities].filter((e) => e in this.entities).sort();
    const at = parseWhen(cursor.at) ?? now;
    if (!wanted.length) return { changes: [], cursor: { ...cursor, at: isoSeconds(now) }, more: false };
    if (!("after" in cursor) || now.getTime() - at.getTime() > EVENT_REACH_MS) return this.reread(api, wanted, linked);
    const resources = new Set(Object.entries(RESOURCE).filter(([, e]) => wanted.includes(e)).map(([r]) => r));
    if (wanted.includes("ScheduleItem") || wanted.includes("PaymentMilestone")) resources.add("scope"); // they change with their scope
    if (wanted.includes("PaymentMilestone")) resources.add("invoice"); // invoicing one changes it
    const types = [...resources].sort().flatMap((r) => EVENT_TYPES[r].map((t) => `${r}.${t}`));
    let body: Record<string, any>;
    try {
      body = await this.call(api, "GET", "/events", { params: { after: cursor.after, include: "resource", limit: PAGE, types: types.join(",") } });
    } catch (e) {
      if (e instanceof ScopeError && e.code === "invalid_cursor") return this.reread(api, wanted, linked); // older than the feed keeps
      throw e;
    }
    // One change per record: its state now (`resource_data`), created when the page saw it created.
    const latest = new Map<string, [string, string, Record<string, any> | null]>();
    const created = new Set<string>();
    for (const e of (body.data ?? []) as any[]) {
      const res = (e ?? {}).resource ?? {};
      const entity = RESOURCE[String(res.type ?? "")];
      if (!entity || !res.id) continue;
      const k = `${entity}|${res.id}`;
      const data = e.resource_data;
      latest.delete(k);
      latest.set(k, [entity, String(res.id), res.deleted || !data || typeof data !== "object" ? null : data]);
      if (String(e.type ?? "").endsWith(".created")) created.add(k);
    }
    const changes: RemoteChange[] = [];
    const scopes = new Set<string>();
    for (const [k, [entity, rid, data]] of latest) {
      if (entity === "Scope") scopes.add(rid);
      if (entity === "Invoice" && data?.scope_id) scopes.add(String(data.scope_id));
      if (!wanted.includes(entity)) continue;
      if (data === null) changes.push({ entity, record: gone(rid), op: "deleted" });
      else changes.push({ entity, record: this.record(entity, data), op: created.has(k) ? "created" : "updated" });
    }
    changes.push(...(await this.parts(api, wanted, scopes, linked)));
    return { changes, cursor: { after: body.next_cursor || cursor.after || null, at: isoSeconds(now) }, more: Boolean(body.has_more) };
  }

  private async again(api: Api, entity: string, ids: string[]): Promise<RemoteChange[]> {
    const found = new Map((await this.fetch(api, entity, ids)).map((r) => [r.id, r]));
    return ids.map((i) => ({ entity, record: found.get(i) ?? gone(i), op: found.has(i) ? "updated" : "deleted" }));
  }

  /** Linked schedule items and payment milestones of changed scopes, read again (they have no events); linked ones that
   *  are gone are deleted. A schedule item's id doesn't name its scope, so any scope change re-reads the linked ones. */
  private async parts(api: Api, wanted: string[], scopes: Set<string>, linked: Map<string, Set<string>>): Promise<RemoteChange[]> {
    const out: RemoteChange[] = [];
    if (!scopes.size) return out;
    const items = wanted.includes("ScheduleItem") ? [...(linked.get("ScheduleItem") ?? [])].sort() : [];
    if (items.length) out.push(...(await this.again(api, "ScheduleItem", items)));
    const milestones = wanted.includes("PaymentMilestone") ? [...(linked.get("PaymentMilestone") ?? [])].sort().filter((i) => scopes.has(scopeOf(i) ?? "")) : [];
    if (milestones.length) out.push(...(await this.again(api, "PaymentMilestone", milestones)));
    return out;
  }

  /** Out of the feed's reach (a long outage, a lapsed plan): take a cursor first, so nothing after it is missed, then
   *  read what rows link again, as updates; linked records Scope no longer returns are deleted. */
  private async reread(api: Api, wanted: string[], linked: Map<string, Set<string>>): Promise<ChangeSet> {
    const cursor = await this.startCursor(api);
    const changes: RemoteChange[] = [];
    for (const e of wanted) changes.push(...(await this.again(api, e, [...(linked.get(e) ?? [])].sort())));
    return { changes, cursor, more: false };
  }

  // ── imports ──
  /** List parameters for what Scope can filter; the statuses are checked again on each page. */
  private where(entity: string, where: Record<string, any>): Record<string, unknown> {
    const params: Record<string, unknown> = { limit: PAGE };
    const statuses: string[] = where.statuses ?? [];
    if (statuses.length && entity in RAW) {
      params.status = [...new Set(statuses.filter((s) => s in RAW[entity]).map((s) => RAW[entity][s]))].sort().join(",");
      // Scope's own rule (sent, past its due date), so it doesn't send every sent invoice.
      if (entity === "Invoice" && new Set(statuses).size === 1 && statuses[0] === "Overdue") params.overdue = "true";
    }
    if (where.since) params.created_since = String(where.since);
    return params;
  }

  async listRecords(api: Api, entity: string, where: Record<string, any>, after: any = null): Promise<[RecordData[], any]> {
    if (where.parents?.length) return this.children(api, entity, where, after);
    if (!MAIN.includes(entity)) return super.listRecords(api, entity, where, after);
    const body = await this.list(api, entity, { ...this.where(entity, where), after });
    const recs = ((body.data ?? []) as any[]).filter((r) => r && typeof r === "object").map((r) => this.record(entity, r))
      .filter((r) => !where.statuses?.length || where.statuses.includes(r.status));
    return [recs, body.has_more ? body.next_cursor ?? null : null];
  }

  /** Records of each parent in turn (Scope filters by one contact or scope at a time): `after` is the parent's place in
   *  the list and the cursor within it. */
  private async children(api: Api, entity: string, where: Record<string, any>, after: any): Promise<[RecordData[], any]> {
    const parents = (where.parents as unknown[]).map(String);
    const field = String(where.parent_field ?? "");
    const n: number = (after ?? {}).n ?? 0;
    if (n >= parents.length) return [[], null];
    const parent = parents[n];
    const mark = (list: any[], of: string) => list.filter((r) => r && typeof r === "object").map((r) => this.record(entity, { ...r, [field]: r[field] || of }));
    if (entity === "PaymentMilestone" || entity === "ScheduleItem") {
      // One request gives all of a parent's records, so several parents are asked together, in the parents' order.
      const batch = parents.slice(n, n + CHILD_PARENTS);
      const lists = await Promise.all(batch.map(async (p): Promise<any[]> => {
        if (entity === "PaymentMilestone") return this.milestones(api, p);
        try {
          return (await this.list(api, entity, { scope_id: p })).data ?? [];
        } catch (e) {
          if (!(e instanceof ScopeError) || e.remoteStatus !== 404) throw e;
          return [];
        }
      }));
      return [lists.flatMap((list, i) => mark(list, batch[i])), n + batch.length < parents.length ? { n: n + batch.length } : null];
    }
    const body = await this.list(api, entity, { [field]: parent, limit: PAGE, after: (after ?? {}).after });
    const more: unknown = body.has_more ? body.next_cursor : null;
    return [mark(body.data ?? [], parent), more ? { n, after: more } : n + 1 < parents.length ? { n: n + 1 } : null];
  }

  async countRecords(api: Api, entity: string, where: Record<string, any>): Promise<number | null> {
    if (!MAIN.includes(entity) || where.parents?.length) return null;
    const total = (await this.list(api, entity, { ...this.where(entity, where), limit: 1, count: "true" })).total;
    return Number.isInteger(total) && total >= 0 ? total : null;
  }

  // ── writing ──
  private contactBody(values: Record<string, any>): Record<string, string> {
    return Object.fromEntries(CONTACT_TEXT.filter((k) => !isBlank(values[k])).map((k) => [k, String(values[k]).trim()]));
  }

  private async upsert(api: Api, body: Record<string, any>): Promise<RecordData> {
    return this.record("Contact", await this.call(api, "POST", "/contacts", { json: { source: SOURCE, ...body } }));
  }

  /** A contact, through Scope's upsert keyed by the item's id: running the step again for the item changes the contact
   *  it made instead of adding another. A draft scope (`draft`). */
  async create(api: Api, entity: string, values: Record<string, any>, lines: Record<string, any>[], options: Record<string, any> | null = null): Promise<RecordData> {
    if (entity === "Scope") return this.draft(api, values, options ?? {});
    if (entity !== "Contact") return super.create(api, entity, values, lines, options);
    const body = this.contactBody(values);
    if (!body.name && !body.email) throw new IntegrationError("A Scope contact needs a name or an email");
    return this.addContact(api, body, (options ?? {}).item_id);
  }

  private async addContact(api: Api, body: Record<string, string>, itemId: unknown): Promise<RecordData> {
    const externalId = String(itemId || uuid().replaceAll("-", ""));
    try {
      return await this.upsert(api, { external_id: externalId, ...body });
    } catch (e) {
      if (!(e instanceof ScopeError) || e.code !== "conflict" || !body.email) throw e;
      // The email names a contact linked already: when Plugboard added it (for another item), that one is it.
      const mine = (await this.byEmail(api, body.email)).filter((c) => c.source === SOURCE && c.external_id);
      if (mine.length !== 1) throw e;
      return this.upsert(api, { ...body, external_id: mine[0].external_id });
    }
  }

  /** A draft scope for a contact (`POST /scopes`). Keyed by the item (`ONCE`, on by default), a second run gets back the
   *  scope the first made, as it is now (Scope answers 200 and writes nothing), until it's deleted in Scope. */
  private async draft(api: Api, values: Record<string, any>, options: Record<string, any>): Promise<RecordData> {
    const title = String(values.title ?? "").split(/\s+/).filter(Boolean).join(" ");
    if (!title) throw new IntegrationError("A Scope scope needs a title");
    if (title.length > TITLE_MAX) throw new IntegrationError(`Scope: a title has at most ${TITLE_MAX} characters (${title.length} given)`);
    const contact = await this.scopeContact(api, values, options.item_id, options[ADD_CONTACT] ?? true);
    const body: Record<string, any> = { title, contact_id: contact };
    if ((options[ONCE] ?? true) && options.item_id) Object.assign(body, { source: SOURCE, external_id: String(options.item_id) });
    try {
      return this.record("Scope", await this.call(api, "POST", "/scopes", { json: body }));
    } catch (e) {
      if (e instanceof ScopeError && e.code === "contact_not_found") throw new IntegrationError("Scope has no such contact (deleted?)");
      throw e;
    }
  }

  /** The contact a draft scope is for, with the step's name, company and email written to it (`write`, the step's
   *  `ADD_CONTACT`). By email: Scope's upsert, keyed by the item, adds the contact or updates the one of that email. By
   *  name alone (it can't key the upsert): the one contact of that name as it is, else a new one. When Scope refuses the
   *  write (a key without contacts:write, a contact another system keeps), or without `write`, the contact of that email
   *  (else name) as it is. */
  private async scopeContact(api: Api, values: Record<string, any>, itemId: unknown, write: boolean): Promise<string> {
    const body = this.contactBody({ name: values.client, email: values.email, company: values.company });
    const email = body.email ?? "", name = body.name ?? "";
    if (email && !email.includes("@")) throw new IntegrationError(`Scope: '${email}' isn't an email`);
    if (!email && !name) throw new IntegrationError("A Scope scope needs its contact's email or name");
    if (!email || !write) {
      const found = await this.contactId(api, email || name);
      if (found) return found;
    }
    if (!write) throw new IntegrationError(`Scope has no contact '${email || name}': add it first, or turn on adding the contact`);
    let refused: ScopeError;
    try {
      return (await this.addContact(api, body, itemId)).id;
    } catch (e) {
      if (!(e instanceof ScopeError) || ![403, 409].includes(e.remoteStatus)) throw e;
      refused = e;
    }
    const found = email ? await this.contactId(api, email) : null;
    if (found) return found;
    if (refused.remoteStatus === 403) throw new IntegrationError(`Scope has no contact '${email || name}', and the API key can't add contacts (contacts:write)`);
    throw refused;
  }

  /** The one contact with that email, else with that name (case aside); null when there's none. */
  private async contactId(api: Api, named: string): Promise<string | null> {
    let found: Record<string, any>[];
    if (named.includes("@")) found = await this.byEmail(api, named);
    else {
      const body = await this.list(api, "Contact", { q: named, limit: PAGE });
      found = ((body.data ?? []) as any[]).filter((c) => c && typeof c === "object" && String(c.name ?? "").toLowerCase() === named.toLowerCase());
    }
    if (!found.length) return null;
    if (found.length > 1) throw new IntegrationError(`Scope has ${found.length} contacts '${named}': give the contact's email`);
    return String(found[0].id);
  }

  private async byEmail(api: Api, email: string): Promise<Record<string, any>[]> {
    const body = await this.list(api, "Contact", { q: email, limit: 10 });
    return ((body.data ?? []) as any[]).filter((c) => c && typeof c === "object" && String(c.email ?? "").toLowerCase() === email.toLowerCase());
  }

  /** Scope changes contacts only through its upsert, keyed by a source and an id: Plugboard's own (from `create`) as they
   *  are; one made in Scope is linked first by its email (it then carries Plugboard's source); one another system linked
   *  stays that system's. */
  async update(api: Api, entity: string, externalId: string, values: Record<string, any>): Promise<RecordData> {
    if (entity !== "Contact") return super.update(api, entity, externalId, values);
    const body = this.contactBody(values);
    if (!Object.keys(body).length) throw new IntegrationError("Nothing to change: every value was empty");
    const found = (await this.list(api, "Contact", { ids: externalId })).data ?? [];
    if (!found.length) throw new IntegrationError("Scope has no such contact (deleted?)");
    const current = found[0];
    if (current.source === SOURCE && current.external_id) return this.upsert(api, { external_id: current.external_id, ...body });
    if (current.external_id) throw new IntegrationError(`Scope: ${current.name || "the contact"} is linked to ${current.source}, so only it changes them`);
    if (!current.email) throw new IntegrationError("Scope can change a contact made in Scope only once it has an email, which links it to Plugboard");
    let linked = await this.upsert(api, { ...body, external_id: externalId, email: current.email });
    if (body.email && body.email !== current.email) linked = await this.upsert(api, { external_id: externalId, email: body.email });
    return linked;
  }

  // ── webhooks and links ──
  /** Plugboard's endpoint in Scope, for `url`: the one kept while it's there, else one of that URL (its secret rotated,
   *  since Scope shows a secret only once), else a new one. Others of that URL (a retried create) are removed; a disabled
   *  one (Scope turns off one that keeps failing) is turned on again. `key_id`: the key that registered it, since Scope
   *  revokes the endpoints a key made with the key (its creator left the team). */
  async registerWebhook(api: Api, url: string, kept: Record<string, any>): Promise<Record<string, any>> {
    const key = (await this.account(api, true)).key ?? {};
    const perms: string[] = key.permissions ?? [];
    const keyId = String(key.id ?? "");
    if (!perms.includes(MANAGE_WEBHOOKS)) {
      if (kept.secret && kept.key_id === keyId) return kept; // registered with this key: it still signs
      if (kept.secret) {
        throw new IntegrationError(`The API key can't manage webhooks (${MANAGE_WEBHOOKS}), and Scope may have removed the endpoint an ` +
          "earlier key made (with its team member), so Plugboard checks Scope for changes every few minutes. " +
          "Create a key with it in Scope and enter it here for changes within seconds");
      }
      throw new IntegrationError(`The API key can't add webhooks (${MANAGE_WEBHOOKS}), so Plugboard checks Scope for changes ` +
        "every few minutes. Create a key with it in Scope and enter it here for changes within seconds");
    }
    let mine: Record<string, any> | null = null;
    let secret: unknown = kept.secret;
    try {
      const listed = ((await this.call(api, "GET", "/webhook-endpoints", { signingIn: true })).data ?? []) as any[];
      const same = listed.filter((e) => e && typeof e === "object" && e.url === url);
      mine = kept.secret ? same.find((e) => e.id === kept.id) ?? null : null;
      if (!mine && same.length) {
        mine = same[0];
        secret = (await this.call(api, "POST", `/webhook-endpoints/${mine!.id}/rotate-secret`, { signingIn: true })).secret;
      } else if (!mine) {
        mine = await this.call(api, "POST", "/webhook-endpoints", { signingIn: true, json: { url, description: `Plugboard: ${api.connName}`.slice(0, 500),
          event_types: Object.entries(EVENT_TYPES).flatMap(([r, types]) => types.map((t) => `${r}.${t}`)) } });
        secret = mine.secret;
      }
      for (const e of same) if (e.id !== mine!.id) await this.call(api, "DELETE", `/webhook-endpoints/${e.id}`, { signingIn: true });
      if (![null, undefined, "enabled"].includes(mine!.status)) {
        await this.call(api, "PATCH", `/webhook-endpoints/${mine!.id}`, { signingIn: true, json: { status: "enabled" } });
      }
    } catch (e) {
      if (!(e instanceof ScopeError)) throw e;
      if (e.code === "invalid_webhook_url") {
        throw new IntegrationError(`Scope can't send webhooks to Plugboard's address (${url.split("/api/")[0]}): ${e.message.replace(/^Scope: /, "")} ` +
          "Plugboard checks Scope for changes every few minutes instead");
      }
      if (e.remoteStatus === 402) throw new IntegrationError("Scope's webhooks need a paid plan, so Plugboard checks Scope for changes every few minutes");
      if (e.code === "conflict") {
        throw new IntegrationError("Scope already has its 10 webhook endpoints: delete one in Settings → API & webhooks, then save " +
          "this connection again. Plugboard checks Scope for changes every few minutes meanwhile");
      }
      throw e;
    }
    if (!mine?.id || !secret) throw new IntegrationError("Scope didn't give the webhook endpoint's secret");
    return { id: String(mine.id), secret: String(secret), key_id: keyId };
  }

  async unregisterWebhook(api: Api, kept: Record<string, any>): Promise<void> {
    try {
      await this.call(api, "DELETE", `/webhook-endpoints/${kept.id}`, { signingIn: true });
    } catch (e) {
      if (!(e instanceof ScopeError) || e.remoteStatus !== 404) throw e;
    }
  }

  /** `X-Scope-Signature: t=…,v1=…` (a second v1 while a rotated secret still signs): HMAC-SHA256 of `t.body` under the
   *  secret Scope gave when Plugboard registered the endpoint, with a timestamp near now. */
  async verifyWebhook(creds: Record<string, any>, headers: Record<string, string>, body: Uint8Array): Promise<boolean> {
    const secret = String((creds.webhook ?? {}).secret ?? ""), header = headers["x-scope-signature"] ?? "";
    if (!secret || !header) return false;
    const parts = header.split(",").filter((p) => p.includes("=")).map((p) => [p.slice(0, p.indexOf("=")).trim(), p.slice(p.indexOf("=") + 1).trim()]);
    const ts = parts.find(([k]) => k === "t")?.[1] ?? "";
    const sigs = parts.filter(([k]) => k === "v1").map(([, v]) => v);
    if (!/^\d+$/.test(ts) || !sigs.length || Math.abs(Date.now() / 1000 - Number(ts)) > SIGNATURE_TOLERANCE) return false;
    const signed = new Uint8Array(ts.length + 1 + body.length);
    signed.set(new TextEncoder().encode(`${ts}.`));
    signed.set(body, ts.length + 1);
    const expected = hex(await hmacSha256(secret, signed));
    return sigs.some((s) => sameText(expected, s));
  }

  webUrl(_conn: IntegrationConnection, entity: string, externalId: string, _fields: Record<string, any> | null = null): string | null {
    if (entity === "PaymentMilestone") {
      entity = "Scope";
      externalId = scopeOf(externalId) ?? "";
    }
    const uid = uuidOf(externalId);
    if (!uid) return null;
    return ({ Contact: `${APP_BASE}/clients?contact=${uid}`, Scope: `${APP_BASE}/builder/${uid}`, Invoice: `${APP_BASE}/invoices/${uid}` } as Record<string, string>)[entity] ?? null;
  }
}
register(new Scope());
