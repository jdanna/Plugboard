/** The app JWT for own GitHub App keys (a self-hosted server signs it itself; github-integration-plan.md section 4.4).
 *
 *  GitHub gives the private key as PKCS#1 (`BEGIN RSA PRIVATE KEY`). WebCrypto imports RSA private keys only as PKCS#8
 *  or JWK, so `pemToPkcs8` wraps the key in a PKCS#8 PrivateKeyInfo (the wrapper of the fact check, which gave the same
 *  bytes as `openssl pkcs8 -topk8 -nocrypt`). A PKCS#8 key (`BEGIN PRIVATE KEY`) is used as it is. An encrypted key or
 *  another kind of key is refused.
 *
 *  The JWT: RS256, `iat` 60 seconds in the past (clock drift), `exp` 9 minutes on (GitHub allows 10), `iss` the client
 *  id (GitHub recommends it) or the app id. */
import { IntegrationError } from "../base";

const RS256 = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" } as const;
const enc = new TextEncoder();

/** version 0, then the AlgorithmIdentifier rsaEncryption (1.2.840.113549.1.1.1) with NULL parameters. */
const PKCS8_RSA_HEAD = [0x02, 0x01, 0x00, 0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00];

/** A DER length. */
function derLen(n: number): number[] {
  if (n < 0x80) return [n];
  const b: number[] = [];
  for (let v = n; v > 0; v = Math.floor(v / 256)) b.unshift(v & 0xff);
  return [0x80 | b.length, ...b];
}

/** Wrap a PKCS#1 RSAPrivateKey (DER) in a PKCS#8 PrivateKeyInfo (DER). */
export function pkcs1ToPkcs8(pkcs1: Uint8Array): Uint8Array {
  const oct = [0x04, ...derLen(pkcs1.length)];
  const head = [0x30, ...derLen(PKCS8_RSA_HEAD.length + oct.length + pkcs1.length), ...PKCS8_RSA_HEAD, ...oct];
  const out = new Uint8Array(head.length + pkcs1.length);
  out.set(head, 0);
  out.set(pkcs1, head.length);
  return out;
}

/** Whether `der` is one DER SEQUENCE that spans all of it. */
function wholeSequence(der: Uint8Array): boolean {
  if (der.length < 2 || der[0] !== 0x30) return false;
  let len = der[1], head = 2;
  if (len & 0x80) {
    const n = len & 0x7f;
    if (n < 1 || n > 4 || der.length < 2 + n) return false;
    len = 0;
    for (let i = 0; i < n; i++) len = len * 256 + der[2 + i];
    head = 2 + n;
  }
  return head + len === der.length;
}

function unbase64(text: string): Uint8Array {
  const s = atob(text);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

const b64url = (bytes: Uint8Array) => {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
};

const ENCRYPTED = "The GitHub App's private key is encrypted. Paste the .pem file that GitHub gave, without a passphrase";

/** A pasted private key (PEM) → PKCS#8 DER. Throws IntegrationError for an encrypted key, another kind of key, or text
 *  that is not a whole PEM key. The message never holds a part of the key. */
export function pemToPkcs8(pem: string): Uint8Array {
  const t = String(pem ?? "").replace(/\r\n?/g, "\n").trim();
  const m = /^-----BEGIN ([A-Z0-9 ]+)-----\n([\s\S]*?)\n?-----END \1-----$/.exec(t);
  if (!m) {
    if (/ENCRYPTED/.test(t)) throw new IntegrationError(ENCRYPTED);
    throw new IntegrationError('The GitHub App\'s private key is not a PEM file. Paste the whole .pem file, from "-----BEGIN" to the last "-----"');
  }
  const [, label, body] = m;
  if (/ENCRYPTED/.test(label) || /^Proc-Type:|^DEK-Info:/m.test(body)) throw new IntegrationError(ENCRYPTED);
  if (label !== "RSA PRIVATE KEY" && label !== "PRIVATE KEY") {
    throw new IntegrationError(`A "${label}" is not a GitHub App key. Paste the RSA private key that GitHub gave ("BEGIN RSA PRIVATE KEY")`);
  }
  const b64 = body.replace(/\s+/g, "");
  let der: Uint8Array;
  try {
    if (!/^[A-Za-z0-9+/]+=*$/.test(b64)) throw new Error("not base64");
    der = unbase64(b64);
  } catch {
    throw new IntegrationError("The GitHub App's private key is damaged (not base64). Paste the .pem file again");
  }
  if (!wholeSequence(der)) throw new IntegrationError("The GitHub App's private key is damaged or incomplete. Paste the whole .pem file again");
  return label === "RSA PRIVATE KEY" ? pkcs1ToPkcs8(der) : der;
}

/** The key for signing, from a pasted PEM. Throws IntegrationError when WebCrypto cannot read it as an RSA key. */
export async function importAppKey(pem: string): Promise<CryptoKey> {
  const der = pemToPkcs8(pem);
  try {
    return await crypto.subtle.importKey("pkcs8", der, RS256, false, ["sign"]);
  } catch {
    throw new IntegrationError("The GitHub App's private key cannot be read as an RSA key. Paste the .pem file that GitHub gave");
  }
}

/** The app JWT. `privateKey`: a PEM (PKCS#1 or PKCS#8) or a key from `importAppKey`. `issuer`: the client id or the app
 *  id. `now`: milliseconds (default: now). */
export async function appJwt(opts: { privateKey: string | CryptoKey; issuer: string; now?: number }): Promise<string> {
  const iss = String(opts.issuer ?? "").trim();
  if (!iss) throw new IntegrationError("The GitHub App needs its client ID or app ID");
  const key = typeof opts.privateKey === "string" ? await importAppKey(opts.privateKey) : opts.privateKey;
  const t = Math.floor((opts.now ?? Date.now()) / 1000);
  const part = (v: unknown) => b64url(enc.encode(JSON.stringify(v)));
  const input = `${part({ alg: "RS256", typ: "JWT" })}.${part({ iat: t - 60, exp: t + 9 * 60, iss })}`;
  const sig = new Uint8Array(await crypto.subtle.sign(RS256, key, enc.encode(input)));
  return `${input}.${b64url(sig)}`;
}
