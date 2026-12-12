/** Formula tiles over real boards (src/services/tiles.ts): the read through SQL must agree with the all-JS read, and the
 *  filters, the search, the reader's gate, the limits and the kept answers must hold. */
import { describe, expect, it } from "vitest";
import { rowQuery } from "../src/api/routes/rows";
import type { Board, Row } from "../src/models";
import { RowGate } from "../src/services/access";
import { actor } from "../src/services/actor";
import { backfill } from "../src/services/computed";
import { DataGraph } from "../src/services/graph";
import { Visibility } from "../src/services/access";
import { WidgetsIn, cleanWidgets } from "../src/services/layouts";
import * as pl from "../src/services/publicLinks";
import type { PublicLink } from "../src/models";
import { type TileRequest, type TileResult, MAX_TILES, checkTiles, evaluateTiles, normalizeTileExpression } from "../src/services/tiles";
import { T0, type World, addRow, board, ctx, db, field, seed, uid } from "./rowQueryWorld";

const SYSTEM = actor({ type: "system" });
const member = (w: World, i = 0) => actor({ type: "user", user_id: w.users[i] });

function ask(w: World, expressions: string[], extra: Partial<TileRequest> = {}, opts: Parameters<typeof evaluateTiles>[4] = {}, who = SYSTEM) {
  const req: TileRequest = { sources: [{ board_id: w.main.id }], tiles: expressions.map((expression, i) => ({ id: `t${i}`, expression })), ...extra };
  return evaluateTiles(ctx, who, w.ws, req, opts);
}
const one = (w: World, expression: string, extra: Partial<TileRequest> = {}, opts: Parameters<typeof evaluateTiles>[4] = {}): TileResult =>
  ask(w, [expression], extra, opts).answer.results[0];

/** The matching rows with their values, read by the all-JS row query. */
function reference(b: Board, q: { filters?: Record<string, unknown>[]; q?: string } = {}, gate: RowGate | null = null): { g: DataGraph; rows: Row[] } {
  const [rows, , g] = rowQuery(ctx, b, q, gate, { useSql: false });
  return { g, rows };
}

const FORMULAS = (w: World): string[] => [
  `SUM({${w.f.value}})`, `AVG({${w.f.value}})`, `MEDIAN({${w.f.value}})`, `MIN({${w.f.value}})`, `MAX({${w.f.value}})`,
  `COUNT({${w.f.name}})`, `COUNTROWS()`, `COUNTUNIQUE({${w.f.status}})`, `COUNTUNIQUE({${w.f.tags}})`, `COUNTUNIQUE({${w.f.owner}})`,
  `EARLIEST({${w.f.due}})`, `LATEST({${w.f.due}})`, `EARLIEST({${w.f.at}})`, `LATEST({${w.f.created}})`,
  `SUM({${w.f.value}} * {${w.f.rating}})`, `SUM({${w.f.weighted}})`, `SUM({${w.f.broken}})`, `SUM({${w.f.clientSize}})`, `SUM({${w.f.subHours}})`,
  `SUMIF({${w.f.status}} = "Done", {${w.f.value}})`, `COUNTIF({${w.f.done}})`, `AVGIF({${w.f.rating}} >= 3, {${w.f.value}})`,
  `COUNTIF(CONTAINS({${w.f.label}}, "acme"))`, `COUNT({${w.f.industry}})`, `COUNTUNIQUE({${w.f.creator}})`, `MAX({${w.f.id}})`, `SUM({${w.f.time}})`,
  `SUM({${w.f.value}}) / MAX(1, DAYS(LATEST({${w.f.due}}), EARLIEST({${w.f.due}})) + 1) * 7`,
  `COUNTIF({${w.f.email}} <> "") & " of " & COUNTROWS()`,
];

describe("formula tiles", () => {
  it("the read through SQL agrees with the all-JS read, for every column type", () => {
    const w = seed();
    const formulas = FORMULAS(w);
    for (const extra of [{}, { q: "acme" }, { filters: [{ field_id: w.f.status, op: "eq", value: w.opts.status[2].id }] },
      { filters: [{ field_id: w.f.value, op: "gt", value: 10 }], q: "a" }] as { filters?: Record<string, unknown>[]; q?: string }[]) {
      const sources = [{ board_id: w.main.id, filters: extra.filters }];
      for (let i = 0; i < formulas.length; i += MAX_TILES) {
        const part = formulas.slice(i, i + MAX_TILES);
        const sql = ask(w, part, { q: extra.q, sources });
        const js = ask(w, part, { q: extra.q, sources }, { useSql: false });
        expect(sql.answer, JSON.stringify(extra)).toEqual(js.answer);
        expect(sql.rows).toBe(js.rows);
        expect(sql.rows).toBeGreaterThan(0);
      }
    }
    // The cases are real answers, not errors on both sides.
    const all = ask(w, formulas.slice(0, MAX_TILES)).answer.results;
    expect(all.filter((r) => !r.ok)).toEqual([]);
  });

  it("gives the totals that the rows hold", () => {
    const w = seed();
    const { g, rows } = reference(w.main);
    const value = g.field(w.f.value)!, status = g.field(w.f.status)!;
    const nums = rows.map((r) => g.formulaValue(r, value) as number | null).filter((v): v is number => v !== null);
    const sum = nums.reduce((s, x) => s + x, 0);
    // The answer is a clean number: the noise of adding floats is rounded off, as in a formula column.
    const total = one(w, `SUM({${w.f.value}})`) as { ok: true; type: string; value: number };
    expect(total).toMatchObject({ id: "t0", ok: true, type: "number" });
    expect(total.value).toBeCloseTo(sum, 4);
    expect(one(w, "SUM({Value})")).toEqual(total);
    expect(one(w, "COUNTROWS()")).toMatchObject({ value: rows.length });
    expect(one(w, "COUNT({Value})")).toMatchObject({ value: nums.length });
    const done = rows.filter((r) => g.formulaValue(r, status) === "Done");
    expect(one(w, 'COUNTIF({Status} = "Done")')).toMatchObject({ value: done.length });
    expect((one(w, 'SUMIF({Status} = "Done", {Value})') as { value: number }).value)
      .toBeCloseTo(done.reduce((s, r) => s + ((g.formulaValue(r, value) as number | null) ?? 0), 0), 4);
    expect(one(w, "EARLIEST({Due})")).toEqual({ id: "t0", ok: true, type: "date", value: "2025-12-31" });
    expect(one(w, "LATEST({Due})")).toMatchObject({ type: "date", value: "2026-04-01" });
    expect(one(w, "DAYS(LATEST({Due}), EARLIEST({Due}))")).toMatchObject({ type: "number", value: 91 });
  });

  it("applies the source's filters and the search", () => {
    const w = seed();
    const filters = [{ field_id: w.f.status, op: "eq", value: w.opts.status[0].id }];
    const { rows } = reference(w.main, { filters, q: "acme" });
    expect(rows.length).toBeGreaterThan(0);
    const got = ask(w, ["COUNTROWS()"], { sources: [{ board_id: w.main.id, filters }], q: "ACME" });
    expect(got.answer.results[0]).toMatchObject({ value: rows.length });
    expect(got.rows).toBe(rows.length);
  });

  it("counts only the rows that a view-limited reader may see", () => {
    const w = seed();
    const view = [{ field_id: w.f.status, op: "eq", value: w.opts.status[1].id }];
    const gate = new RowGate(w.main, [view], false);
    const { rows } = reference(w.main, {}, gate);
    const access = () => ({ board: w.main, gate });
    for (const useSql of [true, false]) {
      const got = ask(w, ["COUNTROWS()", "SUM({Value})"], {}, { access, useSql });
      expect(got.answer.results[0]).toMatchObject({ value: rows.length });
      expect(got.rows).toBe(rows.length);
    }
    // A reader with no view sees no row.
    const none = ask(w, ["COUNTROWS()"], {}, { access: () => ({ board: w.main, gate: new RowGate(w.main, [], false) }) });
    expect(none.answer.results[0]).toMatchObject({ value: 0 });
  });

  it("leaves an item in error out and tells how many", () => {
    const w = seed();
    const { g, rows } = reference(w.main);
    // {Broken} is in error for every item.
    expect(one(w, "SUM({Broken})")).toEqual({ id: "t0", ok: true, type: "number", value: 0, skipped: rows.length });
    expect(one(w, "SUM(IFERROR({Broken}, 1))")).toEqual({ id: "t0", ok: true, type: "number", value: rows.length });
    // One item with a formula in error: a division by an empty rating.
    const per = field(w.main, "Per star", "formula", { expression: `{${w.f.value}} / {${w.f.rating}}` });
    backfill(ctx, 60_000);
    const g2 = new DataGraph(ctx);
    g2.load(rows);
    const bad = rows.filter((r) => {
      const v = g2.value(r, g2.field(per)!);
      return Boolean(v && typeof v === "object" && "error" in (v as object));
    }).length;
    expect(bad).toBeGreaterThan(0);
    for (const useSql of [true, false]) expect(one(w, "SUM({Per star})", {}, { useSql })).toMatchObject({ ok: true, skipped: bad });
    void g;
  });

  it("leaves out an item whose text reads as inf or nan, or whose value overflows (DATA-8)", () => {
    const w = seed();
    const b = board(w.ws, "Sizes");
    const text = field(b, "Size text", "text");
    const num = field(b, "Big", "number");
    for (const [t, n] of [["12", 1], ["8", 2], ["Inf", 3], ["nan", 4], ["-infinity", 5]] as const) addRow(b, { [text]: t, [num]: n });
    backfill(ctx, 60_000);
    const sources = [{ board_id: b.id }];
    for (const useSql of [true, false]) {
      const r = ask(w, ["SUM(NUMBER({Size text}))", "MAX(NUMBER({Size text}))", "MEDIAN(NUMBER({Size text}))", "SUM({Big} * 1e308 * 10)", "SUM({Big})"],
        { sources }, { useSql }).answer.results;
      expect(r[0]).toEqual({ id: "t0", ok: true, type: "number", value: 20, skipped: 3 });
      expect(r[1]).toMatchObject({ ok: true, value: 12, skipped: 3 });
      expect(r[2]).toMatchObject({ ok: true, value: 10, skipped: 3 });
      expect(r[3]).toMatchObject({ ok: true, value: 0, skipped: 5 });
      expect(r[4]).toMatchObject({ ok: true, value: 15 });
    }
  });

  it("a write through a raw statement also ends a kept answer (DATA-9)", () => {
    const w = seed();
    const first = ask(w, ["COUNTROWS()"]);
    expect(ask(w, ["COUNTROWS()"]).rows).toBe(0);
    db.raw('UPDATE "row" SET deleted_at = ? WHERE id = ? RETURNING id', T0, w.rows[0]);
    const after = ask(w, ["COUNTROWS()"]);
    expect(after.rows).toBeGreaterThan(0);
    expect((after.answer.results[0] as { value: number }).value).toBe((first.answer.results[0] as { value: number }).value - 1);
  });

  it("reads the rows without SQL in pages, with the same answers (DATA-6)", () => {
    const w = seed();
    // A column that reads the clock: scanValues cannot read it, so the rows load into graphs.
    field(w.main, "Age", "formula", { expression: `DAYS(TODAY(), {${w.f.due}})` });
    backfill(ctx, 60_000);
    const sources = [{ board_id: w.main.id }, { board_id: w.clients.id }];
    const formulas = ["SUM({Age})", "COUNT({Age})", `SUM({${w.f.value}})`, `SUM({${w.f.clientSize}})`, `COUNTUNIQUE({${w.f.owner}})`, `SUM({${w.f.subHours}})`,
      `SUM({${w.cf.size}})`, `MEDIAN({${w.f.weighted}})`, `LATEST({${w.f.due}})`];
    const whole = ask(w, formulas, { sources }, { useSql: false });
    for (const page of [1, 7, 50]) {
      const paged = ask(w, formulas, { sources }, { useSql: false, page });
      expect(paged.answer, `page ${page}`).toEqual(whole.answer);
      expect(paged.rows).toBe(whole.rows);
      expect(ask(w, formulas, { sources }, { page }).answer).toEqual(whole.answer);
    }
    expect(whole.answer.results.filter((r) => !r.ok)).toEqual([]);
  });

  it("refuses a formula with its own message and still answers the others", () => {
    const w = seed();
    const r = ask(w, ["{Value} * 2", "SUM({Value}", "SUM({Nope})", "NOPE(1)", "SUM({Value}) / (COUNTROWS() - COUNTROWS())", "COUNTROWS()", "",
      "SUM({$row.number})"]).answer.results;
    expect(r[0]).toEqual({ id: "t0", ok: false, error: "Put {Value} inside SUM(), AVG(), EARLIEST() or another total function" });
    expect(r[1].ok).toBe(false);
    expect(r[2]).toMatchObject({ ok: false, error: "Unknown column {Nope}" });
    expect(r[3]).toMatchObject({ ok: false, error: "Unknown function NOPE()" });
    expect(r[4]).toMatchObject({ ok: false, error: "Division by zero" });
    expect(r[5]).toMatchObject({ ok: true, type: "number" });
    expect(r[6]).toMatchObject({ ok: false, error: "The formula is empty" });
    expect(r[7]).toMatchObject({ ok: false, error: "Unknown column {$row.number}" });
  });

  it("says that a column was deleted", () => {
    const w = seed();
    const gone = uid();
    expect(one(w, `SUM({${gone}})`)).toEqual({ id: "t0", ok: false, error: "A column of this formula was deleted" });
    // A column of a board that is not a source of the widget is not readable either.
    expect(ask(w, [`SUM({${w.cf.size}})`]).answer.results[0]).toMatchObject({ ok: false, error: "A column of this formula was deleted" });
  });

  it("reads two boards of one workspace in one formula", () => {
    const w = seed();
    const sources = [{ board_id: w.main.id }, { board_id: w.clients.id }];
    const deals = reference(w.main).rows.length, clients = reference(w.clients).rows.length;
    const got = ask(w, [`COUNTROWS({${w.f.value}}) + COUNTROWS({${w.cf.size}})`, "SUM({Size}) / COUNT({Value})", "COUNT({Name})",
      "COUNT({Deals::Name}) & \"/\" & COUNT({clients :: name})", `SUM({${w.f.value}} + {${w.cf.size}})`, "COUNTROWS()", "COUNT({Clients::Industry})"],
    { sources });
    const r = got.answer.results;
    expect(r[0]).toMatchObject({ value: deals + clients });
    expect(r[1]).toMatchObject({ ok: true, type: "number" });
    expect(r[2]).toMatchObject({ ok: false, error: "More than one column has the name {Name}. Write {Board name::Name}" });
    expect(r[3]).toMatchObject({ ok: true, type: "text" });
    expect(r[4]).toMatchObject({ ok: false, error: "SUM() reads columns of two boards. Use one total function for each board" });
    // Without a column, the first board of the widget.
    expect(r[5]).toMatchObject({ value: deals });
    expect(r[6]).toMatchObject({ ok: true });
    // Each board is read once.
    expect(got.rows).toBe(deals + clients);
  });

  it("refuses a board of another workspace, and a board that the person cannot see", () => {
    const w = seed();
    const other = uid();
    db.insert("workspace", { id: other, name: "Other", created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z" });
    db.insert("workspace_member", { id: uid(), workspace_id: other, user_id: w.users[0], role: "admin", created_at: "2026-01-01T00:00:00.000Z" });
    const far = board(other, "Far");
    const ff = field(far, "N", "number", {}, true);
    addRow(far, { [ff]: 5 });
    const who = member(w);
    // The person is a member of both workspaces. A formula still reads only the workspace of the request.
    expect(() => evaluateTiles(ctx, who, w.ws, { sources: [{ board_id: w.main.id }, { board_id: far.id }], tiles: [] })).toThrow("Board not found");
    expect(() => evaluateTiles(ctx, SYSTEM, w.ws, { sources: [{ board_id: far.id }], tiles: [{ id: "a", expression: "COUNTROWS()" }] })).toThrow("Board not found");
    expect(evaluateTiles(ctx, who, other, { sources: [{ board_id: far.id }], tiles: [{ id: "a", expression: "SUM({N})" }] }).answer.results[0])
      .toMatchObject({ value: 5 });
    // A person who is no member of the workspace.
    const stranger = uid();
    db.insert("user", { id: stranger, name: "Zed", email: "zed@x.test", emailVerified: 1, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" });
    expect(() => ask(w, ["COUNTROWS()"], {}, {}, actor({ type: "user", user_id: stranger }))).toThrow("Workspace not found");
    expect(ask(w, ["COUNTROWS()"], {}, {}, who).answer.results[0]).toMatchObject({ ok: true });
  });

  it("stops a request that needs too much work", () => {
    const w = seed();
    const tiles = ["SUM({Value} + 1 + 1 + 1)", "COUNTROWS()", "SUM({Size})"];
    const sources = [{ board_id: w.main.id }, { board_id: w.clients.id }];
    expect(ask(w, tiles, { sources }).answer.results.every((x) => x.ok)).toBe(true);
    const error = "This formula is too heavy for this board. Add a filter or make it simpler.";
    for (const useSql of [true, false]) {
      // The limit is reached in the first board: no total is done, and the second board is not read.
      const got = ask(w, tiles, { sources }, { useSql, maxSteps: 500 });
      expect(got.answer.results).toEqual(tiles.map((_, i) => ({ id: `t${i}`, ok: false, error })));
      expect(got.rows).toBeLessThan(160);
    }
    // The limit is reached in the second board: the tiles of the first board have their answers.
    const late = ask(w, tiles, { sources }, { maxSteps: 160 * 9 + 5 }).answer.results;
    expect(late.map((x) => x.ok)).toEqual([true, true, false]);
    expect(() => ask(w, Array.from({ length: MAX_TILES + 1 }, () => "COUNTROWS()"))).toThrow("at most 12 formula tiles");
    expect(one(w, `SUM({Value}) + ${"1 + ".repeat(600)}1`)).toMatchObject({ ok: false, error: "A tile's formula has at most 2,000 characters" });
  });

  it("keeps an answer until the database has a new write", () => {
    const w = seed();
    const first = ask(w, ["SUM({Value})", "COUNTROWS()"]);
    expect(first.rows).toBeGreaterThan(0);
    const again = ask(w, ["SUM({Value})", "COUNTROWS()"]);
    expect(again.rows).toBe(0);
    expect(again.answer).toEqual(first.answer);
    // Another question is another answer.
    expect(ask(w, ["SUM({Value})", "COUNTROWS()"], { q: "acme" }).rows).toBeGreaterThan(0);
    expect(ask(w, ["SUM({Value})"]).rows).toBeGreaterThan(0);
    // Another reader's gate is another answer.
    const gate = new RowGate(w.main, [[{ field_id: w.f.status, op: "eq", value: w.opts.status[1].id }]], false);
    const limited = ask(w, ["SUM({Value})", "COUNTROWS()"], {}, { access: () => ({ board: w.main, gate }) });
    expect(limited.rows).toBeGreaterThan(0);
    expect(limited.answer).not.toEqual(first.answer);
    expect(ask(w, ["SUM({Value})", "COUNTROWS()"]).rows).toBe(0);
    // A write ends every kept answer.
    addRow(w.main, { [w.f.value]: 7 });
    const after = ask(w, ["SUM({Value})", "COUNTROWS()"]);
    expect(after.rows).toBe(first.rows + 1);
    expect((after.answer.results[1] as { value: number }).value).toBe((first.answer.results[1] as { value: number }).value + 1);
  });

  it("marks an answer that depends on the clock", () => {
    const w = seed();
    expect(ask(w, ["SUM({Value})"]).answer.volatile).toBe(false);
    expect(ask(w, ["DAYS(TODAY(), EARLIEST({Due}))"]).answer.volatile).toBe(true);
    expect(one(w, "DAYS(TODAY(), EARLIEST({Due}))")).toMatchObject({ ok: true, type: "number" });
    const age = field(w.main, "Age", "formula", { expression: `DAYS(TODAY(), {${w.f.due}})` });
    const got = ask(w, ["MAX({Age})"]);
    expect(got.answer.volatile).toBe(true);
    expect(got.answer.results[0]).toMatchObject({ ok: true, type: "number" });
    void age;
  });
});

describe("the formulas of a saved widget", () => {
  it("stores column ids for names", () => {
    const w = seed();
    const g = new DataGraph(ctx);
    g.loadBoards([w.main.id, w.clients.id]);
    const boards = [w.main, w.clients].map((b) => ({ board: b, fields: g.boardFields(b.id) }));
    expect(normalizeTileExpression('SUMIF({ status } = "Done", {Value}) / SUM({VALUE})', boards))
      .toBe(`SUMIF({${w.f.status}} = "Done", {${w.f.value}}) / SUM({${w.f.value}})`);
    expect(normalizeTileExpression("SUM({Clients::Size}) + COUNT({Deals::Name})", boards)).toBe(`SUM({${w.cf.size}}) + COUNT({${w.f.name}})`);
    expect(normalizeTileExpression(`SUM({${w.f.value.toUpperCase()}})`, boards)).toBe(`SUM({${w.f.value}})`);
    // A text that holds braces is not a column.
    expect(normalizeTileExpression('COUNTIF({Status} = "x") & "{Value}"', boards)).toBe(`COUNTIF({${w.f.status}} = "x") & "{Value}"`);
  });

  it("checks the formulas of a save", () => {
    const w = seed();
    const tiles = [{ id: "a", label: "Per week", expression: "SUM({Value}) / 7", decimals: 2 }];
    expect(checkTiles(ctx, [w.main], tiles)).toEqual([{ id: "a", label: "Per week", expression: `SUM({${w.f.value}}) / 7`, decimals: 2 }]);
    expect(() => checkTiles(ctx, [w.main], [{ id: "a", label: "Per week", expression: "{Value} / 7" }])).toThrow("Per week: Put {Value} inside");
    expect(() => checkTiles(ctx, [w.main], [{ id: "a", label: " ", expression: "SUM({Nope})" }])).toThrow("Formula tile: Unknown column {Nope}");
    expect(() => checkTiles(ctx, [w.main], [{ id: "a", expression: "SUM({Value}" }])).toThrow("Formula tile: ");
    expect(() => checkTiles(ctx, [w.main], [{ id: "a", expression: "RANDOMID()" }])).toThrow("cannot be used in a tile");
    expect(() => checkTiles(ctx, [w.main], [{ id: "a", expression: "COUNTROWS()" }, { id: "a", expression: "COUNTROWS()" }])).toThrow("the same id");
    expect(() => checkTiles(ctx, [], [{ id: "a", expression: "COUNTROWS()" }])).toThrow("Choose a board first");
    // A deleted column does not block the save of the widget.
    const gone = uid();
    expect(checkTiles(ctx, [w.main], [{ id: "a", expression: `SUM({${gone}})` }])).toEqual([{ id: "a", expression: `SUM({${gone}})` }]);
  });
});

describe("a summary widget's formula tiles in a layout", () => {
  const layout = (w: World, formulas: Record<string, unknown>[]) => WidgetsIn.parse({ widgets: [
    { id: "s1", type: "summary", sources: [{ board_id: w.main.id, fields: [w.f.value], ops: { [w.f.value]: "sum" } }], formulas },
    { id: "c1", type: "chart", sources: [{ board_id: w.main.id }], formulas },
    { id: "s2", type: "summary", sources: [{ board_id: w.main.id }] },
  ] }).widgets;

  it("stores the tiles of a summary widget only, with column ids for names", () => {
    const w = seed(5);
    const vis = Visibility.load(ctx, w.ws, null);
    const stored = cleanWidgets(ctx, w.ws, vis, layout(w, [{ id: "a", label: "Per week", expression: "SUM({Value}) / 7", decimals: 2, suffix: " a week" }]));
    expect(stored[0].formulas).toEqual([{ id: "a", label: "Per week", expression: `SUM({${w.f.value}}) / 7`, decimals: 2, prefix: "", suffix: " a week" }]);
    expect("formulas" in stored[1]).toBe(false);
    // A summary without tiles keeps the shape it had before.
    expect("formulas" in stored[2]).toBe(false);
    // A stored layout can be saved again as it is.
    const again = cleanWidgets(ctx, w.ws, vis, WidgetsIn.parse({ widgets: stored }).widgets);
    expect(again).toEqual(stored);
  });

  it("refuses a save with a formula that cannot run, and too many tiles", () => {
    const w = seed(5);
    const vis = Visibility.load(ctx, w.ws, null);
    expect(() => cleanWidgets(ctx, w.ws, vis, layout(w, [{ id: "a", label: "Bad", expression: "{Value} + 1" }]))).toThrow("Bad: Put {Value} inside");
    expect(() => cleanWidgets(ctx, w.ws, vis, layout(w, [{ id: "a", expression: "SUM({Size})" }]))).toThrow("Unknown column {Size}");
    expect(() => layout(w, Array.from({ length: 13 }, (_, i) => ({ id: `t${i}`, expression: "COUNTROWS()" })))).toThrow();
    expect(() => layout(w, [{ id: "a", expression: "x".repeat(2001) }])).toThrow();
  });

  it("a public page gets no formula text, and its version follows a formula that reads the clock", () => {
    const w = seed(5);
    const vis = Visibility.load(ctx, w.ws, null);
    const make = (expression: string): PublicLink => {
      const widgets = cleanWidgets(ctx, w.ws, vis, layout(w, [{ id: "a", label: "Tile", expression, decimals: 1, prefix: "$" }]));
      const pane = uid();
      db.insert("pane", { id: pane, workspace_id: w.ws, name: "P", widgets, tabs: [], position: 1, created_by: w.users[0], created_at: T0, updated_at: T0 });
      const link = { id: uid(), workspace_id: w.ws, token: `tok${uid()}`, kind: "pane", board_id: null, view_id: null, pane_id: pane, notebook_id: null,
        label: null, password_hash: null, form: null, created_by: w.users[0], created_at: T0, updated_at: T0 };
      db.insert("public_link", link);
      return link as unknown as PublicLink;
    };
    const ls = pl.load(ctx, make("SUM({Value}) / 7"));
    const shown = pl.publicWidgets(ls.widgets);
    expect(shown[0].formulas).toEqual([{ id: "a", label: "Tile", decimals: 1, prefix: "$", suffix: "" }]);
    expect(JSON.stringify(shown)).not.toContain("SUM(");
    expect(JSON.stringify(shown)).not.toContain("expression");
    // The stored widget keeps the formula: the public route reads it there.
    expect(ls.widgets[0].formulas[0].expression).toBe(`SUM({${w.f.value}}) / 7`);
    const NOW = Date.parse("2026-06-01T00:00:00.000Z");
    expect(pl.contentVersion(ctx, ls, NOW + pl.VOLATILE_MS)).toBe(pl.contentVersion(ctx, ls, NOW));
    const clock = pl.load(ctx, make("DAYS(TODAY(), EARLIEST({Due}))"));
    expect(pl.contentVersion(ctx, clock, NOW + pl.VOLATILE_MS)).not.toBe(pl.contentVersion(ctx, clock, NOW));
    // The answers of the link's creator, as the public route asks for them.
    const stored = clock.widgets[0];
    const got = evaluateTiles(ctx, clock.actor, w.ws, { sources: stored.sources, tiles: stored.formulas });
    expect(got.answer).toMatchObject({ volatile: true, results: [{ id: "a", ok: true, type: "number" }] });
  });
});
