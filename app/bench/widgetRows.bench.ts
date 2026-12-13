/** Widget rows benchmark (audit finding PERF2-8): what a summary or chart widget downloads from a big board, with the
 *  whole rows, with `fields` (the columns that the widget reads), and as `rows/tally` (counts of distinct values).
 *
 *  Run: `npm run bench -w app -- bench/widgetRows.bench.ts`. Sizes: `BENCH_SIZES=2000,10000` (default 10000). */
import { describe, it } from "vitest";
import { router as rows } from "../src/api/routes/rows";
import { seed } from "../test/rowQueryWorld";
import { call, routeApp } from "../test/routeApp";

declare const process: { env: Record<string, string | undefined> };

const SIZES = (process.env.BENCH_SIZES ?? "10000").split(",").map(Number);
const RUNS = Number(process.env.BENCH_RUNS ?? 5);

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

describe("widget rows", () => {
  for (const n of SIZES) {
    it(`${n} rows`, async () => {
      const w = seed(n);
      const app = routeApp([rows], w.users[0]);
      const ask = async (body: Record<string, unknown>, path = "query") => {
        const times: number[] = [];
        let size = 0;
        for (let i = 0; i < RUNS; i++) {
          const t = performance.now();
          const got = await call(app, "POST", `/boards/${w.main.id}/rows/${path}`, body);
          times.push(performance.now() - t);
          size = JSON.stringify(got.json).length;
        }
        return `${median(times).toFixed(0)} ms, ${(size / 1e6).toFixed(2)} MB`;
      };
      console.log(`[${n}] whole rows (no copy): ${await ask({})}`);
      console.log(`[${n}] fields, one column: ${await ask({ fields: [w.f.value] })}`);
      console.log(`[${n}] fields, three columns: ${await ask({ fields: [w.f.value, w.f.status, w.f.weighted] })}`);
      console.log(`[${n}] tally, one column: ${await ask({ fields: [w.f.status] }, "tally")}`);
      console.log(`[${n}] tally, a number column: ${await ask({ fields: [w.f.value] }, "tally")}`);
      console.log(`[${n}] tally, chart x, y, by: ${await ask({ fields: [w.f.status, w.f.value, w.f.owner] }, "tally")}`);
      console.log(`[${n}] tally, a computed column: ${await ask({ fields: [w.f.weighted, w.f.status] }, "tally")}`);
    }, 600_000);
  }
});
