/** The JSON log line of a failure (src/errorLog.ts). */
import { afterEach, describe, expect, it, vi } from "vitest";
import { logError, redactPath } from "../src/errorLog";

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

  it("replaces a secret segment of the path with :token", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    logError("api", { method: "POST", path: "/api/v1/hooks/hk_secret123", tenant: "t1" }, new Error("x"));
    expect(JSON.parse(String(spy.mock.calls[0][0])).path).toBe("/api/v1/hooks/:token");
  });
});

describe("redactPath", () => {
  it("removes every secret path segment, the query and the fragment, and keeps the rest", () => {
    const cases: [string, string][] = [
      ["/api/v1/hooks/abc123", "/api/v1/hooks/:token"],
      ["/api/v1/integrations/hooks/abc123", "/api/v1/integrations/hooks/:token"],
      ["/api/v1/public/tok_1/boards/3f1c/rows/query", "/api/v1/public/:token/boards/3f1c/rows/query"],
      ["/api/v1/public/tok_1", "/api/v1/public/:token"],
      ["/api/v1/invites/accept/inv_9", "/api/v1/invites/accept/:token"],
      ["/api/v1/backups/status/st_1", "/api/v1/backups/status/:token"],
      ["/api/auth/reset-password/rp_1", "/api/auth/reset-password/:token"],
      ["/p/AbCdEfGhIjKlMnOpQr", "/p/:token"],
      ["/api/unfurl/p/AbCdEfGhIjKlMnOpQr", "/api/unfurl/p/:token"],
      ["/invite/inv_9", "/invite/:token"],
      ["/api/v1/boards/3f1c/rows?token=x#y", "/api/v1/boards/3f1c/rows"],
      ["/api/v1/webhooks/3f1c", "/api/v1/webhooks/3f1c"],
      ["/v1/internal/billing/t1/portal", "/v1/internal/billing/t1/portal"],
    ];
    for (const [path, want] of cases) expect(redactPath(path), path).toBe(want);
  });
});
