/** A self-hosted server refuses example, dev and short secrets, and DEV_SEED away from a local address
 *  (src/selfhost/secrets.ts, the router's `before`). */
import { describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import { selfhostRouter, SELFHOST_TENANT } from "../src/selfhost/router";
import { weakSecrets } from "../src/selfhost/secrets";

const GOOD = { SECRETS_KEY: "a".repeat(64), MAILER_TOKEN: "b".repeat(64), SETUP_TOKEN: "c".repeat(48), PUBLIC_URL: "https://work.example.com" };
const DEV = { SECRETS_KEY: "plugboard-dev-secrets-key", MAILER_TOKEN: "plugboard-dev-mailer-token", SETUP_TOKEN: "plugboard-dev-setup-token", DEV_SEED: "true" };

describe("weakSecrets", () => {
  it("passes the long random values of scripts/setup.sh, and a server without SETUP_TOKEN", () => {
    expect(weakSecrets(GOOD)).toEqual([]);
    expect(weakSecrets({ ...GOOD, SETUP_TOKEN: undefined })).toEqual([]);
    // A new key in front of an old weak one: the old one only opens.
    expect(weakSecrets({ ...GOOD, SECRETS_KEY: `${"d".repeat(64)},change-me` })).toEqual([]);
    expect(weakSecrets({ ...GOOD, SECRETS_KEY: `change-me,${"d".repeat(64)}` })).toEqual(["SECRETS_KEY is an example or dev value"]);
  });

  it("refuses the values of .env.example and of the dev stack, and short ones, naming only the variable", () => {
    const out = weakSecrets({ ...GOOD, SETUP_TOKEN: "change-me", SECRETS_KEY: "Plugboard-Dev-Secrets-Key", MAILER_TOKEN: "short-token" });
    expect(out).toEqual(["SECRETS_KEY is an example or dev value", "MAILER_TOKEN is shorter than 16 characters", "SETUP_TOKEN is an example or dev value"]);
    expect(out.join(" ")).not.toContain("change-me");
  });

  it("lets the dev stack run with its values on this machine or the local network, never at a public address", () => {
    expect(weakSecrets({ ...DEV, PUBLIC_URL: "http://localhost:5173" })).toEqual([]);
    expect(weakSecrets({ ...DEV, PUBLIC_URL: "http://192.168.1.20:5173" })).toEqual([]);
    expect(weakSecrets({ ...DEV, PUBLIC_URL: undefined })).toEqual([]);
    const out = weakSecrets({ ...DEV, PUBLIC_URL: "https://work.example.com" });
    expect(out[0]).toMatch(/DEV_SEED is true/);
    expect(out).toContain("SETUP_TOKEN is an example or dev value");
    expect(weakSecrets({ ...GOOD, DEV_SEED: "true" })).toEqual([expect.stringMatching(/DEV_SEED is true/)]);
  });
});

describe("the self-hosted router", () => {
  it("answers every request with 503 while a secret is weak, and nothing early when they are good", async () => {
    const url = new URL("https://work.example.com/");
    const req = new Request(url);
    const weak = await selfhostRouter.before!(req, { MODE: "selfhost", ...GOOD, SETUP_TOKEN: "change-me" } as Env, url, SELFHOST_TENANT, url.origin);
    expect(weak!.status).toBe(503);
    const text = await weak!.text();
    expect(text).toContain("SETUP_TOKEN is an example or dev value");
    expect(text).toContain("scripts/setup.sh");
    expect(await selfhostRouter.before!(req, { MODE: "selfhost", ...GOOD } as Env, url, SELFHOST_TENANT, url.origin)).toBeNull();
  });
});
