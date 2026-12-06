/** How a public link's page (pages/PublicPage.tsx) stays current. A public page has no live feed, so it polls. Any site can
 *  frame the page, so each visitor of each such site polls: keep it cheap.
 *
 *  - Only one query polls: the page's version (`/version`, VERSION). The server builds it from change markers and reads
 *    no row values. The browser keeps the answer and asks again with its ETag, so a version that did not change comes
 *    back as a 304 with no body.
 *  - When the version changes, every other query is out of date (`usePublicVersion`): the queries on screen fetch again,
 *    and the others when they show again. Members and the catalog never fetch again.
 *  - The version polls only while the document is visible (`refetchIntervalInBackground: false`, set with this), and
 *    again when the window gets the focus. It polls every 30 s, and every 60 s once a poll brings nothing new.
 *  - A version refused with a 4xx (gone, locked) stops polling, and asks for the link again, so the page says why. Other
 *    failures (too many requests, the server, the network) poll every 2 minutes. */
import { useQuery, useQueryClient, type Query } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { api } from "./api";

export const LIVE_MS = 30_000;
export const QUIET_MS = 60_000;
export const RETRY_MS = 120_000;

/** The first key part of the version query. */
export const VERSION = "public-version";
/** Queries that a new version does not make out of date. */
const NEVER = new Set(["members", "meta", VERSION]);

/** Per query: the data of its last poll, when it came, and how many polls in a row brought nothing new. */
const seen = new WeakMap<Query, { at: number; data: unknown; quiet: number }>();

export function publicRefetchInterval(query: Query): number | false {
  if (query.queryKey[0] !== VERSION) return false;
  if (query.state.status === "error") {
    const status = errorStatus(query.state.error);
    return typeof status === "number" && status >= 400 && status < 500 && status !== 429 ? false : RETRY_MS;
  }
  const { dataUpdatedAt: at, data } = query.state;
  const last = seen.get(query);
  if (!last || last.at !== at) {
    // React Query keeps the same data object when a fetch brings equal data (structural sharing).
    seen.set(query, { at, data, quiet: last && last.data === data ? last.quiet + 1 : 0 });
  }
  return (seen.get(query)?.quiet ?? 0) > 0 ? QUIET_MS : LIVE_MS;
}

const errorStatus = (error: unknown) => (error as { status?: number } | null)?.status;

/** Whether a new version makes this query out of date. */
export const outdatedBy = (query: Query) => !NEVER.has(query.queryKey[0] as string);

export const versionQuery = (token: string, access: string | null) => ({
  queryKey: [VERSION, token, access],
  queryFn: () => api.get<{ version: string }>("/version"),
  retry: false,
  refetchOnWindowFocus: true,
});

/** Poll the page's version while `enabled`. A new version marks every other query out of date (`outdatedBy`). */
export function usePublicVersion(token: string, access: string | null, enabled: boolean): void {
  const qc = useQueryClient();
  const q = useQuery({ ...versionQuery(token, access), enabled });
  const version = q.data?.version;
  const last = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!version) return;
    if (last.current !== undefined && last.current !== version) void qc.invalidateQueries({ predicate: outdatedBy });
    last.current = version;
  }, [qc, version]);
  const status = errorStatus(q.error);
  useEffect(() => {
    if (status === 403 || status === 404) void qc.invalidateQueries({ queryKey: ["public", token] });
  }, [qc, status, token]);
}
