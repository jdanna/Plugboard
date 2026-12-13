// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";

vi.mock("../edition", () => ({ noteResponse: () => {} }));
const { firstInvalid } = await import("./PublicForm");

describe("firstInvalid", () => {
  it("names the first question with an error in the form's order", () => {
    const fields = [{ id: "a" }, { id: "b" }, { id: "c" }];
    expect(firstInvalid(fields, { c: "Required", b: "Required" })).toBe("b");
    expect(firstInvalid(fields, {})).toBeNull();
  });
});
