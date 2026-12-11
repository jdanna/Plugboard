/** Baseline of saved automation definitions (github-integration-plan.md, section 7.1, step 1). Each case is an automation
 *  as a customer saves it today. It goes through the checks of a save: `validateDefinition` (src/automations/engine.ts),
 *  then `checkStep` (src/integrations/automations.ts) for the trigger and for each step, as `checkTargets` in
 *  src/api/routes/automations.ts calls them. Each case gives either the trigger as saved or the exact error.
 *
 *  `checkStep` is called here without `opts.subitems`: after F12 that call must give the same result and message. */
import { beforeEach, describe, expect, it } from "vitest";
import { ACTIONS } from "../src/automations/actions";
import { type Step, validateDefinition, walkSteps } from "../src/automations/engine";
import { TRIGGERS } from "../src/automations/triggers";
import "../src/integrations";
import { checkStep } from "../src/integrations/automations";
import { PROVIDERS } from "../src/integrations/registry";
import type { Board, IntegrationConnection } from "../src/models";
import type { Actor } from "../src/services/actor";
import { IMPORT_CASES, resolveNames } from "./integrationImportCases";
import { T0, WS, admin, board, connection, ctx, db, field, fresh, id, member, recordColumn, subitems } from "./integrationBaselineWorld";

interface Definition {
  trigger: Record<string, any>;
  actions: Step[];
  conditions?: Record<string, any>[];
}

/** The checks of a save, in the order of the route. The trigger as saved, or the error's class and message. */
function save(b: Pick<Board, "id">, def: Definition, by: Actor = admin): { saved: Record<string, any> } | { error: string } {
  try {
    const trigger = validateDefinition(def.trigger, def.actions, def.conditions ?? []);
    const c = ctx();
    const target = db.get<Board>("board", b.id)!;
    const tcls = TRIGGERS.get(trigger.type)!;
    checkStep(c, target, trigger, tcls.settings, by, {});
    for (const step of walkSteps(def.actions)) {
      const cls = ACTIONS.get(step.type);
      if (cls) checkStep(c, target, step, cls.settings, by, { writes: cls.writes });
    }
    return { saved: trigger };
  } catch (e) {
    return { error: `${(e as Error).constructor.name}: ${(e as Error).message}` };
  }
}

const saved = (def: Definition) => ({ saved: def.trigger });

let qb: IntegrationConnection, qbReadOnly: IntegrationConnection, qbCustomersOnly: IntegrationConnection, paddle: IntegrationConnection,
  scope: IntegrationConnection, slack: IntegrationConnection, ssh: IntegrationConnection, dropbox: IntegrationConnection, gdrive: IntegrationConnection;
/** The board "Orders": columns of every provider, a subitems board, and two groups. */
let B: ReturnType<typeof board>;
let S: ReturnType<typeof subitems>;
let other: ReturnType<typeof board>;
const col: Record<string, string> = {};
const groups: Record<string, string> = {};

beforeEach(() => {
  fresh();
  qb = connection("quickbooks", "QuickBooks");
  qbReadOnly = connection("quickbooks", "QB read-only", { read_only: true });
  qbCustomersOnly = connection("quickbooks", "QB customers only", { writable: ["Customer"] });
  paddle = connection("paddle", "Paddle", { usable_by: "members" });
  scope = connection("scope", "Scope");
  slack = connection("slack", "Slack");
  ssh = connection("ssh", "Host");
  dropbox = connection("dropbox", "Dropbox");
  gdrive = connection("gdrive", "Drive");
  B = board("Orders");
  S = subitems(B);
  other = board("Other");
  col.name = B.name_id;
  col.invoice = recordColumn(B, qb, "Invoice", "Invoice").id;
  col.customer = recordColumn(B, qb, "Customer", "Customer").id;
  col.estimate = recordColumn(B, qb, "Estimate", "Estimate").id;
  col.product = recordColumn(B, qb, "Item", "Product").id;
  col.status = field(B, "Status", "record_field", { record_field_id: col.invoice, field: "status" }).id;
  col.files = field(B, "Files", "files").id;
  col.email = field(B, "Email", "email").id;
  col.button = field(B, "Go", "button").id;
  col.roInvoice = recordColumn(B, qbReadOnly, "Invoice", "Invoice RO").id;
  col.customersOnlyInvoice = recordColumn(B, qbCustomersOnly, "Invoice", "Invoice CO").id;
  col.oldInvoice = recordColumn(B, { id: id(), provider: "quickbooks", account_id: "acct-old" }, "Invoice", "Old invoice").id;
  col.subscription = recordColumn(B, paddle, "Subscription", "Subscription").id;
  col.transaction = recordColumn(B, paddle, "Transaction", "Transaction").id;
  col.paddleCustomer = recordColumn(B, paddle, "Customer", "Paddle customer").id;
  col.scope = recordColumn(B, scope, "Scope", "Scope").id;
  col.contact = recordColumn(B, scope, "Contact", "Contact").id;
  col.scopeInvoice = recordColumn(B, scope, "Invoice", "Scope invoice").id;
  col.dropboxFile = recordColumn(B, dropbox, "file", "Dropbox file").id;
  col.driveFile = recordColumn(B, gdrive, "file", "Drive file").id;
  col.subName = S.name_id;
  col.subQty = field(S, "Qty", "number").id;
  col.subRate = field(S, "Rate", "number").id;
  col.subInvoice = recordColumn(S, qb, "Invoice", "Line invoice").id;
  col.otherInvoice = recordColumn(other, qb, "Invoice", "Invoice elsewhere").id;
  for (const name of ["Open", "Paid"]) {
    groups[name] = id();
    db.insert("board_group", { id: groups[name], board_id: B.id, name, position: 1, created_at: T0, updated_at: T0 });
  }
});

describe("each import's automations", () => {
  it("cover every import of every provider of the baseline", () => {
    // The providers that existed when this baseline was written. A later provider (GitHub) has its own tests.
    const BASELINE = new Set(IMPORT_CASES.map((c) => c.provider));
    expect([...BASELINE].sort()).toEqual(["dropbox", "gdrive", "paddle", "quickbooks", "scope"]);
    const all = [...PROVIDERS.values()].filter((p) => BASELINE.has(p.key)).flatMap((p) => p.imports.map((i) => `${p.key}.${i.key}`));
    expect(IMPORT_CASES.map((c) => `${c.provider}.${c.import}`).sort()).toEqual(all.sort());
  });

  it("save as they are, on a board as the import makes it", () => {
    const results: Record<string, unknown> = {};
    for (const c of IMPORT_CASES) {
      const conn = connection(c.provider, `${c.provider} ${c.import}`);
      const b = board(`${c.provider} ${c.import}`);
      const cols: Record<string, string> = {};
      const names = Object.keys(c.columns);
      for (const name of names) cols[name] = recordColumn(b, conn, c.columns[name], name).id;
      if (c.keep.length) cols.Status = field(b, "Status", "record_field", { record_field_id: cols[names[0]], field: "status" }).id;
      const gs: Record<string, string> = {};
      for (const s of c.keep) {
        gs[s] = id();
        db.insert("board_group", { id: gs[s], board_id: b.id, name: s, position: 1, created_at: T0, updated_at: T0 });
      }
      for (const a of c.automations) {
        const def = resolveNames(a, (kind, name) => (kind === "col" ? cols[name] : gs[name])) as Definition;
        const result = save(b, def);
        results[`${c.provider}.${c.import}: ${a.name}`] = result;
        expect(result).toEqual(saved(def));
      }
    }
    expect(Object.keys(results)).toEqual([
      "dropbox.files: Add new files in a folder",
      "gdrive.files: Add new files in a folder",
      "paddle.subscriptions: Keep subscriptions in their status's group",
      "paddle.subscriptions: Add new subscriptions",
      "paddle.customers: Add new customers",
      "paddle.transactions: Keep transactions and invoices in their status's group",
      "paddle.transactions: Add new transactions and invoices",
      "paddle.products: Add new products",
      "quickbooks.customers: Add new customers",
      "quickbooks.invoices: Keep invoices in their status's group",
      "quickbooks.invoices: Add new invoices",
      "quickbooks.estimates: Keep estimates in their status's group",
      "quickbooks.estimates: Add new estimates",
      "quickbooks.bills: Keep bills in their status's group",
      "quickbooks.bills: Add new bills",
      "quickbooks.vendors: Add new vendors",
      "quickbooks.items: Add new products and services",
      "scope.scopes: Keep scopes in their status's group",
      "scope.scopes: Add new scopes",
      "scope.contacts: Add new contacts",
      "scope.invoices: Keep invoices in their status's group",
      "scope.invoices: Add new invoices",
    ]);
  });

  it("an \"Add new\" automation needs no step, and a file folder has a limit", () => {
    const bare = { trigger: { type: "quickbooks.record_created", field_id: col.invoice }, actions: [] };
    expect(save(B, bare)).toEqual(saved(bare));
    const folder = { trigger: { type: "dropbox.record_created", field_id: col.dropboxFile, folder: "/a".repeat(501) }, actions: [] };
    expect(save(B, folder)).toEqual({ error: "Invalid: Trigger: the folder is a path of at most 1,000 characters" });
    const changed = { trigger: { type: "quickbooks.record_changed", field_id: col.invoice, event: "paid" }, actions: [] };
    expect(save(B, changed)).toEqual({ error: "Invalid: Add at least one action" });
  });
});

describe("the generic steps on records", () => {
  it("record_create with lines from subitems", () => {
    const def = { trigger: { type: "field_changed", field_id: col.status, to: "Ready" }, actions: [{ type: "quickbooks.record_create", field_id: col.invoice,
      values: { customer: "{Customer}", date: "{$today}", memo: "Order {$row.number}" },
      lines: { source: "subitems", values: { item: "{Name}", quantity: "{Qty}", rate: "{Rate}" } }, replace: false, create_items: true }] };
    expect(save(B, def)).toEqual(saved(def));
  });

  it("record_create refuses a kind that can't be created, and another provider's column", () => {
    const product = { trigger: { type: "row_created" }, actions: [{ type: "quickbooks.record_create", field_id: col.product, values: {} }] };
    expect(save(B, product)).toEqual({ error: "Invalid: 'Record column': “Product” can't be used for this step" });
    const scopeOnQb = { trigger: { type: "row_created" }, actions: [{ type: "scope.record_create", field_id: col.invoice, values: {} }] };
    expect(save(B, scopeOnQb)).toEqual({ error: "Invalid: 'Record column': “Invoice” can't be used for this step" });
  });

  it("record_update, and its required values", () => {
    const def = { trigger: { type: "button_clicked", field_id: col.button }, actions: [{ type: "quickbooks.record_update", field_id: col.invoice, values: { memo: "Thanks {Name}" } }] };
    expect(save(B, def)).toEqual(saved(def));
    const empty = { trigger: { type: "button_clicked", field_id: col.button }, actions: [{ type: "quickbooks.record_update", field_id: col.invoice }] };
    expect(save(B, empty)).toEqual({ error: "Invalid: QuickBooks: update the linked record: 'Values' is required" });
    const drive = { trigger: { type: "row_updated" }, actions: [{ type: "gdrive.record_update", field_id: col.driveFile, values: { name: "{Name}.pdf" } }] };
    expect(save(B, drive)).toEqual(saved(drive));
  });

  it("a write step on a read-only connection or past the credentials' rights is refused; a read step is not", () => {
    const ro = { trigger: { type: "row_created" }, actions: [{ type: "quickbooks.record_update", field_id: col.roInvoice, values: { memo: "x" } }] };
    expect(save(B, ro)).toEqual({ error: "Invalid: Record column: “QB read-only” is read-only, so nothing can be changed in QuickBooks through it" });
    const limited = { trigger: { type: "row_created" }, actions: [{ type: "quickbooks.record_update", field_id: col.customersOnlyInvoice, values: { memo: "x" } }] };
    expect(save(B, limited)).toEqual({ error: "Invalid: Record column: the credentials “QB customers only” signed in with can't change invoice records in " +
      "QuickBooks. Enter ones that may in Settings → Integrations" });
    const item = { trigger: { type: "row_created" }, actions: [{ type: "quickbooks.record_item", field_id: col.roInvoice }] };
    expect(save(B, item)).toEqual(saved(item));
  });

  it("a connection for admins refuses a member; one for members takes a member", () => {
    const qbStep = { trigger: { type: "row_created" }, actions: [{ type: "quickbooks.record_update", field_id: col.invoice, values: { memo: "x" } }] };
    expect(save(B, qbStep, member)).toEqual({ error: "Forbidden: Only workspace admins can use the “QuickBooks” connection" });
    const paddleStep = { trigger: { type: "row_created" }, actions: [{ type: "paddle.cancel_subscription", field_id: col.subscription }] };
    expect(save(B, paddleStep, member)).toEqual(saved(paddleStep));
  });

  it("record_item with related links", () => {
    const def = { trigger: { type: "quickbooks.record_created", field_id: col.invoice }, actions: [{ type: "quickbooks.record_item", field_id: col.invoice,
      name_field: "number", group_by: "status", related: { customer_id: col.customer } }] };
    expect(save(B, def)).toEqual(saved(def));
    const scopeItem = { trigger: { type: "scope.record_created", field_id: col.scopeInvoice }, actions: [{ type: "scope.record_item",
      field_id: col.scopeInvoice, related: { contact_id: col.contact, scope_id: col.scope } }] };
    expect(save(B, scopeItem)).toEqual(saved(scopeItem));
  });

  it("record_item refuses a wrong related column, an unknown group field and a name field of the wrong kind", () => {
    const step = (extra: Record<string, unknown>) => ({ trigger: { type: "quickbooks.record_created", field_id: col.invoice },
      actions: [{ type: "quickbooks.record_item", field_id: col.invoice, ...extra }] });
    expect(save(B, step({ related: { customer_id: col.estimate } })))
      .toEqual({ error: "Invalid: 'Link related records': choose a column linking customer records through the same connection" });
    expect(save(B, step({ related: { vendor_id: col.customer } })))
      .toEqual({ error: "Invalid: 'Link related records': choose a column linking vendor_id records through the same connection" });
    expect(save(B, step({ related: [col.customer] }))).toEqual({ error: "Invalid: 'Link related records' must map fields to columns" });
    expect(save(B, step({ group_by: "colour" }))).toEqual({ error: "Invalid: 'Group by': Invoice has no field 'colour' for this" });
    expect(save(B, step({ name_field: "total" }))).toEqual({ error: "Invalid: 'Name the item by': Invoice has no field 'total' for this" });
  });
});

describe("the providers' own steps", () => {
  it("QuickBooks", () => {
    const def = { trigger: { type: "quickbooks.record_changed", field_id: col.estimate, event: "accepted" }, actions: [
      { type: "quickbooks.convert_estimate", field_id: col.estimate, invoice_field_id: col.invoice, replace: false },
      { type: "quickbooks.send", field_id: col.invoice, to: "{Email}" },
      { type: "quickbooks.receive_payment", field_id: col.invoice, amount: "", reference: "R-{$row.number}" },
      { type: "quickbooks.attach_pdf", field_id: col.invoice, files_field_id: col.files },
      { type: "quickbooks.void_invoice", field_id: col.invoice },
      { type: "quickbooks.log_time", connection_id: qb.id, worker: "Ana", hours: "2", billable: "yes", rate: "90", description: "{Name}" },
    ] };
    expect(save(B, def)).toEqual(saved(def));
    const voidEstimate = { trigger: { type: "row_created" }, actions: [{ type: "quickbooks.void_invoice", field_id: col.estimate }] };
    expect(save(B, voidEstimate)).toEqual({ error: "Invalid: 'Record column': “Estimate” can't be used for this step" });
    const timeOnSlack = { trigger: { type: "row_created" }, actions: [{ type: "quickbooks.log_time", connection_id: slack.id, worker: "Ana", hours: "1" }] };
    expect(save(B, timeOnSlack)).toEqual({ error: "Invalid: 'QuickBooks': choose a QuickBooks connection" });
    const noHours = { trigger: { type: "row_created" }, actions: [{ type: "quickbooks.log_time", connection_id: qb.id, worker: "Ana" }] };
    expect(save(B, noHours)).toEqual({ error: "Invalid: QuickBooks: log time: 'Hours' is required" });
  });

  it("Paddle", () => {
    const def = { trigger: { type: "paddle.record_changed", field_id: col.subscription, event: "any" }, actions: [
      { type: "paddle.cancel_subscription", field_id: col.subscription, when: "immediately" },
      { type: "paddle.pause_subscription", field_id: col.subscription, when: "next_billing_period", resume_at: "{$today}" },
      { type: "paddle.resume_subscription", field_id: col.subscription, on: "" },
      { type: "paddle.undo_scheduled_change", field_id: col.subscription },
      { type: "paddle.issue_invoice", field_id: col.transaction },
      { type: "paddle.cancel_transaction", field_id: col.transaction },
      { type: "paddle.attach_invoice_pdf", field_id: col.transaction, files_field_id: col.files },
    ] };
    expect(save(B, def)).toEqual(saved(def));
    const onCustomer = { trigger: { type: "row_created" }, actions: [{ type: "paddle.cancel_subscription", field_id: col.paddleCustomer }] };
    expect(save(B, onCustomer)).toEqual({ error: "Invalid: 'Record column': “Paddle customer” can't be used for this step" });
    const onQb = { trigger: { type: "row_created" }, actions: [{ type: "paddle.issue_invoice", field_id: col.invoice }] };
    expect(save(B, onQb)).toEqual({ error: "Invalid: 'Record column': “Invoice” can't be used for this step" });
  });

  it("Scope: create a scope with its own settings", () => {
    const def = { trigger: { type: "button_clicked", field_id: col.button }, actions: [{ type: "scope.record_create", field_id: col.scope,
      values: { name: "{Name}", contact: "{Email}" }, lines: { source: "subitems", values: {} }, replace: true, once_per_item: true, add_contact: false }] };
    expect(save(B, def)).toEqual(saved(def));
    const contact = { trigger: { type: "row_created" }, actions: [{ type: "scope.record_create", field_id: col.contact, values: { email: "{Email}" } }] };
    expect(save(B, contact)).toEqual(saved(contact));
    const invoice = { trigger: { type: "row_created" }, actions: [{ type: "scope.record_create", field_id: col.scopeInvoice, values: {} }] };
    expect(save(B, invoice)).toEqual({ error: "Invalid: 'Record column': “Scope invoice” can't be used for this step" });
  });

  it("Slack", () => {
    const def = { trigger: { type: "comment_added" }, actions: [{ type: "slack.post_message", connection_id: slack.id, channel: "#ops", text: "*{Name}* got a comment" }] };
    expect(save(B, def)).toEqual(saved(def));
    const number = { trigger: { type: "comment_added" }, actions: [{ type: "slack.post_message", connection_id: slack.id, channel: 5, text: "x" }] };
    expect(save(B, number)).toEqual({ error: "Invalid: 'Channel' must be text" });
    const none = { trigger: { type: "comment_added" }, actions: [{ type: "slack.post_message", connection_id: slack.id, text: "x" }] };
    expect(save(B, none)).toEqual({ error: "Invalid: Slack: post a message: 'Channel' is required" });
    const onSsh = { trigger: { type: "comment_added" }, actions: [{ type: "slack.post_message", connection_id: ssh.id, channel: "#ops", text: "x" }] };
    expect(save(B, onSsh)).toEqual({ error: "Invalid: 'Slack': choose a Slack connection" });
  });

  it("SSH, with its output in a later step", () => {
    const def = { trigger: { type: "button_clicked", field_id: col.button }, actions: [{ type: "ssh.send_command", connection_id: ssh.id, command: "deploy {Name}" },
      { type: "add_comment", body: "Done: {$ssh.output}" }] };
    expect(save(B, def)).toEqual(saved(def));
    const gone = { trigger: { type: "button_clicked", field_id: col.button }, actions: [{ type: "ssh.send_command", connection_id: id(), command: "ls" }] };
    expect(save(B, gone)).toEqual({ error: "NotFound: Connection not found" });
  });
});

describe("subitem triggers", () => {
  it("subitem_created with set_subitem_field", () => {
    const def = { trigger: { type: "subitem_created" }, actions: [{ type: "set_subitem_field", field_id: col.subQty, value: "1" }] };
    expect(save(B, def)).toEqual(saved(def));
  });

  it("subitem_field_changed with set_subitem_field and a record step on the item's column", () => {
    const def = { trigger: { type: "subitem_field_changed", field_id: col.subQty, to: "5" }, actions: [
      { type: "set_subitem_field", field_id: col.subRate, value: "{$subitem[Qty]}" },
      { type: "quickbooks.record_update", field_id: col.invoice, values: { memo: "{$subitem.title}" } },
      { type: "quickbooks.record_create", field_id: col.invoice, values: { customer: "{Customer}" },
        lines: { source: "subitems", values: { item: "{Name}", quantity: "{Qty}" } } },
    ] };
    expect(save(B, def)).toEqual(saved(def));
  });

  it("set_subitem_field needs a subitem trigger; the subitem trigger needs its column", () => {
    const def = { trigger: { type: "row_updated" }, actions: [{ type: "set_subitem_field", field_id: col.subQty, value: "1" }] };
    expect(save(B, def)).toEqual({ error: "Invalid: Change a subitem column: only for automations a subitem starts " +
      "(“When a subitem is added”, “When a subitem column changes”)" });
    const inBranch = { trigger: { type: "row_updated" }, actions: [{ type: "branch", paths: [{ name: "A", conditions: [],
      actions: [{ type: "set_subitem_field", field_id: col.subQty, value: "1" }] }] }] };
    expect(save(B, inBranch)).toEqual({ error: "Invalid: Change a subitem column: only for automations a subitem starts " +
      "(“When a subitem is added”, “When a subitem column changes”)" });
    const noColumn = { trigger: { type: "subitem_field_changed" }, actions: [{ type: "set_subitem_field", field_id: col.subQty, value: "1" }] };
    expect(save(B, noColumn)).toEqual({ error: "Invalid: Trigger: 'Subitem column' is required" });
  });

  it("without opts.subitems, checkStep refuses a record column of the subitems board in every automation", () => {
    for (const trigger of [{ type: "subitem_created" }, { type: "subitem_field_changed", field_id: col.subQty }, { type: "row_updated" }]) {
      const def = { trigger, actions: [{ type: "quickbooks.record_update", field_id: col.subInvoice, values: { memo: "x" } }] };
      expect(save(B, def)).toEqual({ error: "Invalid: 'Record column': choose an integration record column on this board" });
    }
    const changed = { trigger: { type: "quickbooks.record_changed", field_id: col.subInvoice, event: "any" }, actions: [{ type: "add_comment", body: "x" }] };
    expect(save(B, changed)).toEqual({ error: "Invalid: 'Record column': choose an integration record column on this board" });
  });
});

describe("a remote step whose column is gone", () => {
  it("a deleted column, a column of another board, and a column whose connection was removed", () => {
    const deleted = id();
    const step = (fieldId: string) => ({ trigger: { type: "row_created" }, actions: [{ type: "quickbooks.record_update", field_id: fieldId, values: { memo: "x" } }] });
    expect(save(B, step(deleted))).toEqual({ error: "Invalid: 'Record column': choose an integration record column on this board" });
    expect(save(B, step(col.otherInvoice))).toEqual({ error: "Invalid: 'Record column': choose an integration record column on this board" });
    expect(save(B, step(col.name))).toEqual({ error: "Invalid: 'Record column': choose an integration record column on this board" });
    expect(save(B, step(col.oldInvoice))).toEqual({ error: "Invalid: “Old invoice”: its connection was removed" });
    const trigger = { trigger: { type: "quickbooks.record_changed", field_id: deleted, event: "any" }, actions: [{ type: "add_comment", body: "x" }] };
    expect(save(B, trigger)).toEqual({ error: "Invalid: 'Record column': choose an integration record column on this board" });
    // The column is checked before the step's other settings that read it.
    const item = { trigger: { type: "row_created" }, actions: [{ type: "quickbooks.record_item", field_id: deleted, group_by: "status" }] };
    expect(save(B, item)).toEqual({ error: "Invalid: 'Record column': choose an integration record column on this board" });
  });

  it("an empty column setting: the step's own check names it", () => {
    const def = { trigger: { type: "row_created" }, actions: [{ type: "quickbooks.record_update", values: { memo: "x" } }] };
    expect(save(B, def)).toEqual({ error: "Invalid: QuickBooks: update the linked record: 'Record column' is required" });
    const noTrigger = { trigger: { type: "quickbooks.record_changed" }, actions: [{ type: "add_comment", body: "x" }] };
    expect(save(B, noTrigger)).toEqual({ error: "Invalid: Trigger: 'Record column' is required" });
  });
});

describe("keys that today's code does not know", () => {
  it("an unknown step and an unknown trigger are refused", () => {
    const step = { trigger: { type: "row_created" }, actions: [{ type: "nosuch.comment", body: "x" }] };
    expect(save(B, step)).toEqual({ error: "Invalid: Unknown action 'nosuch.comment'" });
    const trigger = { trigger: { type: "nosuch.subitem_record_changed", field_id: col.subInvoice }, actions: [{ type: "add_comment", body: "x" }] };
    expect(save(B, trigger)).toEqual({ error: "Invalid: Choose a trigger" });
  });
});
