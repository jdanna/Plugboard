/** The pure helpers of two-step verification and passkeys (lib/twoStep.ts). */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  addPasskey, authMessage, backupCodesText, cleanTotp, groupSecret, looksLikeTotp, needsSecondStep, passkeyCancelled, passkeyCount,
  passkeyGrant, resetTwoStepText, sendPasswordLink, startTotp, totpSecret,
} from "./twoStep";

vi.mock("@simplewebauthn/browser", () => ({
  startRegistration: vi.fn(async () => ({ id: "cred", rawId: "cred", type: "public-key", response: {}, clientExtensionResults: {} })),
}));

describe("two-step verification helpers", () => {
  it("reads the secret of an otpauth address", () => {
    expect(totpSecret("otpauth://totp/Plugboard%20(acme):ann%40example.com?secret=JBSWY3DPEHPK3PXP&issuer=Plugboard+%28acme%29&digits=6&period=30"))
      .toBe("JBSWY3DPEHPK3PXP");
    expect(totpSecret("not an address")).toBe("");
  });

  it("groups a secret in fours", () => {
    expect(groupSecret("JBSWY3DPEHPK3PXP")).toBe("JBSW Y3DP EHPK 3PXP");
    expect(groupSecret("ABCDEF")).toBe("ABCD EF");
    expect(groupSecret("")).toBe("");
  });

  it("reads a typed code", () => {
    expect(cleanTotp(" 123 456 ")).toBe("123456");
    expect(cleanTotp("123-456")).toBe("123456");
    expect(looksLikeTotp("123 456")).toBe(true);
    expect(looksLikeTotp("12345")).toBe(false);
    expect(looksLikeTotp("abcdef")).toBe(false);
  });

  it("writes the backup codes one a line", () => {
    const text = backupCodesText(["aaaaa-11111", "bbbbb-22222"], "ann@example.com at acme.plugboard.cc");
    expect(text.split("\n")).toEqual([
      "Plugboard backup codes for ann@example.com at acme.plugboard.cc", "Each code works once. Keep them in a safe place.", "",
      "aaaaa-11111", "bbbbb-22222", "",
    ]);
  });

  it("knows a password sign-in that waits for the code", () => {
    expect(needsSecondStep({ twoFactorRedirect: true, twoFactorMethods: ["totp"] })).toBe(true);
    expect(needsSecondStep({ token: "t", user: {} })).toBe(false);
    expect(needsSecondStep(null)).toBe(false);
  });

  it("says Better Auth's refusals in plain words", () => {
    expect(authMessage(401, { code: "INVALID_CODE", message: "Invalid code" })).toMatch(/not correct/);
    expect(authMessage(400, { code: "INVALID_PASSWORD", message: "Invalid password" })).toBe("The password is not correct.");
    expect(authMessage(429, {})).toMatch(/too many tries/);
    expect(authMessage(403, { detail: "Your organization requires two-step verification, so you can't turn it off.", code: "totp_rule" }))
      .toMatch(/can't turn it off/);
    expect(authMessage(400, { message: "Something new" })).toBe("Something new");
    expect(authMessage(500, null)).toBe("The request failed (HTTP 500).");
  });

  it("knows a passkey dialog that the person closed", () => {
    expect(passkeyCancelled({ name: "NotAllowedError" })).toBe(true);
    expect(passkeyCancelled({ code: "ERROR_CEREMONY_ABORTED" })).toBe(true);
    expect(passkeyCancelled(new Error("other"))).toBe(false);
  });

  it("sends a new passkey's name only with the registration, not with the options request", async () => {
    // Better Auth takes a `name` of the options request as the account name that the authenticator shows.
    const calls: { url: string; body: unknown }[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      return new Response(JSON.stringify({ challenge: "c", rp: { id: "acme.plugboard.cc" }, user: { id: "u", name: "ann@example.com" } }), { status: 200 });
    }));
    await addPasskey("Work laptop");
    expect(calls.map((c) => c.url)).toEqual(["/api/auth/passkey/generate-register-options", "/api/auth/passkey/verify-registration"]);
    expect(calls[1].body).toEqual({ name: "Work laptop", response: { id: "cred", rawId: "cred", type: "public-key", response: {} } });
  });
});

describe("the grant before a passkey is added", () => {
  it("sends the password to the app's route", async () => {
    const calls: { url: string; body: unknown }[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      return new Response(JSON.stringify({ expires_at: "2026-12-10T00:05:00.000Z" }), { status: 200 });
    }));
    await passkeyGrant("secret 1");
    expect(calls).toEqual([{ url: "/api/v1/me/passkey-grant", body: { password: "secret 1" } }]);
  });

  it("says the refusals in plain words", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ detail: "The password is not correct.", code: "INVALID_PASSWORD" }), { status: 422 })));
    await expect(passkeyGrant("x")).rejects.toThrow("The password is not correct.");
    expect(authMessage(403, { detail: "Confirm your password before you add a passkey.", code: "passkey_grant_required" })).toMatch(/Confirm your password/);
    expect(authMessage(401, { detail: "x", code: "TOTP_CODE_USED" })).toMatch(/used before/);
  });
});

describe("a person without a password", () => {
  it("is told to set a password before the setup", async () => {
    const detail = "Set a password before you turn on two-step verification.";
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ detail, code: "password_required" }), { status: 409 })));
    await expect(startTotp("")).rejects.toMatchObject({ message: detail, status: 409, code: "password_required" });
  });

  it("asks for an emailed link that sets a password", async () => {
    const calls: { url: string; method?: string; body: unknown }[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method, body: init?.body });
      return new Response(JSON.stringify({ ok: true, email: "lee@example.com" }), { status: 200 });
    }));
    expect(await sendPasswordLink()).toMatchObject({ email: "lee@example.com" });
    expect(calls).toEqual([{ url: "/api/v1/me/password-link", method: "POST", body: undefined }]);
  });
});

describe("an owner's reset of another person's second steps", () => {
  it("names what it removes", () => {
    expect(resetTwoStepText("Ann", false, 0)).toBeNull();
    const both = resetTwoStepText("Ann", true, 2)!;
    expect(both.label).toBe("Turn off two-step verification…");
    expect(both.title).toBe("Turn off two-step verification and remove their 2 passkeys for Ann?");
    expect(both.description).toMatch(/removes their 2 passkeys/);
    const keysOnly = resetTwoStepText("Ann", false, 1)!;
    expect(keysOnly.label).toBe("Remove passkeys…");
    expect(keysOnly.title).toBe("Remove their passkey for Ann?");
    expect(resetTwoStepText("Ann", true, 0)!.description).not.toMatch(/passkey/);
  });

  it("counts passkeys in words", () => {
    expect(passkeyCount(0)).toBe("");
    expect(passkeyCount(undefined)).toBe("");
    expect(passkeyCount(1)).toBe("1 passkey");
    expect(passkeyCount(3)).toBe("3 passkeys");
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});
