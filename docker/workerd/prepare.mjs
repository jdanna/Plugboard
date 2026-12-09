#!/usr/bin/env node
// Build step of the self-hosted image (Dockerfile). It writes into <out>:
//   assets-manifest.json  the list of the web app's files for docker/workerd/assets.js: for each file its content type
//                         and an ETag (a hash of the bytes). The files that `.assetsignore` names (the precompressed
//                         copies) are left out, as Workers Static Assets does.
//   config.capnp.in       docker/workerd/config.capnp.in with the compatibility date and flags of the wrangler config,
//                         so that workerd runs the Worker as `wrangler dev` does.
//   node docker/workerd/prepare.mjs <app/wrangler.selfhost.jsonc> <web/dist> <out>
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const [wranglerConfig, dist, out] = process.argv.slice(2);
if (!wranglerConfig || !dist || !out) {
  console.error("usage: prepare.mjs <app/wrangler.selfhost.jsonc> <web/dist> <out>");
  process.exit(2);
}

// ── the config ──

/** JSON with comments and trailing commas (a wrangler config) as a value. */
function jsonc(text) {
  let plain = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      plain += text.slice(i, j + 1);
      i = j;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      plain += "\n";
    } else if (c === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i + 2) + 1;
      if (i === 0) break;
    } else plain += c;
  }
  return JSON.parse(plain.replace(/,(\s*[}\]])/g, "$1"));
}

const wrangler = jsonc(readFileSync(wranglerConfig, "utf8"));
const date = wrangler.compatibility_date;
if (!/^\d{4}-\d{2}-\d{2}$/.test(date ?? "")) {
  console.error(`prepare: ${wranglerConfig} has no compatibility_date`);
  process.exit(1);
}
// workerd turns nodejs_compat on by itself from 2026-08-04, and warns at each start when the config names it too.
const flags = (wrangler.compatibility_flags ?? []).filter((f) => !(f === "nodejs_compat" && date >= "2026-08-04"));
const template = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "config.capnp.in"), "utf8");
const config = template
  .replaceAll("@COMPAT_DATE@", date)
  .replaceAll("@COMPAT_FLAGS@", flags.map((f) => JSON.stringify(f)).join(", "));
writeFileSync(join(out, "config.capnp.in"), config);
console.log(`prepare: compatibility date ${date}, flags [${flags.join(", ")}]`);

// ── the web app's files ──

// The content types of Workers Static Assets for the file types of the web app. Others are application/octet-stream.
const TYPES = {
  html: "text/html; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  json: "application/json; charset=utf-8",
  map: "application/json; charset=utf-8",
  webmanifest: "application/manifest+json",
  txt: "text/plain; charset=utf-8",
  xml: "application/xml",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  ico: "image/x-icon",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  otf: "font/otf",
  wasm: "application/wasm",
  pdf: "application/pdf",
};

// `.assetsignore` lines are simple globs on file names (`*.br`) or paths. Only `*` is a wildcard.
let ignore = [];
try {
  ignore = readFileSync(join(dist, ".assetsignore"), "utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"))
    .map((glob) => new RegExp(`(^|/)${glob.replace(/^\//, "").replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*")}$`));
} catch {
  // no .assetsignore
}

const files = {};
const walk = (dir) => {
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    const rel = relative(dist, full).split(sep).join("/");
    if (statSync(full).isDirectory()) {
      walk(full);
      continue;
    }
    if (rel === ".assetsignore" || ignore.some((re) => re.test(rel))) continue;
    const dot = name.lastIndexOf(".");
    const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
    const hash = createHash("sha256").update(readFileSync(full)).digest("hex").slice(0, 32);
    files[`/${rel}`] = { type: TYPES[ext] ?? "application/octet-stream", etag: `"${hash}"` };
  }
};
walk(dist);
if (!files["/index.html"]) {
  console.error(`prepare: ${dist} has no index.html`);
  process.exit(1);
}
writeFileSync(join(out, "assets-manifest.json"), JSON.stringify(files));
console.log(`prepare: ${Object.keys(files).length} files of the web app`);
