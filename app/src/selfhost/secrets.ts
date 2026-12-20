/** The secrets that a self-hosted server refuses to run with: an example value (`.env.example`'s "change-me"), a value
 *  of the dev stack (dev/dev.env, which is public), or one too short to guess slowly. scripts/setup.sh makes long
 *  random ones. A server that started from `.env.example` would let anyone who reaches it first make the first account
 *  with `SETUP_TOKEN=change-me` (`/__setup/owner`).
 *
 *  `DEV_SEED=true` makes accounts with a known password (TenantDO.devSeed): only the dev stack sets it, and only a
 *  server at a local or LAN address (PUBLIC_URL) may. The dev stack's own values pass there. */
import type { Env } from "../env";
import { isLanHost } from "../lan";

/** The values of `.env.example` and of dev/dev.env, and other common placeholders. */
const KNOWN = new Set(["change-me", "changeme", "change_me", "secret", "password", "plugboard-dev-secrets-key", "plugboard-dev-mailer-token",
  "plugboard-dev-setup-token"]);
/** setup.sh makes 48 to 64 characters. */
export const MIN_SECRET_LENGTH = 16;
const NAMES = ["SECRETS_KEY", "MAILER_TOKEN", "SETUP_TOKEN"] as const;

type SecretEnv = Pick<Env, "SECRETS_KEY" | "MAILER_TOKEN" | "SETUP_TOKEN" | "DEV_SEED" | "PUBLIC_URL">;

/** Whether PUBLIC_URL names this machine or the local network (unset: the default http://localhost:8080). The dev
 *  stack may use a LAN address (dev/local.env), so a phone on the same network can open it. */
function localServer(env: SecretEnv): boolean {
  if (!env.PUBLIC_URL) return true;
  try {
    return isLanHost(new URL(env.PUBLIC_URL).hostname);
  } catch {
    return false;
  }
}

/** What is wrong with the server's secrets, one line each, naming the variable and never its value. Empty: nothing. */
export function weakSecrets(env: SecretEnv): string[] {
  const dev = env.DEV_SEED === "true";
  const local = localServer(env);
  const out: string[] = [];
  if (dev && !local) out.push("DEV_SEED is true, but PUBLIC_URL is not a local or LAN address: DEV_SEED makes accounts with a known password");
  if (dev && local) return out; // the dev stack, on this machine
  for (const name of NAMES) {
    // SECRETS_KEY is a list: the first key seals, the others only open (integrations/crypto.ts), so an old weak key
    // may stay behind a new one.
    const value = name === "SECRETS_KEY" ? env[name]?.split(",")[0].trim() : env[name];
    if (!value) continue; // a missing one fails where it is used (SETUP_TOKEN is optional)
    if (KNOWN.has(value.trim().toLowerCase())) out.push(`${name} is an example or dev value`);
    else if (value.length < MIN_SECRET_LENGTH) out.push(`${name} is shorter than ${MIN_SECRET_LENGTH} characters`);
  }
  return out;
}

let told = false;

/** The answer of a server whose secrets are weak: every request gets it, so the server cannot be used, and the log says
 *  why once per isolate. */
export function refuseWeakSecrets(problems: string[]): Response {
  const text = ["This server's configuration is not safe to run:", ...problems.map((p) => `- ${p}`),
    "Run scripts/setup.sh to make new random values in .env, then restart the server (INSTALL.md)."].join("\n");
  if (!told) {
    told = true;
    console.error(`plugboard: ${text.replaceAll("\n", " ")}`);
  }
  return new Response(`${text}\n`, { status: 503, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
}
