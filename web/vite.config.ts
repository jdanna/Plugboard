import react from "@vitejs/plugin-react";
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import zlib, { brotliCompress, gzip as gzipCompress } from "node:zlib";
import { defineConfig, type Plugin } from "vite";

// In development the API and auth services run separately; proxy them like Caddy does in production.
const api = process.env.VITE_API_PROXY ?? "http://localhost:8000";
const auth = process.env.VITE_AUTH_PROXY ?? "http://localhost:3001";

/** Material Design Icons for custom column icons. Every SVG is served as /mdi/<name>.svg so a page fetches only the
 *  icons it shows (bundling the set would cost ~800 kB gzipped); `virtual:mdi-index` holds names with aliases and tags
 *  for the picker's search, in a chunk loaded when the picker first opens. */
function mdiIcons(): Plugin {
  const root = dirname(createRequire(import.meta.url).resolve("@mdi/svg/meta.json"));
  const svgs = join(root, "svg");
  const id = "virtual:mdi-index";
  return {
    name: "plugboard-mdi",
    resolveId: (source) => (source === id ? `\0${id}` : undefined),
    load(source) {
      if (source !== `\0${id}`) return;
      const meta: { name: string; aliases: string[]; tags: string[]; deprecated: boolean }[] =
        JSON.parse(readFileSync(join(root, "meta.json"), "utf8"));
      const lines = meta.filter((m) => !m.deprecated).map((m) =>
        `${m.name}\t${[...m.aliases, ...m.tags].join(" ").toLowerCase().replace(/[^a-z0-9 -]+/g, " ").replace(/\s+/g, " ").trim()}`);
      return `export default ${JSON.stringify(lines.join("\n"))};`;
    },
    configureServer(server) {
      server.middlewares.use("/mdi", (req, res, next) => {
        const name = /^\/([a-z0-9-]{1,64})\.svg$/.exec(req.url ?? "")?.[1];
        if (!name) return next();
        try {
          const body = readFileSync(join(svgs, `${name}.svg`));
          res.setHeader("Content-Type", "image/svg+xml");
          res.end(body);
        } catch {
          res.statusCode = 404;
          res.end();
        }
      });
    },
    generateBundle() {
      for (const file of readdirSync(svgs)) {
        if (file.endsWith(".svg")) this.emitFile({ type: "asset", fileName: `mdi/${file}`, source: readFileSync(join(svgs, file)) });
      }
    },
  };
}

/** pdf.js (the file viewer's PDFs), served as it comes under /pdfjs/<version>/ and imported by address when a PDF is first
 *  opened (components/PdfView.tsx): its worker, fonts, character maps and decoders load by URL anyway, and its library is
 *  over the chunk limit. `virtual:pdfjs` is that folder's address. */
function pdfjs(): Plugin {
  const root = dirname(createRequire(import.meta.url).resolve("pdfjs-dist/package.json"));
  const base = `pdfjs/${JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version}/`;
  const id = "virtual:pdfjs";
  const types: Record<string, string> = { mjs: "text/javascript", js: "text/javascript", wasm: "application/wasm" };
  const files = new Map<string, string>(["pdf.min.mjs", "pdf.worker.min.mjs"].map((f) => [f, join(root, "legacy/build", f)]));
  for (const dir of ["cmaps", "standard_fonts", "wasm", "iccs"]) {
    for (const f of readdirSync(join(root, dir))) if (!f.startsWith("quickjs")) files.set(`${dir}/${f}`, join(root, dir, f));
  }
  return {
    name: "plugboard-pdfjs",
    resolveId: (source) => (source === id ? `\0${id}` : undefined),
    load: (source) => (source === `\0${id}` ? `export default ${JSON.stringify(`/${base}`)};` : undefined),
    configureServer(server) {
      server.middlewares.use(`/${base.slice(0, -1)}`, (req, res, next) => {
        const name = (req.url ?? "").slice(1).split("?")[0];
        const file = files.get(name);
        if (!file) return next();
        res.setHeader("Content-Type", types[name.split(".").pop()!] ?? "application/octet-stream");
        res.end(readFileSync(file));
      });
    },
    generateBundle() {
      for (const [name, file] of files) this.emitFile({ type: "asset", fileName: `${base}${name}`, source: readFileSync(file) });
    },
  };
}

/** The API's description (`shared-cases/openapi.json`) as the file `api/openapi.json`, which the app Worker serves at
 *  `/api/openapi.json` (`OPENAPI_PATH` in app/src/worker.ts). The "API reference" links open it (`API_REFERENCE`). */
function openapi(): Plugin {
  return {
    name: "plugboard-openapi",
    apply: "build",
    generateBundle() {
      const source = readFileSync(join(import.meta.dirname, "..", "shared-cases", "openapi.json"));
      this.emitFile({ type: "asset", fileName: "api/openapi.json", source });
    },
  };
}

/** Brotli and gzip copies of the built scripts and styles (`assets/`, `pdfjs/`), which Caddy serves as they are
 *  (`file_server { precompressed }`): smaller than its own on-the-fly compression, and nothing to compress per request. */
function precompress(): Plugin {
  let outDir = "dist";
  return {
    name: "plugboard-precompress",
    apply: "build",
    configResolved(config) { outDir = config.build.outDir; },
    async closeBundle() {
      const files = ["assets", "pdfjs"].flatMap((dir) => {
        try {
          return (readdirSync(join(outDir, dir), { recursive: true }) as string[]).map((f) => join(outDir, dir, f));
        } catch {
          return [];
        }
      }).filter((f) => /\.(js|mjs|css|json|svg|wasm)$/.test(f) && statSync(f).size > 1024);
      const brotli = promisify(brotliCompress), gzip = promisify(gzipCompress);
      await Promise.all(files.map(async (f) => {
        const raw = readFileSync(f);
        const [br, gz] = await Promise.all([
          brotli(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 } }),
          gzip(raw, { level: 9 }),
        ]);
        // A copy no smaller than the file isn't worth serving (already compressed formats).
        if (br.length < raw.length) writeFileSync(`${f}.br`, br);
        if (gz.length < raw.length) writeFileSync(`${f}.gz`, gz);
      }));
    },
  };
}

/** Preload links for the web fonts' Latin files (main.tsx imports them through @fontsource). Without them the browser asks
 *  for a font only once text in it is laid out, after the app's first render: text draws in the fallback font and then
 *  reflows, and fitted column widths change (fields/measure.ts measures again on `loadingdone`). Other subsets load on
 *  demand. `crossorigin`: fonts load in CORS mode, and a preload without it would be fetched a second time. */
function fontPreload(): Plugin {
  const fonts = ["hanken-grotesk-latin-wght-normal-", "bricolage-grotesque-latin-wght-normal-"];
  let base = "/";
  return {
    name: "plugboard-font-preload",
    apply: "build",
    configResolved(config) { base = config.base; },
    transformIndexHtml(_html, ctx) {
      const files = Object.keys(ctx.bundle ?? {});
      return fonts.map((prefix) => {
        const file = files.find((f) => f.startsWith(`assets/${prefix}`) && f.endsWith(".woff2"));
        if (!file) throw new Error(`plugboard-font-preload: no ${prefix}*.woff2 in the bundle`);
        return { tag: "link", attrs: { rel: "preload", as: "font", type: "font/woff2", crossorigin: "", href: `${base}${file}` }, injectTo: "head" as const };
      });
    },
  };
}

/** The edition of the build (src/edition.tsx): with PLUGBOARD_EDITION=selfhost, every import of src/edition.tsx gets
 *  src/edition.selfhost.tsx, so nothing from src/saas/ is bundled. The self-hosted Docker images set it. */
function edition(): Plugin {
  const hosted = join(import.meta.dirname, "src", "edition.tsx");
  const selfhost = join(import.meta.dirname, "src", "edition.selfhost.tsx");
  return {
    name: "plugboard-edition",
    enforce: "pre",
    async resolveId(source, importer, options) {
      if (process.env.PLUGBOARD_EDITION !== "selfhost" || !/(^|\/)edition(\.tsx)?$/.test(source)) return;
      const found = await this.resolve(source, importer, { ...options, skipSelf: true });
      return found?.id === hosted ? selfhost : undefined;
    },
  };
}

export default defineConfig({
  plugins: [edition(), react(), mdiIcons(), pdfjs(), openapi(), fontPreload(), precompress()],
  build: {
    // Pages, settings sections and big panels are lazy (see App.tsx); keep the largest chunk under this so a static import
    // that drags them back into the first load shows up as a warning.
    chunkSizeWarningLimit: 400,
    rolldownOptions: {
      output: {
        // The framework core gets its own long-lived chunk so app deploys don't invalidate it. Only libraries the shell
        // needs anyway: a catch-all node_modules group would pull lazy-only ones (better-auth, the virtualizer) back in.
        // The notebook editor's libraries split in two lazy-only chunks (only NotebookPage imports them), each under the limit.
        // Groups take their modules' dependencies too, so the shell's Floating UI (Radix uses it) is claimed by vendor first.
        codeSplitting: {
          groups: [
            { name: "vendor", priority: 2, test: /node_modules[\\/](react|react-dom|scheduler|react-router|@tanstack[\\/](query-core|react-query)|@floating-ui[\\/][a-z-]+)[\\/]/ },
            { name: "prosemirror", test: /node_modules[\\/](prosemirror-[a-z-]+|orderedmap|rope-sequence|w3c-keyname|linkifyjs)[\\/]/ },
            { name: "tiptap", test: /node_modules[\\/](@tiptap[\\/][a-z-]+|marked)[\\/]/ },
          ],
        },
      },
    },
  },
  server: {
    port: 5173,
    proxy: {
      "/api/auth": { target: auth, changeOrigin: false },
      "/api/ws": { target: api.replace(/^http/, "ws"), ws: true },
      "/api": { target: api, changeOrigin: false },
    },
  },
});
