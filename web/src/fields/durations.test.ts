import { describe, expect, it } from "vitest";
import cases from "../../../shared-cases/durations.json";
import { formatClock, formatDuration, parseDuration, timerOf, totalSeconds } from "./durations";

describe("durations (shared with the backend)", () => {
  it.each(cases.parse)("parses $input", ({ input, seconds }) => {
    expect(parseDuration(input)).toBe(seconds === "error" ? undefined : seconds);
  });
  it.each(cases.format)("formats $seconds", ({ seconds, text }) => {
    expect(formatDuration(seconds)).toBe(text);
  });
});

describe("timers", () => {
  it("adds the running time", () => {
    const t = timerOf({ seconds: 60, started_at: "2026-05-01T09:00:00Z" })!;
    expect(totalSeconds(t, Date.parse("2026-05-01T09:01:30.900Z"))).toBe(150);
    expect(formatClock(totalSeconds(t, Date.parse("2026-05-01T10:05:09Z")))).toBe("1:06:09");
    expect(timerOf({ seconds: 5 })).toEqual({ seconds: 5, startedAt: null });
    expect(timerOf("1:30")).toBeNull();
  });
});
