import { describe, expect, it } from "vitest";
import { defaultSchedule, intervalMinutes, scheduleText } from "./schedule";

describe("scheduleText", () => {
  it("says when a schedule runs", () => {
    expect(scheduleText({ mode: "interval", every: 15, unit: "minutes" })).toBe("Every 15 minutes");
    expect(scheduleText({ mode: "interval", every: 1, unit: "hours" })).toBe("Every hour");
    expect(scheduleText(defaultSchedule("UTC"))).toBe("Weekdays at 09:00");
    expect(scheduleText({ mode: "daily", time: "18:30", days: [3, 0], tz: "UTC" })).toBe("Mon, Thu at 18:30");
    expect(scheduleText({ mode: "daily", time: "07:00", days: [6, 5] })).toBe("Weekends at 07:00");
    expect(scheduleText({ mode: "daily", time: "07:00", days: [0, 1, 2, 3, 4, 5, 6] })).toBe("Every day at 07:00");
    expect(scheduleText(undefined)).toBe("");
  });
  it("counts an interval in minutes", () => {
    expect(intervalMinutes({ mode: "interval", every: 2, unit: "hours" })).toBe(120);
    expect(intervalMinutes({ mode: "interval", every: 4, unit: "minutes" })).toBe(4);
  });
});
