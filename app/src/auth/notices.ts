/** Security emails to a person about their own account: a passkey added, two-step verification on or off, an owner's
 *  reset of their two-step verification. Both editions. The email goes out only when email is set up (services/mail.ts
 *  `queue`). It holds no secret and no code. */
import type { Ctx } from "../ctx";
import * as mail from "../services/mail";

export type Notice = "passkey_added" | "totp_on" | "totp_off" | "totp_reset";

const TEXT: Record<Notice, { heading: string; lines: (detail: { passkey?: string; passkeys?: number }) => string[] }> = {
  passkey_added: {
    heading: "A passkey was added to your account",
    lines: (d) => [`A new passkey${d.passkey ? ` ("${d.passkey}")` : ""} can now sign in to your account without your password.`],
  },
  totp_on: {
    heading: "Two-step verification is on",
    lines: () => ["A sign-in with your password now also needs a code from your authenticator app."],
  },
  totp_off: {
    heading: "Two-step verification is off",
    lines: () => ["Your password alone now signs you in. Your backup codes no longer work."],
  },
  totp_reset: {
    heading: "An owner turned off your two-step verification",
    lines: (d) => [
      "An owner of your organization turned off two-step verification for your account and signed you out everywhere.",
      ...(d.passkeys ? [`Your passkeys (${d.passkeys}) were removed too.`] : []),
      "Sign in again. Then set up your authenticator app again in Settings → Account → Security.",
    ],
  },
};

/** Queue the email of `notice` to the person. Returns false when nothing was queued (email is off, no address). */
export function notify(ctx: Ctx, user: { email?: string | null }, notice: Notice, detail: { passkey?: string; passkeys?: number } = {}): boolean {
  if (!user.email) return false;
  const t = TEXT[notice];
  const url = `${ctx.tenant.origin.replace(/\/+$/, "")}/settings/security`;
  const [text, page] = mail.render(ctx, {
    eyebrow: "Account security",
    heading: t.heading,
    lines: [...t.lines(detail), "If you did not do this, change your password at once and tell an owner of your organization."],
    button: ["Open your security settings", url],
    footer: "You get this email because the sign-in settings of your account changed.",
  });
  return mail.queue(ctx, user.email, t.heading, text, page);
}
