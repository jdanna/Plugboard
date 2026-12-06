/** Benchmarks: not part of `npm test`. Run with `npm run bench -w app`. */
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["bench/**/*.bench.ts"],
    testTimeout: 30 * 60_000,
    hookTimeout: 30 * 60_000,
    pool: "forks",
    execArgv: ["--expose-gc"],
    fileParallelism: false,
    silent: false,
  },
});
