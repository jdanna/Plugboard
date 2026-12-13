/** Token buckets for the public endpoints (services/ratelimit.py): inbound hooks, invite links, password resets. Sign-in
 *  is limited by Better Auth itself.
 *
 *  The high-volume limits (`check`: public pages, hooks) live in memory, per customer (keys carry the tenant's id: one
 *  isolate may hold several TenantDOs). That state is lost when the TenantDO leaves memory, which takes at least ten quiet
 *  seconds. The low-volume security limits (`checkKept`: link passwords, invite links, password resets, invite emails,
 *  sign-in) are kept in `_meta`, so they survive that. Client addresses come from Cloudflare (`CF-Connecting-IP`). */
import type { Ctx } from "../ctx";
import type { Db } from "../db/sql";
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
  publicVersion: 60, // per client address and link, a public page's version that must be computed (a kept one takes only `public`)
  publicSearch: 300, // per client address, searches on public pages without a kept text (each reads every row of the scope)
  publicSearchLink: 300, // per link, such searches on its pages from every address together
  unlock: 10, // per client address, passwords tried on public links
  form: 10, // per client address, public form submissions (a form takes 10× that from everyone)
  integrationHook: 120, // per integration connection, webhooks from its provider (they only wake a sync)
} as const;

/** Invite emails (a new invite and a resend), per hour: `[tokens, seconds]`. */
export const INVITE_SEND = {
  inviter: [30, 3600], // per person who invites
  tenant: [100, 3600], // per customer, all inviters together
  address: [3, 3600], // per invited address, so one mailbox does not get a flood
} as const;

export class Limiter {
  /** key → [tokens, last update]; Map order = least recently used first. */
  private buckets = new Map<string, [number, number]>();

  /** Take a token from the key's bucket (a minute's worth of burst). Returns the seconds to wait when it's empty, or null
   *  when the request may go ahead (always, if `perMinute` <= 0). */
  hit(key: string, perMinute: number): number | null {
    if (perMinute <= 0) return null;
    const tokens = this.fill(key, perMinute);
    const allowed = tokens >= 1;
    this.put(key, allowed ? tokens - 1 : tokens);
    return allowed ? null : (1 - tokens) / (perMinute / 60);
  }

  /** For a cost that is known only after the work (the items an answer returns): the seconds until the bucket is above
   *  zero again, or null when it is. Takes nothing; `take` charges the cost later. */
  owing(key: string, perMinute: number): number | null {
    if (perMinute <= 0) return null;
    const tokens = this.fill(key, perMinute);
    this.put(key, tokens);
    return tokens > 0 ? null : (1e-6 - tokens) / (perMinute / 60);
  }

  /** Take `n` tokens. The bucket can go below zero: the requests after it then wait until it fills up again. */
  take(key: string, perMinute: number, n: number): void {
    if (perMinute <= 0 || n <= 0) return;
    this.put(key, this.fill(key, perMinute) - n);
  }

  /** The key's tokens now (a full bucket holds `perMinute`). */
  private fill(key: string, perMinute: number): number {
    const now = Date.now() / 1000;
    const [tokens, at] = this.buckets.get(key) ?? [perMinute, now];
    return Math.min(perMinute, tokens + Math.max(0, now - at) * (perMinute / 60));
  }

  private put(key: string, tokens: number): void {
    this.buckets.delete(key);
    this.buckets.set(key, [tokens, Date.now() / 1000]);
    while (this.buckets.size > MAX_KEYS) this.buckets.delete(this.buckets.keys().next().value!);
  }

  reset(): void {
    this.buckets.clear();
  }
}

export const limiter = new Limiter();

/** The client address that a per-address limit keys on. An IPv4 address stays as it is. An IPv6 address becomes its
 *  /64 prefix (`2001:db8:1:2::/64`): one customer line holds a whole /64, so a limit per full address would not limit
 *  it. An IPv4-mapped IPv6 address (`::ffff:192.0.2.1`) becomes the IPv4 address. */
export function clientIp(request: Request): string {
  return addressKey(request.headers.get("cf-connecting-ip") || "unknown");
}

/** `clientIp` for an address as text. Text that is no IPv6 address comes back as it is. */
export function addressKey(raw: string): string {
  const ip = raw.trim().toLowerCase().replace(/%.*$/, "");
  if (!ip.includes(":")) return ip;
  const groups = ipv6Groups(ip);
  if (!groups) return ip;
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    return [groups[6] >> 8, groups[6] & 255, groups[7] >> 8, groups[7] & 255].join(".");
  }
  return `${groups.slice(0, 4).map((g) => g.toString(16)).join(":")}::/64`;
}

/** The eight 16-bit groups of an IPv6 address, or null for text that is no IPv6 address. */
function ipv6Groups(ip: string): number[] | null {
  let text = ip;
  // A dotted IPv4 tail (`::ffff:192.0.2.1`) is two groups.
  const tail = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
  if (tail) {
    const b = tail.slice(1).map(Number);
    if (b.some((n) => n > 255)) return null;
    text = `${text.slice(0, tail.index)}${((b[0] << 8) | b[1]).toString(16)}:${((b[2] << 8) | b[3]).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const part = (s: string) => (s ? s.split(":") : []);
  const head = part(halves[0]), back = halves.length === 2 ? part(halves[1]) : [];
  const missing = 8 - head.length - back.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
  const all = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill("0"), ...back];
  if (!all.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return null;
  return all.map((g) => parseInt(g, 16));
}

/** Throws RateLimited (429 with Retry-After) when the key's bucket is empty. `message` replaces the general text. */
export function check(ctx: Ctx, key: string, perMinute: number, message?: (seconds: number) => string): void {
  const wait = limiter.hit(`${ctx.tenant.id}:${key}`, perMinute);
  if (wait !== null) throw new RateLimited(message ? message(Math.max(1, Math.ceil(wait))) : "Too many requests. Try again shortly.", wait);
}

/** `check` for a cost that is known only after the work: throws while the bucket is below zero. Charge the cost with
 *  `charge` after the work. */
export function checkOwing(ctx: Ctx, key: string, perMinute: number, message: (seconds: number) => string): void {
  const wait = limiter.owing(`${ctx.tenant.id}:${key}`, perMinute);
  if (wait !== null) throw new RateLimited(message(Math.max(1, Math.ceil(wait))), wait);
}

export function charge(ctx: Ctx, key: string, perMinute: number, n: number): void {
  limiter.take(`${ctx.tenant.id}:${key}`, perMinute, n);
}

// ── kept limits ──

/** The `_meta` key of the kept buckets: `{key: epoch seconds at which the bucket is full again}`. */
export const KEPT_META = "rate_limits";
/** The most buckets kept. When there are more, the buckets nearest to full go first: they limit the least. */
export const KEPT_MAX_KEYS = 200;

/** Take a token from a bucket that is kept in `_meta`. The bucket holds `capacity` tokens and fills up again in
 *  `windowSeconds`. Returns the seconds to wait when the bucket is empty, or null when the request can continue.
 *  A write costs a billed row write, so the function writes only when it takes a token. A refused request writes nothing.
 *  Full buckets are removed with each write. */
export function hitKept(db: Db, key: string, capacity: number, windowSeconds = 60): number | null {
  if (capacity <= 0) return null;
  const now = Date.now() / 1000, cost = windowSeconds / capacity;
  const kept = db.meta<Record<string, number>>(KEPT_META) ?? {};
  const fullAt = Math.max(now, Number(kept[key]) || 0);
  const tokens = capacity - (fullAt - now) / cost;
  if (tokens < 1 - 1e-9) return (1 - tokens) * cost;
  let live = Object.entries(kept).filter(([k, at]) => k !== key && Number(at) > now);
  if (live.length >= KEPT_MAX_KEYS) live = live.sort((a, b) => b[1] - a[1]).slice(0, KEPT_MAX_KEYS - 1);
  db.setMeta(KEPT_META, { ...Object.fromEntries(live), [key.slice(0, 200)]: fullAt + cost });
  return null;
}

/** Give back a token that `hitKept` took, for a request that turned out not to count. Writes only when the bucket
 *  is not full. */
export function refundKept(db: Db, key: string, capacity: number, windowSeconds = 60): void {
  if (capacity <= 0) return;
  const now = Date.now() / 1000, cost = windowSeconds / capacity;
  const kept = db.meta<Record<string, number>>(KEPT_META) ?? {};
  const fullAt = Number(kept[key]) || 0;
  if (fullAt <= now) return;
  const back = fullAt - cost;
  const next = { ...kept };
  if (back > now) next[key] = back;
  else delete next[key];
  db.setMeta(KEPT_META, next);
}

/** `check` for a low-volume security limit: the bucket survives when the TenantDO leaves memory. Do not use it on a
 *  high-volume path. */
export function checkKept(ctx: Ctx, key: string, capacity: number, windowSeconds = 60): void {
  const wait = hitKept(ctx.db, key, capacity, windowSeconds);
  if (wait !== null) throw new RateLimited("Too many requests. Try again shortly.", wait);
}
