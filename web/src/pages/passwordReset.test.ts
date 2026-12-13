// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";

vi.mock("../edition", () => ({ noteResponse: () => {} }));
const { hashToken } = await import("./PasswordReset");

describe("hashToken", () => {
  it("reads the token after #", () => {
    expect(hashToken("#abc%2Bdef")).toBe("abc+def");
    expect(hashToken("")).toBe("");
  });
  it("gives an empty token for a malformed address instead of throwing", () => {
    expect(hashToken("#%")).toBe("");
    expect(hashToken("#%E0%A4%A")).toBe("");
  });
});
