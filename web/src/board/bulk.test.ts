import { describe, expect, it, vi } from "vitest";

vi.mock("../edition", () => ({ noteResponse: () => {} }));
const { BULK_MAX, BulkStopped, inBatches } = await import("./bulk");
const { ApiError } = await import("../lib/api");

const ids = (n: number) => Array.from({ length: n }, (_, i) => `id${i}`);

describe("bulk requests in batches", () => {
  it("send at most BULK_MAX ids a request, in order, and add up the counts", async () => {
    const sent: string[][] = [];
    const res = await inBatches(ids(2500), async (part) => { sent.push(part); return { count: part.length }; });
    expect(sent.map((p) => p.length)).toEqual([BULK_MAX, BULK_MAX, 500]);
    expect(sent.flat()).toEqual(ids(2500));
    expect(res.count).toBe(2500);
  });

  it("send one request for a small selection", async () => {
    const send = vi.fn(async (part: string[]) => ({ count: part.length }));
    expect((await inBatches(ids(3), send)).count).toBe(3);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("stop at the first failure and say how many items changed", async () => {
    let n = 0;
    const err = await inBatches(ids(2500), async (part) => {
      if (n++ === 1) throw new ApiError(500, "Server error");
      return { count: part.length };
    }).catch((e) => e);
    expect(err).toBeInstanceOf(BulkStopped);
    expect(err.done).toBe(BULK_MAX);
    expect(err.message).toMatch(/^1000 of 2500 items changed before the failure: Server error/);
    expect(n).toBe(2);
  });

  it("give the first failure as it came when nothing changed", async () => {
    const e = new ApiError(403, "Forbidden");
    await expect(inBatches(ids(10), async () => { throw e; })).rejects.toBe(e);
  });
});
