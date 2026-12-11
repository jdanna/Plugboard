/** The automations that each import of each provider saves (src/integrations/imports.ts `write`), as of 2026-12-10, in
 *  a form without ids: `col:<name>` names a column of the board, `group:<name>` a group. automationDefinitions.test.ts
 *  checks that these definitions still save; integrationImportBaseline.test.ts checks that the imports still make exactly
 *  these. Do not change an entry to make a test pass: customers have these automations saved. */

export interface NamedAutomation {
  name: string;
  trigger: Record<string, unknown>;
  actions: Record<string, unknown>[];
}

export interface ImportCase {
  provider: string;
  import: string;
  /** The choices of the import (`imports.choose`). */
  groupBy: string | null;
  nameField: string | null;
  folder: string | null;
  related: string[];
  /** The board's record columns: name → entity. The first is the main one. */
  columns: Record<string, string>;
  /** The statuses that "Keep … in their status's group" moves items between (empty: no such automation). */
  keep: string[];
  automations: NamedAutomation[];
}

/** "Keep … in their status's group": one path per status, each moving the item to its group. */
function keep(provider: string, label: string, main: string, statuses: string[]): NamedAutomation {
  return {
    name: `Keep ${label} in their status's group`,
    trigger: { type: `${provider}.record_changed`, field_id: `col:${main}`, event: "any" },
    actions: [{ type: "branch", paths: statuses.slice(0, 10).map((s) => ({ name: s, conditions: [{ field_id: "col:Status", op: "eq", value: s }],
      actions: [{ type: "move_to_group", group_id: `group:${s}` }] })) }],
  };
}

const PADDLE_SUBSCRIPTION = ["Trialing", "Active", "Canceling", "Past due", "Paused", "Canceled"];
const PADDLE_TRANSACTION = ["Draft", "Ready", "Billed", "Past due", "Paid", "Canceled"];
const QB_INVOICE = ["Open", "Partially paid", "Overdue", "Paid", "Voided"];
const QB_ESTIMATE = ["Pending", "Accepted", "Rejected", "Closed"];
const QB_BILL = ["Open", "Partially paid", "Overdue", "Paid"];
const SCOPE_SCOPE = ["Draft", "Estimate", "Sent", "Link expired", "Signed", "Declined"];
const SCOPE_INVOICE = ["Draft", "Sent", "Overdue", "Paid", "Void"];

export const IMPORT_CASES: ImportCase[] = [
  { provider: "dropbox", import: "files", groupBy: "folder", nameField: null, folder: "/Clients", related: [], columns: { File: "file" }, keep: [],
    automations: [{ name: "Add new files in a folder",
      trigger: { type: "dropbox.record_created", field_id: "col:File", folder: "/Clients", recursive: true },
      actions: [{ type: "dropbox.record_item", field_id: "col:File", group_by: "folder" }] }] },
  { provider: "gdrive", import: "files", groupBy: "owner", nameField: null, folder: "/Clients", related: [], columns: { File: "file" }, keep: [],
    automations: [{ name: "Add new files in a folder",
      trigger: { type: "gdrive.record_created", field_id: "col:File", folder: "/Clients", recursive: true },
      actions: [{ type: "gdrive.record_item", field_id: "col:File", group_by: "owner" }] }] },
  { provider: "paddle", import: "subscriptions", groupBy: "status", nameField: null, folder: null, related: ["customer_id"],
    columns: { Subscription: "Subscription", Customer: "Customer" }, keep: PADDLE_SUBSCRIPTION,
    automations: [keep("paddle", "subscriptions", "Subscription", PADDLE_SUBSCRIPTION), { name: "Add new subscriptions",
      trigger: { type: "paddle.record_created", field_id: "col:Subscription" },
      actions: [{ type: "paddle.record_item", field_id: "col:Subscription", group_by: "status", related: { customer_id: "col:Customer" } }] }] },
  { provider: "paddle", import: "customers", groupBy: null, nameField: "email", folder: null, related: [], columns: { Customer: "Customer" }, keep: [],
    automations: [{ name: "Add new customers", trigger: { type: "paddle.record_created", field_id: "col:Customer" },
      actions: [{ type: "paddle.record_item", field_id: "col:Customer", name_field: "email" }] }] },
  { provider: "paddle", import: "transactions", groupBy: "status", nameField: null, folder: null, related: ["customer_id", "subscription_id"],
    columns: { Transaction: "Transaction", Customer: "Customer", Subscription: "Subscription" }, keep: PADDLE_TRANSACTION,
    automations: [keep("paddle", "transactions and invoices", "Transaction", PADDLE_TRANSACTION), { name: "Add new transactions and invoices",
      trigger: { type: "paddle.record_created", field_id: "col:Transaction" },
      actions: [{ type: "paddle.record_item", field_id: "col:Transaction", group_by: "status",
        related: { customer_id: "col:Customer", subscription_id: "col:Subscription" } }] }] },
  { provider: "paddle", import: "products", groupBy: "type", nameField: null, folder: null, related: [], columns: { Product: "Product" }, keep: [],
    automations: [{ name: "Add new products", trigger: { type: "paddle.record_created", field_id: "col:Product" },
      actions: [{ type: "paddle.record_item", field_id: "col:Product", group_by: "type" }] }] },
  { provider: "quickbooks", import: "customers", groupBy: null, nameField: "email", folder: null, related: [], columns: { Customer: "Customer" }, keep: [],
    automations: [{ name: "Add new customers", trigger: { type: "quickbooks.record_created", field_id: "col:Customer" },
      actions: [{ type: "quickbooks.record_item", field_id: "col:Customer", name_field: "email" }] }] },
  { provider: "quickbooks", import: "invoices", groupBy: "status", nameField: "number", folder: null, related: ["customer_id"],
    columns: { Invoice: "Invoice", Customer: "Customer" }, keep: QB_INVOICE,
    automations: [keep("quickbooks", "invoices", "Invoice", QB_INVOICE), { name: "Add new invoices",
      trigger: { type: "quickbooks.record_created", field_id: "col:Invoice" },
      actions: [{ type: "quickbooks.record_item", field_id: "col:Invoice", name_field: "number", group_by: "status",
        related: { customer_id: "col:Customer" } }] }] },
  { provider: "quickbooks", import: "estimates", groupBy: "status", nameField: null, folder: null, related: ["customer_id"],
    columns: { Estimate: "Estimate", Customer: "Customer" }, keep: QB_ESTIMATE,
    automations: [keep("quickbooks", "estimates", "Estimate", QB_ESTIMATE), { name: "Add new estimates",
      trigger: { type: "quickbooks.record_created", field_id: "col:Estimate" },
      actions: [{ type: "quickbooks.record_item", field_id: "col:Estimate", group_by: "status", related: { customer_id: "col:Customer" } }] }] },
  { provider: "quickbooks", import: "bills", groupBy: "status", nameField: null, folder: null, related: ["vendor_id"],
    columns: { Bill: "Bill", Vendor: "Vendor" }, keep: QB_BILL,
    automations: [keep("quickbooks", "bills", "Bill", QB_BILL), { name: "Add new bills",
      trigger: { type: "quickbooks.record_created", field_id: "col:Bill" },
      actions: [{ type: "quickbooks.record_item", field_id: "col:Bill", group_by: "status", related: { vendor_id: "col:Vendor" } }] }] },
  { provider: "quickbooks", import: "vendors", groupBy: null, nameField: null, folder: null, related: [], columns: { Vendor: "Vendor" }, keep: [],
    automations: [{ name: "Add new vendors", trigger: { type: "quickbooks.record_created", field_id: "col:Vendor" },
      actions: [{ type: "quickbooks.record_item", field_id: "col:Vendor" }] }] },
  { provider: "quickbooks", import: "items", groupBy: "type", nameField: null, folder: null, related: [], columns: { "Product/service": "Item" }, keep: [],
    automations: [{ name: "Add new products and services", trigger: { type: "quickbooks.record_created", field_id: "col:Product/service" },
      actions: [{ type: "quickbooks.record_item", field_id: "col:Product/service", group_by: "type" }] }] },
  { provider: "scope", import: "scopes", groupBy: "status", nameField: null, folder: null, related: ["contact_id"],
    columns: { Scope: "Scope", Contact: "Contact" }, keep: SCOPE_SCOPE,
    automations: [keep("scope", "scopes", "Scope", SCOPE_SCOPE), { name: "Add new scopes",
      trigger: { type: "scope.record_created", field_id: "col:Scope" },
      actions: [{ type: "scope.record_item", field_id: "col:Scope", group_by: "status", related: { contact_id: "col:Contact" } }] }] },
  { provider: "scope", import: "contacts", groupBy: "company", nameField: "email", folder: null, related: [], columns: { Contact: "Contact" }, keep: [],
    automations: [{ name: "Add new contacts", trigger: { type: "scope.record_created", field_id: "col:Contact" },
      actions: [{ type: "scope.record_item", field_id: "col:Contact", name_field: "email", group_by: "company" }] }] },
  { provider: "scope", import: "invoices", groupBy: "status", nameField: null, folder: null, related: ["contact_id", "scope_id"],
    columns: { Invoice: "Invoice", Contact: "Contact", Scope: "Scope" }, keep: SCOPE_INVOICE,
    automations: [keep("scope", "invoices", "Invoice", SCOPE_INVOICE), { name: "Add new invoices",
      trigger: { type: "scope.record_created", field_id: "col:Invoice" },
      actions: [{ type: "scope.record_item", field_id: "col:Invoice", group_by: "status", related: { contact_id: "col:Contact", scope_id: "col:Scope" } }] }] },
];

/** `value` with each `col:<name>` and `group:<name>` string replaced by what `resolve` gives. */
export function resolveNames(value: unknown, resolve: (kind: "col" | "group", name: string) => string): unknown {
  if (typeof value === "string") {
    const m = /^(col|group):(.+)$/.exec(value);
    return m ? resolve(m[1] as "col" | "group", m[2]) : value;
  }
  if (Array.isArray(value)) return value.map((v) => resolveNames(v, resolve));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolveNames(v, resolve)]));
  return value;
}
