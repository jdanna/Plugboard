import { describe, expect, it } from "vitest";
import { columnToken, displayExpression, newTileId, presetTile, PRESETS, skippedNote, tileText, tokens } from "./formulaTiles";
import { isReady, readsRows, type SummaryWidget } from "./types";

const A = "11111111-1111-4111-8111-111111111111", B = "22222222-2222-4222-8222-222222222222", C = "33333333-3333-4333-8333-333333333333";
const orders = { id: "b1", name: "Orders", fields: [{ id: A, name: "Earnings" }, { id: B, name: "Order date" }] };
const clients = { id: "b2", name: "Clients", fields: [{ id: C, name: "Earnings" }] };

describe("column names in a formula", () => {
  it("finds the tokens outside quoted text", () => {
    expect(tokens('SUM({A}) & "{B}" & \'x\\\'{C}\' & { D }').map((t) => t[2])).toEqual(["A", "D"]);
    expect(tokens("SUM({A")).toEqual([]);
  });

  it("shows ids as names, with the board when a name is shared", () => {
    expect(displayExpression(`SUM({${A}}) / DAYS(LATEST({${B}}), EARLIEST({${B}}))`, [orders]))
      .toBe("SUM({Earnings}) / DAYS(LATEST({Order date}), EARLIEST({Order date}))");
    expect(displayExpression(`SUM({${A}}) + SUM({${C}})`, [orders, clients])).toBe("SUM({Orders::Earnings}) + SUM({Clients::Earnings})");
    // Typed text and the id of a deleted column stay as they are.
    expect(displayExpression("SUM({Earnings})", [orders])).toBe("SUM({Earnings})");
    expect(displayExpression(`SUM({${C}})`, [orders])).toBe(`SUM({${C}})`);
    expect(displayExpression(`"{${A}}"`, [orders])).toBe(`"{${A}}"`);
  });

  it("gives the token to type for a column", () => {
    expect(columnToken(orders, orders.fields[1], [orders, clients])).toBe("{Order date}");
    expect(columnToken(orders, orders.fields[0], [orders, clients])).toBe("{Orders::Earnings}");
    expect(columnToken(orders, orders.fields[0], [orders])).toBe("{Earnings}");
  });
});

describe("ready-made formulas", () => {
  it("the owner's example: earned per week and per month", () => {
    const week = presetTile("per_week", { number: "{Earnings}", date: "{Order date}" });
    expect(week.expression).toBe("SUM({Earnings}) / MAX(1, DAYS(LATEST({Order date}), EARLIEST({Order date})) + 1) * 7");
    expect(presetTile("per_month", { number: "{Earnings}", date: "{Order date}" }).expression).toContain("* 30.4375");
  });

  it("average per item and share of total", () => {
    expect(presetTile("per_item", { number: "{Earnings}" }).expression).toBe("SUM({Earnings}) / MAX(1, COUNTROWS({Earnings}))");
    const share = presetTile("share", { number: "{Earnings}", match: "{Status}", equals: 'Paid "now"' });
    expect(share.expression).toBe('SUMIF({Status} = "Paid \\"now\\"", {Earnings}) / SUM({Earnings}) * 100');
    expect(share.suffix).toBe("%");
    expect(PRESETS.map((p) => p.key)).toEqual(["per_week", "per_month", "per_item", "share"]);
  });
});

describe("the text of an answer", () => {
  const n = (value: number) => ({ id: "a", ok: true, type: "number" as const, value });
  it("formats numbers with the tile's decimals, prefix and suffix", () => {
    expect(tileText(n(1234.5), { decimals: 2, prefix: "$" })).toBe(`$${(1234.5).toLocaleString(undefined, { minimumFractionDigits: 2 })}`);
    expect(tileText(n(64.2857), { decimals: 1, suffix: "%" })).toBe(`${(64.3).toLocaleString(undefined, { minimumFractionDigits: 1 })}%`);
    // Without decimals: at most two.
    expect(tileText(n(116.666666), {})).toBe((116.67).toLocaleString());
    expect(tileText(n(350), {})).toBe("350");
  });

  it("shows text, yes or no, and a dash for nothing", () => {
    expect(tileText({ id: "a", ok: true, type: "text", value: "Good" }, { prefix: "→ " })).toBe("→ Good");
    expect(tileText({ id: "a", ok: true, type: "boolean", value: false }, {})).toBe("No");
    expect(tileText({ id: "a", ok: true, type: "blank", value: null }, {})).toBeNull();
    expect(tileText({ id: "a", ok: false, error: "x" }, {})).toBeNull();
    expect(tileText({ id: "a", ok: true, type: "date", value: "2026-03-01" }, {})).toMatch(/2026|26/);
  });

  it("tells how many items were left out", () => {
    expect(skippedNote(1)).toBe("1 item was left out: its value is in error.");
    expect(skippedNote(3)).toBe("3 items were left out: their value is in error.");
  });

  it("makes ids that the widget does not have yet", () => {
    const a = newTileId([]);
    expect(newTileId([a])).not.toBe(a);
  });
});

describe("a summary widget with formula tiles", () => {
  const base = { id: "w", type: "summary", w: 4, h: 4 } as const;
  it("is ready with only formula tiles, and not with an empty formula", () => {
    const only: SummaryWidget = { ...base, sources: [{ board_id: "b1", fields: [] }], formulas: [{ id: "a", label: "", expression: "COUNTROWS()" }] };
    expect(isReady(only)).toBe(true);
    expect(isReady({ ...only, formulas: [{ id: "a", label: "", expression: " " }] })).toBe(false);
    expect(isReady({ ...only, formulas: [] })).toBe(false);
    expect(isReady({ ...base, sources: [{ board_id: "b1", fields: ["$count"] }] })).toBe(true);
    expect(isReady({ ...base, sources: [], formulas: only.formulas })).toBe(false);
  });

  it("loads no rows for a board without a column tile", () => {
    const w: SummaryWidget = { ...base, sources: [{ board_id: "b1", fields: [] }, { board_id: "b2", fields: ["$count"] }] };
    expect(readsRows(w, w.sources[0])).toBe(false);
    expect(readsRows(w, w.sources[1])).toBe(true);
    expect(readsRows({ id: "c", type: "chart", w: 4, h: 4, sources: [{ board_id: "b1" }], chart: "bar" }, { board_id: "b1" })).toBe(true);
  });
});

import { searchFunctions, splitDoc } from "../board/FormulaInput";

describe("the function list", () => {
  const groups = [{ title: "Totals", functions: [{ name: "SUM", doc: "SUM(value) – the total over all items" }] },
    { title: "Functions", functions: [{ name: "TODAY", doc: "TODAY()" }, { name: "TODATE", doc: "TODATE(text) – read a date from text" }] }];
  it("splits a doc into the call and the description", () => {
    expect(splitDoc("SUM(value) – the total over all items")).toEqual({ call: "SUM(value)", about: "the total over all items" });
    expect(splitDoc("TODAY()")).toEqual({ call: "TODAY()", about: "" });
  });
  it("searches names and descriptions, every word", () => {
    expect(searchFunctions(groups, "")).toBe(groups);
    expect(searchFunctions(groups, "date text").map((g) => g.functions.map((f) => f.name))).toEqual([["TODATE"]]);
    expect(searchFunctions(groups, "tod").flatMap((g) => g.functions).length).toBe(2);
    expect(searchFunctions(groups, "zzz")).toEqual([]);
  });
});

import { refreshNote } from "../lib/integrations";

describe("the note of a record column's refresh", () => {
  const base = { started: true, total: 250, done: 0, batch: 100, gap_seconds: 90 };
  it("names the count and the time", () => {
    expect(refreshNote(base, "GitHub")).toBe("Reading 250 records from GitHub again. It takes about 3 minutes.");
    expect(refreshNote({ ...base, total: 1 }, "GitHub")).toBe("Reading 1 record from GitHub again. It takes a moment.");
    expect(refreshNote({ ...base, total: 0 }, "GitHub")).toBe("No item of this column links a record");
    expect(refreshNote({ ...base, started: false, done: 100 }, "GitHub")).toBe("A refresh of this column runs already (100 of 250 records). It takes about 2 minutes.");
  });
});
