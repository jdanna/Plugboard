import { beforeAll, describe, expect, it } from "vitest";
import { registerFieldTypes } from "../fields/types";
import { GROUPS_COLUMN, NONE_COLUMN, type Board, type Meta, type Row } from "../lib/types";
import { afterLast, groupCards, kanbanGroupFields, kanbanSettings } from "./kanbanFields";

beforeAll(() => registerFieldTypes({ field_types: [
  { key: "single_select", groupable: ["table", "kanban"] }, { key: "text", groupable: [] }, { key: "record_field", groupable: [] },
] } as unknown as Meta));

const status = { id: "s", name: "Status", type: "single_select", is_primary: false, config: { options: [{ id: "a", label: "A" }, { id: "b", label: "B" }] } };
const name = { id: "n", name: "Name", type: "text", is_primary: true, config: {} };
const groups = [{ id: "g1", name: "Now", color: "blue" }, { id: "g2", name: "Next", color: null }, { id: "g3", name: "Later", color: null }];
const board = (fields: unknown[]) => ({ id: "b", fields, groups }) as unknown as Board;
const row = (id: string, position: number) => ({ id, position }) as unknown as Row;

describe("kanbanSettings", () => {
  it("groups by the first single-select column by default", () => {
    const s = kanbanSettings(board([name, status]), {});
    expect(s.byGroups).toBe(false);
    expect(s.field?.id).toBe("s");
    expect(s.columns).toEqual(["a", "b", NONE_COLUMN]);
  });

  it("uses the board's groups when the view asks for them", () => {
    const s = kanbanSettings(board([name, status]), { kanban: { field_id: GROUPS_COLUMN } });
    expect(s.byGroups).toBe(true);
    expect(s.field).toBeUndefined();
    expect(s.columns).toEqual(["g1", "g2", "g3"]);
    expect(s.options[0]).toEqual({ id: "g1", label: "Now", color: "blue" });
    // No column is the grouping column, so cards can show Status.
    expect(s.cardable.map((f) => f.id)).toEqual(["s"]);
  });

  it("uses the board's groups when the board has no column to group by", () => {
    expect(kanbanSettings(board([name]), {}).byGroups).toBe(true);
  });

  it("keeps the view's order of groups, hides only the hidden ones and shows a new group last", () => {
    const s = kanbanSettings(board([name]), { kanban: { field_id: GROUPS_COLUMN, columns: ["g3", "g1", "gone"], hidden_columns: ["g1"] } });
    expect(s.columns).toEqual(["g3", "g2"]);
  });

  const remote = { id: "r", name: "Invoice status", type: "record_field", is_primary: false,
    config: { value_type: "status", statuses: [{ label: "Open", color: "blue" }, { label: "Paid", color: "green" }] } };
  const remoteText = { id: "t", name: "Invoice number", type: "record_field", is_primary: false, config: { value_type: "text" } };

  it("groups by an integration status field that the view names, read-only", () => {
    const s = kanbanSettings(board([name, status, remote]), { kanban: { field_id: "r" } });
    expect(s.field?.id).toBe("r");
    expect(s.readOnly).toBe(true);
    expect(s.options).toEqual([{ id: "Open", label: "Open", color: "blue" }, { id: "Paid", label: "Paid", color: "green" }]);
    expect(s.columns).toEqual(["Open", "Paid", NONE_COLUMN]);
    expect(s.cardable.map((f) => f.id)).toEqual(["s"]);
  });

  it("does not change a view without a saved column to an integration status field", () => {
    expect(kanbanSettings(board([name, remote, status]), {}).field?.id).toBe("s");
    const s = kanbanSettings(board([name, remote]), {});
    expect(s.byGroups).toBe(true);
    expect(s.readOnly).toBe(false);
  });

  it("lists the single selects first, then the status fields, and no other integration field", () => {
    expect(kanbanGroupFields(board([name, remote, remoteText, status])).map((f) => f.id)).toEqual(["s", "r"]);
    expect(kanbanSettings(board([name, remoteText]), { kanban: { field_id: "t" } }).byGroups).toBe(true);
  });

  it("writes a single select's values", () => {
    expect(kanbanSettings(board([name, status]), {}).readOnly).toBe(false);
  });

  it("shows only the listed options of a column", () => {
    expect(kanbanSettings(board([name, status]), { kanban: { field_id: "s", columns: ["b"] } }).columns).toEqual(["b"]);
  });
});

describe("cards of a group", () => {
  it("come in board order unless the view sorts", () => {
    const rows = [row("1", 3), row("2", 1), row("3", 2)];
    expect(groupCards(rows, false).map((r) => r.id)).toEqual(["2", "3", "1"]);
    expect(groupCards(rows, true)).toBe(rows);
  });
  it("a moved card goes after the last", () => {
    expect(afterLast([row("1", 3), row("2", 7.5)])).toBe(8.5);
    expect(afterLast([])).toBe(1);
  });
});
