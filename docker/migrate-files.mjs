#!/usr/bin/env node
// One-time move of the files of a server that ran in `wrangler dev` (images before plain workerd): they are in
// wrangler's local R2 in the data volume ($DATA_DIR/state/v3/r2). This copies each object into the S3 store of
// FILES_S3_* (the garage container) with its content type and custom metadata. It never deletes the old copy.
//
//   docker compose --profile migrate run --rm migrate-files [--dry-run]
//
// It skips a key that the store already holds with the same size, so a second run continues after a failure. At the
// end it compares the object count and the bytes of both sides. When every object is in the store, it writes
// $DATA_DIR/state/v3/r2/MOVED, and the app starts (docker/entrypoint.sh refuses to start before).
import { createRequire } from "node:module";
import { existsSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { AwsClient } from "aws4fetch";

const require = createRequire(import.meta.url);
const dryRun = process.argv.includes("--dry-run");
const data = process.env.DATA_DIR || "/data";
const persist = join(data, "state", "v3");
const r2Dir = join(persist, "r2");
const BUCKET = "plugboard-files"; // app/wrangler.selfhost.jsonc `r2_buckets`
/** Objects up to this size go in one PUT; larger ones in parts of PART bytes (the export archives). */
const SINGLE = 64 * 2 ** 20;
const PART = 16 * 2 ** 20;

const say = (m) => console.log(`migrate-files: ${m}`);
const fail = (m) => {
  console.error(`migrate-files: ${m}`);
  process.exit(1);
};

const env = (name, fallback) => {
  const v = (process.env[name] ?? "").trim() || fallback;
  if (!v) fail(`${name} is not set`);
  return v;
};
const endpoint = env("FILES_S3_ENDPOINT").replace(/\/+$/, "");
const bucket = env("FILES_S3_BUCKET", BUCKET);
const client = new AwsClient({
  accessKeyId: env("FILES_S3_ACCESS_KEY_ID"),
  secretAccessKey: env("FILES_S3_SECRET_ACCESS_KEY"),
  service: "s3",
  region: env("FILES_S3_REGION", "auto"),
});
const url = (key, query = "") => `${endpoint}/${encodeURIComponent(bucket)}/${key.split("/").map(encodeURIComponent).join("/")}${query}`;
const tag = (xml, name) => {
  const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(xml);
  return m ? m[1] : null;
};

async function s3(what, target, init = {}, ok = []) {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(await client.sign(target, { ...init, headers: { ...init.headers, "X-Amz-Content-Sha256": "UNSIGNED-PAYLOAD" } }));
      if (res.ok || ok.includes(res.status)) return res;
      const text = await res.text().catch(() => "");
      throw new Error(`${what}: ${tag(text, "Message") ?? tag(text, "Code") ?? `status ${res.status}`}`);
    } catch (e) {
      if (attempt >= 3) throw e;
      await new Promise((r) => setTimeout(r, 1000 * attempt));
    }
  }
}

function headers(obj) {
  const h = {};
  const m = obj.httpMetadata ?? {};
  if (m.contentType) h["Content-Type"] = m.contentType;
  if (m.contentLanguage) h["Content-Language"] = m.contentLanguage;
  if (m.contentDisposition) h["Content-Disposition"] = m.contentDisposition;
  if (m.contentEncoding) h["Content-Encoding"] = m.contentEncoding;
  if (m.cacheControl) h["Cache-Control"] = m.cacheControl;
  for (const [k, v] of Object.entries(obj.customMetadata ?? {})) h[`x-amz-meta-${k}`] = v;
  return h;
}

/** The size of a key in the store, or null. */
async function storedSize(key) {
  const res = await s3(`Reading ${key}`, url(key), { method: "HEAD" }, [404]);
  return res.status === 404 ? null : Number(res.headers.get("Content-Length") ?? -1);
}

async function copy(r2, obj) {
  if (obj.size <= SINGLE) {
    const body = await r2.get(obj.key);
    if (!body) throw new Error(`${obj.key} is gone from the old storage`);
    const bytes = new Uint8Array(await body.arrayBuffer());
    await s3(`Writing ${obj.key}`, url(obj.key), { method: "PUT", body: bytes, headers: headers(body) });
    return;
  }
  const started = await (await s3(`Starting ${obj.key}`, url(obj.key, "?uploads"), { method: "POST", headers: headers(obj) })).text();
  const id = tag(started, "UploadId");
  if (!id) throw new Error(`Starting ${obj.key}: the store gave no upload id`);
  const q = `uploadId=${encodeURIComponent(id)}`;
  const etags = [];
  try {
    for (let at = 0; at < obj.size; at += PART) {
      const part = await r2.get(obj.key, { range: { offset: at, length: Math.min(PART, obj.size - at) } });
      if (!part) throw new Error(`${obj.key} is gone from the old storage`);
      const bytes = new Uint8Array(await part.arrayBuffer());
      const res = await s3(`Writing ${obj.key}`, url(obj.key, `?partNumber=${etags.length + 1}&${q}`), { method: "PUT", body: bytes });
      etags.push(res.headers.get("ETag") ?? "");
    }
    const xml = `<CompleteMultipartUpload>${etags.map((e, i) => `<Part><PartNumber>${i + 1}</PartNumber><ETag>${e.replace(/&/g, "&amp;")}</ETag></Part>`).join("")}</CompleteMultipartUpload>`;
    const res = await s3(`Finishing ${obj.key}`, url(obj.key, `?${q}`), { method: "POST", body: xml, headers: { "Content-Type": "application/xml" } });
    const text = await res.text();
    if (/<Error>/.test(text)) throw new Error(`Finishing ${obj.key}: ${tag(text, "Message") ?? "the store refused it"}`);
  } catch (e) {
    await s3(`Stopping ${obj.key}`, url(obj.key, `?${q}`), { method: "DELETE" }, [404]).catch(() => undefined);
    throw e;
  }
}

if (!existsSync(join(r2Dir, BUCKET))) {
  say(`${r2Dir} holds no files of an earlier version: nothing to move.`);
  process.exit(0);
}

// The store must answer before anything else.
await s3("Checking the store", `${endpoint}/${encodeURIComponent(bucket)}?list-type=2&max-keys=1`).catch((e) => fail(`${e.message} (${endpoint})`));

// wrangler's own copy of Miniflare reads the old R2 data (the same version wrote it).
const wranglerDir = dirname(require.resolve("wrangler/package.json"));
const { Miniflare, convertV4MiniflareOptions } = require(require.resolve("miniflare", { paths: [wranglerDir] }));
const mf = new Miniflare(
  convertV4MiniflareOptions({
    modules: true,
    script: "export default { fetch() { return new Response(null, { status: 404 }); } }",
    resourcePersistencePath: persist,
    r2Buckets: { FILES: BUCKET },
  }),
);

let exitCode = 0;
try {
  const r2 = await mf.getR2Bucket("FILES");
  const all = [];
  let cursor;
  do {
    const page = await r2.list({ cursor, limit: 1000, include: ["httpMetadata", "customMetadata"] });
    all.push(...page.objects.map((o) => ({ key: o.key, size: o.size, httpMetadata: o.httpMetadata, customMetadata: o.customMetadata })));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  const total = all.reduce((n, o) => n + o.size, 0);
  say(`the old storage holds ${all.length} objects, ${total} bytes`);

  let copied = 0;
  let skipped = 0;
  const failed = [];
  for (const [i, obj] of all.entries()) {
    try {
      if ((await storedSize(obj.key)) === obj.size) {
        skipped++;
        continue;
      }
      if (!dryRun) await copy(r2, obj);
      copied++;
    } catch (e) {
      failed.push(obj.key);
      console.error(`migrate-files: ${obj.key}: ${e instanceof Error ? e.message : String(e)}`);
    }
    if ((i + 1) % 100 === 0) say(`${i + 1} of ${all.length}`);
  }
  say(`${dryRun ? "would copy" : "copied"} ${copied}, already there ${skipped}, failed ${failed.length}`);

  // Both sides, object by object: the store must hold every old key with its size.
  let present = 0;
  let presentBytes = 0;
  for (const obj of all) {
    const size = await storedSize(obj.key);
    if (size === obj.size) {
      present++;
      presentBytes += size;
    }
  }
  say(`old storage: ${all.length} objects, ${total} bytes`);
  say(`file store:  ${present} of them, ${presentBytes} bytes`);
  if (dryRun) {
    say("dry run: nothing was written");
  } else if (present === all.length && presentBytes === total) {
    writeFileSync(join(r2Dir, "MOVED"), `${new Date().toISOString()} ${all.length} objects, ${total} bytes moved to ${endpoint}/${bucket}\n`);
    say(`done. The old copy stays in ${r2Dir} until you delete it (INSTALL.md, "Updating").`);
  } else {
    exitCode = 1;
    say("some objects are not in the file store yet: run this again. The app does not start before every object is there.");
  }
} finally {
  await mf.dispose();
}
process.exit(exitCode);
