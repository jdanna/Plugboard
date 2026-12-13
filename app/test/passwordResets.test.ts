/** The reset links and activation links of services/passwordResets.ts (OPS-11, GAPC-4): who gets a link, single use,
 *  expiry, the throttle, and that a request by address never makes a valid link useless. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import * as resets from "../src/services/passwordResets";
import { NotFound } from "../src/services/errors";
import { type AuthWorld, authWorld, linkOnly, withPassword } from "./authWorld";

const MAIL = { MAIL_FROM: "Plugboard <no-reply@example.com>", EMAIL: {} } as unknown as Partial<Env>;
const T0 = Date.UTC(2026, 11, 12, 9, 0, 0);
let now = T0;
const at = (minutes: number) => vi.setSystemTime((now = T0 + minutes * 60_000));

/** The emails queued so far: [to, subject, the token of their link or null]. */
function mails(w: AuthWorld): [string, string, string | null][] {
  return w.db.raw<{ payload: string }>("SELECT payload FROM job WHERE kind = 'send_email' ORDER BY id").map((j) => {
    const p = JSON.parse(j.payload) as { to: string; subject: string; text: string };
    return [p.to, p.subject, /#([A-Za-z0-9_-]{20,})/.exec(p.text)?.[1] ?? null];
  });
}
const tokens = (w: AuthWorld) => mails(w).map((m) => m[2]).filter((t): t is string => !!t);

async function works(w: AuthWorld, token: string): Promise<boolean> {
  return resets.check(w.ctx, token).then(() => true, (e) => (expect(e).toBeInstanceOf(NotFound), false));
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  at(0);
});
afterEach(() => {
  vi.useRealTimers();
});

describe("who gets something (OPS-11)", () => {
  it("an account with a password gets a link; unknown and deactivated addresses get nothing; the answer is the same", async () => {
    const w = authWorld(MAIL);
    const ana = await withPassword(w, "ana@example.com");
    const ben = await withPassword(w, "ben@example.com");
    w.db.run("UPDATE user_setting SET deactivated_at = ? WHERE user_id = ?", new Date(now).toISOString(), ben);
    await expect(resets.request(w.ctx, "nobody@example.com")).resolves.toBeUndefined();
    await expect(resets.request(w.ctx, "ben@example.com")).resolves.toBeUndefined();
    await expect(resets.request(w.ctx, " ANA@example.com ")).resolves.toBeUndefined();
    expect(mails(w).map((m) => m[0])).toEqual(["ana@example.com"]);
    expect((await resets.check(w.ctx, tokens(w)[0])).id).toBe(ana);
  });

  it("an account that signs in only with GitHub gets a note and no link; one with sign-in links only gets a first-password link", async () => {
    const w = authWorld(MAIL);
    const gh = linkOnly(w, "gh");
    w.db.run("INSERT INTO account (id, accountId, providerId, userId, createdAt, updatedAt) VALUES ('a1', '42', 'github', ?, ?, ?)", gh,
      new Date(now).toISOString(), new Date(now).toISOString());
    linkOnly(w, "links");
    await resets.request(w.ctx, "gh@example.com");
    await resets.request(w.ctx, "links@example.com");
    const [note, first] = mails(w);
    expect(note).toEqual(["gh@example.com", "About your Plugboard password", null]);
    expect(first[1]).toBe("Set your Plugboard password");
    expect(await works(w, first[2]!)).toBe(true);
  });

  it("refuses when email is not set up", async () => {
    const w = authWorld();
    await withPassword(w, "ana@example.com");
    await expect(resets.request(w.ctx, "ana@example.com")).rejects.toThrow(/Email isn't set up/);
  });
});

describe("a link", () => {
  it("works once, signs the account out everywhere, and spends the account's other links", async () => {
    const w = authWorld(MAIL);
    const ana = await withPassword(w, "ana@example.com");
    await resets.request(w.ctx, "ana@example.com");
    at(11);
    await resets.request(w.ctx, "ana@example.com");
    const [a, b] = tokens(w);
    w.db.run("INSERT INTO session (id, expiresAt, token, createdAt, updatedAt, userId) VALUES ('s1', ?, 't1', ?, ?, ?)",
      new Date(now + 86_400_000).toISOString(), new Date(now).toISOString(), new Date(now).toISOString(), ana);
    expect((await resets.complete(w.ctx, a, "a new password")).id).toBe(ana);
    expect(w.db.value("SELECT count(*) FROM session WHERE userId = ?", ana)).toBe(0);
    await expect(resets.complete(w.ctx, a, "another password")).rejects.toBeInstanceOf(NotFound);
    expect(await works(w, b)).toBe(false);
    expect(mails(w).at(-1)?.[1]).toBe("Your Plugboard password was changed");
    // AUTH-5: the audit log names the reset, as the person.
    expect(w.db.raw<{ action: string; actor_id: string }>("SELECT action, actor_id FROM audit_event")).toEqual([{ action: "user.password_reset", actor_id: ana }]);
  });

  it("expires after TTL_MINUTES, and a forgotten link no longer works", async () => {
    const w = authWorld(MAIL);
    const ana = await withPassword(w, "ana@example.com");
    await resets.request(w.ctx, "ana@example.com");
    const [t] = tokens(w);
    at(resets.TTL_MINUTES - 1);
    expect(await works(w, t)).toBe(true);
    at(resets.TTL_MINUTES + 1);
    expect(await works(w, t)).toBe(false);
    await expect(resets.complete(w.ctx, t, "a new password")).rejects.toBeInstanceOf(NotFound);
    at(resets.TTL_MINUTES + 2);
    await resets.request(w.ctx, "ana@example.com");
    resets.forget(w.ctx, ana);
    await expect(resets.complete(w.ctx, tokens(w)[1], "a new password")).rejects.toBeInstanceOf(NotFound);
  });

  it("refuses a short password and keeps the link for another try", async () => {
    const w = authWorld(MAIL);
    await withPassword(w, "ana@example.com");
    await resets.request(w.ctx, "ana@example.com");
    const [t] = tokens(w);
    await expect(resets.complete(w.ctx, t, "short")).rejects.toThrow(/at least 8/);
    expect(await works(w, t)).toBe(true);
  });

  it("prune removes links that expired more than a day ago", async () => {
    const w = authWorld(MAIL);
    await withPassword(w, "ana@example.com");
    await resets.request(w.ctx, "ana@example.com");
    at(resets.TTL_MINUTES + 60);
    expect(resets.prune(w.ctx)).toBe(0);
    at(resets.TTL_MINUTES + 25 * 60);
    expect(resets.prune(w.ctx)).toBe(1);
  });
});

describe("requests by address never make a valid link useless (GAPC-4)", () => {
  it("send at most one email a minute, and nothing while a young link works", async () => {
    const w = authWorld(MAIL);
    await withPassword(w, "ana@example.com");
    await resets.request(w.ctx, "ana@example.com");
    await resets.request(w.ctx, "ana@example.com");
    at(2);
    await resets.request(w.ctx, "ana@example.com");
    expect(tokens(w)).toHaveLength(1);
    expect(await works(w, tokens(w)[0])).toBe(true);
    at(resets.KEEP_MINUTES + 1);
    await resets.request(w.ctx, "ana@example.com");
    const [first, second] = tokens(w);
    expect(await works(w, first)).toBe(true);
    expect(await works(w, second)).toBe(true);
  });

  it("keep at most MAX_LINKS valid links, the newest ones", async () => {
    const w = authWorld(MAIL);
    await withPassword(w, "ana@example.com");
    for (let i = 0; i < 4; i++) {
      at(i * (resets.KEEP_MINUTES + 1));
      await resets.request(w.ctx, "ana@example.com");
    }
    const all = tokens(w);
    expect(all).toHaveLength(4);
    expect(await works(w, all[0])).toBe(false);
    for (const t of all.slice(1)) expect(await works(w, t)).toBe(true);
  });

  it("leave an activation link alone until it is used or expires", async () => {
    const w = authWorld(MAIL);
    const owner = linkOnly(w, "owner");
    const url = await resets.createActivation(w.ctx, owner, 7 * 86_400);
    const token = url.split("#")[1];
    at(90);
    await resets.request(w.ctx, "owner@example.com");
    expect(mails(w)).toHaveLength(0);
    expect(await works(w, token)).toBe(true);
    // An owner who asks for a link from the page gets one; the activation link still works.
    await resets.sendLink(w.ctx, { id: owner, email: "owner@example.com" }, { first: true });
    expect(await works(w, token)).toBe(true);
    expect(await works(w, tokens(w)[0])).toBe(true);
  });

  it("send at most DAILY_EMAILS emails a day to one account", async () => {
    const w = authWorld(MAIL);
    await withPassword(w, "ana@example.com");
    // Each request comes after the young link's time. The limit is a bucket that fills again over a day.
    for (let i = 0; i < resets.DAILY_EMAILS + 3; i++) {
      at(i * (resets.KEEP_MINUTES + 1));
      await resets.request(w.ctx, "ana@example.com");
    }
    expect(mails(w)).toHaveLength(resets.DAILY_EMAILS);
    at(2 * 24 * 60);
    await resets.request(w.ctx, "ana@example.com");
    expect(mails(w)).toHaveLength(resets.DAILY_EMAILS + 1);
  });
});
