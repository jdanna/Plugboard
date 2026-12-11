import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formulasChanged, GAP_MS } from "./formulaRefresh";

describe("formulasChanged", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  const stale = (qc: QueryClient, key: unknown[]) => qc.getQueryCache().find({ queryKey: key, exact: true })!.state.isInvalidated;

  it("marks the answers of the workspace only, and at most once in GAP_MS", () => {
    const qc = new QueryClient();
    const mine = ["formulas", "w1", { tiles: [1] }], other = ["formulas", "w2", { tiles: [1] }], rows = ["rows", "b1", {}];
    for (const key of [mine, other, rows]) qc.setQueryData(key, { ok: true });
    formulasChanged(qc, "w1");
    expect(stale(qc, mine)).toBe(true);
    expect(stale(qc, other)).toBe(false);
    expect(stale(qc, rows)).toBe(false);
    // A new answer, then many changes within the gap: one mark, when the gap is over.
    qc.setQueryData(mine, { ok: true });
    expect(stale(qc, mine)).toBe(false);
    for (let i = 0; i < 20; i++) formulasChanged(qc, "w1");
    expect(stale(qc, mine)).toBe(false);
    vi.advanceTimersByTime(GAP_MS - 1);
    expect(stale(qc, mine)).toBe(false);
    vi.advanceTimersByTime(2);
    expect(stale(qc, mine)).toBe(true);
    // After the gap, the next change marks at once again.
    qc.setQueryData(mine, { ok: true });
    vi.advanceTimersByTime(GAP_MS);
    formulasChanged(qc, "w1");
    expect(stale(qc, mine)).toBe(true);
  });

  it("marks every answer when the workspace is not known", () => {
    const qc = new QueryClient();
    qc.setQueryData(["formulas", "w1", {}], 1);
    qc.setQueryData(["formulas", "public", "p", "w"], 1);
    formulasChanged(qc, null);
    expect(stale(qc, ["formulas", "w1", {}])).toBe(true);
    expect(stale(qc, ["formulas", "public", "p", "w"])).toBe(true);
  });
});
