/** Whole-board load benchmark: where the time of `rows/query {}` goes (board cache plan, Phase 1).
 *
 *  Parts: the SQL read of every row, the `DataGraph` load, `rowDict` (each column's value), the subitem and comment
 *  counts, and `JSON.stringify` of the answer. `cached lines` is the work of a board cache build (one JSON text per row).
 *
 *  Run: `npm run bench -w app -- rowsPayload`. Sizes: `BENCH_SIZES=5000,10000` (default 5000,10000). */
import { describe, expect, it } from "vitest";
import { rowQuery, rowsPayload } from "../src/api/routes/rows";
import { boardLines, wholeBoardRows } from "../src/boardCache/lines";
import { seed } from "./rowQueries.bench";

declare const process: { env: Record<string, string | undefined> };
const SIZES = (process.env.BENCH_SIZES ?? "5000,10000").split(",").map(Number);
const RUNS = Number(process.env.BENCH_RUNS ?? 7);

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

function time(fn: () => unknown): number {
  fn(); // warm
  const ms: number[] = [];
  for (let i = 0; i < RUNS; i++) {
    const t0 = performance.now();
    fn();
    ms.push(performance.now() - t0);
  }
  return Math.round(median(ms) * 10) / 10;
}

/** With `BENCH_PROFILE=<file>`, a CPU profile of 10 whole loads (open it in Chrome DevTools). */
async function profile(file: string, fn: () => unknown): Promise<void> {
  const { Session } = await import("node:inspector/promises");
  const { writeFileSync } = await import("node:fs");
  const session = new Session();
  session.connect();
  await session.post("Profiler.enable");
  await session.post("Profiler.setSamplingInterval", { interval: 100 });
  await session.post("Profiler.start");
  for (let i = 0; i < 10; i++) fn();
  const { profile: p } = await session.post("Profiler.stop");
  writeFileSync(file, JSON.stringify(p));
  session.disconnect();
}

describe("whole-board load", () => {
  for (const n of SIZES) {
    it(`${n} rows`, async () => {
      const s = seed(n);
      const q = {};
      if (process.env.BENCH_PROFILE) {
        await profile(process.env.BENCH_PROFILE, () => {
          const [rows, , g, total] = rowQuery(s.ctx, s.board, q);
          return JSON.stringify(rowsPayload(s.ctx, s.board, rows, "values", g, [total, n, 0])).length;
        });
      }
      const parts = {
        "query (SQL read + graph load)": time(() => rowQuery(s.ctx, s.board, q)),
        "query + rowsPayload": time(() => {
          const [rows, , g, total] = rowQuery(s.ctx, s.board, q);
          return rowsPayload(s.ctx, s.board, rows, "values", g, [total, n, 0]);
        }),
        "query + rowsPayload + JSON": time(() => {
          const [rows, , g, total] = rowQuery(s.ctx, s.board, q);
          return JSON.stringify(rowsPayload(s.ctx, s.board, rows, "values", g, [total, n, 0])).length;
        }),
        "fast path (stored and kept values)": time(() => wholeBoardRows(s.ctx, s.board)!.rows.length),
        "fast path + JSON": time(() => JSON.stringify(wholeBoardRows(s.ctx, s.board)!.rows).length),
        "cached lines (build)": time(() => boardLines(s.ctx, s.board)!.lines.length),
      };
      console.log(JSON.stringify({ rows: n, ms: parts }));
      expect(parts["query + rowsPayload"]).toBeGreaterThan(0);
    });
  }
});
