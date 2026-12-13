/** Public link benchmark: what one anonymous call costs the customer's thread on a big board (audit findings PERF-7 and
 *  SURF-12).
 *
 *  - `version`: the version a public page polls (`contentVersion`, and the route with its memo).
 *  - `search`: a public row query with search text.
 *  - `members`: the names of the people that the page's rows name.
 *
 *  Run: `npm run bench -w app -- bench/publicLinks.bench.ts`. Sizes: `BENCH_SIZES=2000,10000` (default 10000). */
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { HonoEnv } from "../src/api/app";
import { publicRouter } from "../src/api/routes/publicLinks";
import type { PublicLink } from "../src/models";
import * as pl from "../src/services/publicLinks";
import { limiter } from "../src/services/ratelimit";
import { T0, ctx, db, seed, uid } from "../test/rowQueryWorld";

declare const process: { env: Record<string, string | undefined> };

const SIZES = (process.env.BENCH_SIZES ?? "10000").split(",").map(Number);
const RUNS = Number(process.env.BENCH_RUNS ?? 7);

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

async function time(runs: number, fn: () => unknown): Promise<number> {
  const out: number[] = [];
  for (let i = 0; i < runs; i++) {
    const t = performance.now();
    await fn();
    out.push(performance.now() - t);
  }
  return median(out);
}

function app(): Hono<HonoEnv> {
  const api = new Hono<HonoEnv>();
  api.onError((err, c) => c.json({ detail: err.message }, ((err as { status?: number }).status ?? 500) as 404));
  api.use("*", async (c, next) => {
    c.set("ctx", ctx);
    await next();
  });
  api.route("/api/v1", publicRouter);
  return api;
}

describe("public links", () => {
  for (const n of SIZES) {
    it(`${n} rows`, async () => {
      const w = seed(n);
      const viewId = uid();
      db.insert("board_view", { id: viewId, board_id: w.main.id, name: "V", type: "table", config: { filters: [] }, position: 0, created_at: T0, updated_at: T0 });
      const link = { id: uid(), workspace_id: w.ws, token: `tok${uid()}`, kind: "view", board_id: w.main.id, view_id: viewId, pane_id: null,
        notebook_id: null, label: null, password_hash: null, form: null, created_by: w.users[0], created_at: T0, updated_at: T0 };
      db.insert("public_link", link);
      const api = app();
      const get = (path: string) => api.request(`https://x/api/v1/public/${link.token}${path}`, { headers: { "cf-connecting-ip": "203.0.113.9" } });
      const post = (path: string, body: unknown) => api.request(`https://x/api/v1/public/${link.token}${path}`,
        { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.9" } });
      const each = async (fn: () => Promise<Response>) => {
        limiter.reset();
        const res = await fn();
        expect(res.status).toBe(200);
        await res.text();
      };

      const fn = () => pl.contentVersion(ctx, pl.load(ctx, link as unknown as PublicLink));
      const version = await time(RUNS, fn);
      // A write that the page shows: the next version, search and member list are computed again.
      // The clock moves past the times in which a kept answer is used after a change (`VERSION_REUSE_MS`, `SEARCH_REUSE_MS`).
      let k = 0;
      vi.useFakeTimers({ toFake: ["Date"] });
      const touch = () => {
        db.run('UPDATE "row" SET position = ? WHERE id = ?', 1e6 + ++k, w.rows[0]);
        vi.setSystemTime(Date.now() + 31_000);
      };
      const cold = async (fn: () => Promise<void>) => time(RUNS, async () => { touch(); await fn(); });
      const routeCold = await cold(() => each(() => get("/version")));
      const route = await time(RUNS, () => each(() => get("/version")));
      const search = (q: string) => () => each(() => post(`/boards/${w.main.id}/rows/query`, { filters: [], q, limit: 100 }));
      // The text builds after the answer (`ctx.waitUntil`), in slices: the longest slice is the longest the thread is held.
      const builds: Promise<unknown>[] = [];
      (ctx.owner as unknown as { background: (p: Promise<unknown>) => void }).background = (p) => builds.push(p);
      const realTimeout = globalThis.setTimeout;
      let longest = 0;
      let fired: number | null = null;
      (globalThis as { setTimeout: unknown }).setTimeout = (cb: () => void, ms?: number) => {
        // A slice runs from its turn's callback to the next turn it asks for.
        if (fired !== null) longest = Math.max(longest, performance.now() - fired);
        fired = null;
        return realTimeout(() => {
          fired = performance.now();
          cb();
        }, ms);
      };
      const built = async () => {
        const t = performance.now();
        while (builds.length) await builds.shift();
        return performance.now() - t;
      };
      const searchFirst = await time(1, search("beta"));
      longest = 0;
      const buildTime = await built();
      const searchKept = await time(RUNS, search("beta"));
      const searchKept2 = await time(RUNS, search("acme"));
      const searchCold = await cold(search("beta"));
      await built();
      touch();
      await search("beta")();
      const rebuild = await built();
      (globalThis as { setTimeout: unknown }).setTimeout = realTimeout;
      const membersCold = await cold(() => each(() => get(`/workspaces/${w.ws}/members`)));
      const members = await time(RUNS, () => each(() => get(`/workspaces/${w.ws}/members`)));
      const plain = await time(RUNS, () => each(() => post(`/boards/${w.main.id}/rows/query`, { filters: [], limit: 100 })));
      db.run("INSERT INTO board_cache (board_id, object_key, seq) VALUES (?, 'k', 0)", w.main.id);
      const marked = await time(RUNS, fn);
      vi.useRealTimers();
      console.log([`${n} rows:`, `contentVersion ${version.toFixed(1)} ms (stored copy: ${marked.toFixed(1)} ms)`,
        `GET /version after a write ${routeCold.toFixed(1)} ms, kept ${route.toFixed(1)} ms`,
        `search without a text ${searchFirst.toFixed(1)} ms; the build after it ${buildTime.toFixed(0)} ms in all (one slice ${longest.toFixed(1)} ms at most)`,
        `search with the text "beta" ${searchKept.toFixed(1)} ms, "acme" ${searchKept2.toFixed(1)} ms; after a write ${searchCold.toFixed(1)} ms (then a build of ${rebuild.toFixed(0)} ms)`,
        `/members after a write ${membersCold.toFixed(1)} ms, kept ${members.toFixed(1)} ms`,
        `page of 100 without search ${plain.toFixed(1)} ms`].join("\n  "));
    });
  }
});
