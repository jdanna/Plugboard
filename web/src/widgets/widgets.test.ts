import { beforeAll, describe, expect, it } from "vitest";
import { dateSpan, formatDateValue, fromDateParts, isPast, joinRange, splitRange, toDateParts } from "../fields/dates";
import { registerFieldTypes } from "../fields/types";
import type { Board, Field, Meta, Row } from "../lib/types";
import { subitemItems } from "./Calendar";
import { lastDay, layoutWeek, monthWeeks, periodRows, shiftPeriod, type CalItem } from "./calendarLayout";
import { chartData, heatPercent, MAX_CATEGORIES, MAX_SERIES, niceTicks, pieNote, pieSlices, type SourceRows } from "./chartData";
import { addTargets, combineColumns, combinedBoard, combinedRows, matchColumns, NAME, rekeyView, sortRows, sourceFilters, toManual, withSources, writeTarget, type Combined } from "./combine";
import { correlate, correlateAll, createLinked, linkColumns, linkedColumns, linkField, linkOf, sharedPicks, unmatched, type Link } from "./correlate";
import { GROUP, type CombineWidget, type Source, type Widget } from "./types";
import { closeGaps, GAP, isNearView, SHADED, tighten } from "./WidgetGrid";

beforeAll(() => registerFieldTypes({ field_types: [
  { key: "date", filter_input: "date", groupable: [] },
  { key: "single_select", filter_input: "options", groupable: ["table", "kanban"] },
  { key: "connection", filter_input: "text", groupable: [], links_boards: true, multi_valued: true },
  { key: "number", filter_input: "text", groupable: [] },
  { key: "text", filter_input: "text", groupable: [] },
] } as unknown as Meta));

const field = (id: string, type: string, config: Record<string, unknown> = {}) =>
  ({ id, board_id: "b", name: id, type, config, description: null, position: 1, width: 100, is_primary: false,
    summary: { ops: type === "number" ? ["sum"] : [], default: "none" } }) as unknown as Field;
const row = (id: string, values: Record<string, unknown>, group_id = "g1") => ({ id, title: id, group_id, values }) as unknown as Row;
const board = (id: string, fields: Field[], groups = [{ id: "g1", name: "Doing", color: "blue", position: 1 }]) =>
  ({ id, name: id, fields, groups, linked_boards: [], views: [] }) as unknown as Board;

describe("date ranges", () => {
  it("split, join and format like the column stores them", () => {
    expect(splitRange("2026-05-01/2026-05-09")).toEqual(["2026-05-01", "2026-05-09"]);
    expect(splitRange("2026-05-01")).toEqual(["2026-05-01", null]);
    expect(splitRange(null)).toBeNull();
    expect(joinRange("2026-05-01", "2026-05-01")).toBe("2026-05-01");
    expect(joinRange("2026-05-01", null)).toBe("2026-05-01");
    expect(joinRange(null, "2026-05-02")).toBe("2026-05-02");
    expect(joinRange("2026-05-01", "2026-05-03")).toBe("2026-05-01/2026-05-03");
    expect(formatDateValue("2026-05-01/2026-05-09")).toMatch(/1.*9.*2026/);
    expect(isPast("2000-01-01/2999-01-01")).toBe(false);
    expect(isPast("2000-01-01/2000-01-02")).toBe(true);
  });

  it("keeps a time on either end, or neither", () => {
    expect(toDateParts("2026-05-01")).toEqual({ date: "2026-05-01", time: "" });
    const local = toDateParts(fromDateParts({ date: "2026-05-01", time: "14:30" }));
    expect(local).toEqual({ date: "2026-05-01", time: "14:30" });
    expect(fromDateParts({ date: "", time: "14:30" })).toBeNull();
    expect(formatDateValue(`2026-05-01/${fromDateParts({ date: "2026-05-03", time: "09:00" })}`)).toMatch(/1.*2026.* – .*3.*9:00/);
  });

  it("covers days on a calendar, inclusive of the last", () => {
    const span = dateSpan(field("d", "date"), "2026-05-01/2026-05-03")!;
    expect([span.start.getDate(), span.end.getDate(), span.allDay]).toEqual([1, 3, true]);
    expect(dateSpan(field("t", "text"), "2026-05-01")).toBeNull();
  });

  it("marks each end's time on its own, and ends on the end's day when the end has no time", () => {
    const start = new Date(2026, 4, 1, 14).toISOString();
    const span = dateSpan(field("d", "date"), `${start}/2026-05-03`)!;
    expect([span.allDay, span.endTimed]).toEqual([false, false]);
    expect(lastDay(span).getDate()).toBe(3);
    const timed = dateSpan(field("d", "date"), `${start}/${new Date(2026, 4, 3).toISOString()}`)!;
    expect([timed.allDay, timed.endTimed]).toEqual([false, true]);
    expect(lastDay(timed).getDate()).toBe(2);
    const dayToTime = dateSpan(field("d", "date"), `2026-05-01/${new Date(2026, 4, 3, 9).toISOString()}`)!;
    expect([dayToTime.allDay, dayToTime.endTimed, lastDay(dayToTime).getDate()]).toEqual([true, true, 3]);
    // On a calendar, the item covers May 1 to 3.
    const week = monthWeeks(new Date(2026, 4, 1), 1)[0];
    const [p] = layoutWeek(week, [{ id: "a", rowId: "a", title: "a", ...span, color: null, source: "" }]);
    expect(week[p.col + p.span - 1].getDate()).toBe(3);
  });
});

describe("chartData", () => {
  const status = field("s", "single_select", { options: [{ id: "a", label: "Todo", color: "red" }, { id: "b", label: "Done", color: "green" }] });
  const est = field("e", "number");
  const one = board("one", [status, est]);
  const two = board("two", [field("s2", "single_select", { options: [{ id: "x", label: "done", color: "teal" }] })]);

  it("merges categories across boards by label, one series per board", () => {
    const data = chartData([
      { source: { board_id: "one", x: "s" }, board: one, rows: [row("1", { s: "a" }), row("2", { s: "b" }), row("3", {})] },
      { source: { board_id: "two", x: "s2" }, board: two, rows: [row("4", { s2: "x" })] },
    ], []);
    expect(data.categories.map((c) => c.label)).toEqual(["Todo", "Done", "No value"]);
    expect(data.series.map((s) => [s.label, s.values])).toEqual([["one", [1, 1, 1]], ["two", [0, 1, 0]]]);
    expect(data.totals).toEqual([1, 2, 1]);
  });

  it("adds up a number column and splits series by another", () => {
    const src: Source = { board_id: "one", x: GROUP, y: "e", agg: "sum", by: "s" };
    const data = chartData([{ source: src, board: one, rows: [row("1", { s: "a", e: 2 }), row("2", { s: "a", e: 3 }), row("3", { s: "b", e: 4 })] }], []);
    expect(data.measure).toBe("Sum of e");
    expect(data.series.map((s) => [s.label, s.color, s.values])).toEqual([["Todo", "red", [5]], ["Done", "green", [4]]]);
    const avg = chartData([{ source: { ...src, agg: "avg", by: null }, board: one, rows: [row("1", { e: 2 }), row("2", { e: 3 }), row("3", {})] }], []);
    expect(avg.series[0].values).toEqual([2.5]);
  });

  it("adds up and splits by what References list (integration lookups on linked items)", () => {
    const statuses = [{ label: "Open", color: "blue" }, { label: "Paid", color: "green" }];
    const jobs = board("jobs", [field("bal", "record_field", { value_type: "money" }), field("st", "record_field", { value_type: "status", statuses })]);
    const owed = field("owed", "reference", { target_field_id: "bal", aggregate: "list" });
    const states = field("states", "reference", { target_field_id: "st", aggregate: "list" });
    const projects = { ...board("projects", [owed, states]), linked_boards: [jobs] } as unknown as Board;
    const rows = [row("1", { owed: [500, 0], states: ["Open", "Paid", "Open"] }), row("2", { owed: [120], states: ["Open"] }), row("3", {})];
    const data = chartData([{ source: { board_id: "projects", x: GROUP, y: "owed", agg: "sum", by: "states" }, board: projects, rows }], []);
    expect(data.series.map((s) => [s.label, s.color, s.values])).toEqual([["Open", "blue", [620]], ["Paid", "green", [500]], ["No value", "slate", [0]]]);
    expect(data.totals).toEqual([620]);
    const max = chartData([{ source: { board_id: "projects", x: "states", y: "owed", agg: "max" }, board: projects, rows }], []);
    expect(max.categories.map((c) => c.label)).toEqual(["Open", "Paid", "No value"]);
    expect(max.series[0].values).toEqual([500, 500, null]);
  });

  it("fills a date axis's gaps with zeros", () => {
    const due = field("d", "date");
    const b = board("b", [due]);
    const data = chartData([{ source: { board_id: "b", x: "d" }, board: b, rows: [row("1", { d: "2026-01-15" }), row("2", { d: "2026-03-02/2026-03-05" })] }], [], "month");
    expect(data.categories.map((c) => c.key)).toEqual(["d:2026-01-01", "d:2026-02-01", "d:2026-03-01"]);
    expect(data.series[0].values).toEqual([1, 0, 1]);
  });

  it("keeps every real period when the span is too long to fill", () => {
    const b = board("b", [field("d", "date")]);
    // 600 days apart: too many days to fill, so the axis holds only the real ones.
    const rows = [row("1", { d: "2025-01-01" }), row("2", { d: "2026-08-24" }), row("3", { d: "2026-08-24" }), row("4", {})];
    const data = chartData([{ source: { board_id: "b", x: "d" }, board: b, rows }], [], "day");
    expect(data.categories.map((c) => c.key)).toEqual(["d:2025-01-01", "d:2026-08-24", "none"]);
    expect(data.totals).toEqual([1, 2, 1]);
    // A mistyped year far in the past does not hide the real data either.
    const typo = chartData([{ source: { board_id: "b", x: "d" }, board: b, rows: [row("1", { d: "1026-05-01" }), row("2", { d: "2026-05-01" })] }], [], "day");
    expect(typo.categories.length).toBe(2);
    expect(typo.totals).toEqual([1, 1]);
  });

  it("folds categories past the limit into Other, in every series and the totals", () => {
    const b = board("b", [field("n", "text"), field("s", "single_select", { options: [{ id: "a", label: "A" }, { id: "z", label: "Z" }] })]);
    const rows = Array.from({ length: MAX_CATEGORIES + 50 }, (_, i) => row(`r${i}`, { n: `name ${i}`, s: i % 2 ? "a" : "z" }));
    rows.push(row("extra", { n: "name 7", s: "a" }));  // "name 7" holds two items: it keeps its place
    const data = chartData([{ source: { board_id: "b", x: "n", by: "s" }, board: b, rows }], [], "month");
    expect(data.categories.length).toBe(MAX_CATEGORIES);
    expect(data.categories[MAX_CATEGORIES - 1]).toMatchObject({ key: "$other", label: "Other (51)" });
    expect(data.categories.some((c) => c.label === "name 7")).toBe(true);
    const sum = (vs: (number | null)[]) => vs.reduce<number>((s, v) => s + (v ?? 0), 0);
    expect(sum(data.totals)).toBe(rows.length);
    expect(data.series.reduce((s, x) => s + sum(x.values), 0)).toBe(rows.length);
  });

  it("keeps every slice and every series past eight", () => {
    const opts = Array.from({ length: 10 }, (_, i) => ({ id: `o${i}`, label: `O${i}` }));
    const b = board("b", [field("s", "single_select", { options: opts })]);
    const rows = opts.flatMap((o, i) => Array.from({ length: i + 1 }, (_, j) => row(`${o.id}-${j}`, { s: o.id })));
    const slices = pieSlices(chartData([{ source: { board_id: "b", x: "s" }, board: b, rows }], []));
    expect(slices.map((x) => x.category.label)).toEqual(["O9", "O8", "O7", "O6", "O5", "O4", "O3", "O2", "O1", "O0"]);
    const split = chartData([{ source: { board_id: "b", x: GROUP, by: "s" }, board: b, rows }], []);
    expect(split.series.map((x) => x.label).sort()).toEqual(opts.map((o) => o.label));
  });

  it("folds series past the limit into Other", () => {
    const b = board("b", [field("n", "text")]);
    const rows = Array.from({ length: MAX_SERIES + 5 }, (_, i) => row(`r${i}`, { n: `name ${i}` }));
    rows.push(row("extra", { n: "name 3" }));  // "name 3" holds two items: it keeps its own series
    const data = chartData([{ source: { board_id: "b", x: GROUP, by: "n" }, board: b, rows }], []);
    expect(data.series.length).toBe(MAX_SERIES);
    expect(data.series[0].label).toBe("name 3");
    expect(data.series[MAX_SERIES - 1]).toMatchObject({ key: "other", label: "Other (6)" });
    expect(data.series.reduce((s, x) => s + x.values.reduce<number>((t, v) => t + (v ?? 0), 0), 0)).toBe(rows.length);
  });

  it("measures each board in its own way when the sources differ", () => {
    const budget = field("budget", "number");
    const projects = board("projects", [budget]);
    const tasks = board("tasks", [field("t", "text")]);
    const data = chartData([
      { source: { board_id: "projects", x: GROUP, y: "budget", agg: "sum" }, board: projects, rows: [row("1", { budget: 400000 }), row("2", { budget: 80000 })] },
      { source: { board_id: "tasks", x: GROUP }, board: tasks, rows: [row("3", {}), row("4", {}), row("5", {})] },
    ], []);
    expect(data.series.map((s) => [s.label, s.values, s.measure])).toEqual([["projects", [480000], "Sum of budget"], ["tasks", [3], "Count"]]);
    expect(data.measure).toBe("Sum of budget / Count");
    expect(data.totals).toEqual([null]);
    expect(data.additive).toBe(false);
    expect(pieNote(data)).toMatch(/different ways/);
    // An average next to a sum has no total: a pie says why it shows nothing.
    const mixed = chartData([
      { source: { board_id: "projects", x: GROUP, y: "budget", agg: "avg" }, board: projects, rows: [row("1", { budget: 4 })] },
      { source: { board_id: "tasks", x: GROUP }, board: tasks, rows: [row("3", {})] },
    ], []);
    expect(mixed.series.map((s) => s.values)).toEqual([[4], [1]]);
    expect(mixed.totals).toEqual([null]);
    expect(pieNote(mixed)).toMatch(/different ways/);
  });

  it("names the categories that a pie leaves out for a total below zero", () => {
    const b = board("b", [status, est]);
    const rows = [row("1", { s: "a", e: 5 }), row("2", { s: "b", e: -3 })];
    const data = chartData([{ source: { board_id: "b", x: "s", y: "e", agg: "sum" }, board: b, rows }], []);
    expect(pieSlices(data).map((x) => x.category.label)).toEqual(["Todo"]);
    expect(data.negative).toBe(1);
    expect(pieNote(data)).toBe("A pie can't show values below zero: 1 category is left out.");
    expect(pieNote(chartData([{ source: { board_id: "b", x: "s" }, board: b, rows }], []))).toBeNull();
  });

  it("shades a heatmap cell by its size, below zero too", () => {
    expect(heatPercent(-10, 10)).toBe(100);
    expect(heatPercent(5, 10)).toBe(57);
    expect(heatPercent(-1, 0)).toBe(100);
    for (const v of [-100, -1, 1, 100]) expect(heatPercent(v, 100)).toBeGreaterThanOrEqual(14);
  });

  it("starts weeks on the reader's first day of the week", () => {
    const due = field("d", "date");
    const b = board("b", [due]);
    const rows = [row("1", { d: "2026-10-04" })];  // a Sunday
    expect(chartData([{ source: { board_id: "b", x: "d" }, board: b, rows }], [], "week").categories[0].key).toBe("d:2026-09-28");
    expect(chartData([{ source: { board_id: "b", x: "d" }, board: b, rows }], [], "week", 0).categories[0].key).toBe("d:2026-10-04");
  });

  it("rounds axis ticks", () => {
    expect(niceTicks(0, 9)).toEqual([0, 2.5, 5, 7.5, 10]);
    expect(niceTicks(-3, 7)).toEqual([-5, -2.5, 0, 2.5, 5, 7.5]);
    expect(niceTicks(0, 0)).toEqual([0, 1]);
  });
});

describe("calendar subitems", () => {
  it("shows the dated subitems of the items shown, with their item", () => {
    const due = field("due", "date");
    const parent = row("p1", {});
    const subs = [
      { ...row("s1", { due: "2026-05-04" }), parent_row_id: "p1" },
      { ...row("s2", { due: "2026-05-05/2026-05-07" }), parent_row_id: "p1" },
      { ...row("s3", {}), parent_row_id: "p1" },                    // no date
      { ...row("s4", { due: "2026-05-04" }), parent_row_id: "p2" }, // its item is filtered out
    ] as Row[];
    const items = subitemItems(board("Roadmap", []), subs, [due], new Map([["p1", parent]]));
    expect(items.map((i) => [i.rowId, i.parent, i.source])).toEqual([["s1", "p1", "Roadmap subitems"], ["s2", "p1", "Roadmap subitems"]]);
    expect(items[1].start.getDate()).toBe(5);
  });

  it("shows chosen columns of the subitem, then of its item, leaving out empty ones", () => {
    const due = field("due", "date"), hours = field("hours", "number"), notes = field("notes", "text"), stage = field("stage", "text");
    const parent = row("p1", { stage: "Build" });
    const subs = [{ ...row("s1", { due: "2026-05-04", hours: 3 }), parent_row_id: "p1" }] as Row[];
    const lookup = () => undefined;
    const [item] = subitemItems(board("Roadmap", []), subs, [due], new Map([["p1", parent]]),
      { fields: [hours, notes], members: [], lookup }, { fields: [stage], members: [], lookup });
    expect(item.details).toEqual([{ label: "hours", text: "3" }, { label: "Item · stage", text: "Build" }]);
  });
});

describe("calendar layout", () => {
  const item = (id: string, start: string, end = start): CalItem =>
    ({ id, rowId: id, title: id, start: new Date(`${start}T00:00:00`), end: new Date(`${end}T00:00:00`), allDay: true, color: null, source: "" });

  it("shows a month from the week of its first day to the week of its last", () => {
    const weeks = monthWeeks(new Date(2026, 9, 1), 1);  // October 2026, weeks from Monday
    expect(weeks.length).toBe(5);
    expect([weeks[0][0].getDate(), weeks[4][6].getDate()]).toEqual([28, 1]);
  });

  it("lays ranges across days in lanes, cut at the week's edges", () => {
    const week = monthWeeks(new Date(2026, 9, 1), 1)[1];  // Oct 5–11
    const placed = layoutWeek(week, [item("long", "2026-10-03", "2026-10-07"), item("short", "2026-10-06"), item("later", "2026-10-09", "2026-10-14")]);
    const by = Object.fromEntries(placed.map((p) => [p.item.id, [p.col, p.span, p.lane, p.cutStart, p.cutEnd]]));
    expect(by).toEqual({ long: [0, 3, 0, true, false], short: [1, 1, 1, false, false], later: [4, 3, 0, false, true] });
  });

  it("keeps the items' order (the rows' sort) within a day", () => {
    const week = monthWeeks(new Date(2026, 9, 1), 1)[1];
    const placed = layoutWeek(week, [item("b", "2026-10-06"), item("c", "2026-10-06"), item("a", "2026-10-06")]);
    expect(placed.map((p) => [p.item.id, p.lane])).toEqual([["b", 0], ["c", 1], ["a", 2]]);
  });

  it("fills holes in lanes the same way as a search from the top lane", () => {
    const week = monthWeeks(new Date(2026, 9, 1), 1)[1];  // Oct 5–11
    // p: Mon–Tue, lane 0. q: Mon, lane 1. r: Tue–Wed, lane 1. s: Wed takes lane 0 (free under r), t: Wed, lane 2.
    const placed = layoutWeek(week, [item("p", "2026-10-05", "2026-10-06"), item("q", "2026-10-05"), item("r", "2026-10-06", "2026-10-07"),
      item("s", "2026-10-07"), item("t", "2026-10-07")]);
    expect(Object.fromEntries(placed.map((p) => [p.item.id, p.lane]))).toEqual({ p: 0, q: 1, r: 1, s: 0, t: 2 });
  });

  it("lays out 10,000 items on one day quickly", () => {
    const week = monthWeeks(new Date(2026, 9, 1), 1)[1];
    const many = Array.from({ length: 10_000 }, (_, i) => item(`i${i}`, "2026-10-06"));
    const t0 = performance.now();
    const placed = layoutWeek(week, many);
    const ms = performance.now() - t0;
    expect(placed.length).toBe(10_000);
    expect(placed[9_999].lane).toBe(9_999);
    expect(ms).toBeLessThan(500);
  });

  it("shows a week from its first day, and 5 or 3 days from the date shown", () => {
    const wed = new Date(2026, 9, 21);
    const days = (rows: Date[][]) => rows.map((r) => r.map((d) => d.getDate()));
    expect(days(periodRows("week", wed, 1))).toEqual([[19, 20, 21, 22, 23, 24, 25]]);
    expect(days(periodRows("week", wed, 0))).toEqual([[18, 19, 20, 21, 22, 23, 24]]);
    expect(days(periodRows("5_days", wed, 1))).toEqual([[21, 22, 23, 24, 25]]);
    expect(days(periodRows("3_days", new Date(2026, 9, 31), 1))).toEqual([[31, 1, 2]]);
    expect(shiftPeriod("3_days", wed, -1).getDate()).toBe(18);
    expect(shiftPeriod("month", wed, 1)).toEqual(new Date(2026, 10, 1));
    // A range crossing the end of a 3-day row is cut there
    const [p] = layoutWeek(periodRows("3_days", wed, 1)[0], [item("trip", "2026-10-22", "2026-10-30")]);
    expect([p.col, p.span, p.cutStart, p.cutEnd]).toEqual([1, 2, false, true]);
  });
});

describe("correlate", () => {
  const people = board("people", [field("name", "text"), field("client", "connection", { target_board_id: "clients" }), field("email", "text")]);
  const clients = board("clients", [field("cname", "text"), field("domain", "text")]);
  const peopleRows = [row("p1", { client: [{ id: "c1" }], email: "a@acme.com" }), row("p2", { client: [{ id: "c1" }] }), row("p3", { client: [] })];
  const clientRows = [row("c1", { domain: "ACME.com" }), row("c2", {})];

  it("keeps each primary item once, with all its matches (one to many)", () => {
    const primary = { source: { board_id: "clients" }, board: clients, rows: clientRows };
    const other = { source: { board_id: "people", key: "client" }, board: people, rows: peopleRows };
    const link = linkOf(primary, other)!;
    expect(link.kind).toBe("backward");
    expect(correlate(primary, other, link, []).map((p) => [p.row.id, p.matches.map((m) => m.id)])).toEqual([["c1", ["p1", "p2"]], ["c2", []]]);
    expect(correlate(primary, other, link, [], true).map((p) => p.row.id)).toEqual(["c1"]);
    expect(unmatched(correlate(primary, other, link, []).map((p) => p.matches), other).map((r) => r.id)).toEqual(["p3"]);
  });

  it("follows a connection forwards, and matches values regardless of case", () => {
    const primary = { source: { board_id: "people" }, board: people, rows: peopleRows };
    const other = { source: { board_id: "clients", link: "client" }, board: clients, rows: clientRows };
    expect(correlate(primary, other, linkOf(primary, other)!, []).map((p) => p.matches.map((m) => m.id))).toEqual([["c1"], ["c1"], []]);
    const byValue = { source: { board_id: "people" }, board: people, rows: [row("p1", { email: "acme.com" })] };
    const target = { source: { board_id: "clients", key: "domain", link: "email" }, board: clients, rows: clientRows };
    const link = linkOf(byValue, target)!;
    expect(link.kind).toBe("match");
    expect(correlate(byValue, target, link, [])[0].matches.map((m) => m.id)).toEqual(["c1"]);
  });

  it("lines up several boards beside the primary, each linked its own way", () => {
    const deals = board("deals", [field("dname", "text"), field("buyer", "connection", { target_board_id: "clients" })]);
    const dealRows = [row("d1", { buyer: [{ id: "c2" }] })];
    const primary = { source: { board_id: "clients" }, board: clients, rows: clientRows };
    const others = [
      { source: { board_id: "people", key: "client" }, board: people, rows: peopleRows },            // backward
      { source: { board_id: "deals", key: "buyer" }, board: deals, rows: dealRows },                 // backward
      { source: { board_id: "clients", key: "domain", link: "domain" }, board: clients, rows: clientRows },  // match
    ].map((data) => ({ data, link: linkOf(primary, data)! }));
    const ids = (lines: ReturnType<typeof correlateAll>) => lines.map((l) => [l.row.id, ...l.matches.map((m) => m.map((r) => r.id))]);
    expect(ids(correlateAll(primary, others, []))).toEqual([["c1", ["p1", "p2"], [], ["c1"]], ["c2", [], ["d1"], []]]);
    // Only items with a match: a match on any of them
    const withLone = { ...primary, rows: [...clientRows, row("c3", {})] };
    expect(correlateAll(withLone, others.slice(0, 2), [], true).map((l) => l.row.id)).toEqual(["c1", "c2"]);
  });

  it("orders lines by another board's sort while the primary board has none", () => {
    const primaryRows = [...clientRows, row("c3", {})];
    // People sorted: p2 (client c2) comes before p1 (client c1); c3 has nobody.
    const sortedPeople = [row("p2", { client: [{ id: "c2" }] }), row("p1", { client: [{ id: "c1" }] })];
    const other = { source: { board_id: "people", key: "client", sort: [{ field_id: "email", dir: "asc" as const }] }, board: people, rows: sortedPeople };
    const order = (p: SourceRows) => correlateAll(p, [{ data: other, link: linkOf(p, other)! }], []).map((l) => l.row.id);
    expect(order({ source: { board_id: "clients" }, board: clients, rows: primaryRows })).toEqual(["c2", "c1", "c3"]);
    // The primary board's own sort wins
    expect(order({ source: { board_id: "clients", sort: [{ field_id: "cname", dir: "asc" }] }, board: clients, rows: primaryRows })).toEqual(["c1", "c2", "c3"]);
    // A sort on a column deleted since doesn't count
    expect(order({ source: { board_id: "clients", sort: [{ field_id: "gone", dir: "asc" }] }, board: clients, rows: primaryRows })).toEqual(["c2", "c1", "c3"]);
    // Without a sort on the other board either, the primary's order stays
    const unsorted = { ...other, source: { board_id: "people", key: "client" } };
    const p = { source: { board_id: "clients" }, board: clients, rows: primaryRows };
    expect(correlateAll(p, [{ data: unsorted, link: linkOf(p, unsorted)! }], []).map((l) => l.row.id)).toEqual(["c1", "c2", "c3"]);
  });

  it("creates linked items through each connection, or by giving the others the matching value", async () => {
    const made: [number, Record<string, unknown>][] = [];
    const make = async (i: number, values: Record<string, unknown>) => { made.push([i, values]); return { id: `new-${i}` }; };
    const forward: Link = { kind: "forward", field: people.fields[1] }, backward: Link = { kind: "backward", field: people.fields[1] };
    const match: Link = { kind: "match", primary: people.fields[2], other: clients.fields[1] };
    const keyText = () => "acme.com";
    // Items the primary points at come first; the rest then point at it, or take its value when given none
    await createLinked([forward, backward, match, match], make, [{ name: "Ada" }, { cname: "Acme" }, { name: "Bo" }, {}, { domain: "x.org" }], keyText);
    expect(made.splice(0)).toEqual([[1, { cname: "Acme" }], [0, { name: "Ada", client: ["new-1"] }], [2, { name: "Bo", client: ["new-0"] }],
      [3, { domain: "acme.com" }], [4, { domain: "x.org" }]]);
    // Without the primary, each is made alone
    await createLinked([forward, backward], make, [null, { cname: "Acme" }, { name: "Bo" }], keyText);
    expect(made.splice(0)).toEqual([[1, { cname: "Acme" }], [2, { name: "Bo" }]]);
    // Or link to an existing primary item: its connection keeps its links and gains the new one; the others' links to it
    // come in their values, as the form fills them in
    const updated: [string, Record<string, unknown>][] = [];
    const update = async (r: Row, v: Record<string, unknown>) => updated.push([r.id, v]);
    const existing = { primary: row("p9", { client: [{ id: "old", name: "Old" }] }), update };
    await createLinked([forward, backward, match], make, [null, { cname: "Acme" }, { name: "Bo", client: ["p9"] }, {}], keyText, existing);
    expect(made.splice(0)).toEqual([[1, { cname: "Acme" }], [2, { name: "Bo", client: ["p9"] }], [3, { domain: "acme.com" }]]);
    expect(updated.splice(0)).toEqual([["p9", { client: ["old", "new-1"] }]]);
    // Nothing on the existing item to change: it isn't written; a link taken out of the form isn't put back
    await createLinked([forward, backward], make, [null, null, { name: "Bo" }], keyText, existing);
    expect(made.splice(0)).toEqual([[2, { name: "Bo" }]]);
    expect(updated).toHaveLength(0);
    // A new primary item linking to existing items of the others: it points at one (in its values), another points at it,
    // it takes a third's value
    const keyOf = (f: Field, r: Row | null) => (r ? `${r.id}.${f.id}` : "");
    const others = [row("o1", {}), row("o2", { client: ["x"] }), row("o3", {})];
    await createLinked([forward, backward, match], make, [{ name: "Ada", client: ["o1"] }, null, null, null], keyOf, { others, update });
    expect(made.splice(0)).toEqual([[0, { name: "Ada", client: ["o1"], email: "o3.domain" }]]);
    expect(updated.splice(0)).toEqual([["o2", { client: ["x", "new-0"] }]]);
    // A board given a new item uses that instead of its existing one
    await createLinked([forward], make, [{ name: "Ada" }, { cname: "Acme" }], keyOf, { others, update });
    expect(made.splice(0)).toEqual([[1, { cname: "Acme" }], [0, { name: "Ada", client: ["new-1"] }]]);
    // A two-way column says it from the new item's side, its inverse in the new item's values: the existing item isn't written
    const twoWay = { ...people.fields[1], config: { ...people.fields[1].config, two_way: true, inverse_field_id: "back" } };
    expect([linkField({ kind: "forward", field: twoWay }, false), linkField({ kind: "backward", field: twoWay }, true), linkField(forward, false)])
      .toEqual(["back", "back", null]);
    await createLinked([{ kind: "forward", field: twoWay }], make, [null, { cname: "Acme", back: ["p9"] }], keyText, existing);
    expect(made.splice(0)).toEqual([[1, { cname: "Acme", back: ["p9"] }]]);
    await createLinked([{ kind: "backward", field: twoWay }], make, [{ name: "Ada", back: ["o1"] }, null], keyOf, { others, update });
    expect(made.splice(0)).toEqual([[0, { name: "Ada", back: ["o1"] }]]);
    expect(updated).toHaveLength(0);
    // The forms leave out what createLinked sets
    expect(linkedColumns([forward, backward], 0, [true, true, true])).toEqual(["client"]);
    expect(linkedColumns([forward, backward], 2, [true, true, true])).toEqual(["client"]);
    expect(linkedColumns([forward, backward], 2, [false, true, true])).toEqual([]);
    expect(linkedColumns([forward, backward], 0, [true, false, true])).toEqual([]);
  });

  it("fills in a connection picked on one form on the other forms' one column to the same board", () => {
    const deals = board("deals", [field("dname", "text"), field("buyer", "connection", { target_board_id: "clients" })]);
    const twice = board("twice", [field("a", "connection", { target_board_id: "clients" }), field("b", "connection", { target_board_id: "clients" })]);
    const boards = [clients, people, deals, twice];
    const pick = { raw: ["c1"], shown: [{ id: "c1", title: "Acme" }] };
    const empty = (v: { raw: unknown }) => Array.isArray(v.raw) && !v.raw.length;
    const picks = { clients: { board: 1, field: "client" } };
    // The deals form takes the pick; the picking form, a board without such a column and one with two get nothing
    expect(sharedPicks(boards, [{}, { client: pick }, {}, {}], picks, empty)).toEqual([{}, {}, { buyer: pick }, {}]);
    // A value given on the form itself stays, and an empty pick fills in nothing
    expect(sharedPicks(boards, [{}, { client: pick }, { buyer: { raw: [], shown: [] } }, {}], picks, empty)[2]).toEqual({});
    expect(sharedPicks(boards, [{}, { client: { raw: [], shown: [] } }, {}, {}], picks, empty)).toEqual([{}, {}, {}, {}]);
  });

  it("names each form's link columns: the widget's on that side, then other connections to the dialog's boards", () => {
    const deals = board("deals", [field("dname", "text"), field("buyer", "connection", { target_board_id: "clients" }),
      field("ref", "connection", { target_board_id: "people" }), field("elsewhere", "connection", { target_board_id: "zzz" })]);
    const two = board("clients", [field("cname", "text"), field("domain", "text"), field("back", "connection", { target_board_id: "people", two_way: true, inverse_field_id: "client" })]);
    const backward: Link = { kind: "backward", field: people.fields[1] };
    const match: Link = { kind: "match", primary: two.fields[1], other: deals.fields[0] };
    const boards = [two, people, deals];
    // The primary: a match's own column, then its connection to another board of the dialog (the backward link is one-way:
    // no inverse)
    expect(linkColumns([backward, match], boards, 0)).toEqual(["domain", "back"]);
    // A two-way link names its inverse on the primary
    const twoWay: Link = { kind: "backward", field: field("client", "connection", { target_board_id: "clients", two_way: true, inverse_field_id: "back" }) };
    expect(linkColumns([twoWay], [two, people], 0)).toEqual(["back"]);
    // Another board: its link to the primary, then its connection to another board; never one outside the dialog
    expect(linkColumns([backward, match], boards, 1)).toEqual(["client"]);
    expect(linkColumns([backward, match], boards, 2)).toEqual(["dname", "buyer", "ref"]);
  });
});

describe("close gaps", () => {
  const w = (id: string, x: number, y: number, ww: number, h: number) => ({ id, type: "notebook", notebook_id: "n", x, y, w: ww, h }) as unknown as Widget;
  it("moves every widget up, then left, as far as it goes", () => {
    const out = closeGaps([w("a", 0, 0, 6, 4), w("b", 8, 0, 4, 4), w("c", 0, 9, 6, 3), w("d", 6, 12, 6, 5)]);
    expect(out.map((x) => [x.id, x.x, x.y])).toEqual([["a", 0, 0], ["b", 6, 0], ["c", 0, 4], ["d", 6, 4]]);
    expect(closeGaps(out)).toEqual(out);
  });
});

describe("shading", () => {
  const b = (id: string, x: number, y: number, w: number, h: number) => ({ id, x, y, w, h });
  const px = (x: { x: number; y: number; w: number; h: number }) => ({ left: x.x * 10, top: x.y * 56, width: x.w * 10, height: x.h * 56 - GAP });
  const tops = (m: Map<string, { left: number; top: number; height: number }>) => Object.fromEntries([...m].map(([id, r]) => [id, [r.left, r.top, r.height]]));
  // a (shaded) and b side by side; c across both under a; d under c, two rows further down.
  const layout = [b("a", 0, 0, 6, 10), b("b", 6, 0, 6, 4), b("c", 0, 10, 12, 4), b("d", 0, 16, 6, 3)];
  it("moves what's below a shaded widget up, keeping its gap to the widget it sat under and clearing the others", () => {
    const out = tops(tighten(layout, px, new Set(["a"]), false));
    expect(out.a).toEqual([0, 0, SHADED]);
    expect(out.b).toEqual([60, 0, 4 * 56 - GAP]);
    expect(out.c).toEqual([0, 4 * 56 - GAP + GAP, 4 * 56 - GAP]); // under b now: a gave up its height
    expect(out.d).toEqual([0, out.c[1] + 4 * 56 - GAP + 2 * 56 + GAP, 3 * 56 - GAP]); // its two empty rows kept
  });
  it("leaves every card in its slot with nothing shaded, or while a gesture runs", () => {
    const slots = tops(new Map(layout.map((x) => [x.id, px(x)])));
    expect(tops(tighten(layout, px, new Set(), false))).toEqual(slots);
    expect(tops(tighten(layout, px, new Set(["a"]), true))).toEqual({ ...slots, a: [0, 0, SHADED] });
  });
});

describe("combine", () => {
  const named = (id: string, type: string, name: string, config: Record<string, unknown> = {}, primary = false) =>
    ({ ...field(id, type, config), name, is_primary: primary }) as Field;
  const opt = (id: string, label: string) => ({ id, label, color: "blue" });
  const roadmap = board("roadmap", [named("rname", "text", "Name", {}, true), named("rs", "single_select", "Status", { options: [opt("r-done", "Done"), opt("r-stuck", "Stuck")] }),
    named("est", "number", "Estimate"), named("due", "date", "Due")]);
  const bugs = board("bugs", [named("title", "text", "Title", {}, true), named("bs", "single_select", " status", { options: [opt("b-new", "New"), opt("b-done", "done")] }),
    named("due2", "text", "Due"), named("feat", "connection", "Feature", { target_board_id: "roadmap" })]);
  const byName = { match: "name" as const };
  // Once the field types are registered (filter inputs say which columns hold options).
  let cols: Combined[], status: Combined;
  beforeAll(() => {
    cols = combineColumns([roadmap, bugs], byName, "all");
    status = cols.find((c) => c.key === "n:single_select:status")!;
  });

  it("matches columns of the same name and type, names first", () => {
    expect(matchColumns([roadmap, bugs], byName).map((c) => [c.key, c.fields.map((f) => f?.id ?? null)])).toEqual([
      [NAME, ["rname", "title"]], ["n:single_select:status", ["rs", "bs"]], ["n:number:estimate", ["est", null]],
      ["n:date:due", ["due", null]], ["n:text:due", [null, "due2"]], ["n:connection:feature", [null, "feat"]],
    ]);
    // By hand: only the boards' columns named, and of the first one's type
    const manual = matchColumns([roadmap, bugs], { match: "manual", columns: [{ key: "c:1", name: "When", fields: ["due", "due2"] }] });
    expect(manual.map((c) => [c.key, c.name, c.fields.map((f) => f?.id ?? null)])).toEqual([[NAME, "Name", ["rname", "title"]], ["c:1", "When", ["due", null]]]);
  });

  it("shows every board's options as one list, and items under the combined columns", () => {
    expect(status.field.config.options.map((o: { label: string }) => o.label)).toEqual(["Done", "Stuck", "New"]);
    const data = [{ source: { board_id: "roadmap" }, board: roadmap, rows: [row("r1", { rname: "Ship", rs: "r-stuck", est: 3 })] },
      { source: { board_id: "bugs" }, board: bugs, rows: [row("b1", { title: "Crash", bs: "b-done", due2: "soon" })] }];
    const cache = new WeakMap();
    const rows = combinedRows(data, cols, cache);
    expect(rows.map((r) => [r.group_id, r.values])).toEqual([
      ["roadmap", { [NAME]: "Ship", "n:single_select:status": "r-stuck", "n:number:estimate": 3, "n:date:due": undefined }],
      ["bugs", { [NAME]: "Crash", "n:single_select:status": "r-done", "n:text:due": "soon", "n:connection:feature": undefined }],
    ]);
    expect(combinedRows(data, cols, cache)[0]).toBe(rows[0]);  // unchanged items keep their copy
    const all = combinedBoard("all", [roadmap, bugs], cols);
    expect([all.groups.map((g) => g.id), all.fields[0].is_primary, all.fields[1].id]).toEqual([["roadmap", "bugs"], true, "n:single_select:status"]);
  });

  it("groups by the boards' own groups, those of the same name as one", () => {
    const a = { ...roadmap, groups: [{ id: "a2", name: "Later", color: "red", position: 2 }, { id: "a1", name: "Now", color: "blue", position: 1 }] };
    const b = { ...bugs, groups: [{ id: "b1", name: "now ", color: "green", position: 1 }, { id: "b2", name: "Triage", color: "gray", position: 2 }] };
    const all = combinedBoard("all", [a, b], cols, true);
    expect(all.groups.map((g) => [g.id, g.name, g.color, g.position])).toEqual([["g:now", "Now", "blue", 0], ["g:later", "Later", "red", 1], ["g:triage", "Triage", "gray", 2]]);
    const data = [{ source: { board_id: "roadmap" }, board: a, rows: [row("r1", {}, "a1"), row("r2", {}, "a2")] },
      { source: { board_id: "bugs" }, board: b, rows: [row("b1", {}, "b1"), row("b2", {}, "b2")] }];
    expect(combinedRows(data, cols, new WeakMap(), true).map((r) => r.group_id)).toEqual(["g:now", "g:later", "g:now", "g:triage"]);
  });

  it("writes edits to each item's own column, options by that board's id or label", () => {
    const t = writeTarget(status, 1)!;
    expect([t.field.id, t.value("r-done"), t.value("r-stuck"), t.value(null)]).toEqual(["bs", "b-done", "Stuck", null]);
    expect(writeTarget(cols.find((c) => c.key === "n:connection:feature")!, 1)).toBeNull();  // another board's links
    expect(writeTarget(cols.find((c) => c.key === "n:number:estimate")!, 1)).toBeNull();  // the board has no such column
  });

  it("makes a group's new items on the boards that can hold them, each in its own group and columns", () => {
    const g = (id: string, name: string, position: number) => ({ id, name, color: "blue", position });
    const rm = { ...roadmap, groups: [g("r-later", "Later", 2), g("r-now", "Now", 1)] } as Board;
    const bg = { ...bugs, groups: [g("b-triage", "Triage", 1), g("b-later", "later", 2)] } as Board;
    const at = (ts: ReturnType<typeof addTargets>) => ts.map((t) => [t.board.id, t.group_id, t.primary.id, t.values ?? null]);
    // By board: that board, in its first group.
    expect(at(addTargets([rm, bg], cols, { id: "bugs" }))).toEqual([["bugs", "b-triage", "title", null]]);
    // By the boards' groups: each board with a group of that name (any case).
    expect(at(addTargets([rm, bg], cols, { id: "g:later" }, undefined, true))).toEqual([["roadmap", "r-later", "rname", null], ["bugs", "b-later", "title", null]]);
    expect(at(addTargets([rm, bg], cols, { id: "g:now" }, undefined, true))).toEqual([["roadmap", "r-now", "rname", null]]);
    // By a column's value: each board's own option, or its label; no value: every board.
    expect(at(addTargets([rm, bg], cols, { id: "x" }, { field: status.field, value: "r-done" }))).toEqual([
      ["roadmap", "r-now", "rname", { rs: "r-done" }], ["bugs", "b-triage", "title", { bs: "b-done" }]]);
    const estimate = cols.find((c) => c.key === "n:number:estimate")!;
    expect(at(addTargets([rm, bg], cols, { id: "x" }, { field: estimate.field, value: 3 }))).toEqual([["roadmap", "r-now", "rname", { est: 3 }]]);
    expect(at(addTargets([rm, bg], cols, { id: "x" }, { field: estimate.field, value: null })).map((t) => t[0])).toEqual(["roadmap", "bugs"]);
    // One list: every board.
    expect(at(addTargets([rm, bg], cols, null)).map((t) => t[0])).toEqual(["roadmap", "bugs"]);
  });

  it("writes the table's filters as each board's own", () => {
    const eq = { field_id: status.key, op: "eq", value: "r-done" };
    expect(sourceFilters([eq], cols, 0, "roadmap")).toEqual([{ field_id: "rs", op: "eq", value: "Done", join: "and" }]);
    expect(sourceFilters([eq], cols, 1, "bugs")).toEqual([{ field_id: "bs", op: "eq", value: "Done", join: "and" }]);
    // A column the board lacks: its items have no value there
    const big = { field_id: "n:number:estimate", op: "gt", value: 3 };
    expect(sourceFilters([big], cols, 1, "bugs")).toEqual([{ field_id: "$created_at", op: "empty", join: "and" }]);
    expect(sourceFilters([{ ...big, op: "empty" }], cols, 1, "bugs")).toEqual([]);
    expect(sourceFilters([big, { ...eq, join: "or" }], cols, 1, "bugs")).toEqual([{ field_id: "bs", op: "eq", value: "Done", join: "and" }]);
    expect(sourceFilters([big, { ...eq, join: "or" }], cols, 0, "roadmap").map((f) => [f.field_id, f.join])).toEqual([["est", "and"], ["rs", "or"]]);
    // The boards are the groups; items' own times pass through; half-built filters drop out
    const onBugs = { field_id: GROUP, op: "eq", value: "bugs" };
    expect(sourceFilters([onBugs], cols, 0, "roadmap")).toEqual([{ field_id: "$created_at", op: "empty", join: "and" }]);
    expect(sourceFilters([onBugs, { field_id: "$created_by", op: "eq", value: "u1" }], cols, 1, "bugs")).toEqual([{ field_id: "$created_by", op: "eq", value: "u1", join: "and" }]);
    expect(sourceFilters([{ ...eq, value: "" }], cols, 0, "roadmap")).toEqual([]);
  });

  it("writes each source's columns and filters when saved", () => {
    const w = { id: "w", type: "combine", w: 12, h: 10, title: null, match: "name", sources: [{ board_id: "roadmap" }, { board_id: "bugs" }],
      view: { hidden: ["n:number:estimate", "n:date:due"], sort: [{ field_id: "n:date:due", dir: "asc" }], filters: [{ field_id: status.key, op: "eq", value: "r-done" }] } } as CombineWidget;
    const saved = withSources(w, [roadmap, bugs]);
    expect(saved.sources.map((s) => s.fields)).toEqual([["rname", "rs", "due"], ["title", "bs", "due2", "feat"]]);  // hidden, unless sorted by
    expect(saved.sources[1].filters).toEqual([{ field_id: "bs", op: "eq", value: "Done", join: "and" }]);
  });

  it("sorts items across boards: options in the combined order, empty values last either way", () => {
    const all = combinedBoard("all", [roadmap, bugs], cols);
    const items = [row("a", { [status.key]: "b-new" }), row("b", {}), row("c", { [status.key]: "r-stuck" }), row("d", { [status.key]: "r-done" })];
    const order = (dir: "asc" | "desc") => sortRows(items, [{ field_id: status.key, dir }], all, [], () => undefined).map((r) => r.id);
    expect(order("asc")).toEqual(["d", "c", "a", "b"]);
    expect(order("desc")).toEqual(["a", "c", "d", "b"]);
    expect(sortRows(items, [], all, [], () => undefined)).toBe(items);
  });

  it("keeps filters, sorts and hidden columns when switching to columns chosen by hand", () => {
    let n = 0;
    const { columns, keys } = toManual([roadmap, bugs], { hidden: ["n:text:due"] }, () => String(++n));
    expect(columns.map((c) => [c.key, c.name, c.fields])).toEqual([["c:1", "Status", ["rs", "bs"]], ["c:2", "Estimate", ["est"]], ["c:3", "Due", ["due"]], ["c:4", "Feature", ["feat"]]]);
    expect(rekeyView({ sort: [{ field_id: status.key, dir: "asc" }], hidden: ["n:date:due"] }, keys)).toMatchObject({ sort: [{ field_id: "c:1" }], hidden: ["c:3"] });
  });
});

describe("a lazy widget's card near the visible part of the page", () => {
  const view = { top: 100, bottom: 900 };
  const card = (top: number, height = 300, width = 400) => ({ top, bottom: top + height, width, height });
  it("counts a card on screen, also on a page too short to scroll", () => {
    expect(isNearView(card(120), view, 400)).toBe(true);
    expect(isNearView(card(600), view, 400)).toBe(true);
  });
  it("counts a card within the margin below or above, and not one further away", () => {
    expect(isNearView(card(1299), view, 400)).toBe(true);
    expect(isNearView(card(1301), view, 400)).toBe(false);
    expect(isNearView(card(-600), view, 400)).toBe(true);
    expect(isNearView(card(-601), view, 400)).toBe(false);
  });
  it("does not count a card that is not drawn", () => {
    expect(isNearView({ top: 0, bottom: 0, width: 0, height: 0 }, view, 400)).toBe(false);
  });
});
