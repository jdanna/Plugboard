/** Bulk requests over many items. The server takes at most `BULK_MAX` ids in one request (`row_ids` of `/rows/bulk` and
 *  `/rows/move`), and a group can hold up to 10,000 items. */
import { errorMessage } from "../lib/api";

export const BULK_MAX = 1000;

/** A run of batches that stopped at a failure: `done` items changed before it. */
export class BulkStopped extends Error {
  constructor(public done: number, public total: number, public cause: unknown) {
    super(`${done} of ${total} items changed before the failure: ${errorMessage(cause)}`);
  }
}

/** Send `ids` in batches of `BULK_MAX`, one request after the other, and add up the counts the server gives. Stops at the
 *  first failure: with nothing done it throws that failure as it came, else a `BulkStopped` that says how many changed. */
export async function inBatches(ids: string[], send: (part: string[]) => Promise<{ count?: number } | unknown>): Promise<{ count: number }> {
  let count = 0;
  for (let i = 0; i < ids.length; i += BULK_MAX) {
    try {
      const res = await send(ids.slice(i, i + BULK_MAX));
      const n = (res as { count?: unknown } | null)?.count;
      count += typeof n === "number" ? n : Math.min(BULK_MAX, ids.length - i);
    } catch (e) {
      if (i === 0) throw e;
      throw new BulkStopped(count, ids.length, e);
    }
  }
  return { count };
}
