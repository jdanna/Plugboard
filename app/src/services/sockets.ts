/** Close live sockets (src/realtime.ts) when what a person may hear changes at once: their sessions ended, or they
 *  left a workspace, or their role or page grants changed. Without this, an open socket keeps its old rights until its next
 *  check (one minute), and a socket in a hosted cell holds a token that is valid for hours. A browser that still has a
 *  session opens a new socket, which is checked as any new one. */
import type { Ctx } from "../ctx";
import { edition } from "../edition";
import type { Hub } from "../realtime";

/** The code of a closed socket: the browser opens a new one, and a refused one shows the sign-in page. */
export const SIGNED_OUT = 4401;

/** Close the sockets of these people in this object. Synchronous: call it in a request, in or after the transaction. */
export function closeLocal(ctx: Pick<Ctx, "owner">, userIds: string[], reason = "Signed out"): number {
  if (!userIds.length) return 0;
  const hub = (ctx.owner as { hub?: Hub } | undefined)?.hub;
  return hub ? hub.closeUsers(userIds, SIGNED_OUT, reason) : 0;
}

/** The sessions of these people ended: close their sockets in this object and in every other object of the
 *  organization (`edition.sessionsEnded`). Call it after the transaction: the second part awaits. */
export async function closeLive(ctx: Ctx, userIds: string[], reason = "Signed out"): Promise<void> {
  if (!userIds.length) return;
  closeLocal(ctx, userIds, reason);
  await edition.sessionsEnded?.(ctx, userIds, reason);
}
