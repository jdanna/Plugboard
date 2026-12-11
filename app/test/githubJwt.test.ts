/** Own GitHub App keys (app/src/integrations/github/jwt.ts): the PKCS#1 → PKCS#8 wrapper, refused keys, and the RS256
 *  app JWT, checked with the public key. Keys are made here with node:crypto. */
import { createPrivateKey, createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { describe, expect, it } from "vitest";
import { IntegrationError } from "../src/integrations/base";
import { appJwt, importAppKey, pemToPkcs8, pkcs1ToPkcs8 } from "../src/integrations/github/jwt";

function rsa(bits: number) {
  return generateKeyPairSync("rsa", { modulusLength: bits, publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs1", format: "pem" } });
}

const k2048 = rsa(2048);
const k4096 = rsa(4096);
const decode = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString("utf8"));

describe("PKCS#1 to PKCS#8", () => {
  for (const [bits, k] of [[2048, k2048], [4096, k4096]] as const) {
    it(`gives OpenSSL's bytes for a ${bits}-bit key`, () => {
      const expected = createPrivateKey(k.privateKey).export({ type: "pkcs8", format: "der" });
      expect(Buffer.from(pemToPkcs8(k.privateKey)).equals(expected)).toBe(true);
    });
  }

  it("keeps a PKCS#8 key as it is, and accepts CRLF and spaces around the PEM", () => {
    const der = createPrivateKey(k2048.privateKey).export({ type: "pkcs8", format: "der" });
    const pem8 = createPrivateKey(k2048.privateKey).export({ type: "pkcs8", format: "pem" }).toString();
    expect(Buffer.from(pemToPkcs8(pem8)).equals(der)).toBe(true);
    expect(Buffer.from(pemToPkcs8(`\n  ${k2048.privateKey.replace(/\n/g, "\r\n")}  \n`)).equals(der)).toBe(true);
  });

  it("computes DER lengths of every size", () => {
    expect([...pkcs1ToPkcs8(new Uint8Array([0x30, 0x00]))]).toEqual([0x30, 0x16, 0x02, 0x01, 0x00, 0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48,
      0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00, 0x04, 0x02, 0x30, 0x00]);
    const big = pkcs1ToPkcs8(new Uint8Array(300));
    expect([...big.subarray(0, 4)]).toEqual([0x30, 0x82, 0x01, 0x42]); // 300 + 18 + 4 = 322
    expect([...big.subarray(22, 26)]).toEqual([0x04, 0x82, 0x01, 0x2c]);
  });
});

describe("refused keys", () => {
  const refuses = (pem: string, words: RegExp) => {
    let err: unknown = null;
    try {
      pemToPkcs8(pem);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(IntegrationError);
    expect(String((err as Error).message)).toMatch(words);
    expect(String((err as Error).message)).not.toContain(pem.split("\n")[1]?.slice(0, 20) || "@@");
  };

  it("an encrypted key, in both PEM forms", () => {
    const p8 = generateKeyPairSync("rsa", { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem", cipher: "aes-256-cbc", passphrase: "secret" } }).privateKey;
    expect(p8).toContain("BEGIN ENCRYPTED PRIVATE KEY");
    refuses(p8, /encrypted/);
    const p1 = generateKeyPairSync("rsa", { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs1", format: "pem", cipher: "aes-256-cbc", passphrase: "secret" } }).privateKey;
    expect(p1).toContain("Proc-Type: 4,ENCRYPTED");
    refuses(p1, /encrypted/);
  });

  it("another kind of key, a public key, text that is not PEM, and a cut key", () => {
    const ec = generateKeyPairSync("ec", { namedCurve: "P-256", publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "sec1", format: "pem" } }).privateKey;
    refuses(ec, /EC PRIVATE KEY/);
    refuses(k2048.publicKey, /PUBLIC KEY/);
    refuses("ghp_notakey", /not a PEM/);
    const lines = k2048.privateKey.trim().split("\n");
    refuses([...lines.slice(0, 5), lines[lines.length - 1]].join("\n"), /damaged/);
    refuses("-----BEGIN RSA PRIVATE KEY-----\n!!!!\n-----END RSA PRIVATE KEY-----", /base64/);
  });

  it("a PKCS#8 key that is not RSA, at import", async () => {
    const ec8 = generateKeyPairSync("ec", { namedCurve: "P-256", publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" } }).privateKey;
    await expect(importAppKey(ec8)).rejects.toThrow(IntegrationError);
  });
});

describe("the app JWT", () => {
  it("is RS256 with iat 60 s back, exp 9 minutes on and the issuer, and verifies with the public key", async () => {
    const now = Date.UTC(2026, 11, 10, 12, 0, 0);
    const jwt = await appJwt({ privateKey: k2048.privateKey, issuer: "Iv23liAbCdEf", now });
    const [h, p, s] = jwt.split(".");
    expect(decode(h)).toEqual({ alg: "RS256", typ: "JWT" });
    expect(decode(p)).toEqual({ iat: now / 1000 - 60, exp: now / 1000 + 540, iss: "Iv23liAbCdEf" });
    expect(verify("RSA-SHA256", Buffer.from(`${h}.${p}`), createPublicKey(k2048.publicKey), Buffer.from(s, "base64url"))).toBe(true);
    expect(verify("RSA-SHA256", Buffer.from(`${h}.${p}x`), createPublicKey(k2048.publicKey), Buffer.from(s, "base64url"))).toBe(false);
  });

  it("takes an imported key and a numeric app id", async () => {
    const key = await importAppKey(k4096.privateKey);
    const jwt = await appJwt({ privateKey: key, issuer: "123456" });
    const [h, p, s] = jwt.split(".");
    expect(decode(p).iss).toBe("123456");
    expect(decode(p).exp - decode(p).iat).toBe(600);
    expect(verify("RSA-SHA256", Buffer.from(`${h}.${p}`), createPublicKey(k4096.publicKey), Buffer.from(s, "base64url"))).toBe(true);
  });

  it("needs an issuer", async () => {
    await expect(appJwt({ privateKey: k2048.privateKey, issuer: " " })).rejects.toThrow(IntegrationError);
  });
});
