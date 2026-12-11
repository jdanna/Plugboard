/** Baseline of the automation registry in `/meta` (github-integration-plan.md, section 7.1, step 1). The fixture
 *  fixtures/automationMeta.baseline.json holds every trigger, step, token and provider record kind of the code of
 *  2026-12-10. Saved automations name these keys and settings. Do not regenerate the fixture to make this test pass:
 *  a failure here is a change that a saved automation can see.
 *
 *  The rules:
 *  - Each trigger, step and token of the baseline is still there and deeply equal (key, label, settings with their keys,
 *    types and options, the flags). A new trigger, step or token is allowed.
 *  - Each provider's record kinds, fields, events, statuses, lines, links and imports of the baseline are still there
 *    with the same values. New ones are allowed. */
import { describe, expect, it } from "vitest";
import baseline from "./fixtures/automationMeta.baseline.json";
import { type Json, metaSnapshot } from "./automationMetaSnapshot";

type Obj = { [k: string]: Json };
const isObj = (v: Json | undefined): v is Obj => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const same = (a: Json | undefined, b: Json | undefined) => JSON.stringify(a) === JSON.stringify(b);

/** Every entry of `base` must be in `now` and equal to it. Extra entries in `now` are allowed. */
function entriesKept(section: string, base: Obj, now: Obj): string[] {
  return Object.keys(base).flatMap((k) => (!(k in now) ? [`${section}.${k}: missing`] : same(base[k], now[k]) ? [] : [`${section}.${k}: changed`]));
}

/** Every key of an object in `base` must be in `now`, at any depth. Lists and plain values must be equal. */
function subset(path: string, base: Json, now: Json | undefined): string[] {
  if (now === undefined) return [`${path}: missing`];
  if (isObj(base)) {
    if (!isObj(now)) return [`${path}: changed`];
    return Object.keys(base).flatMap((k) => subset(`${path}.${k}`, base[k], now[k]));
  }
  return same(base, now) ? [] : [`${path}: changed`];
}

/** The differences of `now` against the baseline that a saved automation could see. */
function regressions(base: Obj, now: Obj): string[] {
  return [
    ...entriesKept("triggers", base.triggers as Obj, now.triggers as Obj),
    ...entriesKept("actions", base.actions as Obj, now.actions as Obj),
    ...entriesKept("tokens", base.tokens as Obj, now.tokens as Obj),
    ...subset("providers", base.providers, now.providers),
  ];
}

const BASE = baseline as unknown as Obj;
const copy = (): Obj => JSON.parse(JSON.stringify(metaSnapshot())) as Obj;
const entry = (s: Obj, section: string, key: string) => (s[section] as Obj)[key] as Obj;
const settings = (s: Obj, section: string, key: string) => entry(s, section, key).settings as Obj[];

describe("the /meta automation registry of today", () => {
  it("holds every trigger, step, token and record kind of the baseline, unchanged", () => {
    expect(regressions(BASE, copy())).toEqual([]);
  });

  it("the baseline has the expected size (19 triggers, 41 steps, 23 tokens, 7 providers)", () => {
    expect(Object.keys(BASE.triggers as Obj)).toHaveLength(19);
    expect(Object.keys(BASE.actions as Obj)).toHaveLength(41);
    expect(Object.keys(BASE.tokens as Obj)).toHaveLength(23);
    expect(Object.keys(BASE.providers as Obj)).toEqual(["dropbox", "gdrive", "paddle", "quickbooks", "scope", "slack", "ssh"]);
  });

  it("names the keys that saved automations use", () => {
    expect(Object.keys(BASE.triggers as Obj)).toEqual([
      "row_created", "row_updated", "field_changed", "subitem_created", "subitem_field_changed", "button_clicked", "comment_added",
      "group_changed", "schedule", "dropbox.record_created", "dropbox.record_changed", "gdrive.record_created", "gdrive.record_changed",
      "paddle.record_created", "paddle.record_changed", "quickbooks.record_created", "quickbooks.record_changed", "scope.record_created",
      "scope.record_changed",
    ]);
    expect(Object.keys(BASE.actions as Obj)).toEqual([
      "set_field", "set_subitem_field", "set_linked_field", "move_to_group", "move_to_board", "create_subitem", "create_row", "add_comment",
      "add_to_notebook", "send_webhook", "delete_row",
      "dropbox.record_create", "dropbox.record_update", "dropbox.record_item",
      "gdrive.record_create", "gdrive.record_update", "gdrive.record_item",
      "paddle.record_create", "paddle.record_update", "paddle.record_item", "paddle.cancel_subscription", "paddle.pause_subscription",
      "paddle.resume_subscription", "paddle.undo_scheduled_change", "paddle.issue_invoice", "paddle.cancel_transaction", "paddle.attach_invoice_pdf",
      "quickbooks.record_create", "quickbooks.record_update", "quickbooks.record_item", "quickbooks.send", "quickbooks.void_invoice",
      "quickbooks.receive_payment", "quickbooks.convert_estimate", "quickbooks.attach_pdf", "quickbooks.log_time",
      "scope.record_create", "scope.record_update", "scope.record_item", "slack.post_message", "ssh.send_command",
    ]);
  });

  it("pins the settings of the record steps and triggers that F11 and F12 touch", () => {
    expect(entry(BASE, "triggers", "quickbooks.record_changed")).toEqual({
      key: "quickbooks.record_changed", label: "QuickBooks: when a linked record changes",
      settings: [
        { key: "field_id", type: "record_column", label: "Record column", required: true, provider: "quickbooks" },
        { key: "event", type: "record_event", label: "When it's", record_key: "field_id", exclude: ["created"] },
      ],
      for_each_row: false, subitems: false, acts: false,
    });
    expect(entry(BASE, "triggers", "dropbox.record_created")).toEqual({
      key: "dropbox.record_created", label: "Dropbox: add an item for each new record",
      settings: [
        { key: "field_id", type: "record_column", label: "Record column", required: true, provider: "dropbox" },
        { key: "folder", type: "plain_text", label: "Only files in this folder", placeholder: "/Clients/Acme (empty: any folder)" },
        { key: "recursive", type: "toggle", label: "And in its subfolders", default: true },
      ],
      for_each_row: false, subitems: false, acts: true,
    });
    expect(entry(BASE, "actions", "quickbooks.record_update")).toEqual({
      key: "quickbooks.record_update", label: "QuickBooks: update the linked record",
      settings: [
        { key: "field_id", type: "record_column", label: "Record column", required: true, provider: "quickbooks", needs: "updatable",
          entities: ["Customer", "Vendor", "Item", "Invoice", "Estimate", "Bill"], writes: true },
        { key: "values", type: "remote_values", label: "Values", record_key: "field_id", mode: "update", required: true },
      ],
      subitem: false, outputs: {}, writes: true, network: true,
    });
    expect(entry(BASE, "actions", "scope.record_item")).toEqual({
      key: "scope.record_item", label: "Scope: set up the new record's item",
      settings: [
        { key: "field_id", type: "record_column", label: "Record column", required: true, provider: "scope" },
        { key: "name_field", type: "remote_field", label: "Name the item by", record_key: "field_id", kinds: ["text", "email", "url"],
          empty: "The name the service shows" },
        { key: "group_by", type: "remote_field", label: "Group by", record_key: "field_id", empty: "Don't group (the first group)" },
        { key: "related", type: "record_links", label: "Link related records", record_key: "field_id" },
      ],
      subitem: false, outputs: {}, writes: false, network: true,
    });
    expect(entry(BASE, "actions", "set_subitem_field")).toEqual({
      key: "set_subitem_field", label: "Change a subitem column",
      settings: [
        { key: "field_id", type: "subitem_field", label: "Subitem column", required: true, editable: true },
        { key: "value", type: "template", label: "Value" },
      ],
      subitem: true, outputs: {}, writes: false, network: false,
    });
    expect(entry(BASE, "triggers", "subitem_field_changed")).toEqual({
      key: "subitem_field_changed", label: "When a subitem column changes",
      settings: [
        { key: "field_id", type: "subitem_field", label: "Subitem column", required: true },
        { key: "to", type: "value", label: "Changes to (optional)" },
      ],
      for_each_row: false, subitems: true, acts: false,
    });
    expect(entry(BASE, "tokens", "$ssh.output")).toEqual({ label: "What the last SSH command printed (stdout)", step: "ssh.send_command" });
  });
});

describe("the comparison itself", () => {
  it("allows a new trigger, a new step, a new token and a new record kind", () => {
    const now = copy();
    (now.triggers as Obj)["github.subitem_record_changed"] = { key: "github.subitem_record_changed", settings: [] };
    (now.actions as Obj)["github.comment"] = { key: "github.comment", settings: [] };
    (now.tokens as Obj)["$record.id"] = { label: "Record id" };
    ((now.providers as Obj).quickbooks as Obj).entities = { ...(((now.providers as Obj).quickbooks as Obj).entities as Obj), Payroll: { label: "Payroll" } };
    (now.providers as Obj).github = { label: "GitHub" };
    expect(regressions(BASE, now)).toEqual([]);
  });

  it("refuses a new setting on an existing step", () => {
    const now = copy();
    settings(now, "actions", "quickbooks.record_update").push({ key: "subitem", type: "toggle", label: "On the subitem" });
    expect(regressions(BASE, now)).toEqual(["actions.quickbooks.record_update: changed"]);
  });

  it("refuses a new setting type on an existing setting", () => {
    const now = copy();
    settings(now, "triggers", "scope.record_changed")[0].type = "subitem_record_column";
    expect(regressions(BASE, now)).toEqual(["triggers.scope.record_changed: changed"]);
  });

  it("refuses a new option on an existing setting", () => {
    const now = copy();
    (settings(now, "actions", "send_webhook").find((s) => s.key === "method")!.options as Json[]).push("HEAD");
    (settings(now, "actions", "move_to_board").find((s) => s.key === "columns")!.labels as Obj).replace = "Replace fields";
    expect(regressions(BASE, now)).toEqual(["actions.move_to_board: changed", "actions.send_webhook: changed"]);
  });

  it("refuses a new flag on an existing trigger, and a changed label", () => {
    const now = copy();
    entry(now, "triggers", "row_updated").subitems = true;
    entry(now, "actions", "slack.post_message").label = "Slack: send a message";
    expect(regressions(BASE, now)).toEqual(["triggers.row_updated: changed", "actions.slack.post_message: changed"]);
  });

  it("refuses a removed step, a removed token and a removed or changed record event", () => {
    const now = copy();
    delete (now.actions as Obj)["ssh.send_command"];
    delete (now.tokens as Obj)["$row.url"];
    const invoice = (((now.providers as Obj).quickbooks as Obj).entities as Obj).Invoice as Obj;
    delete (invoice.events as Obj).paid;
    (invoice.fields as Obj).total = { ...((invoice.fields as Obj).total as Obj), kind: "number" };
    expect(regressions(BASE, now)).toEqual([
      "actions.ssh.send_command: missing",
      "tokens.$row.url: missing",
      "providers.quickbooks.entities.Invoice.events.paid: missing",
      "providers.quickbooks.entities.Invoice.fields.total.kind: changed",
    ]);
  });
});
