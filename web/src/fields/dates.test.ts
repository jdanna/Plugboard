import { describe, expect, it } from "vitest";
import shared from "../../../shared-cases/relative_days.json";
import { dateVariants, fromDateParts, relativeDay, relativeDayLabel, relativeOperand } from "./dates";

describe("relative days in date filters (shared with services/filters.py)", () => {
  for (const c of shared.cases) {
    it(JSON.stringify(c.operand), () => expect(relativeDay(c.operand)).toBe(c.offset));
  }
  it("writes what it reads", () => {
    for (const n of [0, 1, -1, 7, -30]) expect(relativeDay(relativeOperand(n))).toBe(n);
    expect([-3, -1, 0, 1, 3].map(relativeDayLabel)).toEqual(["3 days ago", "yesterday", "today", "tomorrow", "in 3 days"]);
  });
});

describe("date variants (shortened to fit narrow columns)", () => {
  // Written in the test's locale; the shapes, not the punctuation, are what matter.
  const day = (o: Intl.DateTimeFormatOptions, v = "2026-11-10") => new Intl.DateTimeFormat(undefined, o).format(new Date(`${v}T00:00:00`));
  it("a day goes from full to numbers, year last to go", () => {
    expect(dateVariants("2026-11-10")).toEqual([
      day({ month: "short", day: "numeric", year: "numeric" }),
      day({ month: "2-digit", day: "2-digit", year: "numeric" }),
      day({ month: "2-digit", day: "2-digit", year: "2-digit" }),
      day({ month: "2-digit", day: "2-digit" }),
    ]);
  });
  it("times keep their time first, then shorten to the day", () => {
    const v = dateVariants("2026-11-10T15:30:00Z");
    expect(v).toHaveLength(6);
    expect(v.at(-1)).toBe(day({ month: "2-digit", day: "2-digit" }, new Date("2026-11-10T15:30:00Z").toLocaleDateString("en-CA")));
  });
  it("ranges shorten as ranges", () => {
    const v = dateVariants("2026-05-01/2026-05-09");
    expect(v).toHaveLength(4);
    expect(v[1]).toMatch(/2026.*2026/);
    expect(v[3]).not.toMatch(/26/);
    expect(dateVariants("nonsense")).toEqual(["nonsense"]);
    expect(dateVariants(null)).toEqual([]);
  });
});

describe("fromDateParts", () => {
  const withTz = (tz: string, fn: () => void) => {
    const was = process.env.TZ;
    process.env.TZ = tz;
    try { fn(); } finally { if (was === undefined) delete process.env.TZ; else process.env.TZ = was; }
  };

  it("keeps a bare day in a column without times", () => {
    withTz("America/New_York", () => expect(fromDateParts({ date: "2026-12-15", time: "" })).toBe("2026-12-15"));
  });

  it("sends a day without a time in a timed column as the reader's midnight", () => {
    withTz("America/New_York", () => expect(fromDateParts({ date: "2026-12-15", time: "" }, true)).toBe("2026-12-15T05:00:00.000Z"));
    withTz("Asia/Tokyo", () => expect(fromDateParts({ date: "2026-12-15", time: "" }, true)).toBe("2026-12-14T15:00:00.000Z"));
  });

  it("sends a given time as that local instant", () => {
    withTz("America/New_York", () => expect(fromDateParts({ date: "2026-12-15", time: "09:30" }, true)).toBe("2026-12-15T14:30:00.000Z"));
  });

  it("sends nothing without a day", () => expect(fromDateParts({ date: "", time: "10:00" }, true)).toBeNull());
});
