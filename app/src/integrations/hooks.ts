/** A provider's webhook at the connection's own address (`POST /api/integrations/hooks/:token`). It is never trusted for
 *  content: it only keeps the hints of what changed and queues a sync. The route calls `receiveHook`, so a test can run
 *  the whole order of checks: the rate limits, the token, the body size, the signature, the hints, then the sync. */
import type { Ctx } from "../ctx";
import type { IntegrationConnection } from "../models";
import { Forbidden, Invalid, NotFound } from "../services/errors";
import * as ratelimit from "../services/ratelimit";
import * as connections from "./connections";
import * as crypto from "./crypto";
import { PROVIDERS, getProvider } from "./registry";
import * as sync from "./sync";

/** The largest webhook body. */
export const MAX_HOOK_BYTES = 1_000_000;

/** The body of a webhook, read whole up to `MAX_HOOK_BYTES` (else 400). */
export async function readHookBody(req: Request): Promise<Uint8Array> {
  const tooBig = () => new Invalid(`Payload larger than ${Math.trunc(MAX_HOOK_BYTES / 1_000_000)} MB`);
  if (Number(req.headers.get("content-length") ?? "0") > MAX_HOOK_BYTES) throw tooBig();
  if (!req.body) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = req.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_HOOK_BYTES) {
      await reader.cancel();
      throw tooBig();
    }
    chunks.push(value);
  }
  return crypto.concatBytes(...chunks);
}

/** The connection of a webhook token, or 404. */
export function hookConnection(ctx: Ctx, token: string): IntegrationConnection {
  const conn = ctx.db.one<IntegrationConnection>("integration_connection", "SELECT * FROM integration_connection WHERE webhook_token = ?", token);
  if (!conn || !PROVIDERS.has(conn.provider)) throw new NotFound("Unknown hook");
  return conn;
}

/** Receives a webhook: the rate limits (by address, then by token), the token (404 before the body is read), the body
 *  (at most `MAX_HOOK_BYTES`), the signature (403), then the hints. Hints that do not concern the connection
 *  (`Provider.hintsWanted`) write nothing and queue nothing. A connection that the plan paused, or that is not
 *  connected, keeps no hint and queues no sync (`addHints` and `requestSync` check the plan). */
export async function receiveHook(ctx: Ctx, token: string, req: Request): Promise<{ ok: true; queued: boolean }> {
  ratelimit.check(ctx, `ihook-ip:${ratelimit.clientIp(req)}`, ratelimit.LIMITS.hookIp);
  ratelimit.check(ctx, `ihook:${token.slice(0, 100)}`, ratelimit.LIMITS.integrationHook);
  const conn = hookConnection(ctx, token);
  const raw = await readHookBody(req);
  const provider = getProvider(conn.provider);
  const creds = await connections.webhookCreds(ctx, conn, provider);
  const headers: Record<string, string> = {};
  req.headers.forEach((v, k) => (headers[k.toLowerCase()] = v));
  if (!provider.webhooks || !(await provider.verifyWebhook(creds, headers, raw))) throw new Forbidden("Bad signature");
  // What the webhook says changed, for the next sync to read first (the same cursor as the hosted platform's hints).
  let hints: unknown = null;
  try {
    hints = provider.readsHints ? provider.webhookHints(headers, raw) : null;
  } catch (e) {
    console.warn(`webhook hints of ${provider.key} could not be read: ${e instanceof Error ? e.name : "Error"}`); // the sync polls
  }
  const queued = ctx.db.tx(() => {
    const now = connections.getConnection(ctx, conn.id);
    // Hints that do not concern the connection (`Provider.hintsWanted`: a workflow run nobody watches) queue nothing.
    const clean = hints ? sync.cleanHints(hints) : null;
    if (now && clean && !provider.hintsWanted(ctx, now, clean)) return false;
    // After that check: a webhook about something that no board watches writes nothing.
    if (now?.status === "connected") sync.noteHook(ctx, now);
    if (now && now.status === "connected" && hints) sync.addHints(ctx, now, hints);
    return Boolean(now && now.status === "connected" && sync.requestSync(ctx, now, { delay: sync.WEBHOOK_SYNC_DELAY }));
  });
  return { ok: true, queued };
}
