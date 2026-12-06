/** Forgotten passwords (services/password_resets.py): an emailed link to choose a new one.
 *
 *  Anyone may ask by address, and the answer never says whether an account has it. An account with a password gets a link
 *  (single use, `TTL_MINUTES`; a newer link replaces it); one that signs in only with GitHub or Google gets a note saying
 *  so, since it has no password to reset; unknown and deactivated addresses get nothing. Superadmins can send the link too
 *  (Server → Users). The new password is set through Better Auth, and the account is signed out everywhere.
 *
 *  Hashing a token and setting a password await; the database work around them is synchronous. */
import type { Ctx } from "../ctx";
import { nowIso, uuid } from "../db/sql";
import type { User } from "../models";
import { setUserPassword } from "./authAdmin";
import { Invalid, NotFound } from "./errors";
import * as mail from "./mail";
import { EMAIL_RE, sha256Hex, tokenUrlsafe } from "./validation";

/** How long a link works (the original's `password_reset_ttl_minutes`). */
export const TTL_MINUTES = 60;
/** At most one email per account this often, whoever asks (a spent row marks a note sent to a GitHub or Google account). */
export const THROTTLE_SECONDS = 60;
export const INVALID = "This reset link is invalid, has expired or was already used. Ask for a new one.";
const PROVIDER_NAMES: Record<string, string> = { github: "GitHub", google: "Google" };

function site(ctx: Ctx): string {
  return ctx.tenant.origin.replace(/\/+$/, "");
}

export function ttlText(minutes: number): string {
  if (minutes >= 60 && minutes % 60 === 0) {
    const hours = minutes / 60;
    return `${hours} hour${hours !== 1 ? "s" : ""}`;
  }
  return `${minutes} minute${minutes !== 1 ? "s" : ""}`;
}

export function deactivated(ctx: Ctx, userId: string): boolean {
  const at = ctx.db.value<string | null>("SELECT deactivated_at FROM user_setting WHERE user_id = ?", userId);
  return at !== undefined && at !== null;
}

/** [has a password, the other providers it signs in with]. */
export function signInMethods(ctx: Ctx, userId: string): [boolean, string[]] {
  const rows = ctx.db.raw<{ providerId: string; password: string | null }>("SELECT providerId, password FROM account WHERE userId = ?", userId);
  const title = (p: string) => p.charAt(0).toUpperCase() + p.slice(1).toLowerCase();
  return [rows.some((r) => r.providerId === "credential" && r.password),
    [...new Set(rows.filter((r) => r.providerId !== "credential").map((r) => PROVIDER_NAMES[r.providerId] ?? title(r.providerId)))].sort()];
}

function addRow(ctx: Ctx, userId: string, tokenHash: string, expiresAt: string, usedAt: string | null): void {
  ctx.db.insert("password_reset", { id: uuid(), user_id: userId, token_hash: tokenHash, created_at: nowIso(), expires_at: expiresAt, used_at: usedAt });
}

/** Replace the account's link with a new one and queue the email. `first`: the account has no password yet (it signs
 *  in with emailed links, as a hosted workspace's owner does), so the email offers to set one. */
export async function sendLink(ctx: Ctx, user: Pick<User, "id" | "email">, opts: { first?: boolean } = {}): Promise<void> {
  if (!mail.configured(ctx)) throw new Invalid("Email isn't set up for this workspace, so reset links can't be sent.");
  const token = tokenUrlsafe(32);
  const hash = await sha256Hex(token);
  ctx.db.tx(() => {
    ctx.db.run("DELETE FROM password_reset WHERE user_id = ?", user.id);
    addRow(ctx, user.id, hash, new Date(Date.now() + TTL_MINUTES * 60_000).toISOString(), null);
    const heading = opts.first ? "Set your Plugboard password" : "Reset your Plugboard password";
    const [text, page] = mail.render(ctx, {
      heading,
      lines: [opts.first ? `Someone asked to set a password for ${user.email}. Choose one with the link below.`
        : `Someone asked to reset the password for ${user.email}. Choose a new one with the link below.`,
        `It works once and expires in ${ttlText(TTL_MINUTES)}.`],
      button: [opts.first ? "Choose a password" : "Choose a new password", `${site(ctx)}/reset-password#${token}`],
      footer: opts.first ? "If you didn't ask for this, you can ignore this email." : "If you didn't ask for this, you can ignore this email: your password hasn't changed.",
      eyebrow: "Password reset",
    });
    mail.queue(ctx, user.email, heading, text, page);
  });
}

async function sendNoPassword(ctx: Ctx, user: Pick<User, "id" | "email">, providers: string[]): Promise<void> {
  const hash = await sha256Hex(tokenUrlsafe(32));
  ctx.db.tx(() => {
    addRow(ctx, user.id, hash, nowIso(), nowIso());
    const how = providers.join(" or ") || "another sign-in method";
    const heading = "About your Plugboard password";
    const [text, page] = mail.render(ctx, {
      heading,
      lines: [`Someone asked to reset the password for ${user.email}, but this account has no password: it signs in with ${how}.`,
        providers.length ? `Use “Continue with ${providers[0]}” on the sign-in page instead.` : "Ask an administrator to set a password for you."],
      button: ["Sign in", `${site(ctx)}/signin`],
      footer: "If you didn't ask for this, you can ignore this email.",
      eyebrow: "Password reset",
    });
    mail.queue(ctx, user.email, heading, text, page);
  });
}

/** A link for the workspace owner's first sign-in (the platform's welcome email sends it): the same one-time token as a
 *  reset link, kept `seconds`, and no email from here. Its page asks for a name and a password, then signs the owner in. */
export async function createActivation(ctx: Ctx, userId: string, seconds: number): Promise<string> {
  const token = tokenUrlsafe(32);
  const hash = await sha256Hex(token);
  ctx.db.tx(() => {
    ctx.db.run("DELETE FROM password_reset WHERE user_id = ?", userId);
    addRow(ctx, userId, hash, new Date(Date.now() + seconds * 1000).toISOString(), null);
  });
  return `${site(ctx)}/activate#${token}`;
}

/** Email the account at `email` a link (or a note), if there is one that may have it. Says nothing either way. */
export async function request(ctx: Ctx, email: string): Promise<void> {
  if (!mail.configured(ctx)) {
    throw new Invalid("Email isn't set up on this server, so reset links can't be sent. Ask an administrator to set a new password for you.");
  }
  email = String(email).trim().toLowerCase();
  if (!EMAIL_RE.test(email)) throw new Invalid("Enter a valid email address");
  const user = ctx.db.one<User>("user", 'SELECT * FROM "user" WHERE lower(email) = ?', email);
  if (!user || deactivated(ctx, user.id)) return;
  const recent = ctx.db.value("SELECT 1 FROM password_reset WHERE user_id = ? AND created_at > ? LIMIT 1",
    user.id, new Date(Date.now() - THROTTLE_SECONDS * 1000).toISOString());
  if (recent !== undefined) return;
  const [password, providers] = signInMethods(ctx, user.id);
  if (password) await sendLink(ctx, user);
  // No password and no other provider: the account signs in with emailed links, so the link sets a first password.
  else if (!providers.length) await sendLink(ctx, user, { first: true });
  else await sendNoPassword(ctx, user, providers);
}

function userFor(ctx: Ctx, userId: string | null | undefined): User {
  const user = userId ? ctx.db.get<User>("user", userId) : undefined;
  if (!user || deactivated(ctx, user.id)) throw new NotFound(INVALID);
  return user;
}

/** The account a link resets, while the link works. */
export async function check(ctx: Ctx, token: string): Promise<User> {
  const hash = await sha256Hex(token);
  const userId = ctx.db.value<string>("SELECT user_id FROM password_reset WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?", hash, nowIso());
  return userFor(ctx, userId);
}

/** Spend the link and set the password (signing the account out everywhere). The link is spent first, so a second use
 *  fails while the first is still setting the password; it works again if setting the password fails. `name`: the
 *  account's new name (the activation page asks for it). An account that had no password gets no "password changed"
 *  email: this is its first one. */
export async function complete(ctx: Ctx, token: string, password: string, opts: { name?: string } = {}): Promise<User> {
  if (String(password).length < 8) throw new Invalid("Password must be at least 8 characters");
  const name = opts.name?.trim();
  if (opts.name !== undefined && (!name || name.length > 100)) throw new Invalid("Enter your name (up to 100 characters)");
  const hash = await sha256Hex(token);
  const spent = ctx.db.raw<{ id: string; user_id: string }>(
    "UPDATE password_reset SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ? RETURNING id, user_id", nowIso(), hash, nowIso())[0];
  let user: User;
  let first = false;
  try {
    user = userFor(ctx, spent?.user_id);
    first = !signInMethods(ctx, user.id)[0];
    await setUserPassword(ctx, user.id, password, { by: "" });
  } catch (e) {
    if (spent) ctx.db.run("UPDATE password_reset SET used_at = NULL WHERE id = ?", spent.id);
    throw e;
  }
  ctx.db.tx(() => {
    ctx.db.run("DELETE FROM password_reset WHERE user_id = ? AND id <> ?", user.id, spent!.id);
    if (name) {
      ctx.db.run('UPDATE "user" SET name = ?, "updatedAt" = ? WHERE id = ?', name, nowIso(), user.id);
      user = { ...user, name };
    }
    if (first) return;
    const heading = "Your Plugboard password was changed";
    const [text, page] = mail.render(ctx, {
      heading,
      lines: [`The password for ${user.email} was just changed with a reset link, and every session was signed out.`,
        "If this wasn't you, ask an administrator to secure your account."],
      eyebrow: "Password changed",
    });
    mail.queue(ctx, user.email, heading, text, page);
  });
  return user;
}

/** Void the account's links (a superadmin set its password). */
export function forget(ctx: Ctx, userId: string): void {
  ctx.db.run("DELETE FROM password_reset WHERE user_id = ?", userId);
}

/** Retention: links expired or spent more than a day ago. */
export function prune(ctx: Ctx): number {
  return ctx.db.run("DELETE FROM password_reset WHERE expires_at < ?", new Date(Date.now() - 86_400_000).toISOString());
}
