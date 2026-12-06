import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { LIVE_MS, publicRefetchInterval, QUIET_MS, RETRY_MS, STRUCTURE_MS } from "./publicPoll";

const queryOf = (qc: QueryClient, key: unknown[]) => qc.getQueryCache().find({ queryKey: key, exact: true })!;

describe("publicRefetchInterval", () => {
  it("polls content often, structure seldom, and members never", () => {
    const qc = new QueryClient();
    qc.setQueryData(["rows", "b", {}], { rows: [1] });
    qc.setQueryData(["board", "b"], { id: "b" });
    qc.setQueryData(["pane", "p"], { id: "p" });
    qc.setQueryData(["members", "w"], []);
    expect(publicRefetchInterval(queryOf(qc, ["rows", "b", {}]))).toBe(LIVE_MS);
    expect(publicRefetchInterval(queryOf(qc, ["board", "b"]))).toBe(STRUCTURE_MS);
    expect(publicRefetchInterval(queryOf(qc, ["pane", "p"]))).toBe(STRUCTURE_MS);
    expect(publicRefetchInterval(queryOf(qc, ["members", "w"]))).toBe(false);
  });

  it("slows down once a poll brings nothing new, and speeds up when one does", () => {
    vi.useFakeTimers();
    const qc = new QueryClient();
    const key = ["rows", "b", {}];
    const data = { rows: [1] };
    qc.setQueryData(key, data);
    const q = queryOf(qc, key);
    expect(publicRefetchInterval(q)).toBe(LIVE_MS);
    vi.advanceTimersByTime(30_000);
    qc.setQueryData(key, data); // the same object: nothing new
    expect(publicRefetchInterval(q)).toBe(QUIET_MS);
    expect(publicRefetchInterval(q)).toBe(QUIET_MS); // asked again for the same poll
    vi.advanceTimersByTime(60_000);
    qc.setQueryData(key, { rows: [1, 2] });
    expect(publicRefetchInterval(q)).toBe(LIVE_MS);
    vi.useRealTimers();
  });

  it("stops polling a query refused with a 4xx, and polls slowly after other failures", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    for (const [status, want] of [[404, false], [403, false], [429, false], [502, RETRY_MS]] as const) {
      const key = ["rows", String(status)];
      await qc.fetchQuery({ queryKey: key, queryFn: () => Promise.reject(Object.assign(new Error("x"), { status })) }).catch(() => undefined);
      expect(publicRefetchInterval(queryOf(qc, key))).toBe(want);
    }
    await qc.fetchQuery({ queryKey: ["rows", "net"], queryFn: () => Promise.reject(new TypeError("Failed to fetch")) }).catch(() => undefined);
    expect(publicRefetchInterval(queryOf(qc, ["rows", "net"]))).toBe(RETRY_MS);
  });
});
