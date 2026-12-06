/** Origins trusted besides the server's own (sameOrigin in api/deps.ts, Better Auth's trustedOrigins):
 *  - dev (`npm run dev`, and the self-hosted dev stack with DEV_SEED): any address on this machine or the local
 *    network, so browsers on other machines can use it (`http://192.168.1.20:8787`);
 *  - selfhost: the origins in TRUSTED_ORIGINS;
 *  - saas: none. */
import type { Env } from "./env";

/** An address on this machine or the local network. */
export function isLanHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h === "::1") return true;
  if (/^(fc|fd)[0-9a-f]{2}:/.test(h) || h.startsWith("fe80:")) return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(h);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
}

/** The request's Origin when it is a local-network address (development: an origin to trust), else null. */
export function lanOrigin(origin: string | null | undefined): string | null {
  if (!origin) return null;
  try {
    const u = new URL(origin);
    return (u.protocol === "http:" || u.protocol === "https:") && isLanHost(u.hostname) ? u.origin : null;
  } catch {
    return null;
  }
}

/** The request's Origin when this server trusts it besides its own address (see the top of this file), else null. */
export function trustedOrigin(env: Pick<Env, "MODE" | "TRUSTED_ORIGINS" | "DEV_SEED">, origin: string | null | undefined): string | null {
  if (!origin || env.MODE === "saas") return null;
  if (env.MODE === "dev" || (env.MODE === "selfhost" && env.DEV_SEED === "true")) {
    const lan = lanOrigin(origin);
    if (lan) return lan;
  }
  if (env.MODE !== "selfhost" || !env.TRUSTED_ORIGINS) return null;
  let o: string;
  try {
    o = new URL(origin).origin;
  } catch {
    return null;
  }
  const listed = env.TRUSTED_ORIGINS.split(",").map((t) => t.trim()).filter(Boolean).map((t) => {
    try {
      return new URL(t).origin;
    } catch {
      return null;
    }
  });
  return listed.includes(o) ? o : null;
}
