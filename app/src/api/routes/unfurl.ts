/** api/routes/unfurl.py: link previews for chat apps' crawlers (src/previews/unfurl.ts).
 *  - `router`, mounted at /api: `/unfurl/:kind/:item_id`, the original's address.
 *  - `pageRouter`, for the root: the page addresses themselves (`/rows/<id>`, `/boards/<id>`, `/notebooks/<id>`,
 *    `/panes/<id>`, `/p/<token>`). The Worker (src/index.ts) sends crawlers' requests for them to the TenantDO as they
 *    are, where the original's Caddy rewrote them to `/api/unfurl{path}`. */
import { Hono } from "hono";
import type { Context } from "hono";
import { unfurlPage } from "../../previews/unfurl";
import * as ratelimit from "../../services/ratelimit";
import type { HonoEnv } from "../app";

export const router = new Hono<HonoEnv>();
export const pageRouter = new Hono<HonoEnv>();

function unfurl(c: Context<HonoEnv>, kind: string, itemId: string): Response {
  const ctx = c.get("ctx");
  ratelimit.check(ctx, `unfurl:${ratelimit.clientIp(c.req.raw)}`, ratelimit.LIMITS.unfurl);
  return unfurlPage(ctx, kind, itemId, c.req.query("row") || null);
}

// Crawlers (Slack among them) may check a link with HEAD before fetching it; Hono answers HEAD from the GET route.
router.get("/unfurl/:kind/:item_id", (c) => unfurl(c, c.req.param("kind"), c.req.param("item_id")));

// The same paths the original's Caddyfile matched: an id for pages and items, a token for public links; anything else
// under these prefixes is not a page.
const ID = /^[0-9a-fA-F-]{36}$/, TOKEN = /^[A-Za-z0-9_-]{16,64}$/;

for (const kind of ["rows", "boards", "notebooks", "panes", "p"]) {
  for (const path of [`/${kind}/:item_id`, `/${kind}/:item_id/`]) {
    pageRouter.get(path, (c) => {
      const id = c.req.param("item_id") ?? "";
      if (!(kind === "p" ? TOKEN : ID).test(id)) return c.json({ detail: "Not Found" }, 404);
      return unfurl(c, kind, id);
    });
  }
}
