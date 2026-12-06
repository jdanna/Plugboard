/** Link previews for chat apps (api/routes/unfurl.py). Their crawlers' requests for `/rows/<id>`, `/boards/<id>`,
 *  `/notebooks/<id>`, `/panes/<id>` and `/p/<token>` reach the TenantDO (src/index.ts sends them by User-Agent; the
 *  original's Caddy rewrote them to `/api/unfurl/...`), and they get a page holding the name and the logo, nothing else.
 *  Crawlers don't sign in, so this is public: names show only where the workspace's admins turned link previews on, and
 *  every other case (off, unknown, trashed) gets the same generic card, so a request can't tell them apart. Public links
 *  (`/p/<token>`) show their page's name whatever that setting, having been published on purpose, unless they ask for a
 *  password. */
import type { Ctx } from "../ctx";
import { type Board, type Row, ROW_COLUMNS } from "../models";
import { NotFound } from "../services/errors";
import { DataGraph } from "../services/graph";
import * as publicLinks from "../services/publicLinks";
import { isUuid } from "../services/refs";

const PAGES: Record<string, string> = { boards: "board", notebooks: "notebook", panes: "pane" };

function previewed(ctx: Ctx, workspaceId: string): boolean {
  return Boolean(ctx.db.value<number>("SELECT link_previews FROM workspace WHERE id = ?", workspaceId));
}

/** The name a preview may show, or null: unknown, trashed, or previews are off in its workspace. */
export function previewName(ctx: Ctx, kind: string, itemId: string): string | null {
  if (kind === "rows") {
    const row = ctx.db.one<Row>("row", `SELECT ${ROW_COLUMNS} FROM "row" WHERE id = ? AND deleted_at IS NULL`, itemId);
    const board = row ? ctx.db.one<Board>("board", "SELECT * FROM board WHERE id = ? AND deleted_at IS NULL", row.board_id) : undefined;
    if (!row || !board || !previewed(ctx, board.workspace_id)) return null;
    const g = new DataGraph(ctx);
    g.load([row]);
    return g.title(row) || "Untitled";
  }
  const table = PAGES[kind];
  const page = table ? ctx.db.one<{ name: string; workspace_id: string; deleted_at: string | null; kind?: string }>(table, `SELECT * FROM ${table} WHERE id = ?`, itemId) : undefined;
  if (!page || page.deleted_at !== null || (table === "board" && page.kind !== "board")) return null;
  return previewed(ctx, page.workspace_id) ? page.name : null;
}

/** A public link's page name (as the link shows it), or null: unknown, gone, or behind a password. */
export function publicLinkName(ctx: Ctx, token: string): string | null {
  try {
    const link = publicLinks.byToken(ctx, token);
    return link.password_hash || link.kind === "calendar" ? null : publicLinks.load(ctx, link).name;
  } catch (e) {
    if (e instanceof NotFound) return null;
    throw e;
  }
}

/** Python's `html.escape(s, quote=True)`. */
export function escapeHtml(s: string): string {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#x27;");
}

/** The preview page for `/<kind>/<itemId>` (`kind` "p": a public link's token). `row`: the item panel open on the page
 *  (`?row=<id>`), which is previewed instead of the page. */
export function unfurlPage(ctx: Ctx, kind: string, itemId: string, row: string | null): Response {
  const site = ctx.tenant.origin.replace(/\/+$/, "");
  let name: string | null = null;
  if (kind === "p") {
    name = publicLinkName(ctx, itemId);
    row = null;
  }
  // A link with an item panel open (`?row=<id>`) previews the item, else the page.
  const tries: [string, string][] = [...(row ? [["rows", row] as [string, string]] : []), ...(kind !== "p" ? [[kind, itemId] as [string, string]] : [])];
  for (const [k, raw] of tries) {
    if (!isUuid(raw)) continue;
    name = previewName(ctx, k, raw.toLowerCase());
    if (name !== null) break;
  }
  const title = escapeHtml(name || "Plugboard");
  // Fixed text, never the item's content: some apps skip previews without a description or a URL.
  const url = escapeHtml(`${site}/${kind}/${itemId}` + (row ? `?row=${row}` : ""));
  const about = kind === "p" && name ? "Shared from Plugboard" : "Open in Plugboard";
  const body = `<!doctype html>
<html><head><meta charset="utf-8"><title>${title}</title><meta name="robots" content="noindex">
<link rel="icon" href="${escapeHtml(site)}/favicon.ico" sizes="32x32"><link rel="apple-touch-icon" href="${escapeHtml(site)}/apple-touch-icon.png">
<meta property="og:site_name" content="Plugboard"><meta property="og:type" content="website"><meta property="og:title" content="${title}">
<meta property="og:url" content="${url}"><meta property="og:description" content="${about}">
<meta name="description" content="${about}"><meta name="twitter:description" content="${about}">
<meta property="og:image" content="${escapeHtml(site)}/plugboard-og.png"><meta property="og:image:width" content="512">
<meta property="og:image:height" content="512"><meta name="twitter:card" content="summary"><meta name="twitter:title" content="${title}">
</head><body></body></html>`;
  return new Response(body, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Content-Security-Policy": "default-src 'none'" } });
}
