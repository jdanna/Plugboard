/** Limits of select columns (audit GAPC-7, decision 21): option ids, labels and counts. A limit never makes a saved
 *  config invalid: only a new save over it fails. */
import { describe, expect, it } from "vitest";
import { type ConfigContext, FieldConfigError, FieldValueError, fieldType } from "../src/fields";
import { MAX_OPTIONS, MAX_OPTION_LABEL, MultiSelectField, SingleSelectField } from "../src/fields/select";
import type { Field } from "../src/models";

const ctxOf = (previous: Record<string, unknown> | null = null) => ({ previous }) as unknown as ConfigContext;
const prep = (options: unknown[], previous: Record<string, unknown> | null = null) =>
  SingleSelectField.prepareConfig({ options }, ctxOf(previous)).options as { id: string; label: string; color: string }[];
const column = (options: unknown[]) =>
  fieldType({ id: "f1", board_id: "b1", name: "Status", type: "single_select", config: { options, auto_create: true } } as unknown as Field) as SingleSelectField;

describe("select option ids (GAPC-7)", () => {
  it("refuses the same id twice", () => {
    expect(() => prep([{ id: "x", label: "A" }, { id: "x", label: "B" }])).toThrow(FieldConfigError);
    expect(() => prep([{ id: "x", label: "A" }, { id: "x", label: "B" }])).toThrow("Duplicate option id 'x'");
  });

  it("gives an id that is not a short string of letters, digits, _ or - a new one", () => {
    const out = prep([{ id: 5, label: "Five" }, { id: "a b", label: "Space" }, { id: "x".repeat(65), label: "Long" }, { label: "None" }, { id: "ok_1-A", label: "Ok" }]);
    for (const o of out.slice(0, 4)) expect(o.id).toMatch(/^opt_[0-9a-f]{8}$/);
    expect(out[4].id).toBe("ok_1-A");
    expect(new Set(out.map((o) => o.id)).size).toBe(5);
  });

  it("keeps the ids, the duplicates and the colors that the column had before", () => {
    const before = [{ id: "a.b", label: "A", color: "magenta" }, { id: "x", label: "B", color: "red" }, { id: "x", label: "C", color: "blue" }];
    const out = prep(before, { options: before });
    expect(out.map((o) => o.id)).toEqual(["a.b", "x", "x"]);
    expect(out[0].color).toBe("magenta");
    // A new duplicate of an id held once before is refused.
    expect(() => prep([...before, { id: "a.b", label: "D" }], { options: before })).toThrow("Duplicate option id 'a.b'");
  });

  it("takes a color only from the palette or as #rrggbb", () => {
    const out = prep([{ label: "A", color: "red" }, { label: "B", color: "#12abEF" }, { label: "C", color: "url(x)" }]);
    expect(out.map((o) => o.color)).toEqual(["red", "#12abEF", "violet"]);
  });

  it("a write of a label stores the id of that option, and its cell shows it", () => {
    const col = column(prep([{ id: "x", label: "A" }, { id: "y", label: "B" }]));
    expect(col.resolveOption("B", true)).toBe("y");
  });
});

describe("select option limits (GAPC-7, decision 21)", () => {
  const many = (n: number, prefix = "o") => Array.from({ length: n }, (_, i) => ({ label: `${prefix}${i}` }));
  /** A config saved before the limits: options with ids, as stored. */
  const stored = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `opt_${i}`, label: `o${i}`, color: "teal" }));

  it("refuses a new label over 200 characters and a list over 1,000 options", () => {
    expect(prep([{ label: "x".repeat(MAX_OPTION_LABEL) }])).toHaveLength(1);
    expect(() => prep([{ label: "x".repeat(MAX_OPTION_LABEL + 1) }])).toThrow(`at most ${MAX_OPTION_LABEL} characters`);
    expect(prep(many(MAX_OPTIONS))).toHaveLength(MAX_OPTIONS);
    expect(() => prep(many(MAX_OPTIONS + 1))).toThrow("at most 1,000 options");
  });

  it("lets a saved config over the limits be saved again, and refuses only what grows past them", () => {
    const long = { id: "l", label: "y".repeat(500) };
    const saved = [long, ...stored(MAX_OPTIONS + 5)];
    expect(prep(saved, { options: saved })).toHaveLength(MAX_OPTIONS + 6);
    // One option fewer passes; one more fails.
    expect(prep(saved.slice(1), { options: saved })).toHaveLength(MAX_OPTIONS + 5);
    expect(() => prep([...saved, { label: "new" }], { options: saved })).toThrow("at most 1,000 options");
    // A new long label next to the kept one fails.
    expect(() => prep([...saved.slice(1), { label: "z".repeat(300) }], { options: saved })).toThrow("at most 200 characters");
  });

  it("a type change between single and multi select keeps an over-limit list", () => {
    const saved = stored(MAX_OPTIONS + 2);
    const carried = MultiSelectField.carryConfig(SingleSelectField, { options: saved }, {});
    expect((MultiSelectField.prepareConfig(carried, ctxOf({ options: saved })).options as unknown[]).length).toBe(MAX_OPTIONS + 2);
  });

  it("a write does not make an option over the limits", () => {
    const col = column([]);
    expect(() => col.resolveOption("x".repeat(MAX_OPTION_LABEL + 1), true)).toThrow(FieldValueError);
    expect(col.options).toHaveLength(0);
    const full = column(prep(many(MAX_OPTIONS)));
    expect(() => full.resolveOption("one more", true)).toThrow(FieldValueError);
    expect(full.resolveOption("o5", true)).toBe(full.options[5].id);
  });
});
