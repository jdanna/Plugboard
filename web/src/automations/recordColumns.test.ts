import { describe, expect, it } from "vitest";
import type { Board, Field, StepMeta } from "../lib/types";
import { groupedColumns, namedRecordColumn, readsSubitemColumns, takesSubitemRecords } from "./recordColumns";

const step = (key: string, settings: Record<string, unknown>[]) => ({ key, label: key, description: "", settings }) as unknown as StepMeta;
const update = step("quickbooks.record_update", [{ key: "field_id", type: "record_column", provider: "quickbooks", writes: true }, { key: "values", type: "remote_values" }]);
const item = step("quickbooks.record_item", [{ key: "field_id", type: "record_column", provider: "quickbooks" }]);
const comment = step("add_comment", [{ key: "body", type: "template_long" }]);
const slack = step("slack.post_message", [{ key: "connection_id", type: "integration", provider: "slack" }]);
const subTrigger = step("quickbooks.subitem_record_changed", [{ key: "field_id", type: "subitem_record_column", provider: "quickbooks" },
  { key: "event", type: "record_event", record_key: "field_id" }]);
const itemTrigger = step("quickbooks.record_changed", [{ key: "field_id", type: "record_column", provider: "quickbooks" }]);
const meta = { actions: [update, item, comment, slack], triggers: [subTrigger, itemTrigger] };

const col = (id: string, name: string, board: string) => ({ id, name, board_id: board, type: "record", config: {} }) as unknown as Field;
const inv = col("f1", "Invoice", "b"), line = col("f2", "Line invoice", "s");
const board = { fields: [inv], subitems_board: { fields: [line] } } as unknown as Board;

describe("record columns of subitems in automations (F11, F12)", () => {
  it("a remote step takes a subitem's record column only in an automation that a subitem starts", () => {
    expect(takesSubitemRecords(update, true)).toBe(true);
    expect(takesSubitemRecords(update, false)).toBe(false);
  });

  it("record_item, steps without a record column and unknown steps never do", () => {
    expect(takesSubitemRecords(item, true)).toBe(false);
    expect(takesSubitemRecords(comment, true)).toBe(false);
    expect(takesSubitemRecords(slack, true)).toBe(false);
    expect(takesSubitemRecords(undefined, true)).toBe(false);
  });

  it("the subitem trigger reads its column on the subitems board; the item trigger does not", () => {
    expect(readsSubitemColumns(meta, "quickbooks.subitem_record_changed", false)).toBe(true);
    expect(readsSubitemColumns(meta, "quickbooks.record_changed", true)).toBe(false);
    expect(readsSubitemColumns(meta, "quickbooks.record_update", true)).toBe(true);
    expect(readsSubitemColumns(meta, "quickbooks.record_update", false)).toBe(false);
    expect(readsSubitemColumns(meta, "quickbooks.record_item", true)).toBe(false);
    expect(readsSubitemColumns(undefined, "quickbooks.record_update", true)).toBe(false);
  });

  it("finds the named column on the board first, then on the subitems board when allowed", () => {
    expect(namedRecordColumn(board, "f1", false)).toBe(inv);
    expect(namedRecordColumn(board, "f1", true)).toBe(inv);
    expect(namedRecordColumn(board, "f2", false)).toBeUndefined();
    expect(namedRecordColumn(board, "f2", true)).toBe(line);
    expect(namedRecordColumn({ fields: [inv], subitems_board: null } as unknown as Board, "f2", true)).toBeUndefined();
  });

  it("lists the columns in two groups, Item and Subitem, leaving out an empty group", () => {
    const label = (f: Field) => f.name;
    expect(groupedColumns([inv], null, label)).toEqual([{ value: "f1", label: "Invoice" }]);
    expect(groupedColumns([inv], [line], label)).toEqual([
      { value: "__group_item", label: "Item", disabled: true, heading: true },
      { value: "f1", label: "Invoice" },
      { value: "__group_subitem", label: "Subitem", disabled: true, heading: true },
      { value: "f2", label: "Line invoice" },
    ]);
    expect(groupedColumns([], [line], label)).toEqual([
      { value: "__group_subitem", label: "Subitem", disabled: true, heading: true },
      { value: "f2", label: "Line invoice" },
    ]);
    expect(groupedColumns([inv], [], label)).toEqual([
      { value: "__group_item", label: "Item", disabled: true, heading: true },
      { value: "f1", label: "Invoice" },
    ]);
  });
});
