import { describe, expect, it } from "vitest";
import { actionGroups, actionText, detailText } from "../settings/server/AuditLog";
import { hasRoom, integrationLocked, planLimits, planLocks } from "./plan";
import type { Me } from "./types";

const me = (subscription?: unknown) => ({ subscription }) as unknown as Me;
describe("the plan in /me", () => {
  it("locks nothing and limits nothing on a self-hosted server (no subscription)", () => {
    expect(planLocks(me(), "audit_log")).toBe(false);
    expect(integrationLocked(me(), "dropbox")).toBe(false);
    expect(planLimits(me())).toBeNull();
    expect(hasRoom(undefined)).toBe(true);
  });

  it("locks a named feature, and every integration when the plan has none", () => {
    expect(integrationLocked(me({ locked: ["integration_dropbox"] }), "dropbox")).toBe(true);
    expect(integrationLocked(me({ locked: ["integration_dropbox"] }), "slack")).toBe(false);
    expect(integrationLocked(me({ locked: ["integrations"] }), "slack")).toBe(true);
  });

  it("has room below the limit, and always without one", () => {
    expect(hasRoom({ used: 0, limit: 1 })).toBe(true);
    expect(hasRoom({ used: 1, limit: 1 })).toBe(false);
    expect(hasRoom({ used: 99, limit: null })).toBe(true);
  });
});

describe("audit log words", () => {
  it("writes an action and its detail for people", () => {
    expect(actionText("member.role_changed")).toBe("Member: role changed");
    expect(actionText("public_link.created")).toBe("Public link: created");
    expect(actionGroups(["member.added", "member.removed", "board.created"])).toEqual(["board", "member"]);
    expect(detailText({ role: "admin", from: "member", nested: { a: 1 }, empty: "" })).toBe("role: admin · from: member");
  });
});
