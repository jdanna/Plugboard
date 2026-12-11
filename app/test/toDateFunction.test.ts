import { describe, expect, it } from "vitest";
import { FUNCTIONS } from "../src/formula/functions";
import { parseLooseDate } from "../src/formula/parseDate";
import { DateTime, Day, FormulaError } from "../src/formula/values";

const day = (v: unknown, order?: "MDY" | "DMY") => String(parseLooseDate(v, order));

describe("TODATE", () => {
  it("reads days in the usual formats", () => {
    for (const text of [
      "2026-03-04", "2026/3/4", "2026.03.04", "20260304", "3/4/2026", "03-04-26", "3.4.2026", "March 4, 2026", "Mar 4 2026",
      "Mar. 4, 2026", "4 March 2026", "4-Mar-2026", "04 Mar 26", "4th of March 2026", "March 4th, 2026", "Wed, 4 Mar 2026",
      "Wednesday, March 4, 2026", "2026 March 4", "  march   4,2026 ", "4Mar2026",
    ]) expect(day(text), text).toBe("2026-03-04");
    expect(parseLooseDate("3/4/2026")).toBeInstanceOf(Day);
    expect(day(20260304)).toBe("2026-03-04");
  });

  it("uses the order only when both numbers can be a month", () => {
    expect(day("3/4/2026", "DMY")).toBe("2026-04-03");
    expect(day("25/12/2026")).toBe("2026-12-25");
    expect(day("12/25/2026", "DMY")).toBe("2026-12-25");
  });

  it("reads a month without a day as its first day, and years of two digits", () => {
    expect(day("March 2026")).toBe("2026-03-01");
    expect(day("2026-03")).toBe("2026-03-01");
    expect(day("03/2026")).toBe("2026-03-01");
    expect(day("1/2/68")).toBe("2068-01-02");
    expect(day("1/2/69")).toBe("1969-01-02");
  });

  it("reads a time, with UTC when the text names no zone", () => {
    const iso = (text: string) => (parseLooseDate(text) as DateTime).iso();
    expect(parseLooseDate("3/4/2026 2:30 PM")).toBeInstanceOf(DateTime);
    expect(iso("3/4/2026 2:30 PM")).toBe("2026-03-04T14:30:00+00:00");
    expect(iso("March 4, 2026 at 12:05am")).toBe("2026-03-04T00:05:00+00:00");
    expect(iso("4 Mar 2026 2pm")).toBe("2026-03-04T14:00:00+00:00");
    expect(iso("2026-03-04T14:30:05Z")).toBe("2026-03-04T14:30:05+00:00");
    expect(iso("2026-03-04 14:30:05.250-05:00")).toBe("2026-03-04T14:30:05.250000-05:00");
    expect(iso("Wed, 04 Mar 2026 14:30:00 GMT")).toBe("2026-03-04T14:30:00+00:00");
    expect(iso("Wed, 04 Mar 2026 14:30:00 +0100")).toBe("2026-03-04T14:30:00+01:00");
    expect(iso("3/4/2026 9:00 EST")).toBe("2026-03-04T09:00:00-05:00");
    expect((parseLooseDate("3/4/2026 9:00 EST") as DateTime).ms).toBe(Date.UTC(2026, 2, 4, 14));
  });

  it("keeps a date, and gives blank for blank", () => {
    const d = new Day(2026, 3, 4);
    expect(parseLooseDate(d)).toBe(d);
    expect(parseLooseDate("")).toBeNull();
    expect(parseLooseDate("   ")).toBeNull();
    expect(parseLooseDate(null)).toBeNull();
    expect(day(["3/4/2026", "x"])).toBe("2026-03-04");
  });

  it("refuses text that is no date", () => {
    for (const text of ["hello", "2026-13-01", "2/30/2026", "31/31/2026", "March 4", "3/4", "12:30", "Marc 4 2026", "3/4/2026 25:00",
      "3/4/2026 13:00 pm", "x".repeat(200), "2026-03-04 extra", true]) {
      expect(() => parseLooseDate(text), String(text)).toThrow(FormulaError);
    }
  });

  it("is a function of every formula", () => {
    expect(String(FUNCTIONS.TODATE(["4 March 2026"]))).toBe("2026-03-04");
    expect(String(FUNCTIONS.TODATE(["3/4/2026", "dmy"]))).toBe("2026-04-03");
    expect(() => FUNCTIONS.TODATE(["3/4/2026", "YMD"])).toThrow(FormulaError);
    expect(FUNCTIONS.DAYS([FUNCTIONS.TODATE(["March 11, 2026"]), FUNCTIONS.TODATE(["3/4/26"])])).toBe(7);
  });
});
