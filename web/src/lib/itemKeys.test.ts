import { describe, expect, it } from "vitest";
import shared from "../../../shared-cases/github-branch-names.json";
import { branchName, itemKey } from "./itemKeys";

describe("item keys", () => {
  it("gives the shared branch names", () => {
    for (const c of shared.cases) expect(branchName(c.prefix, c.number, c.name)).toBe(c.branch);
  });
  it("writes a key in capitals", () => {
    expect(itemKey("web", 120)).toBe("WEB-120");
  });
});
