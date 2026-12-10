/** The app's own checks of a TOTP code, around Better Auth's twoFactor plugin (auth/auth.ts). Both editions.
 *
 *  Better Auth accepts a code of the time step before, of the current one and of the next one (30 seconds each). It
 *  does not remember an accepted code, so one code works again for up to 90 seconds. The app keeps the last accepted
 *  time step of each person (`_meta` `totp_steps`) and refuses a code of the same step or an earlier one at
 *  `/two-factor/verify-totp` (api/app.ts `authRequest`): the step of the code is found and kept before Better Auth runs.
 *
 *  The code is computed as Better Auth computes it (RFC 6238: HMAC-SHA1, 6 digits, 30 seconds), from the same secret,
 *  which Better Auth keeps encrypted in `twoFactor.secret`. */
import { createHmac, timingSafeEqual } from "node:crypto";
import { symmetricDecrypt } from "better-auth/crypto";
import type { Auth } from "./auth";
import type { Db } from "../db/sql";

export const TOTP_PERIOD = 30;
export const TOTP_DIGITS = 6;
/** Better Auth's window: one step before and one step after the current step. */
const WINDOW = 1;
/** The `_meta` key: `{user id: the last accepted time step}`. */
export const TOTP_STEPS_KEY = "totp_steps";
/** The code of a refused code that was used before. */
export const TOTP_CODE_USED = "TOTP_CODE_USED";
export const TOTP_CODE_USED_TEXT = "This code was used before. Wait for the next code in your app, then type it.";

/** The time step of a moment (ms since the epoch). */
export const stepAt = (ms: number) => Math.floor(ms / 1000 / TOTP_PERIOD);

/** The HOTP code of a counter (RFC 4226). `key`: a text secret is its UTF-8 bytes, as in Better Auth. */
export function hotp(key: string | Uint8Array, counter: number, digits = TOTP_DIGITS): string {
  const msg = new Uint8Array(8);
  new DataView(msg.buffer).setBigUint64(0, BigInt(counter), false);
  const h = createHmac("sha1", key).update(msg).digest();
  const o = h[h.length - 1] & 15;
  const n = ((h[o] & 127) << 24) | ((h[o + 1] & 255) << 16) | ((h[o + 2] & 255) << 8) | (h[o + 3] & 255);
  return (n % 10 ** digits).toString().padStart(digits, "0");
}

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** Base32 (RFC 4648) to bytes. Better Auth stores an imported secret as `base32:<secret>`. */
function base32Bytes(text: string): Uint8Array {
  const out: number[] = [];
  let bits = 0, value = 0;
  for (const ch of text.toUpperCase().replace(/=+$/, "")) {
    const i = BASE32.indexOf(ch);
    if (i < 0) continue;
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((value >>> bits) & 255);
    }
  }
  return new Uint8Array(out);
}

/** The time step whose code is `code`, among the steps that Better Auth accepts now, or null. */
export function matchStep(key: string | Uint8Array, code: string, now = Date.now()): number | null {
  const given = String(code ?? "").trim();
  if (!/^\d{6}$/.test(given)) return null;
  const current = stepAt(now);
  let found: number | null = null;
  // Every step is computed and compared, so the time does not tell which one matched.
  for (let i = -WINDOW; i <= WINDOW; i++) {
    const want = hotp(key, current + i);
    if (timingSafeEqual(new TextEncoder().encode(want), new TextEncoder().encode(given)) && found === null) found = current + i;
  }
  return found;
}

/** The person's TOTP secret, decrypted, or null when the person has none. */
export async function totpKey(auth: Auth, db: Db, userId: string): Promise<string | Uint8Array | null> {
  const row = db.raw<{ secret: string }>("SELECT secret FROM twoFactor WHERE userId = ?", userId)[0];
  if (!row?.secret) return null;
  const context = await auth.$context;
  let plain: string;
  try {
    plain = await symmetricDecrypt({ key: context.secretConfig, data: row.secret });
  } catch {
    return null;
  }
  return plain.startsWith("base32:") ? base32Bytes(plain.slice(7)) : plain;
}

/** The step of a person's code now, or null (no TOTP, or a wrong code: Better Auth then refuses it itself). */
export async function codeStep(auth: Auth, db: Db, userId: string, code: string, now = Date.now()): Promise<number | null> {
  const key = await totpKey(auth, db, userId);
  return key === null ? null : matchStep(key, code, now);
}

/** A code of this step or of an earlier step was accepted before. */
export function stepUsed(db: Db, userId: string, step: number): boolean {
  const last = db.meta<Record<string, number>>(TOTP_STEPS_KEY)?.[userId];
  return typeof last === "number" && step <= last;
}

/** Keep the step of an accepted code. A step older than the window is of no use, so it goes. */
export function noteStep(db: Db, userId: string, step: number, now = Date.now()): void {
  const oldest = stepAt(now) - WINDOW;
  const kept = db.meta<Record<string, number>>(TOTP_STEPS_KEY) ?? {};
  const live = Object.entries(kept).filter(([id, s]) => id !== userId && Number(s) >= oldest);
  db.setMeta(TOTP_STEPS_KEY, { ...Object.fromEntries(live), [userId]: Math.max(step, Number(kept[userId]) || 0) });
}
