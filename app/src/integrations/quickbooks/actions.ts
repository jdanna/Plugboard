/** QuickBooks' own automation steps (integrations/quickbooks/actions.py; integrations/index.ts registers `STEPS` after the
 *  provider's generic steps). Each asks the service first, then writes in one synchronous stretch. */
import { type ActionClass, type ActionContext, type Setting, StopAutomation } from "../../automations/actions";
import { fieldType } from "../../fields/base";
import { isBlank } from "../../formula/values";
import { Invalid } from "../../services/errors";
import { storeUpload } from "../../services/files";
import { REPLACE, RemoteAction, checkLinked } from "../automations";
import { IntegrationError, remoteNumber } from "../base";
import * as connections from "../connections";
import type { QuickBooks } from "./index";

function column(entities: string[], extra: Setting = {}): Setting {
  return { key: "field_id", type: "record_column", label: "Record column", required: true, provider: "quickbooks", entities, ...extra };
}

export class SendDocument extends RemoteAction {
  static key = "quickbooks.send";
  static label = "QuickBooks: email the invoice or estimate";
  static description = "QuickBooks emails the linked invoice or estimate to the customer (or to the address given).";
  static settings = [column(["Invoice", "Estimate"]), { key: "to", type: "template", label: "Send to (optional)" }];

  async run(a: ActionContext): Promise<Record<string, unknown>> {
    const [f, conn, provider, spec] = this.recordColumn(a);
    const to = String(a.tokens.render(this.config.to || "") || "").trim() || null;
    const rec = await (provider as QuickBooks).send(await connections.api(a.ctx, conn), spec.key, this.linkedId(a, f), to);
    a.ctx.db.tx(() => this.remember(a, conn, spec.key, rec));
    return { sent: rec.display, ...(to ? { to } : {}) };
  }
}

export class VoidInvoice extends RemoteAction {
  static key = "quickbooks.void_invoice";
  static label = "QuickBooks: void the invoice";
  static settings = [column(["Invoice"])];

  async run(a: ActionContext): Promise<Record<string, unknown>> {
    const [f, conn, provider, spec] = this.recordColumn(a);
    const rec = await (provider as QuickBooks).void(await connections.api(a.ctx, conn), spec.key, this.linkedId(a, f));
    a.ctx.db.tx(() => this.remember(a, conn, spec.key, rec));
    return { voided: rec.display };
  }
}

export class ReceivePayment extends RemoteAction {
  static key = "quickbooks.receive_payment";
  static label = "QuickBooks: record a payment on the invoice";
  static description = "A payment from the invoice's customer, applied to it. Leave the amount empty to pay the balance due.";
  static settings = [column(["Invoice"]), { key: "amount", type: "template", label: "Amount (optional)" },
    { key: "reference", type: "template", label: "Reference no. (optional)" }];

  async run(a: ActionContext): Promise<Record<string, unknown>> {
    const [f, conn, provider, spec] = this.recordColumn(a);
    const invoiceId = this.linkedId(a, f);
    const raw = a.tokens.render(this.config.amount || "");
    let amount: number | null;
    try {
      amount = isBlank(raw) ? null : remoteNumber(raw);
    } catch {
      throw new Invalid(`Amount: “${raw}” isn't a number`);
    }
    const reference = String(a.tokens.render(this.config.reference || "") || "").trim() || null;
    const api = await connections.api(a.ctx, conn);
    const payment = await (provider as QuickBooks).receivePayment(api, invoiceId, amount, reference);
    const invoice = await provider.fetch(api, spec.key, [invoiceId]);
    a.ctx.db.tx(() => {
      this.remember(a, conn, "Payment", payment);
      for (const rec of invoice) this.remember(a, conn, spec.key, rec);
    });
    return { payment: payment.display, amount: payment.fields.amount ?? null };
  }
}

export class ConvertEstimate extends RemoteAction {
  static key = "quickbooks.convert_estimate";
  static label = "QuickBooks: turn the estimate into an invoice";
  static description = "Creates an invoice with the estimate's lines and links it in the invoice column (in place of one linked there " +
    "already, or, with Replace off, the step is skipped). An estimate that was turned into an invoice before gives that invoice: " +
    "the step links it and makes no second one (the run log says when that invoice is voided).";
  static settings = [column(["Estimate"]), column(["Invoice"], { key: "invoice_field_id", label: "Link the invoice in" }),
    { ...REPLACE, label: "Replace the invoice the item links already" }];

  async run(a: ActionContext): Promise<Record<string, unknown>> {
    const [f, conn, provider] = this.recordColumn(a);
    const [target, targetConn] = this.recordColumn(a, "invoice_field_id");
    if (targetConn.id !== conn.id) throw new Invalid("Both columns must use the same QuickBooks connection");
    checkLinked(this, a, target);
    const { invoice, already, difference } = await (provider as QuickBooks).convertEstimate(await connections.api(a.ctx, conn), this.linkedId(a, f));
    const linked = a.ctx.db.tx(() => {
      this.remember(a, conn, "Invoice", invoice);
      return this.link(a, target, invoice);
    });
    if (!linked) throw this.notLinked(a, target, invoice);
    // The run log names the invoice that no cell links now, and a total that differs from the estimate's.
    return { invoice: invoice.display, ...(already ? { converted_before: true } : {}),
      ...(already && invoice.status === "Voided" ? { voided: true } : {}), ...linked,
      ...(difference !== null ? { total_difference: difference } : {}) };
  }
}

export class AttachPdf extends RemoteAction {
  static key = "quickbooks.attach_pdf";
  static label = "QuickBooks: attach the PDF to a Files column";
  static writes = false;
  static settings = [column(["Invoice", "Estimate"]), { key: "files_field_id", type: "field", label: "Files column", required: true, accepts: "uploads" }];

  async run(a: ActionContext): Promise<Record<string, unknown>> {
    const [f, conn, provider, spec] = this.recordColumn(a);
    const files = a.graph.field(String(this.config.files_field_id ?? ""));
    if (!files || files.board_id !== a.row.board_id || !fieldType(files).cls.acceptsUploads) throw new Invalid("The Files column no longer exists");
    const externalId = this.linkedId(a, f);
    const data = await (provider as QuickBooks).pdf(await connections.api(a.ctx, conn), spec.key, externalId);
    const rec = a.graph.record(conn.id, spec.key, externalId);
    const name = `${spec.label} ${(rec?.fields ?? {}).number || externalId}.pdf`;
    const stored = await storeUpload(a.ctx, a.actor, a.board.workspace_id, { name, type: "application/pdf", size: data.byteLength, body: data }, { field: files });
    // The file list of the item as stored now: a file that a person added during the download stays.
    if (!a.ctx.db.tx(() => this.addFile(a, files, stored.id))) throw new StopAutomation("The item was deleted or moved during the step", { file: name });
    return { file: name };
  }
}

export class LogTime extends RemoteAction {
  static key = "quickbooks.log_time";
  static label = "QuickBooks: log time";
  static description = "A time entry for an employee (or vendor), optionally billable to a customer.";
  static settings = [
    { key: "connection_id", type: "integration", label: "QuickBooks", provider: "quickbooks", required: true },
    { key: "worker", type: "template", label: "Employee or vendor (name)", required: true },
    { key: "hours", type: "template", label: "Hours", required: true },
    { key: "date", type: "template", label: "Date (optional: today)" },
    { key: "customer", type: "template", label: "Customer (optional)" },
    { key: "item", type: "template", label: "Product/service (optional)" },
    { key: "description", type: "template_long", label: "Description" },
    { key: "billable", type: "select", label: "Billable", options: ["no", "yes"], labels: { no: "No", yes: "Yes, to the customer" } },
    { key: "rate", type: "template", label: "Hourly rate (billable)" },
  ];

  async run(a: ActionContext): Promise<Record<string, unknown>> {
    const [conn, provider] = this.connection(a);
    if (conn.provider !== "quickbooks") throw new IntegrationError("Choose a QuickBooks connection");
    const values: Record<string, unknown> = {};
    for (const k of ["worker", "hours", "date", "customer", "item", "description", "rate"]) values[k] = a.tokens.render(this.config[k] || "");
    values.billable = this.config.billable === "yes";
    const entry = await (provider as QuickBooks).logTime(await connections.api(a.ctx, conn), values);
    return { time_activity_id: entry, hours: values.hours };
  }
}

/** In the editor's menu order. */
export const STEPS: ActionClass[] = [SendDocument, VoidInvoice, ReceivePayment, ConvertEstimate, AttachPdf, LogTime];
