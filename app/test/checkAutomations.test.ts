/** `checkAutomations` (src/automations/check.ts; github-integration-plan.md, section 7.1, step 4): a read-only check of
 *  every saved automation, as its creator, with the checks of a save. It lists the ones that fail, with ids, the trigger
 *  key and the reason, never a name, and it writes nothing. */
import { beforeEach, describe, expect, it } from "vitest";
import "../src/automations";
import { checkAutomations } from "../src/automations/check";
import "../src/integrations";
import { MEMBER, T0, WS, automation, board, connection, ctx, db, field, fresh, id, recordColumn, subitems } from "./integrationBaselineWorld";

let B: ReturnType<typeof board>;
let S: ReturnType<typeof subitems>;
const col: Record<string, string> = {};

beforeEach(() => {
  fresh();
  const qb = connection("quickbooks", "QuickBooks");
  const paddle = connection("paddle", "Paddle", { usable_by: "members" });
  B = board("Orders");
  S = subitems(B);
  col.invoice = recordColumn(B, qb, "Invoice", "Invoice").id;
  col.subscription = recordColumn(B, paddle, "Subscription", "Subscription").id;
  col.status = field(B, "Status", "record_field", { record_field_id: col.invoice, field: "status" }).id;
  col.subQty = field(S, "Qty", "number").id;
  col.subInvoice = recordColumn(S, qb, "Invoice", "Line invoice").id;
  automation(B, "Keep", { type: "quickbooks.record_changed", field_id: col.invoice, event: "any" }, [{ type: "add_comment", body: "x" }]);
  automation(B, "Add new", { type: "quickbooks.record_created", field_id: col.invoice }, [{ type: "quickbooks.record_item", field_id: col.invoice, group_by: "status" }]);
  automation(B, "Lines", { type: "field_changed", field_id: col.status, to: "Ready" }, [{ type: "quickbooks.record_create", field_id: col.invoice,
    values: { customer: "{Name}" }, lines: { source: "subitems", values: { item: "{Name}", quantity: "{Qty}" } } }]);
  automation(B, "Sub", { type: "subitem_field_changed", field_id: col.subQty }, [{ type: "set_subitem_field", field_id: col.subQty, value: "1" }]);
  automation(B, "Sub record", { type: "quickbooks.subitem_record_changed", field_id: col.subInvoice, event: "paid" },
    [{ type: "quickbooks.record_update", field_id: col.subInvoice, values: { memo: "Paid" } }, { type: "quickbooks.void_invoice", field_id: col.invoice }]);
  automation(B, "Branch", { type: "row_updated" }, [{ type: "branch", paths: [{ name: "A", conditions: [], actions: [{ type: "add_comment", body: "y" }] }] }]);
  automation(B, "Member on a members' connection", { type: "row_created" }, [{ type: "paddle.cancel_subscription", field_id: col.subscription }],
    { created_by: MEMBER });
  automation(B, "Made by the system", { type: "row_created" }, [{ type: "quickbooks.void_invoice", field_id: col.invoice }], { created_by: null });
});

/** Every row of the tables a check could touch, as text. */
const snapshot = () => JSON.stringify(["automation", "automation_run", "job", "_meta", "row", "field", "board", "integration_connection", "audit_event"]
  .map((t) => db.raw(`SELECT * FROM "${t}" ORDER BY rowid`)));

describe("checkAutomations", () => {
  it("lists nothing when every automation saves", () => {
    expect(checkAutomations(ctx())).toEqual([]);
  });

  it("lists the ones a save refuses now, with ids, the trigger and the reason, and no name", () => {
    const fine = automation(B, "Secret name 1", { type: "row_created" }, [{ type: "quickbooks.record_update", field_id: col.invoice, values: { memo: "x" } }]);
    const byMember = automation(B, "Secret name 2", { type: "row_created" }, [{ type: "quickbooks.void_invoice", field_id: col.invoice }], { created_by: MEMBER });
    const unknown = automation(B, "Secret name 3", { type: "nosuch.subitem_record_changed", field_id: col.subInvoice }, [{ type: "add_comment", body: "x" }]);
    const subOutside = automation(B, "Secret name 4", { type: "row_updated" }, [{ type: "quickbooks.record_update", field_id: col.subInvoice, values: { memo: "x" } }]);
    const gone = id();
    db.insert("board", { id: gone, workspace_id: WS, name: "Gone", kind: "board", position: 99, created_at: T0, updated_at: T0 });
    const orphan = automation({ id: gone }, "Secret name 5", { type: "row_created" }, [{ type: "add_comment", body: "x" }]);
    db.run("PRAGMA foreign_keys = OFF");
    db.run("DELETE FROM board WHERE id = ?", gone);
    db.run("PRAGMA foreign_keys = ON");
    db.run("DELETE FROM field WHERE id = ?", col.subscription);
    const before = snapshot();
    const got = checkAutomations(ctx());
    expect(snapshot()).toBe(before);
    expect(JSON.stringify(got)).not.toContain("Secret name");
    expect(got.map(({ id: aid, ...rest }) => [aid, rest])).toEqual([
      [db.value("SELECT id FROM automation WHERE name = 'Member on a members'' connection'"), { board_id: B.id, trigger: "row_created", kind: "Invalid",
        reason: "'Record column': choose an integration record column on this board" }],
      [byMember, { board_id: B.id, trigger: "row_created", kind: "Forbidden", reason: "Only workspace admins can use the “QuickBooks” connection" }],
      [unknown, { board_id: B.id, trigger: "nosuch.subitem_record_changed", kind: "Invalid", reason: "Choose a trigger" }],
      [subOutside, { board_id: B.id, trigger: "row_updated", kind: "Invalid", reason: "'Record column': choose an integration record column on this board" }],
      [orphan, { board_id: gone, trigger: "row_created", kind: "Error", reason: "The board no longer exists" }],
    ]);
    expect(got.map((p) => p.id)).not.toContain(fine);
  });

  it("writes nothing", () => {
    const before = snapshot();
    const writes = db.writes;
    checkAutomations(ctx());
    expect(db.writes).toBe(writes);
    expect(snapshot()).toBe(before);
  });
});
