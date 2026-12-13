/** Outgoing HTTP: webhook subscriptions (event fan-out) and automation webhooks (services/webhooks.py).
 *
 *  Network I/O (`send`) is async; everything else is synchronous database work. `deliver` reads, sends, then writes.
 *
 *  SSRF guard. The original resolves the host itself and checks the address it connects to. A Worker can't resolve names
 *  or pick the address of a `fetch`. A hosted Worker can't reach private networks at all, so what is kept is: http(s)
 *  only, the blocked host names, and the address rules for hosts written as IP literals (every spelling `URL` accepts).
 *  A self-hosted server can reach its network: there `outbound` sends through a workerd network service that allows
 *  only public addresses, and `checkUrl` refuses more (see `Outbound`). */
import type { Ctx } from "../ctx";
import { nowIso, uuid } from "../db/sql";
import type { Board, Row, WebhookDelivery, WebhookSubscription, WorkspaceMember } from "../models";
import { edition } from "../edition";
import { boardScope, canSeeBoard } from "./access";
import { countWebhookDeliveries, webhookDeliveriesLeft } from "./entitlements";
import { type DomainEvent, enqueue } from "./events";
import { DataGraph, rowUrl } from "./graph";
import { ROLE_RANK } from "./instance";
import { getMembership } from "./memberships";
import { DEPTH_HEADER, MAX_HOP_DEPTH } from "./actor";
import { takeOver } from "./handOver";

export const USER_AGENT = "Plugboard-Webhooks/1.0";
export const HIDDEN = "(response hidden: the server is on a private network)";
export const TIMEOUT_SECONDS = 15;
export const MAX_ATTEMPTS = 5;
/** Names that never leave the platform (the original's `webhook_blocked_hosts`: its own services and cloud metadata). */
export const BLOCKED_HOSTS = ["auth", "api", "web", "worker", "postgres", "garage", "localhost", "metadata.google.internal"];
const BLOCKED_SUFFIXES = [".localhost", ".internal", ".local"];
/** The services of the self-hosted compose stack (docker-compose.yml): never a webhook target. */
export const COMPOSE_HOSTS = ["app", "mailer", "garage", "web", "caddy", "migrate-files"];

/** How a self-hosted server sends webhooks. `fetch`: the transport. `allowPrivate`: the owner setting
 *  `webhooks_private` ("Allow webhooks to private addresses"). null on the hosted service and in `MODE=dev`: a Worker
 *  there reaches no private network, and the checks stay as they were. */
export interface Outbound {
  fetch: typeof fetch;
  allowPrivate: boolean;
}

/** The owner setting that lets webhooks reach private addresses on a self-hosted server. */
export const PRIVATE_SETTING = "webhooks_private";

export function privateAllowed(ctx: Pick<Ctx, "db" | "env">): boolean {
  if (ctx.env.MODE !== "selfhost") return false;
  return ctx.db.value("SELECT value FROM instance_setting WHERE key = ?", PRIVATE_SETTING) === "true";
}

/** The transport of webhooks on this server. Self-hosted: the network service `PUBLIC_NET`, which reaches only public
 *  addresses, unless the owner allows private addresses. Without the binding (`wrangler dev`), the default fetch and
 *  the address checks of `checkUrl`. */
export function outbound(ctx: Pick<Ctx, "db" | "env">): Outbound | null {
  if (ctx.env.MODE !== "selfhost") return null;
  const allowPrivate = privateAllowed(ctx);
  const net = ctx.env.PUBLIC_NET;
  return { allowPrivate, fetch: !allowPrivate && net ? (input, init) => net.fetch(input as RequestInfo, init) : (input, init) => fetch(input, init) };
}

export class BlockedURL extends Error {}
/** The request never got an answer (httpx.HTTPError): connection refused, timeout, bad response. Retried. */
export class SendError extends Error {}

// ── addresses ──
/** An IPv4 address as four bytes, or null. */
function parseV4(host: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const b = m.slice(1).map(Number);
  return b.every((x) => x <= 255) ? b : null;
}

/** An IPv6 address as eight 16-bit groups, or null. */
function parseV6(host: string): number[] | null {
  let s = host.split("%", 1)[0];
  if (!s.includes(":")) return null;
  const tail: number[] = [];
  const last = s.slice(s.lastIndexOf(":") + 1);
  if (last.includes(".")) {
    const v4 = parseV4(last);
    if (!v4) return null;
    tail.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
    s = s.slice(0, s.lastIndexOf(":") + 1) + "0:0";
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const groups = (part: string) => (part ? part.split(":") : []);
  const head = groups(halves[0]);
  const rest = halves.length === 2 ? groups(halves[1]) : [];
  const missing = 8 - head.length - rest.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
  const all = [...head, ...Array(halves.length === 2 ? missing : 0).fill("0"), ...rest];
  if (!all.every((g) => /^[0-9a-fA-F]{1,4}$/.test(g))) return null;
  const out = all.map((g) => parseInt(g, 16));
  if (tail.length) out.splice(6, 2, ...tail);
  return out;
}

export interface Address {
  v4: number[] | null;
  v6: number[] | null;
  text: string;
}

/** The address a URL host is, when it's written as one (`[::1]`, `127.0.0.1`); IPv4-mapped IPv6 (::ffff:127.0.0.1) is
 *  unwrapped so it's checked as IPv4. null for a name. */
export function hostAddress(host: string): Address | null {
  const h = host.replace(/^\[|\]$/g, "");
  const v4 = parseV4(h);
  if (v4) return { v4, v6: null, text: h };
  const v6 = parseV6(h);
  if (!v6) return null;
  if (v6.slice(0, 5).every((g) => g === 0) && v6[5] === 0xffff) {
    const m = [v6[6] >> 8, v6[6] & 0xff, v6[7] >> 8, v6[7] & 0xff];
    return { v4: m, v6: null, text: m.join(".") };
  }
  return { v4: null, v6, text: h };
}

const in4 = (a: number[], net: number[], bits: number): boolean => {
  const x = ((a[0] << 24) | (a[1] << 16) | (a[2] << 8) | a[3]) >>> 0;
  const n = ((net[0] << 24) | (net[1] << 16) | (net[2] << 8) | net[3]) >>> 0;
  return bits === 0 || x >>> (32 - bits) === n >>> (32 - bits);
};

/** Python's ipaddress flags, for the checks below. */
export function classify(a: Address): { loopback: boolean; linkLocal: boolean; multicast: boolean; unspecified: boolean; reserved: boolean; global: boolean } {
  if (a.v4) {
    const b = a.v4;
    const loopback = b[0] === 127;
    const linkLocal = b[0] === 169 && b[1] === 254;
    const multicast = b[0] >= 224 && b[0] <= 239;
    const unspecified = b.every((x) => x === 0);
    const reserved = b[0] >= 240;
    const priv = in4(b, [0, 0, 0, 0], 8) || b[0] === 10 || loopback || linkLocal || in4(b, [172, 16, 0, 0], 12) || in4(b, [192, 0, 0, 0], 24) ||
      in4(b, [192, 0, 2, 0], 24) || in4(b, [192, 168, 0, 0], 16) || in4(b, [198, 18, 0, 0], 15) || in4(b, [198, 51, 100, 0], 24) ||
      in4(b, [203, 0, 113, 0], 24) || reserved || in4(b, [100, 64, 0, 0], 10);
    return { loopback, linkLocal, multicast, unspecified, reserved, global: !priv && !multicast };
  }
  const g = a.v6!;
  const unspecified = g.every((x) => x === 0);
  const loopback = g.slice(0, 7).every((x) => x === 0) && g[7] === 1;
  const linkLocal = (g[0] & 0xffc0) === 0xfe80;
  const multicast = (g[0] & 0xff00) === 0xff00;
  // Everything outside 2000::/3 that isn't one of the above (ipaddress `is_reserved`, near enough).
  const reserved = !unspecified && !loopback && !linkLocal && !multicast && (g[0] & 0xe000) !== 0x2000 && (g[0] & 0xfe00) !== 0xfc00 && (g[0] & 0xffc0) !== 0xfec0;
  const priv = unspecified || loopback || linkLocal || (g[0] & 0xfe00) === 0xfc00 || (g[0] & 0xffc0) === 0xfec0 ||
    (g[0] === 0x2001 && g[1] === 0x0db8) || (g[0] === 0x2001 && g[1] < 0x0200) || reserved;
  return { loopback, linkLocal, multicast, unspecified, reserved, global: !priv && !multicast };
}

function checkIp(a: Address): void {
  const c = classify(a);
  if (c.linkLocal || c.multicast || c.unspecified || c.reserved) throw new BlockedURL(`Address ${a.text} is not allowed`);
  if (c.loopback) throw new BlockedURL(`Loopback address ${a.text} is not allowed`);
}

function checkHost(host: string, net: Outbound | null): string {
  host = host.toLowerCase().replace(/\.+$/, "");
  if (BLOCKED_HOSTS.includes(host) || BLOCKED_SUFFIXES.some((s) => host.endsWith(s))) throw new BlockedURL(`Host '${host}' is not allowed`);
  if (net) {
    if (COMPOSE_HOSTS.includes(host)) throw new BlockedURL(`Host '${host}' is not allowed`);
    // A name without a dot is a name of the local network (a container, a search domain).
    if (!net.allowPrivate && !host.includes(".") && !hostAddress(host)) throw new BlockedURL(`Host '${host}' is on the private network. An owner can allow private addresses in the settings`);
  }
  return host;
}

/** Refuse URLs that would let users reach internal services (SSRF). Used when saving a URL and again when sending.
 *  Returns whether the host is on the public internet (false: a private address written as a literal).
 *  `net` (a self-hosted server, `outbound`): the compose services are refused, and without the owner setting also names
 *  without a dot and private addresses written as literals. */
export function checkUrl(url: string, net: Outbound | null = null): boolean {
  let parts: URL;
  try {
    parts = new URL(url);
  } catch {
    throw new BlockedURL("Only http(s) URLs are allowed");
  }
  if (!["http:", "https:"].includes(parts.protocol) || !parts.hostname) throw new BlockedURL("Only http(s) URLs are allowed");
  // WHATWG URL parsing already turns 0x7f.1, 2130706433 and the like into dotted IPv4, so one spelling is checked.
  const host = checkHost(parts.hostname, net);
  const addr = hostAddress(host);
  // A name without a dot is a name of the local network: with private addresses allowed, its answer counts as private.
  if (!addr) return !(net?.allowPrivate && !host.includes("."));
  checkIp(addr);
  const global = classify(addr).global;
  if (net && !net.allowPrivate && !global) throw new BlockedURL(`Address ${addr.text} is on the private network. An owner can allow private addresses in the settings`);
  return global;
}

export interface SendResponse {
  status: number;
  text: string;
  /** false when the server is on a private network: callers that show responses to non-admins hide the body, so
   *  webhooks can't be used to read internal pages. */
  public: boolean;
}

const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

/** `X-Plugboard-Signature`: `t=<unix>,v1=hex(hmac_sha256(secret, "<t>.<body>"))` (cases: shared-cases/webhook_signatures.json). */
export async function sign(secret: string, body: string, timestamp: number): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, enc.encode(`${timestamp}.${body}`));
  return `t=${timestamp},v1=${hex(mac)}`;
}

/** Self-contained JSON for external consumers (n8n etc.). */
export function eventPayload(ctx: Ctx, event: DomainEvent): Record<string, any> {
  const payload: Record<string, any> = {
    id: event.id,
    event: event.type,
    occurred_at: event.occurred_at,
    workspace_id: event.workspace_id,
    actor: { type: event.actor.type, user_id: event.actor.user_id, name: event.actor.label },
    data: event.data,
  };
  if (event.board_id) {
    const board = ctx.db.get<Board>("board", event.board_id);
    if (board) payload.board = { id: board.id, name: board.name, kind: board.kind };
  }
  if (event.row_id) {
    const row = ctx.db.get<Row>("row", event.row_id);
    if (row) {
      const g = new DataGraph(ctx);
      g.load([row]);
      payload.row = g.rowDict(row, { named: true });
      payload.row.url = rowUrl(ctx, row);
      payload.row.deleted = row.deleted_at !== null;
    }
  }
  return payload;
}

/** Queue one delivery job per matching subscription, as many as this month's allowance still holds. Each counts as one
 *  delivery; its retries do not count again. The subscriptions past the allowance get nothing, now or later. */
export function fanOut(ctx: Ctx, event: DomainEvent): number {
  // Only a loop through webhooks makes an event this deep (services/actor.ts `hopDepth`).
  if (event.actor.depth >= MAX_HOP_DEPTH) return 0;
  let subs = ctx.db.all<WebhookSubscription>("webhook_subscription",
    "SELECT * FROM webhook_subscription WHERE workspace_id = ? AND enabled = 1 AND (board_id IS NULL OR board_id = ?)",
    event.workspace_id, event.board_id);
  subs = subs.filter((s) => (s.events ?? []).includes("*") || (s.events ?? []).includes(event.type));
  const board = subs.length && event.board_id ? ctx.db.get<Board>("board", event.board_id) ?? null : null;
  // Private boards only reach webhooks set up on that board itself (by someone who can see it).
  if (board && boardScope(ctx, board) !== null) subs = subs.filter((s) => s.board_id === event.board_id);
  subs = stillAllowed(ctx, subs, board);
  if (!subs.length) return 0;
  const left = webhookDeliveriesLeft(ctx);
  if (subs.length > left) {
    edition.onWebhookLimit?.(ctx);
    subs = subs.slice(0, left);
    if (!subs.length) return 0;
  }
  const body = JSON.stringify(eventPayload(ctx, event));
  const now = nowIso();
  for (const sub of subs) {
    const id = ctx.db.insertId("webhook_delivery", { subscription_id: sub.id, event: event.type, url: sub.url, request_body: body, status: "pending", attempts: 0, created_at: now });
    enqueue(ctx, "deliver_webhook", { delivery_id: id, depth: Math.min(MAX_HOP_DEPTH, event.actor.depth + 1) }, { maxAttempts: MAX_ATTEMPTS });
  }
  countWebhookDeliveries(ctx.db, subs.length);
  return subs.length;
}

export function isAdmin(m: WorkspaceMember | null | undefined): boolean {
  return Boolean(m) && (ROLE_RANK[m!.role] ?? 0) >= ROLE_RANK.admin;
}

/** Who may hold a subscription: a workspace admin, any; an unrestricted member who can see a board, that board's alone
 *  (n8n's trigger with a member's key). Restricted members can't: a payload doesn't follow their row gates and grants. */
export function maySubscribe(ctx: Ctx, m: WorkspaceMember | null | undefined, board: Board | null): boolean {
  if (isAdmin(m)) return true;
  return Boolean(m && board && (ROLE_RANK[m.role] ?? 0) >= ROLE_RANK.member && !m.restricted && canSeeBoard(ctx, board, m));
}

/** Subscriptions deliver while their creator may still hold them (as inbound hooks act only while theirs can).
 *  Ownerless ones were made by admins and keep delivering. */
function stillAllowed(ctx: Ctx, subs: WebhookSubscription[], board: Board | null): WebhookSubscription[] {
  const allowed = new Map<string, boolean>();
  const holders = new Map<string, string | null | undefined>();
  return subs.filter((s) => {
    if (s.created_by === null) return true;
    // A subscription never delivers for a deactivated person: it passes to an owner at its first use
    // (services/handOver.ts).
    if (!holders.has(s.created_by)) holders.set(s.created_by, takeOver(ctx, s.created_by));
    const holder = holders.get(s.created_by);
    if (!holder) return false;
    s.created_by = holder;
    const key = `${s.created_by}|${s.board_id === null}`;
    if (!allowed.has(key)) {
      const m = getMembership(ctx, s.workspace_id, s.created_by);
      allowed.set(key, maySubscribe(ctx, m, s.board_id === null ? null : board));
    }
    return allowed.get(key)!;
  });
}

/** A header value as the bytes HTTP sends: non-ASCII text (accented names) goes out as UTF-8 rather than failing. */
function headerValue(v: string): string {
  // eslint-disable-next-line no-control-regex
  return /^[\x00-\x7f]*$/.test(v) ? v : String.fromCharCode(...new TextEncoder().encode(v));
}

export interface SendOptions {
  method?: string;
  body: string | null;
  headers?: Record<string, string> | null;
  secret?: string | null;
  event?: string | null;
  deliveryId?: number | string | null;
  /** The automation depth for DEPTH_HEADER. Not sent when not given. */
  depth?: number | null;
  /** The transport and rules of a self-hosted server (`outbound`). Absent or null: the default fetch. */
  net?: Outbound | null;
}

/** The most bytes read of a response. 4,000 characters are kept, and one character is at most 4 bytes in UTF-8. */
export const MAX_RESPONSE_BYTES = 16_384;

/** The start of a response body as text. The read stops at `maxBytes` and the rest of the body is cancelled, so a
 *  large response does not fill the memory. */
export async function readStart(r: Response, maxBytes: number): Promise<string> {
  if (!r.body) return "";
  const reader = r.body.getReader();
  const dec = new TextDecoder();
  let text = "";
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + dec.decode();
    const part = total + value.length > maxBytes ? value.subarray(0, maxBytes - total) : value;
    total += part.length;
    text += dec.decode(part, { stream: true });
    if (total >= maxBytes) {
      // The peer can send without end. The cancel result is not important.
      await reader.cancel().catch(() => {});
      return text;
    }
  }
}

/** One HTTP request. BlockedURL when the URL isn't allowed; SendError when no answer came (worth a retry). Redirects
 *  aren't followed: the next address would go unchecked. */
export async function send(url: string, opts: SendOptions): Promise<SendResponse> {
  const method = (opts.method ?? "POST").toUpperCase();
  const hdrs = new Map<string, [string, string]>();
  const set = (k: string, v: string) => hdrs.set(k.toLowerCase(), [k, v]);
  set("User-Agent", USER_AGENT);
  set("Content-Type", "application/json");
  for (const [k, v] of Object.entries(opts.headers ?? {})) set(k, v);
  if (opts.event) set("X-Plugboard-Event", opts.event);
  if (opts.deliveryId !== null && opts.deliveryId !== undefined) set("X-Plugboard-Delivery", String(opts.deliveryId));
  if (typeof opts.depth === "number") set(DEPTH_HEADER, String(Math.max(0, Math.min(MAX_HOP_DEPTH, opts.depth))));
  if (opts.secret && opts.body !== null) set("X-Plugboard-Signature", await sign(opts.secret, opts.body, Math.floor(Date.now() / 1000)));
  const net = opts.net ?? null;
  const isPublic = checkUrl(url, net);
  const sendsBody = opts.body !== null && method !== "GET" && method !== "HEAD";
  let r: Response;
  let text: string;
  try {
    const headers = new Headers();
    for (const [k, v] of hdrs.values()) headers.set(k, headerValue(v));
    r = await (net ? net.fetch : fetch)(url, { method, headers, body: sendsBody ? opts.body : undefined, redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_SECONDS * 1000) });
    text = await readStart(r, MAX_RESPONSE_BYTES);
  } catch (e) {
    const err = e as Error;
    throw new SendError(`${err.name || "Error"}: ${err.message}`);
  }
  return { status: r.status, text: text.slice(0, 4000), public: isPublic };
}

/** Attempt one delivery; throws on failure so the job runner retries. */
export async function deliver(ctx: Ctx, deliveryId: number, depth?: number): Promise<void> {
  const d = ctx.db.get<WebhookDelivery>("webhook_delivery", deliveryId);
  if (!d || d.status === "success") return;
  const sub = d.subscription_id ? ctx.db.get<WebhookSubscription>("webhook_subscription", d.subscription_id) ?? null : null;
  const save = (patch: Partial<WebhookDelivery>) => ctx.db.update("webhook_delivery", patch, "id = ?", d.id);
  if (sub && !sub.enabled) {
    save({ status: "failed", response_body: "Subscription disabled" });
    return;
  }
  const attempts = d.attempts + 1;
  save({ attempts });
  let res: SendResponse;
  try {
    res = await send(d.url, { body: d.request_body, secret: sub ? sub.secret : null, event: d.event, deliveryId: d.id, depth, net: outbound(ctx) });
  } catch (e) {
    if (e instanceof BlockedURL) {
      save({ status: "failed", response_body: `Blocked: ${e.message}` });
      return; // permanent failure: don't retry
    }
    if (e instanceof SendError) save({ status: "failed", response_body: e.message });
    throw e;
  }
  // Board editors' subscriptions, like their automations' webhooks, don't read private networks.
  const text = !res.public && !admins(ctx, sub) ? HIDDEN : res.text;
  if (res.status >= 200 && res.status < 300) {
    save({ response_status: res.status, response_body: text, status: "success", delivered_at: nowIso() });
    return;
  }
  save({ response_status: res.status, response_body: text, status: "failed" });
  throw new Error(`Webhook returned HTTP ${res.status}`);
}

function admins(ctx: Ctx, sub: WebhookSubscription | null): boolean {
  return !sub || sub.created_by === null || isAdmin(getMembership(ctx, sub.workspace_id, sub.created_by));
}

export function newSecret(): string {
  return "whsec_" + uuid().replaceAll("-", "") + uuid().replaceAll("-", "").slice(0, 16);
}
