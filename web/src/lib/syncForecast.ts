/** The poll intervals an admin may choose for a connection, and what an interval costs (Settings → Integrations, the
 *  connection's settings). The server keeps every interval between 10 minutes and a day (`POLL_MINUTES` in
 *  app/src/integrations/connections.ts) and polls at least every `hooked_minutes` while webhooks arrive. */
import type { ConnectionSync } from "./types";

export const POLL_CHOICES = [10, 15, 30, 60, 240, 1440];
export const DEFAULT_POLL = 15;

export function pollLabel(minutes: number): string {
  if (minutes === 1440) return "day";
  if (minutes % 60 === 0) return minutes === 60 ? "hour" : `${minutes / 60} hours`;
  return `${minutes} minutes`;
}

/** The choices, with `current` among them when an admin or an older server set another value. */
export function pollChoices(current: number): number[] {
  return POLL_CHOICES.includes(current) ? POLL_CHOICES : [...POLL_CHOICES, current].sort((a, b) => a - b);
}

export interface Forecast {
  /** The interval that would apply now: `minutes`, or `hooked_minutes` while webhooks arrive, whichever is longer. */
  every: number;
  /** Polls a day at that interval. */
  syncs: number;
  /** Requests a day of those polls, from the last 7 days' requests for each sync; null before a week holds a sync. */
  requests: number | null;
}

/** What polls at `minutes` would cost a day, as the connection syncs now (webhooks arriving or not). Webhook syncs
 *  come on top. */
export function forecast(minutes: number, sync: Pick<ConnectionSync, "webhooks" | "hooked_minutes" | "usage">): Forecast {
  const every = sync.webhooks === "live" ? Math.max(minutes, sync.hooked_minutes) : minutes;
  const syncs = Math.round(1440 / Math.max(1, every));
  const { requests, syncs: done, failed } = sync.usage.week;
  const runs = done + failed;
  return { every, syncs, requests: runs ? Math.round((requests / runs) * syncs) : null };
}
