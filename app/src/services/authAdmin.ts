/** Accounts and passwords managed outside sign-up (services/auth_admin.py). The original called the auth service's
 *  `/internal/*` endpoints over HTTP; here Better Auth runs inside the TenantDO, so these use its instance directly
 *  (`ctx.owner.auth`, auth/auth.ts). They await (password hashing): call them outside `ctx.db.tx`. */
import * as auth from "../auth/auth";
import type { Ctx } from "../ctx";
import { Conflict, Invalid } from "./errors";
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
  if (userId !== opts.by) ctx.db.run("DELETE FROM session WHERE userId = ?", userId);
}

/** Whether `password` is the account's; null when it has no password (it signs in with GitHub or Google only). */
export async function verifyPassword(ctx: Ctx, userId: string, password: string): Promise<boolean | null> {
  const r = await auth.verifyPassword(instance(ctx), userId, password);
  return r.none ? null : Boolean(r.ok);
}
