/** The JSON log line of a failure (src/errorLog.ts). */
import { afterEach, describe, expect, it, vi } from "vitest";
import { logError } from "../src/errorLog";

afterEach(() => vi.restoreAllMocks());

describe("logError", () => {
  it("writes one JSON line with the place, the fields, the error and its stack", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    logError("api", { method: "POST", path: "/api/v1/boards/b1/rows", tenant: "t1" }, new TypeError("boom"));
    const line = JSON.parse(String(spy.mock.calls[0][0]));
    expect(line).toMatchObject({ at: "api", method: "POST", path: "/api/v1/boards/b1/rows", tenant: "t1", error: "TypeError: boom" });
    expect(String(line.stack)).toContain("boom");
    logError("jobs", { tenant: null }, "plain text");
    expect(JSON.parse(String(spy.mock.calls[1][0]))).toEqual({ at: "jobs", tenant: null, error: "plain text", stack: null });
  });
});
