/** Scheduled automations' `schedule` setting (app/src/automations/schedule.ts `clean`): every N minutes or hours, or a
 *  time of day on chosen weekdays (0 is Monday) in a timezone. */
export type Schedule =
  | { mode: "interval"; every: number; unit: "minutes" | "hours" }
  | { mode: "daily"; time: string; days: number[]; tz?: string };

export const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

/** Where a new schedule starts: weekday mornings, where the editor is. */
export const defaultSchedule = (tz?: string): Schedule => ({ mode: "daily", time: "09:00", days: [0, 1, 2, 3, 4], ...(tz ? { tz } : {}) });

export const intervalMinutes = (s: Extract<Schedule, { mode: "interval" }>) => (Number(s.every) || 0) * (s.unit === "hours" ? 60 : 1);

/** "Every 15 minutes", "Weekdays at 09:00", "Mon, Thu at 18:30"… */
export function scheduleText(s: Schedule | undefined | null): string {
  if (!s) return "";
  if (s.mode === "interval") {
    const unit = s.unit === "hours" ? "hour" : "minute";
    return Number(s.every) === 1 ? `Every ${unit}` : `Every ${s.every} ${unit}s`;
  }
  const days = [...new Set(s.days ?? [])].sort();
  const key = days.join("");
  const when = key === "0123456" ? "Every day" : key === "01234" ? "Weekdays" : key === "56" ? "Weekends"
    : days.map((d) => WEEKDAYS[d]).join(", ");
  return `${when} at ${s.time}`;
}
