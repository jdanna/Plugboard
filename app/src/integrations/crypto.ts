/** Secrets at rest (integrations/crypto.py): integration credentials and OAuth tokens are sealed with AES-256-GCM
 *  (WebCrypto; the original used Fernet) under keys derived with HKDF-SHA256 from this customer's own secret
 *  (`TenantDO.secret()`), then from `SECRETS_KEY` (comma-separated). The first key seals, every one opens, so a new key
 *  can be put in front and old values still open. Keys derived from `SECRETS_KEY` are bound to the tenant's id, so two
 *  customers never share a key. `mac` signs short-lived values (OAuth state) with a key derived the same way.
 *
 *  A sealed value is `g1.<base64url(iv ‖ ciphertext)>`. Sealing and opening are async (WebCrypto): do them before or
 *  after a synchronous stretch of database work, never inside `ctx.db.tx`. */
import type { Ctx } from "../ctx";
import { Invalid } from "../services/errors";

export class SecretsError extends Invalid {}

const enc = new TextEncoder();
const dec = new TextDecoder();
const PREFIX = "g1.";
/** Derived keys per isolate: [secret, info] → key. */
const derived = new Map<string, Promise<CryptoKey>>();

function b64url(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function unb64url(text: string): Uint8Array {
  const s = atob(text.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - (text.length % 4)) % 4));
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

function derive(secret: string, info: string, usage: "aes" | "hmac"): Promise<CryptoKey> {
  const id = `${usage}\u0000${info}\u0000${secret}`;
  let key = derived.get(id);
  if (!key) {
    key = (async () => {
      const base = await crypto.subtle.importKey("raw", enc.encode(secret), "HKDF", false, ["deriveKey"]);
      const params = { name: "HKDF", hash: "SHA-256", salt: enc.encode("plugboard"), info: enc.encode(info) };
      return usage === "aes"
        ? crypto.subtle.deriveKey(params, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"])
        : crypto.subtle.deriveKey(params, base, { name: "HMAC", hash: "SHA-256", length: 256 }, false, ["sign"]);
    })();
    derived.set(id, key);
  }
  return key;
}

/** [secret, HKDF info] per key, the sealing one first. */
function secrets(ctx: Ctx, purpose: string): [string, string][] {
  const out: [string, string][] = [];
  const own = ctx.owner.secret();
  if (own) out.push([own, purpose]);
  for (const k of (ctx.env.SECRETS_KEY ?? "").split(",").map((s) => s.trim()).filter(Boolean)) out.push([k, `${purpose}:${ctx.tenant.id}`]);
  if (!out.length) throw new SecretsError("Set SECRETS_KEY on the server before connecting integrations");
  return out;
}

export async function seal(ctx: Ctx, data: Record<string, any>): Promise<string> {
  const [secret, info] = secrets(ctx, "integrations")[0];
  return sealUnder(secret, info, data);
}

/** Seal with a given instance secret (`_meta.secret`), as `seal` does when that secret is the stored one. A whole-server
 *  restore seals the destinations with the secret of the snapshot before the snapshot's database is in. */
export function sealWith(secret: string, data: Record<string, any>): Promise<string> {
  return sealUnder(secret, "integrations", data);
}

async function sealUnder(secret: string, info: string, data: Record<string, any>): Promise<string> {
  const key = await derive(secret, info, "aes");
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, enc.encode(JSON.stringify(data))));
  const out = new Uint8Array(iv.length + sealed.length);
  out.set(iv);
  out.set(sealed, iv.length);
  return PREFIX + b64url(out);
}

export async function unseal(ctx: Ctx, token: string | null | undefined): Promise<Record<string, any>> {
  if (!token) return {};
  const unreadable = () => new SecretsError("Stored credentials can't be read with this server's SECRETS_KEY; reconnect the integration");
  if (!token.startsWith(PREFIX)) throw unreadable();
  let raw: Uint8Array;
  try {
    raw = unb64url(token.slice(PREFIX.length));
  } catch {
    throw unreadable();
  }
  if (raw.length < 13) throw unreadable();
  for (const [secret, info] of secrets(ctx, "integrations")) {
    try {
      const key = await derive(secret, info, "aes");
      const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: raw.subarray(0, 12) }, key, raw.subarray(12));
      return JSON.parse(dec.decode(plain));
    } catch {
      // not this key
    }
  }
  throw unreadable();
}

/** Signs a short-lived value (OAuth state): base64url HMAC-SHA256. */
export async function mac(ctx: Ctx, value: string): Promise<string> {
  const [secret, info] = secrets(ctx, "integrations-mac")[0];
  const key = await derive(secret, info, "hmac");
  return b64url(new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(value))));
}

// ── helpers providers verify webhooks with ──
export async function hmacSha256(key: string, data: Uint8Array): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey("raw", enc.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, data));
}

export function hex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function base64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** Compares two texts in time that depends only on their lengths (`hmac.compare_digest`). */
export function sameText(a: string, b: string): boolean {
  const x = enc.encode(a);
  const y = enc.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ (y[i % (y.length || 1)] ?? 0);
  return diff === 0;
}

export function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

export { b64url, unb64url };
