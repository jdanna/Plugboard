/** BKUP-7: the second check before a restore in place or "Download everything" (`confirmIdentity`). An account without a
 *  password cannot pass it with any text, and the check has its own limit of wrong passwords. */
import { afterEach, describe, expect, it } from "vitest";
import { PASSWORD_REQUIRED } from "../src/auth/auth";
import { edition } from "../src/edition";
import { CONFIRM_TRIES, confirmIdentity } from "../src/services/authAdmin";
import { Conflict, Invalid, RateLimited } from "../src/services/errors";
import { authWorld, linkOnly, withPassword } from "./authWorld";

afterEach(() => {
  edition.passwordHolder = undefined;
});

describe("the second check of a dangerous action (BKUP-7)", () => {
  it("refuses an account without a password with 409 password_required, whatever text it sends", async () => {
    const w = authWorld();
    const id = linkOnly(w, "nopass", { owner: true });
    for (const text of ["", "anything", null]) {
      const e = await confirmIdentity(w.ctx, id, text).catch((x) => x);
      expect(e).toBeInstanceOf(Conflict);
      expect(e.answerCode).toBe(PASSWORD_REQUIRED);
    }
  });

  it("takes the right password, refuses a wrong one, and limits the wrong ones only", async () => {
    const w = authWorld();
    const id = await withPassword(w, "ana@example.com", { owner: true });
    // A right password does not count: more of them than the limit all pass.
    for (let i = 0; i <= CONFIRM_TRIES[0]; i++) await expect(confirmIdentity(w.ctx, id, "correct horse")).resolves.toBeUndefined();
    await expect(confirmIdentity(w.ctx, id, "wrong")).rejects.toBeInstanceOf(Invalid);
    for (let i = 1; i < CONFIRM_TRIES[0]; i++) await expect(confirmIdentity(w.ctx, id, "wrong")).rejects.toBeInstanceOf(Invalid);
    // At the limit, also the right password waits.
    await expect(confirmIdentity(w.ctx, id, "correct horse")).rejects.toBeInstanceOf(RateLimited);
    await expect(confirmIdentity(w.ctx, id, "wrong")).rejects.toBeInstanceOf(RateLimited);
    // It hashes a password about 12 times: under the release gate's parallel checks it can take longer than 5 seconds.
  }, 30_000);

  it("takes the try before the check awaits: of 20 wrong passwords at the same time, at most 10 reach the check", async () => {
    const w = authWorld();
    const id = linkOnly(w, "cellcopy");
    let checked = 0;
    edition.passwordHolder = () => async () => {
      checked++;
      await new Promise((r) => setTimeout(r, 5));
      return false;
    };
    const results = await Promise.all(Array.from({ length: 20 }, () => confirmIdentity(w.ctx, id, "wrong").catch((e) => e)));
    expect(checked).toBeLessThanOrEqual(CONFIRM_TRIES[0]);
    expect(results.filter((e) => e instanceof RateLimited)).toHaveLength(20 - checked);
    expect(results.filter((e) => e instanceof Invalid)).toHaveLength(checked);
  });

  it("asks the object that holds the passwords when this one holds none (a hosted cell)", async () => {
    const w = authWorld();
    const id = linkOnly(w, "cellcopy");
    const asked: string[] = [];
    edition.passwordHolder = () => async (userId, password) => (asked.push(userId), password === "right");
    await expect(confirmIdentity(w.ctx, id, "right")).resolves.toBeUndefined();
    await expect(confirmIdentity(w.ctx, id, "")).rejects.toBeInstanceOf(Invalid);
    edition.passwordHolder = () => async () => null;
    await expect(confirmIdentity(w.ctx, id, "right")).rejects.toBeInstanceOf(Conflict);
    expect(asked).toEqual([id, id]);
  });
});
