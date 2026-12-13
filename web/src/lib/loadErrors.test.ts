import { describe, expect, it, vi } from "vitest";

vi.mock("../edition", () => ({ noteResponse: () => {} }));
const { ApiError } = await import("./api");
const { isNetworkFailure, loadErrorKind, unlockError } = await import("./loadErrors");

describe("a failed load", () => {
  it("is 'not found' only when the server refused or does not know the thing", () => {
    expect(loadErrorKind(new ApiError(404, "Not found"))).toBe("missing");
    expect(loadErrorKind(new ApiError(403, "Forbidden"))).toBe("missing");
  });
  it("is a failure for a network error, a server error or a rate limit", () => {
    expect(loadErrorKind(new TypeError("Failed to fetch"))).toBe("failed");
    expect(loadErrorKind(new ApiError(500, "Internal"))).toBe("failed");
    expect(loadErrorKind(new ApiError(503, "maintenance"))).toBe("failed");
    expect(loadErrorKind(new ApiError(429, "Too many"))).toBe("failed");
  });
});

describe("a refused unlock of a public link", () => {
  it("says the password is wrong only for 401 or 403", () => {
    expect(unlockError(new ApiError(403, "Wrong password"))).toBe("That password isn't right.");
    expect(unlockError(new ApiError(401, "Wrong password"))).toBe("That password isn't right.");
  });
  it("says why for anything else", () => {
    expect(unlockError(new ApiError(429, "slow down"))).toMatch(/Too many tries/);
    expect(unlockError(new ApiError(404, "gone"))).toMatch(/no longer works/);
    expect(unlockError(new TypeError("Failed to fetch"))).toMatch(/Check the connection/);
    expect(unlockError(new ApiError(500, "boom"))).toMatch(/Check the connection/);
  });
});

describe("a network failure", () => {
  it("is a request that got no answer, never a server's error", () => {
    expect(isNetworkFailure(new TypeError("Failed to fetch"))).toBe(true);
    expect(isNetworkFailure(new ApiError(500, "down"))).toBe(false);
    expect(isNetworkFailure(new ApiError(503, "maintenance"))).toBe(false);
    expect(isNetworkFailure(new Error("other"))).toBe(false);
  });
});
