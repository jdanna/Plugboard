import { beforeAll, describe, expect, it } from "vitest";
import { registerFieldTypes } from "../fields/types";
import type { Board, Field, Meta, Row } from "../lib/types";
import { ganttColumns, guessGantt } from "../views/ganttFields";
import { arrowPath, cascade, chartRange, clipSpan, colorLegend, dayDate, dayNumber, dragged, ganttGraph, ganttItem, ganttLines, ganttSpan, inConflict, scaleTicks, scheduleValues, shiftPoint,
  shiftValues, UNSCHEDULED, waitsFor, type GanttColumns, type GanttItem, type GanttSection } from "./ganttLayout";

const date = (id: string, config = {}) => ({ id, name: id, type: "date", config }) as unknown as Field;
const one: GanttColumns = { start: date("when"), end: null, depends: null, milestone: null, color: null };
const two: GanttColumns = { ...one, start: date("start"), end: date("end") };
const row = (values: Record<string, unknown>, id = "r") => ({ id, title: id, values }) as unknown as Row;
const day = (s: string) => dayNumber(new Date(`${s}T00:00:00`));

beforeAll(() => registerFieldTypes({ field_types: [
  { key: "date", filter_input: "date", groupable: [] },
  { key: "created_at", filter_input: "date", groupable: [], computed: true },
  { key: "checkbox", filter_input: "checkbox", groupable: [] },
  { key: "single_select", filter_input: "options", groupable: ["table", "kanban"] },
  { key: "connection", filter_input: "text", groupable: [], links_boards: true, multi_valued: true },
  { key: "text", filter_input: "text", groupable: [] },
] } as unknown as Meta));

function item(id: string, from: string | null, to: string | null, after: string[] = [], extra: Partial<GanttItem> = {}): GanttItem {
  const values = { when: from && to && from !== to ? `${from}/${to}` : from };
  return { ...ganttItem({ id: "b", name: "Board" }, row(values, id), one, null, true, () => true), after, ...extra };
}

describe("choosing columns", () => {
  const named = (name: string, type = "date", config = {}) => ({ id: name, name, type, config }) as unknown as Field;
  const board = (...fields: Field[]) => ({ id: "b", name: "B", fields }) as unknown as Board;

  it("defaults to the first date column, and drops columns deleted since", () => {
    const b = board(named("Name", "text"), named("Due"), named("Other"));
    expect(ganttColumns(b, {})?.start.id).toBe("Due");
    expect(ganttColumns(b, { fields: ["gone", "Other"] })?.start.id).toBe("Other");
    expect(ganttColumns(b, { fields: ["Due"], depends: "gone", color_by: "Due" })).toMatchObject({ end: null, depends: null, color: null });
    expect(ganttColumns(board(named("Name", "text")), {})).toBeNull();
  });

  it("guesses a start and an end column", () => {
    expect(guessGantt(board(named("Created", "created_at"), named("Start date"), named("Due date"))).fields).toEqual(["Start date", "Due date"]);
  });

  it("otherwise guesses the column that sounds like a span, then the first written one", () => {
    expect(guessGantt(board(named("Reported"), named("Timeline"))).fields).toEqual(["Timeline"]);
    expect(guessGantt(board(named("Created", "created_at"), named("Reported"))).fields).toEqual(["Reported"]);
  });

  it("guesses what it waits for among links to its own board, its milestones and status", () => {
    const status = named("Status", "single_select", { options: [] });
    const guess = guessGantt(board(named("Due"), named("Client", "connection", { target_board_id: "other" }), named("Related", "connection", { target_board_id: "b" }),
      named("Blocked by", "connection", { target_board_id: "b" }), named("Done", "checkbox"), named("Milestone", "checkbox"), status));
    expect(guess).toMatchObject({ depends: "Blocked by", milestone: "Milestone", color_by: "Status" });
    expect(guessGantt(board(named("Due"), named("Related", "connection", { target_board_id: "b" }))).depends).toBeNull();
  });
});

describe("days", () => {
  it("counts local days through daylight saving", () => {
    const a = new Date(2026, 2, 1), b = new Date(2026, 3, 1);
    expect(dayNumber(b) - dayNumber(a)).toBe(31);
    expect(dayDate(dayNumber(new Date(2026, 10, 2))).getDate()).toBe(2);
  });
});

describe("reading items", () => {
  it("reads one column's date or range", () => {
    expect(ganttSpan(row({ when: "2026-11-02" }), one)).toEqual({ from: day("2026-11-02"), to: day("2026-11-02") });
    expect(ganttSpan(row({ when: "2026-11-02/2026-11-09" }), one)).toEqual({ from: day("2026-11-02"), to: day("2026-11-09") });
    expect(ganttSpan(row({}), one)).toBeNull();
  });

  it("reads a start and an end column, either alone", () => {
    expect(ganttSpan(row({ start: "2026-11-02", end: "2026-11-05" }), two)).toEqual({ from: day("2026-11-02"), to: day("2026-11-05") });
    expect(ganttSpan(row({ start: "2026-11-02" }), two)).toEqual({ from: day("2026-11-02"), to: day("2026-11-02") });
    expect(ganttSpan(row({ end: "2026-11-05" }), two)).toEqual({ from: day("2026-11-05"), to: day("2026-11-05") });
  });

  it("ends a range on its end's day when only the start has a time", () => {
    // The end is a day without a time: it names the last day, as the table shows it.
    const start = new Date(2026, 4, 1, 14).toISOString();
    expect(ganttSpan(row({ when: `${start}/2026-05-03` }), one)).toEqual({ from: day("2026-05-01"), to: day("2026-05-03") });
    // An end at exactly midnight (a time) ends the day before.
    const midnight = new Date(2026, 4, 3).toISOString();
    expect(ganttSpan(row({ when: `${start}/${midnight}` }), one)).toEqual({ from: day("2026-05-01"), to: day("2026-05-02") });
    // A resize by one day writes the day after the one shown.
    expect(shiftValues({ row: row({ when: `${start}/2026-05-03` }), columns: one }, 0, 1)).toEqual({ when: `${start}/2026-05-04` });
  });

  it("puts reversed columns in order", () => {
    expect(ganttSpan(row({ start: "2026-11-09", end: "2026-11-02" }), two)).toEqual({ from: day("2026-11-02"), to: day("2026-11-09") });
    expect(shiftValues({ row: row({ start: "2026-11-09", end: "2026-11-02" }), columns: two }, 1, 1)).toEqual({ start: "2026-11-03", end: "2026-11-10" });
  });

  it("takes links, the milestone mark and the option's color from their columns", () => {
    const status = { id: "s", type: "single_select", config: { options: [{ id: "x", color: "red" }] } } as unknown as Field;
    const columns = { ...one, depends: { id: "d" } as Field, milestone: { id: "m" } as Field, color: status };
    const it = ganttItem({ id: "b", name: "B" }, row({ when: "2026-11-02", d: [{ id: "a", title: "A" }], m: true, s: "x" }), columns, "teal", true, () => true);
    expect([it.after, it.milestone, it.color]).toEqual([["a"], true, "red"]);
    expect(ganttItem({ id: "b", name: "B" }, row({}), columns, "teal", true, () => true).color).toBe("slate");
  });

  it("can't be moved when its dates are worked out", () => {
    const made = (writable: boolean) => ganttItem({ id: "b", name: "B" }, row({}), two, null, true, (f) => f.id === "start" || writable);
    expect([made(true).movable, made(false).movable]).toEqual([true, false]);
  });
});

describe("writing dates", () => {
  it("moves a day, a range and a time", () => {
    expect(shiftPoint("2026-10-31", 1)).toBe("2026-11-01");
    expect(shiftValues({ row: row({ when: "2026-11-02/2026-11-09" }), columns: one }, 2, 2)).toEqual({ when: "2026-11-04/2026-11-11" });
    const t = new Date(2026, 10, 2, 14, 30).toISOString();
    expect(new Date(shiftPoint(t, 1)).getHours()).toBe(14);
    expect(new Date(shiftPoint(t, 1)).getDate()).toBe(3);
  });

  it("stretches a single date into a range, and a range to one day stores one date", () => {
    expect(shiftValues({ row: row({ when: "2026-11-02" }), columns: one }, 0, 3)).toEqual({ when: "2026-11-02/2026-11-05" });
    expect(shiftValues({ row: row({ when: "2026-11-02/2026-11-05" }), columns: one }, 0, -3)).toEqual({ when: "2026-11-02" });
  });

  it("leaves an empty column empty on a move, and fills it on a stretch", () => {
    const only = { row: row({ start: "2026-11-02" }), columns: two };
    expect(shiftValues(only, 2, 2)).toEqual({ start: "2026-11-04" });
    expect(shiftValues(only, 0, 3)).toEqual({ start: "2026-11-02", end: "2026-11-05" });
  });

  it("schedules an item in either shape, local midnight for columns with times", () => {
    const span = { from: day("2026-11-02"), to: day("2026-11-05") };
    expect(scheduleValues(one, span)).toEqual({ when: "2026-11-02/2026-11-05" });
    expect(scheduleValues(one, { ...span, to: span.from })).toEqual({ when: "2026-11-02" });
    expect(scheduleValues(two, span)).toEqual({ start: "2026-11-02", end: "2026-11-05" });
    // A time range ending at midnight ends the day before, so it runs to the next one and reads back as these days.
    const timedColumn = { ...one, start: date("when", { include_time: true }) };
    const range = scheduleValues(timedColumn, span).when as string;
    expect(ganttSpan(row({ when: range }), timedColumn)).toEqual(span);
    const timed = scheduleValues({ ...one, start: date("when", { include_time: true }) }, { ...span, to: span.from }).when as string;
    expect(new Date(timed.split("/")[0]).getHours()).toBe(0);
  });

  it("keeps a bar's ends from crossing", () => {
    expect(dragged({ from: 10, to: 12 }, "move", 3)).toEqual({ from: 13, to: 15 });
    expect(dragged({ from: 10, to: 12 }, "start", 9)).toEqual({ from: 12, to: 12 });
    expect(dragged({ from: 10, to: 12 }, "end", -9)).toEqual({ from: 10, to: 10 });
  });
});

describe("writing into cells that don't match the chart", () => {
  it("carries ranges in a start and an end column whole", () => {
    expect(shiftValues({ row: row({ start: "2026-11-02/2026-11-12" }), columns: two }, 1, 1)).toEqual({ start: "2026-11-03/2026-11-13" });
    expect(shiftValues({ row: row({ start: "2026-11-02/2026-11-03", end: "2026-11-10/2026-11-12" }), columns: two }, 1, 1))
      .toEqual({ start: "2026-11-03/2026-11-04", end: "2026-11-11/2026-11-13" });
  });

  it("resizes only the ends of those ranges", () => {
    expect(shiftValues({ row: row({ start: "2026-11-02/2026-11-12" }), columns: two }, 0, 3)).toEqual({ start: "2026-11-02/2026-11-15" });
    expect(shiftValues({ row: row({ end: "2026-11-02/2026-11-12" }), columns: two }, -1, 0)).toEqual({ end: "2026-11-01/2026-11-12" });
    expect(shiftValues({ row: row({ start: "2026-11-02/2026-11-03", end: "2026-11-10/2026-11-12" }), columns: two }, 0, 2))
      .toEqual({ start: "2026-11-02/2026-11-03", end: "2026-11-10/2026-11-14" });
  });

  it("gives a timed column times, and keeps a bar's days when stretched from one midnight", () => {
    const timed = { ...one, start: date("when", { include_time: true }) };
    const moved = shiftValues({ row: row({ when: "2026-11-02" }), columns: timed }, 1, 1).when as string;
    expect(moved.length).toBeGreaterThan(10);
    expect(ganttSpan(row({ when: moved }), timed)).toEqual({ from: day("2026-11-03"), to: day("2026-11-03") });
    const midnight = new Date("2026-11-02T00:00:00").toISOString();
    const stretched = shiftValues({ row: row({ when: midnight }), columns: timed }, 0, 3).when as string;
    expect(ganttSpan(row({ when: stretched }), timed)).toEqual({ from: day("2026-11-02"), to: day("2026-11-05") });
  });
});

describe("dependencies", () => {
  const graph = (...items: GanttItem[]) => ganttGraph(items);
  const chain = () => graph(item("a", "2026-11-02", "2026-11-04"), item("b", "2026-11-05", "2026-11-06", ["a"]), item("c", "2026-11-09", "2026-11-10", ["b"]));
  const a = { from: day("2026-11-02"), to: day("2026-11-04") };

  it("stays put in a loop of links instead of chasing itself down the calendar", () => {
    const loop = graph(item("a", "2026-11-02", "2026-11-04"), item("b", "2026-11-05", "2026-11-06", ["a", "c"]), item("c", "2026-11-07", "2026-11-08", ["b"]));
    const moved = cascade(loop, "a", { from: a.from + 1, to: a.to + 1 }, "push");
    expect(moved.get("b")).toEqual({ from: day("2026-11-06"), to: day("2026-11-07") });
    expect(moved.has("c")).toBe(false);
  });

  it("pushes an item past everything it waits for, whichever arrives first", () => {
    const diamond = graph(item("a", "2026-11-02", "2026-11-04"), item("b", "2026-11-05", "2026-11-06", ["a"]), item("c", "2026-11-05", "2026-11-10", ["a"]), item("d", "2026-11-11", "2026-11-11", ["b", "c"]));
    const moved = cascade(diamond, "a", { from: a.from, to: a.to + 3 }, "push");
    expect(moved.get("c")?.to).toBe(day("2026-11-13"));
    expect(moved.get("d")?.from).toBe(day("2026-11-14"));
  });

  it("leaves alone what was already in conflict, if nothing before it moved", () => {
    const before = graph(item("a", "2026-11-02", "2026-11-04"), item("x", "2026-11-20", "2026-11-22"), item("y", "2026-11-21", "2026-11-22", ["x"]));
    expect(cascade(before, "a", { from: a.from, to: a.to + 1 }, "push").size).toBe(0);
  });

  it("lists each color once across boards", () => {
    const status = { ...date("status"), config: { options: [{ id: "d", label: "Done", color: "green" }, { id: "n", label: "New", color: "blue" }] } };
    const columns = { ...one, color: status };
    expect(colorLegend([columns, columns], [[row({ status: "d" })], [row({ status: "d" })]])).toEqual([{ name: "Done", color: "green" }]);
  });

  it("pushes only what it would overlap, down the chain, keeping lengths", () => {
    const moved = cascade(chain(), "a", { from: a.from + 2, to: a.to + 2 }, "push");
    expect([...moved.keys()]).toEqual(["b"]);
    expect(moved.get("b")).toEqual({ from: day("2026-11-07"), to: day("2026-11-08") });
    const far = cascade(chain(), "a", { from: a.from + 5, to: a.to + 5 }, "push");
    expect(far.get("b")).toEqual({ from: day("2026-11-10"), to: day("2026-11-11") });
    expect(far.get("c")).toEqual({ from: day("2026-11-12"), to: day("2026-11-13") });
  });

  it("doesn't pull anything earlier when pushing", () => {
    expect(cascade(chain(), "a", { from: a.from - 3, to: a.to - 3 }, "push").size).toBe(0);
  });

  it("keeps gaps both ways", () => {
    const later = cascade(chain(), "a", { from: a.from + 1, to: a.to + 1 }, "keep");
    expect(later.get("c")).toEqual({ from: day("2026-11-10"), to: day("2026-11-11") });
    expect(cascade(chain(), "a", { from: a.from - 1, to: a.to - 1 }, "keep").get("b")).toEqual({ from: day("2026-11-04"), to: day("2026-11-05") });
  });

  it("follows the end: stretching the start moves nothing", () => {
    expect(cascade(chain(), "a", { from: a.from - 2, to: a.to }, "keep").size).toBe(0);
  });

  it("leaves everything alone with `none`", () => {
    expect(cascade(chain(), "a", { from: a.from + 9, to: a.to + 9 }, "none").size).toBe(0);
  });

  it("pushes past the later of two predecessors", () => {
    const g = graph(item("a", "2026-11-02", "2026-11-04"), item("z", "2026-11-02", "2026-11-12"), item("b", "2026-11-13", "2026-11-14", ["a", "z"]));
    expect(cascade(g, "z", { from: day("2026-11-02"), to: day("2026-11-15") }, "push").get("b")?.from).toBe(day("2026-11-16"));
  });

  it("stops at items that can't move, and what waits for them", () => {
    const g = graph(item("a", "2026-11-02", "2026-11-04"), item("b", "2026-11-05", "2026-11-06", ["a"], { movable: false }), item("c", "2026-11-07", "2026-11-08", ["b"]));
    expect(cascade(g, "a", { from: a.from + 9, to: a.to + 9 }, "push").size).toBe(0);
  });

  it("survives a loop of links", () => {
    const g = graph(item("a", "2026-11-02", "2026-11-04", ["c"]), item("b", "2026-11-05", "2026-11-06", ["a"]), item("c", "2026-11-07", "2026-11-08", ["b"]));
    expect(cascade(g, "a", { from: a.from + 9, to: a.to + 9 }, "push").has("a")).toBe(false);
    expect(cascade(g, "a", { from: a.from + 9, to: a.to + 9 }, "keep").size).toBe(2);
  });

  it("finds loops before they're made", () => {
    expect(waitsFor(chain(), "c", "a")).toBe(true);
    expect(waitsFor(chain(), "a", "c")).toBe(false);
  });

  it("allows one to end the day the next starts", () => {
    expect(inConflict({ from: 1, to: 5 }, { from: 5, to: 6 })).toBe(false);
    expect(inConflict({ from: 1, to: 5 }, { from: 4, to: 6 })).toBe(true);
  });
});

describe("time scale", () => {
  it("runs over whole months around the items and today", () => {
    const r = chartRange([{ from: day("2026-11-10"), to: day("2026-11-12") }], day("2026-11-02"), "week", 0);
    expect(dayDate(r.from).getDate()).toBe(1);
    expect(dayDate(r.to + 1).getDate()).toBe(1);
    expect(r.from).toBeLessThanOrEqual(day("2026-09-21"));
    expect(r.to).toBeGreaterThanOrEqual(day("2026-12-24"));
  });

  it("stays within twenty years of today, and cuts bars outside at its edges", () => {
    const today = day("2026-11-02");
    const typo = { from: day("0026-05-01"), to: day("0026-05-03") };
    const r = chartRange([typo, { from: day("2026-11-10"), to: day("2026-11-12") }], today, "day", 0);
    expect(r.from).toBeGreaterThanOrEqual(day("2006-11-01"));
    expect(r.to - r.from).toBeLessThan(366 * 41);
    expect(clipSpan(typo, r)).toEqual({ from: r.from, to: r.from, cutStart: true, cutEnd: false });
    expect(clipSpan({ from: day("2026-11-01"), to: day("2999-01-01") }, r)).toEqual({ from: day("2026-11-01"), to: r.to, cutStart: false, cutEnd: true });
    expect(clipSpan({ from: day("2026-11-10"), to: day("2026-11-12") }, r)).toEqual({ from: day("2026-11-10"), to: day("2026-11-12"), cutStart: false, cutEnd: false });
  });

  it("fills the width it's given", () => {
    const r = chartRange([], day("2026-11-02"), "quarter", 2000);
    expect(r.to - r.from + 1).toBeGreaterThanOrEqual(2000);
  });

  it("has ticks covering every day of the range, on each scale", () => {
    const range = { from: day("2026-11-15"), to: day("2027-03-10") };
    for (const scale of ["day", "week", "month", "quarter"] as const) {
      const { top, bottom } = scaleTicks(scale, range, 1);
      for (const row of [top, bottom]) {
        expect(row[0].day).toBe(range.from);
        expect(row.reduce((n, t) => n + t.days, 0)).toBe(range.to - range.from + 1);
      }
    }
  });

  it("marks weekends, and starts weeks where the reader's do", () => {
    const range = { from: day("2026-11-02"), to: day("2026-11-30") };
    expect(scaleTicks("day", range, 1).bottom.filter((t) => t.weekend).length).toBe(8);
    expect(dayDate(scaleTicks("week", range, 0).bottom[1].day).getDay()).toBe(0);
    expect(dayDate(scaleTicks("week", range, 1).bottom[1].day).getDay()).toBe(1);
  });

  it("names quarters", () => {
    expect(scaleTicks("quarter", { from: day("2026-11-15"), to: day("2027-02-10") }, 1).bottom.map((t) => t.label)).toEqual(["Q4", "Q1"]);
  });
});

describe("lines", () => {
  const section = (id: string, ...items: GanttItem[]): GanttSection => ({ id, name: id, color: null, items });
  const dated = (id: string) => item(id, "2026-11-02", "2026-11-04");
  const none = new Set<string>();

  it("heads sections only when there are several", () => {
    expect(ganttLines([section("a", dated("1"))], none, false).map((l) => l.kind)).toEqual(["item"]);
    expect(ganttLines([section("a", dated("1")), section("b", dated("2"))], none, false).map((l) => l.kind)).toEqual(["section", "item", "section", "item"]);
  });

  it("gives a section the span of its items, and hides them when collapsed", () => {
    const lines = ganttLines([section("a", dated("1"), item("2", "2026-11-20", "2026-11-22")), section("b", dated("3"))], new Set(["a"]), false);
    expect(lines.map((l) => l.kind)).toEqual(["section", "section", "item"]);
    expect(lines[0]).toMatchObject({ collapsed: true, count: 2, span: { from: day("2026-11-02"), to: day("2026-11-22") } });
  });

  it("leaves out sections with nothing dated, and gathers undated items last, closed", () => {
    const sections = [section("a", dated("1"), item("2", null, null)), section("b", item("3", null, null))];
    const closed = ganttLines(sections, none, false);
    expect(closed.map((l) => (l.kind === "item" ? l.item.rowId : l.id))).toEqual(["1", UNSCHEDULED]);
    expect(closed[1]).toMatchObject({ count: 2, collapsed: true });
    expect(ganttLines(sections, none, true).map((l) => (l.kind === "item" ? l.item.rowId : l.id))).toEqual(["1", UNSCHEDULED, "2", "3"]);
  });

  it("lists a row in several sections once under Not scheduled", () => {
    const undated = item("2", null, null);
    expect(ganttLines([section("a", undated), section("b", undated)], none, true).filter((l) => l.kind === "item")).toHaveLength(1);
  });

  it("routes arrows straight in with room, around without", () => {
    expect(arrowPath(0, 10, 100, 44, 34)).toBe("M0 10H90V44H100");
    expect(arrowPath(100, 10, 40, 44, 34)).toBe("M100 10H110V27H30V44H40");
    expect(arrowPath(100, 44, 40, 10, 34)).toBe("M100 44H110V27H30V10H40");
  });
});
