import { describe, expect, it, vi } from "vitest";

vi.mock("../../edition", () => ({ noteResponse: () => {} }));
const { inviteOutcome } = await import("./Users");

describe("inviteOutcome", () => {
  it("keeps the form after a failed invite", () => {
    expect(inviteOutcome("a@b.c", undefined)).toBeNull();
  });
  it("closes the form after an invite or an add", () => {
    expect(inviteOutcome("a@b.c", { invited: true } as { added?: boolean })).toEqual({ message: "Invite sent to a@b.c", sent: true });
    expect(inviteOutcome("a@b.c", { added: true })).toEqual({ message: "a@b.c already had an account and was added", sent: false });
  });
});
