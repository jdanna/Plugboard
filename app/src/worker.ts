/** The app Worker's request path, shared by both editions: the edition's router (src/saas/router.ts or
 *  src/selfhost/router.ts) says which tenant a request is for; this serves static files (the SPA) and sends API, auth,
 *  hook and live-feed requests to that tenant's TenantDO. Only this Worker sets the tenant headers the TenantDO trusts:
 *  any a client sent are dropped. */
import { CACHE_HEADER } from "./boardCache/index";
import { mergeAnswer, mergeMode } from "./boardCache/merge";
import { TENANT_HEADERS, type Env } from "./env";
import { tenantPrefix } from "./storage";

export interface Route {
  id: string;
  status: string;
  /** The name of the object that answers for the tenant, when it is not the id. */
  object?: string;
}

export interface Found {
  slug: string;
  route: Route;
}

export interface Router {
  /** The tenant a request is for, or an answer that ends the request (a "not found" page). */
  resolve(env: Env, url: URL): Promise<Found | Response>;
  /** The address the tenant's pages are served at (links in email, Better Auth's base URL, allowed origins). */
  origin?(env: Env, url: URL): string;
  /** Endpoints of the edition, before the static files and the TenantDO. null: go on. */
  before?(request: Request, env: Env, url: URL, found: Found, origin: string): Promise<Response | null>;
  /** An answer instead of a static page (a workspace that is being set up), else null. */
  staticGate?(found: Found): Response | null;
  /** Headers added to every answer from the TenantDO. */
  decorate?(headers: Headers, env: Env): void;
  /** More sources the page's Content-Security-Policy allows (the hosted service's Web Analytics). */
  csp?: { script: string; connect: string };
  /** The files bucket, when it is not `env.FILES` (a self-hosted server on plain workerd: the S3 store). */
  files?(env: Env): R2Bucket;
}

/** Page addresses that chat apps' crawlers get a link preview for (the original Caddyfile's @unfurl): rewritten to
 *  /api/unfurl<path>. People get the SPA. */
const UNFURL_PATH = /^\/((rows|boards|notebooks|panes)\/[0-9a-fA-F-]{36}|p\/[A-Za-z0-9_-]{16,64})\/?$/;
const CRAWLER = /(slackbot|slack-imgproxy|discordbot|twitterbot|facebookexternalhit|facebot|linkedinbot|whatsapp|telegrambot|skypeuripreview|microsoftpreview|teamsbot|mattermost|rocket\.chat|zulip|google-pagerenderer|applebot|iframely|embedly|redditbot|mastodon|bluesky|signal)/i;
/** Public links and forms may be framed by any site; nothing else but by this server itself. */
const PUBLIC_PAGE = /^\/p\/[A-Za-z0-9_-]{16,64}\/?$/;

/** The API's description (`shared-cases/openapi.json`), which the web build copies into its files
 *  (`web/vite.config.ts` `openapi()`). It is public and holds no data. It is a static file, so a TenantDO never runs
 *  for it, and it works the same in both editions and with cells. The "API reference" links of the web app open it. */
export const OPENAPI_PATH = "/api/openapi.json";

/** Paths that belong to the runtime (Cloudflare's /cdn-cgi/, and /__cf_local/ of `wrangler dev`). A self-hosted server
 *  serves none of them. */
export const RUNTIME_PATH = /^\/+(cdn-cgi|__cf_local)(\/|$)/i;

/** What Google's file picker needs (web/src/integrations/GooglePicker.tsx), in both editions: its loader script, and
 *  the frames of the picker (`docs.google.com`, `drive.google.com`) and of a Google sign-in inside it. The web app
 *  makes no request to Google itself, so `connect-src` gets nothing. */
const PICKER_SCRIPT = "https://apis.google.com";
const PICKER_FRAMES = "https://docs.google.com https://drive.google.com https://accounts.google.com";
/** Where a form of the page may post: GitHub's pages that make an app from a manifest ("Create the GitHub App for me",
 *  integrations/github/manifest.ts): `/settings/apps/new` for a person, `/organizations/<org>/settings/apps/new` for an
 *  organization (a source path that ends with `/` is a prefix). After a redirect, CSP checks only the host, so GitHub's
 *  sign-in page on the way still works. */
const FORM_TARGETS = "https://github.com/settings/apps/new https://github.com/organizations/";

/** The page's Content-Security-Policy. `frame-src` names what the page may frame: before the picker it had none, so
 *  `default-src 'self'` applied, and `'self'` keeps that. */
export function spaCsp(frameAncestors: string, extra?: Router["csp"]): string {
  const script = extra ? ` ${extra.script}` : "";
  const connect = extra ? ` ${extra.connect}` : "";
  return `default-src 'self'; script-src 'self' ${PICKER_SCRIPT}${script}; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; media-src 'self' blob:; ` +
    `font-src 'self' data:; connect-src 'self' ws: wss:${connect}; frame-src 'self' ${PICKER_FRAMES}; object-src 'none'; base-uri 'self'; ` +
    `frame-ancestors ${frameAncestors}; form-action 'self' ${FORM_TARGETS}`;
}

/** Static files with the original Caddyfile's headers. Files that must exist (built assets, icons, pdf.js) are a 404 when
 *  missing rather than the SPA's page, so a tab open across a deploy can tell and reload. */
async function staticFile(env: Env, request: Request, path: string, extra?: Router["csp"]): Promise<Response> {
  const res = await env.ASSETS.fetch(request);
  const mustExist = /^\/(assets|mdi|pdfjs)\//.test(path) || /^\/integrations\/[a-z0-9-]+\.svg$/.test(path) || path === OPENAPI_PATH;
  if (mustExist && (res.status === 404 || (res.headers.get("content-type") ?? "").startsWith("text/html"))) {
    return new Response("Not found", { status: 404, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
  }
  const out = new Response(res.body, res);
  const h = out.headers;
  if (path === OPENAPI_PATH) {
    h.set("Content-Security-Policy", "default-src 'none'");
    h.set("Cache-Control", "no-cache");
    // Public and without data: an API tool on another site may read it.
    h.set("Access-Control-Allow-Origin", "*");
  } else if (path.startsWith("/mdi/") || /^\/integrations\/[a-z0-9-]+\.svg$/.test(path)) {
    h.set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'");
    h.set("Cache-Control", "public, max-age=604800");
  } else if (path.startsWith("/pdfjs/")) {
    h.set("Content-Security-Policy", "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'");
    h.set("Cache-Control", "public, max-age=31536000, immutable");
  } else if (path.startsWith("/assets/")) {
    h.set("Content-Security-Policy", spaCsp("'self'", extra));
    if (res.ok) h.set("Cache-Control", "public, max-age=31536000, immutable");
  } else {
    h.set("Content-Security-Policy", spaCsp(PUBLIC_PAGE.test(path) ? "*" : "'self'", extra));
    h.set("Cache-Control", "no-cache");
  }
  h.set("X-Content-Type-Options", "nosniff");
  h.set("Referrer-Policy", "strict-origin-when-cross-origin");
  if (!PUBLIC_PAGE.test(path)) h.set("X-Frame-Options", "SAMEORIGIN");
  return out;
}

/** Dev tenants that TenantDO.devSeed has run for in this isolate. */
const devSeeded = new Set<string>();

/** Give a development tenant the original dev stack's accounts (TenantDO.devSeed), once per isolate. */
export async function seedOnce(env: Env, found: Found, origin: string): Promise<void> {
  if (devSeeded.has(found.route.id)) return;
  await env.TENANT.get(env.TENANT.idFromName(found.route.id)).devSeed({ id: found.route.id, slug: found.slug, origin });
  devSeeded.add(found.route.id);
}

export function makeWorker(router: Router): ExportedHandler<Env> {
  return {
    async fetch(request: Request, env: Env): Promise<Response> {
      const url = new URL(request.url);
      // A self-hosted server runs in `wrangler dev`, which keeps local tools under /cdn-cgi/ (the Local Explorer reads
      // the database and the files). The container turns them off and Caddy refuses the path; this is the third guard.
      if (env.MODE === "selfhost" && RUNTIME_PATH.test(url.pathname)) {
        return new Response("Not found", { status: 404, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
      }
      const found = await router.resolve(env, url);
      if (found instanceof Response) return found;
      const { slug, route } = found;
      const origin = router.origin?.(env, url) ?? `${url.protocol}//${url.host}`;

      const early = await router.before?.(request, env, url, found, origin);
      if (early) return early;

      if (url.pathname === OPENAPI_PATH && (request.method === "GET" || request.method === "HEAD")) {
        return staticFile(env, request, url.pathname, router.csp);
      }

      const unfurl = UNFURL_PATH.test(url.pathname) && CRAWLER.test(request.headers.get("user-agent") ?? "");
      if (!unfurl && !url.pathname.startsWith("/api/")) return router.staticGate?.(found) ?? staticFile(env, request, url.pathname, router.csp);
      if (unfurl) url.pathname = `/api/unfurl${url.pathname.replace(/\/$/, "")}`;

      const headers = new Headers(request.headers);
      for (const h of Object.values(TENANT_HEADERS)) headers.delete(h);
      headers.set(TENANT_HEADERS.id, route.id);
      headers.set(TENANT_HEADERS.slug, slug);
      headers.set(TENANT_HEADERS.status, route.status);
      headers.set(TENANT_HEADERS.origin, origin);
      const stub = env.TENANT.get(env.TENANT.idFromName(route.object ?? route.id));
      let res: Response;
      const mode = mergeMode(request.method, url.pathname, request.headers.get("content-length"), request.body !== null);
      // A large body, or one without a length, is not read here: it goes on as a stream, and the answer comes in full.
      if (mode === "stream") headers.set(TENANT_HEADERS.noBoardCache, "1");
      if (mode === "merge") {
        // A whole-board load can come back as a cached copy's key and the changed rows (src/boardCache/). The body is
        // at most MERGE_BODY_BYTES and read first, so that the request can go again without the copy. A GET has none.
        const sent = request.method === "GET" ? undefined : await request.arrayBuffer();
        const send = (h: Headers) => stub.fetch(new Request(url, { method: request.method, headers: h, body: sent }));
        res = await send(headers);
        if (res.status === 200 && res.headers.has(CACHE_HEADER)) {
          const files = router.files?.(env) ?? env.FILES;
          res = await mergeAnswer(res, files, `${tenantPrefix(route.id)}board-cache/`, () => {
            const again = new Headers(headers);
            again.set(TENANT_HEADERS.noBoardCache, "1");
            return send(again);
          });
        }
      } else res = await stub.fetch(new Request(url, new Request(request, { headers })));
      if (res.webSocket) return res;
      const out = new Response(res.body, res);
      router.decorate?.(out.headers, env);
      if (!out.headers.has("X-Content-Type-Options")) out.headers.set("X-Content-Type-Options", "nosniff");
      if (!out.headers.has("Referrer-Policy")) out.headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
      if (!out.headers.has("X-Frame-Options") && !url.pathname.startsWith("/api/v1/p/")) out.headers.set("X-Frame-Options", "SAMEORIGIN");
      return out;
    },
  };
}
