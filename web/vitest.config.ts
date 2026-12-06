import { defineConfig } from "vitest/config";

// Unit tests for logic that needs no server: `npm test`. Kept apart from vite.config.ts so its dev-server plugins don't
// load. Tests needing a DOM opt in per file (`// @vitest-environment happy-dom`).
export default defineConfig({
  test: { include: ["src/**/*.test.ts"], environment: "node" },
});
