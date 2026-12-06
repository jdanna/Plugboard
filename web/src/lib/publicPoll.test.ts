import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { LIVE_MS, outdatedBy, publicRefetchInterval, QUIET_MS, RETRY_MS, VERSION } from "./publicPoll";

const queryOf = (qc: QueryClient, key: unknown[]) => qc.getQueryCache().find({ queryKey: key, exact: true })!;

describe("publicRefetchInterval", () => {
  it("polls the version only", () => {
    const qc = new QueryClient();
    for (const key of [["rows", "b", {}], ["board", "b"], ["pane", "p"], ["notebook", "n"], ["members", "w"], ["public", "t", null]]) {
      qc.setQueryData(key, { id: 1 });
      expect(publicRefetchInterval(queryOf(qc, key))).toBe(false);
    }
    qc.setQueryData([VERSION, "t", null], { version: "a" });
    expect(publicRefetchInterval(queryOf(qc, [VERSION, "t", null]))).toBe(LIVE_MS);
  });

  it("slows down once a poll brings nothing new, and speeds up when one does", () => {
    vi.useFakeTimers();
    const qc = new QueryClient();
    const key = [VERSION, "t", null];
    const data = { version: "a" };
    qc.setQueryData(key, data);
    const q = queryOf(qc, key);
    expect(publicRefetchInterval(q)).toBe(LIVE_MS);
    vi.advanceTimersByTime(30_000);
    qc.setQueryData(key, data); // the same object: nothing new (a 304 gives the browser's kept answer)
    expect(publicRefetchInterval(q)).toBe(QUIET_MS);
    expect(publicRefetchInterval(q)).toBe(QUIET_MS); // asked again for the same poll
    vi.advanceTimersByTime(60_000);
    qc.setQueryData(key, { version: "b" });
    expect(publicRefetchInterval(q)).toBe(LIVE_MS);
    vi.useRealTimers();
  });

  it("stops polling a version refused with a 4xx, and polls slowly after other failures", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    for (const [status, want] of [[404, false], [403, false], [429, RETRY_MS], [502, RETRY_MS]] as const) {
      const key = [VERSION, String(status)];
      await qc.fetchQuery({ queryKey: key, queryFn: () => Promise.reject(Object.assign(new Error("x"), { status })) }).catch(() => undefined);
      expect(publicRefetchInterval(queryOf(qc, key))).toBe(want);
    }
    await qc.fetchQuery({ queryKey: [VERSION, "net"], queryFn: () => Promise.reject(new TypeError("Failed to fetch")) }).catch(() => undefined);
    expect(publicRefetchInterval(queryOf(qc, [VERSION, "net"]))).toBe(RETRY_MS);
  });
});

describe("outdatedBy", () => {
  it("marks content and structure out of date, never members, the catalog or the version", () => {
    const qc = new QueryClient();
    const keys = [["rows", "b", {}], ["board", "b"], ["pane", "p"], ["notebook", "n"], ["public", "t", null], ["members", "w"], ["meta"], [VERSION, "t", null]];
    for (const key of keys) qc.setQueryData(key, { id: 1 });
    expect(keys.map((key) => outdatedBy(queryOf(qc, key)))).toEqual([true, true, true, true, true, false, false, false]);
  });
});
