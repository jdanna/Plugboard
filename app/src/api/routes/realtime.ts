/** api/routes/realtime.py, mounted at /api: the live change feed's WebSocket. The hub is src/realtime.ts. */
import { Hono } from "hono";
import type { HonoEnv } from "../app";
import { edition } from "../../edition";
import { parseCookies, sameOrigin } from "../deps";

export const router = new Hono<HonoEnv>();

/** Live change feed. Messages: {"t": event, "w": workspace, "b": board, "r": row, "u": user}, only for boards the user
 *  can see. Send `{"subscribe": [board ids]}` to hear row and schema events only for those boards (board events still
 *  cover the whole workspace); `{"subscribe": null}` undoes it. `ping` is answered `pong`. The session, memberships and
 *  visibility are re-checked every minute, so sign-out, removal or lost access cuts the feed (close code 4401).
 *
 *  A cross-origin or signed-out upgrade is refused with 403, which is what a browser saw of the original's 4403 and 4401
 *  closes before accepting. */
router.get("/ws", (c) => {
  if ((c.req.header("upgrade") ?? "").toLowerCase() !== "websocket") return c.json({ detail: "Expected a WebSocket upgrade" }, 426);
  const ctx = c.get("ctx");
  if (!sameOrigin(c.req.header("origin"), c.req.header("host"), ctx.tenant.origin, ctx.env)) return c.body(null, 403);
  return c.env.tenant.acceptLive(ctx, edition.liveKeep?.(ctx, c.req.raw) ?? parseCookies(c.req.header("cookie")));
});
