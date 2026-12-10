/** Two-step verification (an authenticator app, TOTP) and passkeys: calls to Better Auth's endpoints in the app
 *  (app/src/auth/auth.ts, `/api/auth/two-factor/*` and `/api/auth/passkey/*`), and the pure helpers that the pages
 *  share. Both editions have them. */

/** A refused call to Better Auth: its message in plain words, its status and its code. */
export class AuthError extends Error {
  status: number;
  code: string | null;
  constructor(message: string, status: number, code: string | null) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** Better Auth's codes, in the words that the pages show. */
const MESSAGES: Record<string, string> = {
  INVALID_CODE: "The code is not correct. Type the code that the app shows now.",
  INVALID_BACKUP_CODE: "The backup code is not correct, or it was used before.",
  INVALID_PASSWORD: "The password is not correct.",
  TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE: "There were too many wrong codes. Sign in again.",
  INVALID_TWO_FACTOR_COOKIE: "The sign-in timed out. Sign in again.",
  ACCOUNT_TEMPORARILY_LOCKED: "There were too many wrong codes. Wait 15 minutes, then try again.",
  TOTP_ALREADY_ENABLED: "Two-step verification is already on.",
  TOTP_NOT_ENABLED: "Two-step verification is not on.",
  PASSKEY_NOT_FOUND: "This passkey is not known here. It can belong to another organization or address.",
  AUTHENTICATION_FAILED: "The passkey sign-in did not work. Try again.",
  FAILED_TO_VERIFY_REGISTRATION: "The passkey was not added. Try again.",
  CHALLENGE_NOT_FOUND: "The passkey request timed out. Try again.",
  TOTP_CODE_USED: "This code was used before. Wait for the next code in your app, then type it.",
  passkey_grant_required: "Confirm your password again, then add the passkey.",
};

/** The text of a refused answer: a known code in plain words, else the server's own message. */
export function authMessage(status: number, data: unknown): string {
  const d = (data && typeof data === "object" ? data : {}) as { code?: unknown; message?: unknown; detail?: unknown };
  if (typeof d.code === "string" && MESSAGES[d.code]) return MESSAGES[d.code];
  if (status === 429) return "There were too many tries. Wait a moment, then try again.";
  if (typeof d.detail === "string" && d.detail) return d.detail;
  if (typeof d.message === "string" && d.message) return d.message;
  return `The request failed (HTTP ${status}).`;
}

export async function authCall<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
  return jsonCall<T>(method, `/api/auth${path}`, body);
}

async function jsonCall<T>(method: "GET" | "POST", url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    credentials: "same-origin",
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!res.ok) {
    const code = data && typeof data === "object" && typeof (data as { code?: unknown }).code === "string" ? (data as { code: string }).code : null;
    throw new AuthError(authMessage(res.status, data), res.status, code);
  }
  return data as T;
}

// ── TOTP ──
/** A password sign-in that waits for the second step (two-step verification): Better Auth answers
 *  `{twoFactorRedirect: true}` and sets a short-lived cookie for the code. The sign-in page (`/signin?step=code`)
 *  asks for the code. */
export function needsSecondStep(data: unknown): boolean {
  return !!data && typeof data === "object" && (data as { twoFactorRedirect?: unknown }).twoFactorRedirect === true;
}


export interface TotpStart {
  totpURI: string;
  backupCodes: string[];
}

/** Start the setup with the person's password: a new secret and new backup codes. Two-step verification is on only
 *  after `verifyTotp`. A person without a password gets 409 `password_required` and must set one first. */
export const startTotp = (password: string) => authCall<TotpStart>("POST", "/two-factor/enable", { password });
/** Check a code from the app: during the setup it turns two-step verification on; at sign-in it is the second step. */
export const verifyTotp = (code: string) => authCall<unknown>("POST", "/two-factor/verify-totp", { code: cleanTotp(code) });
/** The second step of a sign-in with a backup code (each code works once). */
export const verifyBackupCode = (code: string) => authCall<unknown>("POST", "/two-factor/verify-backup-code", { code: code.trim() });
/** New backup codes. The old ones stop working. */
export const newBackupCodes = (password: string) =>
  authCall<{ status: boolean; backupCodes: string[] }>("POST", "/two-factor/generate-backup-codes", { password });
export const disableTotp = (password: string) => authCall<{ status: boolean }>("POST", "/two-factor/disable", { password });

/** The secret of an `otpauth://` address, for people who type it into the app. */
export function totpSecret(uri: string): string {
  try {
    return new URL(uri).searchParams.get("secret") ?? "";
  } catch {
    return "";
  }
}

/** A secret in groups of four characters, easier to type. */
export function groupSecret(secret: string): string {
  return secret.replace(/\s+/g, "").match(/.{1,4}/g)?.join(" ") ?? "";
}

/** A code as typed (spaces, dashes) → its digits. */
export function cleanTotp(code: string): string {
  return code.replace(/[\s-]+/g, "");
}

/** A code from an app has 6 digits. */
export function looksLikeTotp(code: string): boolean {
  return /^\d{6}$/.test(cleanTotp(code));
}

/** The backup codes as a text file's content, one a line. */
export function backupCodesText(codes: string[], where: string): string {
  return [`Plugboard backup codes for ${where}`, "Each code works once. Keep them in a safe place.", "", ...codes, ""].join("\n");
}

// ── passkeys ──

export interface Passkey {
  id: string;
  name?: string | null;
  createdAt?: string | null;
  deviceType?: string;
  backedUp?: boolean;
}

/** The browser can make and use passkeys. */
export function canUsePasskeys(): boolean {
  return typeof window !== "undefined" && typeof window.PublicKeyCredential === "function" && !!navigator.credentials;
}

/** What the browser returns, without `clientExtensionResults` (Better Auth reads only the rest). */
function strip<T extends object>(r: T): T {
  const out = { ...r } as T & { clientExtensionResults?: unknown };
  delete out.clientExtensionResults;
  return out;
}

/** A browser that refused or closed the passkey dialog. */
export function passkeyCancelled(e: unknown): boolean {
  const name = (e as { name?: string })?.name ?? "";
  return name === "NotAllowedError" || name === "AbortError" || (e as { code?: string })?.code === "ERROR_CEREMONY_ABORTED";
}

export const listPasskeys = () => authCall<Passkey[]>("GET", "/passkey/list-user-passkeys");
export const renamePasskey = (id: string, name: string) => authCall<unknown>("POST", "/passkey/update-passkey", { id, name });
export const deletePasskey = (id: string) => authCall<unknown>("POST", "/passkey/delete-passkey", { id });

/** Ask for a grant to add a passkey, valid for this session for 5 minutes. `addPasskey` needs it. The proof is the
 *  password (the server's `POST /me/passkey-grant`). A person without a password must set one first. */
export const passkeyGrant = (password: string) => jsonCall<{ expires_at: string }>("POST", "/api/v1/me/passkey-grant", { password });

/** Email the signed-in person a link that sets a first password (`POST /me/password-link`). Returns the address. A
 *  person without a password needs one for two-step verification and passkeys. */
export const sendPasswordLink = () => jsonCall<{ email: string }>("POST", "/api/v1/me/password-link");

/** Make a passkey for the signed-in person and store it under `name`. The name goes only to `verify-registration`:
 *  Better Auth uses a `name` in the options request as the account name that the authenticator stores and shows in its
 *  list of passkeys (WebAuthn `user.name`). That must stay the person's email. */
export async function addPasskey(name: string): Promise<void> {
  const { startRegistration } = await import("@simplewebauthn/browser");
  const options = await authCall<Parameters<typeof startRegistration>[0]["optionsJSON"]>("GET", "/passkey/generate-register-options");
  const r = await startRegistration({ optionsJSON: options });
  await authCall("POST", "/passkey/verify-registration", { response: strip(r), name });
}

/** Sign in with a passkey: the browser offers the passkeys it has for this address. */
export async function signInWithPasskey(): Promise<void> {
  const { startAuthentication } = await import("@simplewebauthn/browser");
  const options = await authCall<Parameters<typeof startAuthentication>[0]["optionsJSON"]>("GET", "/passkey/generate-authenticate-options");
  const r = await startAuthentication({ optionsJSON: options });
  await authCall("POST", "/passkey/verify-authentication", { response: strip(r) });
}

// ── an owner's reset ──

/** The words of an owner's reset of another person's second steps (`DELETE /instance/users/:id/two-factor`): it turns
 *  the authenticator app off and removes every passkey. Null when the person has neither. */
export function resetTwoStepText(name: string, totp: boolean, passkeys: number): { label: string; title: string; description: string } | null {
  if (!totp && passkeys <= 0) return null;
  const keys = passkeys === 1 ? "their passkey" : `their ${passkeys} passkeys`;
  const parts = [totp && "turn off two-step verification", passkeys > 0 && `remove ${keys}`].filter(Boolean).join(" and ");
  return {
    label: totp ? "Turn off two-step verification…" : "Remove passkeys…",
    title: `${parts[0].toUpperCase()}${parts.slice(1)} for ${name}?`,
    description: [
      "Do this when they lost their phone and their backup codes, or when you think someone else took over their account.",
      `This turns off their authenticator app${passkeys > 0 ? ` and removes ${keys}` : ""}. They're signed out everywhere, and their password alone signs them in.`,
      "If your organization requires two-step verification, they set it up again at their next sign-in.",
    ].join(" "),
  };
}

/** The short mark of a person's passkeys in the list of people ("1 passkey", "3 passkeys"), or "" for none. */
export function passkeyCount(n: number | undefined): string {
  return n && n > 0 ? `${n} ${n === 1 ? "passkey" : "passkeys"}` : "";
}
