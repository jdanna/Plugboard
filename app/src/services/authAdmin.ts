/** Accounts and passwords managed outside sign-up (services/auth_admin.py). The original called the auth service's
 *  `/internal/*` endpoints over HTTP; here Better Auth runs inside the TenantDO, so these use its instance directly
 *  (`ctx.owner.auth`, auth/auth.ts). They await (password hashing): call them outside `ctx.db.tx`. */
import * as auth from "../auth/auth";
import type { Ctx } from "../ctx";
import { edition } from "../edition";
import { Conflict, Invalid, RateLimited } from "./errors";
import { hitKept, refundKept } from "./ratelimit";
import { closeLive } from "./sockets";
import { EMAIL_RE } from "./validation";

export const MIN_PASSWORD = 8;

function checkPassword(password: string): void {
  if ((password ?? "").length < MIN_PASSWORD) throw new Invalid(`Password must be at least ${MIN_PASSWORD} characters`);
}

function instance(ctx: Ctx): auth.Auth {
  return ctx.owner.auth(ctx.tenant.origin);
}

/** A new account with a password; returns its `id`, `email` and `name`. */
export async function createUser(ctx: Ctx, name: string, email: string, password: string): Promise<{ id: string; email: string; name: string }> {
  checkPassword(password);
  email = String(email ?? "").trim().toLowerCase();
  name = String(name ?? "").trim() || email.split("@")[0];
  if (!EMAIL_RE.test(email)) throw new Invalid("Invalid email address");
  if (ctx.db.value('SELECT 1 FROM "user" WHERE lower(email) = ?', email) !== undefined) throw new Conflict("A user with that email already exists");
  return auth.createUser(instance(ctx), email, name, password);
}

/** Set a password and sign the account out everywhere (unless it's your own). */
export async function setUserPassword(ctx: Ctx, userId: string, password: string, opts: { by: string }): Promise<void> {
  checkPassword(password);
  await auth.setPassword(instance(ctx), userId, password);
  if (userId === opts.by) return;
  ctx.db.run("DELETE FROM session WHERE userId = ?", userId);
  await closeLive(ctx, [userId]);
}

/** Whether `password` is the account's; null when it has no password (it signs in with GitHub or Google only). */
export async function verifyPassword(ctx: Ctx, userId: string, password: string): Promise<boolean | null> {
  const r = await auth.verifyPassword(instance(ctx), userId, password);
  return r.none ? null : Boolean(r.ok);
}

/** Wrong passwords of `confirmIdentity` for one person: 10 an hour, so a stolen session cannot use it to guess the
 *  password. A right password does not count. */
export const CONFIRM_TRIES: [number, number] = [10, 3600];

/** The second check before a dangerous action (a restore in place, "Download everything"): the person types their
 *  password again. An account without a password (sign-in links, a social sign-in, passkeys only) cannot pass it: 409
 *  `password_required`, and the person sets a password first (`POST /me/password-link`). A wrong password is 422. In an
 *  object without passwords (a hosted cell), the object that holds them checks (`edition.passwordHolder`). */
export async function confirmIdentity(ctx: Ctx, userId: string, password: string | null | undefined): Promise<void> {
  const key = `confirm:${userId}`;
  // Take the try before the check awaits, so that parallel requests cannot pass the limit. At the limit, nothing is
  // checked: also a right password waits. A right password gives its try back.
  const wait = hitKept(ctx.db, key, ...CONFIRM_TRIES);
  if (wait !== null) throw new RateLimited("Too many requests. Try again shortly.", wait);
  const holder = edition.passwordHolder?.(ctx);
  const ok = holder ? await holder(userId, password ?? "") : await verifyPassword(ctx, userId, password ?? "");
  if (ok === null) {
    throw new Conflict("Set a password first (Settings → Account → Security). This action asks for your password again.", { code: auth.PASSWORD_REQUIRED });
  }
  if (ok) {
    refundKept(ctx.db, key, ...CONFIRM_TRIES);
    return;
  }
  throw new Invalid("That isn't your password", { details: { fields: { password: "That isn't your password" } } });
}
