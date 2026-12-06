import { describe, expect, it, vi } from "vitest";

vi.mock("../edition", () => ({ noteResponse: () => {} }));
const { failureDetail } = await import("./api");

describe("failureDetail", () => {
  it("prefers the server's detail", () => {
    expect(failureDetail({ status: 400, statusText: "Bad Request" }, { detail: "Name is required" })).toBe("Name is required");
  });
  it("falls back to the status text, then the status (HTTP/2 has no status text)", () => {
    expect(failureDetail({ status: 502, statusText: "Bad Gateway" }, "<html>proxy error</html>")).toBe("Bad Gateway");
    expect(failureDetail({ status: 502, statusText: "" }, "<html>proxy error</html>")).toBe("HTTP 502");
    expect(failureDetail({ status: 500, statusText: "" }, null)).toBe("HTTP 500");
    expect(failureDetail({ status: 500, statusText: "" }, { detail: "" })).toBe("HTTP 500");
  });
});
