/** How often a public link's page (pages/PublicPage.tsx) fetches each query again. A public page has no live feed, so it
 *  polls. Any site can frame the page, so each visitor of each such site polls: keep it cheap.
 *
 *  - Queries poll only while the document is visible (`refetchIntervalInBackground: false`, set with this).
 *  - Content (rows, a notebook) polls every 30 s, and every 60 s once a poll brings nothing new.
 *  - Structure (a board's columns and views, a pane's layout, the link itself) polls every 5 minutes.
 *  - Members do not poll.
 *  - A query that failed with a 4xx (gone, not part of the page, too many requests) stops polling. Other failures (the
 *    server or the network) poll every 2 minutes. */
import type { Query } from "@tanstack/react-query";

export const LIVE_MS = 30_000;
export const QUIET_MS = 60_000;
export const RETRY_MS = 120_000;
export const STRUCTURE_MS = 300_000;

const STRUCTURE = new Set(["board", "pane", "public"]);
const NEVER = new Set(["members", "meta"]);

/** Per query: the data of its last poll, when it came, and how many polls in a row brought nothing new. */
const seen = new WeakMap<Query, { at: number; data: unknown; quiet: number }>();

export function publicRefetchInterval(query: Query): number | false {
  const kind = query.queryKey[0] as string;
  if (NEVER.has(kind)) return false;
  if (query.state.status === "error") {
    const status = (query.state.error as { status?: number } | null)?.status;
    return typeof status === "number" && status >= 400 && status < 500 ? false : RETRY_MS;
  }
  if (STRUCTURE.has(kind)) return STRUCTURE_MS;
  const { dataUpdatedAt: at, data } = query.state;
  const last = seen.get(query);
  if (!last || last.at !== at) {
    // React Query keeps the same data object when a fetch brings equal data (structural sharing).
    seen.set(query, { at, data, quiet: last && last.data === data ? last.quiet + 1 : 0 });
  }
  return (seen.get(query)?.quiet ?? 0) > 0 ? QUIET_MS : LIVE_MS;
}
