/** Paddle's own automation steps (integrations/paddle/actions.py; integrations/index.ts registers `STEPS` after the provider's generic steps). */
import { type ActionClass, type ActionContext, type Setting } from "../../automations/actions";
import { fieldType } from "../../fields/base";
import { isBlank, toDate } from "../../formula/values";
import { Invalid } from "../../services/errors";
import { storeUpload } from "../../services/files";
import { RowService } from "../../services/rows";
import { RemoteAction } from "../automations";
import * as connections from "../connections";
import type { Paddle } from "./index";

function column(entities: string[]): Setting {
  return { key: "field_id", type: "record_column", label: "Record column", required: true, provider: "paddle", entities };
}

const WHEN: Setting = { key: "when", type: "select", label: "When", options: ["next_billing_period", "immediately"],
  labels: { next_billing_period: "At the end of the billing period", immediately: "Now" } };

/** A rendered date or time as Paddle takes it (RFC 3339), or null when empty. */
function moment(value: unknown, label: string): string | null {
  if (isBlank(value)) return null;
  let d: ReturnType<typeof toDate> = null;
  try {
    d = toDate(value);
  } catch { /* told below */ }
  if (d === null) throw new Invalid(`${label}: “${value}” isn't a date`);
  const text = d.iso();
  return text.includes("T") ? text : `${text}T00:00:00Z`;
}

class SubscriptionStep extends RemoteAction {
  static action = "";

  body(_a: ActionContext): Record<string, any> | null {
    return null;
  }

  async run(a: ActionContext): Promise<Record<string, unknown>> {
    const [f, conn, provider, spec] = this.recordColumn(a);
    const action = (this.constructor as typeof SubscriptionStep).action;
    const rec = await (provider as Paddle).subscriptionAction(await connections.api(a.ctx, conn), this.linkedId(a, f), action, this.body(a));
    a.ctx.db.tx(() => this.remember(a, conn, spec.key, rec));
    return { subscription: rec.display, status: rec.status };
  }
}

export class CancelSubscription extends SubscriptionStep {
  static key = "paddle.cancel_subscription";
  static label = "Paddle: cancel the subscription";
  static description = "At the end of the billing period (a scheduled change, which can be undone) or now.";
  static settings = [column(["Subscription"]), WHEN];
  static action = "cancel";

  body(_a: ActionContext): Record<string, any> {
    return { effective_from: this.config.when || "next_billing_period" };
  }
}

export class PauseSubscription extends SubscriptionStep {
  static key = "paddle.pause_subscription";
  static label = "Paddle: pause the subscription";
  static description = "Paused until resumed, or until the date given.";
  static settings = [column(["Subscription"]), WHEN, { key: "resume_at", type: "template", label: "Resume on (optional)" }];
  static action = "pause";

  body(a: ActionContext): Record<string, any> {
    const out: Record<string, any> = { effective_from: this.config.when || "next_billing_period" };
    const resume = moment(a.tokens.render(this.config.resume_at || ""), "Resume on");
    if (resume) out.resume_at = resume;
    return out;
  }
}

export class ResumeSubscription extends SubscriptionStep {
  static key = "paddle.resume_subscription";
  static label = "Paddle: resume the subscription";
  static description = "A paused subscription starts again, now or on the date given.";
  static settings = [column(["Subscription"]), { key: "on", type: "template", label: "On (optional: now)" }];
  static action = "resume";

  body(a: ActionContext): Record<string, any> {
    return { effective_from: moment(a.tokens.render(this.config.on || ""), "On") || "immediately" };
  }
}

export class UndoScheduledChange extends SubscriptionStep {
  static key = "paddle.undo_scheduled_change";
  static label = "Paddle: remove the subscription's scheduled change";
  static description = "A cancel or pause scheduled for the end of the billing period won't happen.";
  static settings = [column(["Subscription"])];
  static action = "undo";
}

class TransactionStatusStep extends RemoteAction {
  static status = "";

  async run(a: ActionContext): Promise<Record<string, unknown>> {
    const [f, conn, provider, spec] = this.recordColumn(a);
    const status = (this.constructor as typeof TransactionStatusStep).status;
    const rec = await (provider as Paddle).setTransactionStatus(await connections.api(a.ctx, conn), this.linkedId(a, f), status);
    a.ctx.db.tx(() => this.remember(a, conn, spec.key, rec));
    return { transaction: rec.display, status: rec.status };
  }
}

export class IssueInvoice extends TransactionStatusStep {
  static key = "paddle.issue_invoice";
  static label = "Paddle: issue the invoice";
  static description = "Bills a ready invoice: Paddle numbers it and emails it to the customer.";
  static settings = [column(["Transaction"])];
  static status = "billed";
}

export class CancelTransaction extends TransactionStatusStep {
  static key = "paddle.cancel_transaction";
  static label = "Paddle: cancel the transaction";
  static description = "A ready or billed transaction is canceled; an issued invoice is no longer due.";
  static settings = [column(["Transaction"])];
  static status = "canceled";
}

export class AttachInvoicePdf extends RemoteAction {
  static key = "paddle.attach_invoice_pdf";
  static label = "Paddle: attach the invoice PDF to a Files column";
  static writes = false;
  static settings = [column(["Transaction"]), { key: "files_field_id", type: "field", label: "Files column", required: true, accepts: "uploads" }];

  async run(a: ActionContext): Promise<Record<string, unknown>> {
    const [f, conn, provider, spec] = this.recordColumn(a);
    const files = a.graph.field(String(this.config.files_field_id ?? ""));
    if (!files || files.board_id !== a.row.board_id || !fieldType(files).cls.acceptsUploads) throw new Invalid("The Files column no longer exists");
    const externalId = this.linkedId(a, f);
    const data = await (provider as Paddle).invoicePdf(await connections.api(a.ctx, conn), externalId);
    const rec = a.graph.record(conn.id, spec.key, externalId);
    const name = `Invoice ${(rec?.fields ?? {}).number || externalId}.pdf`;
    const stored = await storeUpload(a.ctx, a.actor, a.board.workspace_id, { name, type: "application/pdf", size: data.byteLength, body: data }, { field: files });
    a.ctx.db.tx(() => {
      const current = ((a.graph.value(a.row, files) as { id: string }[] | null) ?? []).map((x) => x.id);
      new RowService(a.ctx, a.actor).update(a.row, { [files.id]: [...current, stored.id] });
    });
    return { file: name };
  }
}

/** In the editor's menu order. */
export const STEPS: ActionClass[] = [CancelSubscription, PauseSubscription, ResumeSubscription, UndoScheduledChange, IssueInvoice, CancelTransaction, AttachInvoicePdf];
