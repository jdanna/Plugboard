// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

const calls: string[] = [];
let testFails = false;
vi.mock("../../edition", () => ({ noteResponse: () => {} }));
vi.mock("../../lib/api", async (orig) => ({
  ...(await orig<typeof import("../../lib/api")>()),
  api: {
    post: vi.fn(async (path: string) => {
      calls.push(`POST ${path}`);
      if (path.endsWith("/test")) {
        if (testFails) throw new Error("timeout");
        return { ok: true };
      }
      return { id: "d1", name: "Box" };
    }),
    patch: vi.fn(async (path: string) => { calls.push(`PATCH ${path}`); return { id: "d1", name: "Box" }; }),
  },
}));
const { saveDestination } = await import("./Backups");

beforeEach(() => { calls.length = 0; testFails = false; });

describe("saveDestination", () => {
  it("adds and tests a new destination", async () => {
    const r = await saveDestination(null, { name: "Box" }, "s3");
    expect(r.added).toBe(true);
    expect(r.test).toEqual({ ok: true });
    expect(calls).toEqual(["POST /instance/backups/destinations", "POST /instance/backups/destinations/d1/test"]);
  });

  it("does not throw when the test fails to run, so the dialog does not post the destination again", async () => {
    testFails = true;
    const r = await saveDestination(null, { name: "Box" }, "s3");
    expect(r.added).toBe(true);
    expect(r.test).toBeUndefined();
    expect(r.testError).toBeInstanceOf(Error);
  });

  it("changes a destination that the dialog made already", async () => {
    const r = await saveDestination({ id: "d1" } as never, { name: "Box" }, "s3");
    expect(r.added).toBe(false);
    expect(calls).toEqual(["PATCH /instance/backups/destinations/d1"]);
  });
});
