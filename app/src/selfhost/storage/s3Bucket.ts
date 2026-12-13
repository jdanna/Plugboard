/** The files bucket of a self-hosted server on plain workerd: an S3-compatible store (Garage in docker-compose.yml, or
 *  AWS S3, Backblaze B2, MinIO, Cloudflare R2) in place of the R2 binding `FILES`. workerd has no R2 of its own.
 *
 *  It implements the part of `R2Bucket` that the shared code uses: `head`, `get` (also a range), `put`, `delete` (one key
 *  or a list), `list` and the multipart uploads. Requests are path-style (`<endpoint>/<bucket>/<key>`) and signed with
 *  aws4fetch. A body is sent as `UNSIGNED-PAYLOAD`, so a stream goes out as it arrives. A stream must have a known
 *  length (a `FixedLengthStream`), as R2 also needs.
 *
 *  Like R2: `get` and `head` give null for a key that is not there. Every other failure throws `S3BucketError`. */
import { AwsClient } from "aws4fetch";
import { createHash } from "node:crypto";
import type { Env } from "../../env";

export interface S3BucketConfig {
  /** http(s)://host:port, without the bucket. */
  endpoint: string;
  bucket: string;
  region?: string;
  accessKeyId: string;
  secretAccessKey: string;
}

export class S3BucketError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly code?: string,
  ) {
    super(message);
    this.name = "S3BucketError";
  }
}

// ── XML (the answers of ListObjectsV2, DeleteObjects and the multipart calls) ──

const ENTITIES: Record<string, string> = { lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" };
export const xmlText = (s: string): string =>
  s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-z]+);/g, (all, e: string) => {
    if (e[0] !== "#") return ENTITIES[e] ?? all;
    const code = e[1] === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return Number.isFinite(code) ? String.fromCodePoint(code) : all;
  });
const xmlEscape = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
/** The text of the first element `name`, or null. */
const tag = (xml: string, name: string): string | null => {
  const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(xml);
  return m ? xmlText(m[1]) : null;
};
const blocks = (xml: string, name: string): string[] => [...xml.matchAll(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, "g"))].map((m) => m[1]);

// ── objects ──

const unquote = (etag: string | null): string => (etag ?? "").replace(/^W\//, "").replace(/^"|"$/g, "");

function httpMetadataOf(h: Headers): R2HTTPMetadata {
  const m: R2HTTPMetadata = {};
  const set = <K extends keyof R2HTTPMetadata>(k: K, v: string | null) => {
    if (v) (m as Record<string, unknown>)[k] = v;
  };
  set("contentType", h.get("Content-Type"));
  set("contentLanguage", h.get("Content-Language"));
  set("contentDisposition", h.get("Content-Disposition"));
  set("contentEncoding", h.get("Content-Encoding"));
  set("cacheControl", h.get("Cache-Control"));
  const expires = h.get("Expires");
  if (expires && !Number.isNaN(Date.parse(expires))) m.cacheExpiry = new Date(expires);
  return m;
}

function customMetadataOf(h: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  h.forEach((v, k) => {
    if (k.toLowerCase().startsWith("x-amz-meta-")) out[k.slice(11).toLowerCase()] = v;
  });
  return out;
}

/** The headers of a write: R2's `httpMetadata` and `customMetadata` as S3 headers. */
function writeHeaders(options?: { httpMetadata?: R2HTTPMetadata | Headers; customMetadata?: Record<string, string> }): Record<string, string> {
  const out: Record<string, string> = {};
  let meta = options?.httpMetadata;
  if (meta instanceof Headers) meta = httpMetadataOf(meta);
  if (meta?.contentType) out["Content-Type"] = meta.contentType;
  if (meta?.contentLanguage) out["Content-Language"] = meta.contentLanguage;
  if (meta?.contentDisposition) out["Content-Disposition"] = meta.contentDisposition;
  if (meta?.contentEncoding) out["Content-Encoding"] = meta.contentEncoding;
  if (meta?.cacheControl) out["Cache-Control"] = meta.cacheControl;
  if (meta?.cacheExpiry) out.Expires = meta.cacheExpiry.toUTCString();
  for (const [k, v] of Object.entries(options?.customMetadata ?? {})) out[`x-amz-meta-${k}`] = v;
  return out;
}

class S3Object {
  readonly version: string;
  readonly etag: string;
  readonly httpEtag: string;
  readonly checksums = { toJSON: () => ({}) } as R2Checksums;
  readonly storageClass = "Standard";

  constructor(
    readonly key: string,
    readonly size: number,
    etag: string,
    readonly uploaded: Date,
    readonly httpMetadata: R2HTTPMetadata = {},
    readonly customMetadata: Record<string, string> = {},
    readonly range?: R2Range,
  ) {
    this.etag = unquote(etag);
    this.httpEtag = `"${this.etag}"`;
    this.version = this.etag;
  }

  writeHttpMetadata(headers: Headers): void {
    const m = this.httpMetadata;
    if (m.contentType) headers.set("Content-Type", m.contentType);
    if (m.contentLanguage) headers.set("Content-Language", m.contentLanguage);
    if (m.contentDisposition) headers.set("Content-Disposition", m.contentDisposition);
    if (m.contentEncoding) headers.set("Content-Encoding", m.contentEncoding);
    if (m.cacheControl) headers.set("Cache-Control", m.cacheControl);
    if (m.cacheExpiry) headers.set("Expires", m.cacheExpiry.toUTCString());
  }
}

class S3ObjectBody extends S3Object {
  private readonly response: Response;

  constructor(object: S3Object, response: Response) {
    super(object.key, object.size, object.etag, object.uploaded, object.httpMetadata, object.customMetadata, object.range);
    this.response = response;
  }

  get body(): ReadableStream {
    return this.response.body ?? new Blob([]).stream();
  }
  get bodyUsed(): boolean {
    return this.response.bodyUsed;
  }
  arrayBuffer(): Promise<ArrayBuffer> {
    return this.response.arrayBuffer();
  }
  async bytes(): Promise<Uint8Array> {
    return new Uint8Array(await this.response.arrayBuffer());
  }
  text(): Promise<string> {
    return this.response.text();
  }
  json<T>(): Promise<T> {
    return this.response.json<T>();
  }
  blob(): Promise<Blob> {
    return this.response.blob();
  }
}

/** R2's range (`{offset, length}`, `{offset}`, `{suffix}` or a Range header) as an HTTP Range value. */
function rangeHeader(range: R2Range | Headers | undefined): string | null {
  if (!range) return null;
  if (range instanceof Headers) return range.get("Range");
  if ("suffix" in range && range.suffix !== undefined) return `bytes=-${range.suffix}`;
  const r = range as { offset?: number; length?: number };
  const offset = r.offset ?? 0;
  if (r.length === undefined) return `bytes=${offset}-`;
  if (r.length <= 0) return null;
  return `bytes=${offset}-${offset + r.length - 1}`;
}

type Body = ReadableStream | ArrayBuffer | ArrayBufferView | string | Blob | null;

/** The byte length of a body, when it is known without reading it. */
function knownLength(value: Body): number | null {
  if (value === null) return 0;
  if (typeof value === "string") return new TextEncoder().encode(value).byteLength;
  if (value instanceof ArrayBuffer) return value.byteLength;
  if (ArrayBuffer.isView(value)) return value.byteLength;
  if (value instanceof Blob) return value.size;
  return null;
}

/** A body for fetch: a view keeps only its own bytes. */
function sendable(value: Body): BodyInit | null {
  if (value === null) return null;
  if (ArrayBuffer.isView(value) && !(value instanceof Uint8Array)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  return value as BodyInit;
}

export class S3Bucket {
  private readonly client: AwsClient;
  private readonly base: string;

  constructor(
    private readonly config: S3BucketConfig,
    private readonly fetcher: typeof fetch = (input, init) => fetch(input, init),
  ) {
    this.client = new AwsClient({ accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey, service: "s3", region: config.region || "auto" });
    this.base = `${config.endpoint.replace(/\/+$/, "")}/${encodeURIComponent(config.bucket)}`;
  }

  private url(key: string, query = ""): string {
    // A URL drops the segments `.` and `..`: the request would reach another key. R2 keeps such keys, an S3 store cannot.
    if (key.split("/").some((part) => part === "." || part === "..")) throw new S3BucketError(`The file store cannot hold the key "${key}": it has a segment of dots`);
    return `${this.base}/${key.split("/").map(encodeURIComponent).join("/")}${query}`;
  }

  /** A signed request. The body is not part of the signature (UNSIGNED-PAYLOAD), so it goes to fetch as it is. */
  private async send(what: string, url: string, init: { method: string; headers?: Record<string, string>; body?: BodyInit | null }, ok: number[] = []): Promise<Response> {
    const signed = await this.client.sign(url, { method: init.method, headers: { ...init.headers, "X-Amz-Content-Sha256": "UNSIGNED-PAYLOAD" } });
    let res: Response;
    try {
      const request: RequestInit & { duplex?: "half" } = { method: init.method, headers: signed.headers, body: init.body ?? null };
      // Node's fetch (the tests) needs this for a stream; workerd ignores it.
      if (init.body instanceof ReadableStream) request.duplex = "half";
      res = await this.fetcher(signed.url, request);
    } catch (e) {
      throw new S3BucketError(`${what}: the file store did not answer (${e instanceof Error ? e.message : String(e)})`);
    }
    if (res.ok || ok.includes(res.status)) return res;
    const text = init.method === "HEAD" ? "" : await res.text().catch(() => "");
    const code = tag(text, "Code") ?? undefined;
    throw new S3BucketError(`${what}: ${tag(text, "Message") ?? code ?? `the file store answered ${res.status}`}`, res.status, code);
  }

  private objectOf(key: string, res: Response, range?: R2Range): S3Object {
    const h = res.headers;
    let size = Number(h.get("Content-Length") ?? 0);
    const total = /\/(\d+)\s*$/.exec(h.get("Content-Range") ?? "");
    if (res.status === 206 && total) size = Number(total[1]);
    const modified = Date.parse(h.get("Last-Modified") ?? "");
    return new S3Object(key, size, h.get("ETag") ?? "", Number.isNaN(modified) ? new Date() : new Date(modified), httpMetadataOf(h), customMetadataOf(h), range);
  }

  async head(key: string): Promise<R2Object | null> {
    const res = await this.send("Reading a file", this.url(key), { method: "HEAD" }, [404]);
    if (res.status === 404) return null;
    return this.objectOf(key, res) as unknown as R2Object;
  }

  async get(key: string, options?: R2GetOptions): Promise<R2ObjectBody | null> {
    const range = rangeHeader(options?.range);
    const res = await this.send("Reading a file", this.url(key), { method: "GET", headers: range ? { Range: range } : {} }, [404, 416]);
    if (res.status === 404) {
      await res.body?.cancel();
      return null;
    }
    if (res.status === 416) {
      // A range past the end (an empty file): R2 gives the object with no bytes.
      await res.body?.cancel();
      const head = await this.head(key);
      if (!head) return null;
      return new S3ObjectBody(head as unknown as S3Object, new Response(new Uint8Array(0))) as unknown as R2ObjectBody;
    }
    let read: R2Range | undefined;
    if (res.status === 206) {
      const m = /bytes\s+(\d+)-(\d+)\//.exec(res.headers.get("Content-Range") ?? "");
      if (m) read = { offset: Number(m[1]), length: Number(m[2]) - Number(m[1]) + 1 };
    }
    return new S3ObjectBody(this.objectOf(key, res, read), res) as unknown as R2ObjectBody;
  }

  async put(key: string, value: Body, options?: R2PutOptions): Promise<R2Object> {
    const headers = writeHeaders(options);
    const length = knownLength(value);
    const res = await this.send("Writing a file", this.url(key), { method: "PUT", headers, body: sendable(value) });
    await res.body?.cancel();
    if (length === null) {
      // A stream: the store says how many bytes it kept.
      const kept = await this.head(key);
      if (!kept) throw new S3BucketError("Writing a file: the file store did not keep it");
      return kept;
    }
    const meta = httpMetadataOf(new Headers(headers));
    return new S3Object(key, length, res.headers.get("ETag") ?? "", new Date(), meta, options?.customMetadata ?? {}) as unknown as R2Object;
  }

  async delete(keys: string | string[]): Promise<void> {
    if (!Array.isArray(keys)) {
      const res = await this.send("Deleting a file", this.url(keys), { method: "DELETE" }, [404]);
      await res.body?.cancel();
      return;
    }
    for (let i = 0; i < keys.length; i += 1000) {
      const chunk = keys.slice(i, i + 1000);
      if (chunk.length === 1) {
        await this.delete(chunk[0]);
        continue;
      }
      const xml = `<?xml version="1.0" encoding="UTF-8"?><Delete><Quiet>true</Quiet>${chunk.map((k) => `<Object><Key>${xmlEscape(k)}</Key></Object>`).join("")}</Delete>`;
      const md5 = createHash("md5").update(xml).digest("base64");
      const res = await this.send("Deleting files", `${this.base}?delete`, { method: "POST", headers: { "Content-Type": "application/xml", "Content-MD5": md5 }, body: xml });
      const text = await res.text();
      const failed = blocks(text, "Error").filter((e) => tag(e, "Code") !== "NoSuchKey");
      if (failed.length) throw new S3BucketError(`Deleting files: ${tag(failed[0], "Key") ?? ""} ${tag(failed[0], "Message") ?? tag(failed[0], "Code") ?? ""}`.trim());
    }
  }

  async list(options?: R2ListOptions): Promise<R2Objects> {
    const q = new URLSearchParams({ "list-type": "2", "max-keys": String(Math.min(Math.max(options?.limit ?? 1000, 1), 1000)) });
    if (options?.prefix) q.set("prefix", options.prefix);
    if (options?.cursor) q.set("continuation-token", options.cursor);
    if (options?.delimiter) q.set("delimiter", options.delimiter);
    if (options?.startAfter) q.set("start-after", options.startAfter);
    const res = await this.send("Listing files", `${this.base}?${q}`, { method: "GET" });
    const xml = await res.text();
    const objects = blocks(xml, "Contents").map((c) => {
      const modified = Date.parse(tag(c, "LastModified") ?? "");
      return new S3Object(tag(c, "Key") ?? "", Number(tag(c, "Size") ?? 0), tag(c, "ETag") ?? "", Number.isNaN(modified) ? new Date(0) : new Date(modified));
    });
    const delimitedPrefixes = blocks(xml, "CommonPrefixes").map((p) => tag(p, "Prefix") ?? "");
    const truncated = tag(xml, "IsTruncated") === "true";
    const cursor = truncated ? (tag(xml, "NextContinuationToken") ?? undefined) : undefined;
    if (truncated && !cursor) throw new S3BucketError("Listing files: the file store gave no continuation token");
    return { objects, delimitedPrefixes, truncated, ...(truncated ? { cursor } : {}) } as unknown as R2Objects;
  }

  async createMultipartUpload(key: string, options?: R2MultipartOptions): Promise<R2MultipartUpload> {
    const res = await this.send("Starting an upload", this.url(key, "?uploads"), { method: "POST", headers: writeHeaders(options) });
    const id = tag(await res.text(), "UploadId");
    if (!id) throw new S3BucketError("Starting an upload: the file store gave no upload id");
    return this.resumeMultipartUpload(key, id);
  }

  resumeMultipartUpload(key: string, uploadId: string): R2MultipartUpload {
    const q = `uploadId=${encodeURIComponent(uploadId)}`;
    const bucket = this;
    return {
      key,
      uploadId,
      async uploadPart(partNumber: number, value: Body): Promise<R2UploadedPart> {
        const res = await bucket.send("Uploading a part", bucket.url(key, `?partNumber=${partNumber}&${q}`), { method: "PUT", body: sendable(value) });
        await res.body?.cancel();
        const etag = res.headers.get("ETag");
        if (!etag) throw new S3BucketError("Uploading a part: the file store gave no ETag");
        return { partNumber, etag: unquote(etag) };
      },
      async abort(): Promise<void> {
        const res = await bucket.send("Stopping an upload", bucket.url(key, `?${q}`), { method: "DELETE" }, [404]);
        await res.body?.cancel();
      },
      async complete(parts: R2UploadedPart[]): Promise<R2Object> {
        const sorted = [...parts].sort((a, b) => a.partNumber - b.partNumber);
        const xml = `<CompleteMultipartUpload>${sorted.map((p) => `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>"${xmlEscape(unquote(p.etag))}"</ETag></Part>`).join("")}</CompleteMultipartUpload>`;
        const res = await bucket.send("Finishing an upload", bucket.url(key, `?${q}`), { method: "POST", headers: { "Content-Type": "application/xml" }, body: xml });
        // S3 can answer 200 with an error in the body.
        const text = await res.text();
        if (/<Error>/.test(text)) throw new S3BucketError(`Finishing an upload: ${tag(text, "Message") ?? tag(text, "Code") ?? "the file store refused it"}`);
        const done = await bucket.head(key);
        if (!done) throw new S3BucketError("Finishing an upload: the file store did not keep it");
        return done;
      },
    } as R2MultipartUpload;
  }
}

/** The settings of the files bucket from the Worker's variables (docker-compose.yml), or null when they are not set. */
export function s3BucketConfig(env: Record<string, unknown>): S3BucketConfig | null {
  const s = (name: string) => (typeof env[name] === "string" ? (env[name] as string).trim() : "");
  const endpoint = s("FILES_S3_ENDPOINT");
  if (!endpoint) return null;
  const missing = ["FILES_S3_BUCKET", "FILES_S3_ACCESS_KEY_ID", "FILES_S3_SECRET_ACCESS_KEY"].filter((n) => !s(n));
  if (missing.length) throw new Error(`FILES_S3_ENDPOINT is set, but ${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} not`);
  return { endpoint, bucket: s("FILES_S3_BUCKET"), region: s("FILES_S3_REGION") || undefined, accessKeyId: s("FILES_S3_ACCESS_KEY_ID"), secretAccessKey: s("FILES_S3_SECRET_ACCESS_KEY") };
}

/** The bindings with the S3 store as `FILES`, when FILES_S3_ENDPOINT is set (src/selfhost.ts `TenantDO`). */
export function withFileStore(env: Env): Env {
  if (env.MODE !== "selfhost") return env;
  const config = s3BucketConfig(env as unknown as Record<string, unknown>);
  if (!config) return env;
  return { ...env, FILES: new S3Bucket(config) as unknown as R2Bucket };
}
