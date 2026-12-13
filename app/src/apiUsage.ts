/** What a request of an API key used, for the hosted edition's API limits (src/saas/apiLimits.ts). A browser's requests
 *  are not counted. Shared code notes the use; only the hosted edition limits it. */
import type { Ctx } from "./ctx";

/** The bearer token's hash, set by the request middleware before the handler runs (hashing is async in Workers). */
export const API_KEY_HASH = "apiKeyHash";

/** The items that an API key's request returned (`noteItemsRead`). The hosted edition limits them a minute. */
export const API_ITEMS_READ = "apiItemsRead";

/** The items that an API key's request made, changed, trashed, restored or moved (`noteItemsWritten`). A bulk write
 *  counts each item. The hosted edition limits them a minute and counts them in the month's requests. */
export const API_ITEMS_WRITTEN = "apiItemsWritten";

/** Note the items that an answer returns, for a request of an API key.
 *  `n` is a function, so a count that costs a query runs only for API keys. */
export function noteItemsRead(ctx: Ctx, n: number | (() => number)): void {
  if (!ctx.info.has(API_KEY_HASH)) return;
  ctx.info.set(API_ITEMS_READ, ((ctx.info.get(API_ITEMS_READ) as number | undefined) ?? 0) + (typeof n === "function" ? n() : n));
}

/** Note the items that a request of an API key writes (services/rows.ts calls it for each item). */
export function noteItemsWritten(ctx: Ctx, n: number): void {
  if (n <= 0 || !ctx.info.has(API_KEY_HASH)) return;
  ctx.info.set(API_ITEMS_WRITTEN, ((ctx.info.get(API_ITEMS_WRITTEN) as number | undefined) ?? 0) + n);
}
