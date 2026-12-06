import { beforeAll, describe, expect, it } from "vitest";
import { canGroupBy } from "../fields/groups";
import { registerFieldTypes } from "../fields/types";
import type { Meta } from "../lib/types";
import type { Field, Row } from "../lib/types";
import { valueGrouping } from "./valueGroups";

const field = (type: string, config: Record<string, unknown> = {}) =>
  ({ id: "f", board_id: "b", name: "F", type, config, description: null, position: 1, width: 100, is_primary: false }) as Field;
const row = (id: string, value: unknown) => ({ id, values: { f: value } }) as unknown as Row;
const ids = (g: ReturnType<typeof valueGrouping>) => Object.fromEntries(g.groups.map((x) => [x.name, g.rows.get(x.id)!.map((r) => r.id)]));
const members = [{ id: "u1", name: "Zoe" }, { id: "u2", name: "Al" }] as never[];

describe("valueGrouping", () => {
  it("groups single selects in option order, skipping empty options, no value last", () => {
    const f = field("single_select", { options: [{ id: "a", label: "A" }, { id: "b", label: "B" }, { id: "c", label: "C" }] });
    const g = valueGrouping(f, [row("1", "c"), row("2", null), row("3", "a"), row("4", "gone")], []);
    expect(ids(g)).toEqual({ A: ["3"], C: ["1"], "No value": ["2", "4"] });
    expect(g.moveValue(row("1", "c"), "value:c", "value:a")).toBe("a");
    expect(g.moveValue(row("1", "c"), "value:c", "value:none")).toBe(null);
    expect(g.moveValue(row("1", "c"), "value:c", "value:c")).toBeUndefined();
  });

  it("shows multi-valued rows in each group and swaps one value on a move", () => {
    const f = field("multi_select", { options: [{ id: "a", label: "A" }, { id: "b", label: "B" }, { id: "c", label: "C" }] });
    const g = valueGrouping(f, [row("1", ["a", "b"]), row("2", [])], []);
    expect(ids(g)).toEqual({ A: ["1"], B: ["1"], "No value": ["2"] });
    expect(g.moveValue(row("1", ["a", "b"]), "value:a", "value:c")).toEqual(["b", "c"]);
    expect(g.moveValue(row("1", ["a", "b"]), "value:a", "value:b")).toEqual(["b"]);
    expect(g.moveValue(row("2", null), "value:none", "value:a")).toEqual(["a"]);
  });

  it("orders people by name and keeps unknown ids", () => {
    const g = valueGrouping(field("people"), [row("1", ["u1"]), row("2", ["u2", "u9"]), row("3", null)], members);
    expect(ids(g)).toEqual({ Al: ["2"], Zoe: ["1"], "Former member": ["2"], "No one": ["3"] });
  });

  it("groups checkboxes and ratings", () => {
    const c = valueGrouping(field("checkbox"), [row("1", true), row("2", null)], []);
    expect(ids(c)).toEqual({ Checked: ["1"], "Not checked": ["2"] });
    expect(c.moveValue(row("1", true), "value:true", "value:false")).toBe(null);
    const r = valueGrouping(field("rating", { max: 5 }), [row("1", 2), row("2", 5), row("3", null)], []);
    expect(ids(r)).toEqual({ "5 stars": ["2"], "2 stars": ["1"], "No rating": ["3"] });
    expect(r.moveValue(row("1", 2), "value:2", "value:5")).toBe(5);
  });

  describe("columns showing values from elsewhere", () => {
    beforeAll(() => registerFieldTypes({ field_types: [
      { key: "single_select", groupable: ["table", "kanban"] }, { key: "reference", computed: true, groupable: [] },
      { key: "record_field", computed: true, groupable: [] }, { key: "text", groupable: [] },
    ] } as unknown as Meta));
    const status = { ...field("single_select", { options: [{ id: "a", label: "Doing", color: "blue" }, { id: "b", label: "Done", color: "green" }] }), id: "s" };
    const remote = { ...field("record_field", { value_type: "status", statuses: [{ label: "Paid", color: "green" }, { label: "Overdue", color: "red" }] }), id: "q" };
    const pool = new Map([status, remote, { ...field("text"), id: "t" }].map((f) => [f.id, f]));
    const lookup = (id: string) => pool.get(id);

    it("offers References listing a single select or a status lookup, and status lookups", () => {
      expect(canGroupBy(field("reference", { target_field_id: "s" }), lookup)).toBe(true);
      expect(canGroupBy(field("reference", { target_field_id: "q", aggregate: "first" }), lookup)).toBe(true);
      expect(canGroupBy(field("reference", { target_field_id: "s", aggregate: "count" }), lookup)).toBe(false);
      expect(canGroupBy(field("reference", { target_field_id: "t" }), lookup)).toBe(false);
      expect(canGroupBy(remote, lookup)).toBe(true);
      expect(canGroupBy(field("record_field", { value_type: "text" }), lookup)).toBe(false);
    });

    it("groups a Reference by its items' options, in each of a row's, and never writes", () => {
      const g = valueGrouping(field("reference", { target_field_id: "s" }), [row("1", ["a", "b", "a"]), row("2", ["b", null]), row("3", []), row("4", null)], [], lookup);
      expect(ids(g)).toEqual({ Doing: ["1"], Done: ["1", "2"], "No value": ["3", "4"] });
      expect(g.groups.map((x) => x.color)).toEqual(["blue", "green", "slate"]);
      expect(g.readOnly).toBe(true);
      expect(g.moveValue(row("2", ["b"]), "value:b", "value:a")).toBeUndefined();
      expect(g.moveValue(row("2", ["b"]), "value:b", "value:none")).toBeUndefined();
      const first = valueGrouping(field("reference", { target_field_id: "q", aggregate: "first" }), [row("1", "Overdue"), row("2", null)], [], lookup);
      expect(ids(first)).toEqual({ Overdue: ["1"], "No value": ["2"] });
    });

    it("groups a status lookup in the service's order, statuses it added since after", () => {
      const g = valueGrouping({ ...remote, id: "f" }, [row("1", "Overdue"), row("2", "Paid"), row("3", "Voided"), row("4", null)], []);
      expect(ids(g)).toEqual({ Paid: ["2"], Overdue: ["1"], Voided: ["3"], "No value": ["4"] });
      expect(g.groups.map((x) => x.value)).toEqual([null, null, null, null]);
      expect(g.moveValue(row("1", "Overdue"), "value:Overdue", "value:Paid")).toBeUndefined();
    });
  });
});
