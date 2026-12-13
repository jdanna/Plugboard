import { describe, expect, it } from "vitest";
import { takeServerView } from "./viewConfig";

describe("a view's configuration changed on the server", () => {
  const base = { local: true, saves: true, waiting: false, sending: false };
  it("replaces this tab's saved copy", () => expect(takeServerView(base)).toBe(true));
  it("waits while this tab's change is waiting or on its way", () => {
    expect(takeServerView({ ...base, waiting: true })).toBe(false);
    expect(takeServerView({ ...base, sending: true })).toBe(false);
  });
  it("leaves a change that this role never saves", () => expect(takeServerView({ ...base, saves: false })).toBe(false));
  it("has nothing to replace without a local copy", () => expect(takeServerView({ ...base, local: false })).toBe(false));
});
