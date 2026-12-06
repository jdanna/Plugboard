/** Token buckets for the public endpoints (services/ratelimit.py): inbound hooks, invite links, password resets. Sign-in
 *  is limited by Better Auth itself.
 *
 *  State lives in memory, per customer (keys carry the tenant's id: one isolate may hold several TenantDOs). It is lost
 *  when the TenantDO leaves memory, which takes at least ten quiet seconds, so a steady stream of guesses is still held to
 *  the rate; that is fine for slowing guessing and floods. Client addresses come from Cloudflare (`CF-Connecting-IP`). */
import type { Ctx } from "../ctx";
import { RateLimited } from "./errors";

export const MAX_KEYS = 10_000;

/** The original's settings (config.py `rate_limit_*_per_minute`). */
export const LIMITS = {
  hook: 120, // per inbound hook
  hookIp: 600, // per client address, across all hooks (so guessing tokens is slow too)
  invite: 10, // per client address, invite links (looking one up and accepting it)
  passwordReset: 10, // per client address, asking for reset links and using them
  unfurl: 120, // per client address, link previews for chat apps' crawlers
  public: 600, // per client address, reading public links (each page makes several calls)
  unlock: 10, // per client address, passwords tried on public links
  form: 10, // per client address, public form submissions (a form takes 10× that from everyone)
  integrationHook: 120, // per integration connection, webhooks from its provider (they only wake a sync)
} as const;

export class Limiter {
  /** key → [tokens, last update]; Map order = least recently used first. */
  private buckets = new Map<string, [number, number]>();

  /** Take a token from the key's bucket (a minute's worth of burst). Returns the seconds to wait when it's empty, or null
   *  when the request may go ahead (always, if `perMinute` <= 0). */
  hit(key: string, perMinute: number): number | null {
    if (perMinute <= 0) return null;
    const now = Date.now() / 1000, rate = perMinute / 60;
    let [tokens, at] = this.buckets.get(key) ?? [perMinute, now];
    this.buckets.delete(key);
    tokens = Math.min(perMinute, tokens + Math.max(0, now - at) * rate);
    const allowed = tokens >= 1;
    this.buckets.set(key, [allowed ? tokens - 1 : tokens, now]);
    while (this.buckets.size > MAX_KEYS) this.buckets.delete(this.buckets.keys().next().value!);
    return allowed ? null : (1 - tokens) / rate;
  }

  reset(): void {
    this.buckets.clear();
  }
}

export const limiter = new Limiter();

export function clientIp(request: Request): string {
  return request.headers.get("cf-connecting-ip") || "unknown";
}

/** Throws RateLimited (429 with Retry-After) when the key's bucket is empty. */
export function check(ctx: Ctx, key: string, perMinute: number): void {
  const wait = limiter.hit(`${ctx.tenant.id}:${key}`, perMinute);
  if (wait !== null) throw new RateLimited("Too many requests. Try again shortly.", wait);
}
