// The web app's static files for the self-hosted server on plain workerd (docker/workerd/config.capnp). The app Worker
// calls it as `env.ASSETS` (app/src/worker.ts `staticFile`), and it answers like Workers Static Assets with
// `not_found_handling: "single-page-application"`:
//   - a file of the web app: 200 with its content type and ETag, or 304 for a matching If-None-Match;
//   - any other path: index.html (the app's router shows the page), with `Content-Type: text/html`.
// It serves only the files that the build listed (assets-manifest.json, from docker/workerd/prepare.mjs). It
// never lists a folder. The bytes come from the `disk` service `DIST` (web/dist, read-only).
import files from "./assets-manifest.json";

const INDEX = "/index.html";

/** The listed file for a path: the path itself, then its HTML page (`/a/` → `/a/index.html`, `/a` → `/a.html`). */
function find(path) {
  if (files[path]) return path;
  if (path.endsWith("/")) return files[`${path}index.html`] ? `${path}index.html` : null;
  if (files[`${path}.html`]) return `${path}.html`;
  if (files[`${path}/index.html`]) return `${path}/index.html`;
  return null;
}

/** True when an If-None-Match header names this ETag (or is `*`). */
function matches(header, etag) {
  if (!header) return false;
  return header.split(",").some((t) => {
    const v = t.trim().replace(/^W\//, "");
    return v === "*" || v === etag;
  });
}

export default {
  async fetch(request, env) {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET, HEAD" } });
    }
    const url = new URL(request.url);
    let path;
    try {
      path = decodeURIComponent(url.pathname);
    } catch {
      path = url.pathname;
    }
    const file = find(path) ?? INDEX;
    const { type, etag } = files[file];
    const headers = { "Content-Type": type, ETag: etag };
    if (matches(request.headers.get("If-None-Match"), etag)) return new Response(null, { status: 304, headers });

    const disk = await env.DIST.fetch(`http://dist${file.split("/").map(encodeURIComponent).join("/")}`);
    if (!disk.ok) {
      await disk.body?.cancel();
      return new Response("Not found", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });
    }
    const length = disk.headers.get("Content-Length");
    if (length) headers["Content-Length"] = length;
    if (request.method === "HEAD") {
      await disk.body?.cancel();
      return new Response(null, { headers });
    }
    return new Response(disk.body, { headers });
  },
};
