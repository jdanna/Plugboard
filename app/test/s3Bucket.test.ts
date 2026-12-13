/** The files bucket of a self-hosted server on plain workerd (src/selfhost/storage/s3Bucket.ts): an S3 store that acts
 *  like the R2 binding for the calls that the shared code makes.
 *
 *  The tests run against a fake S3 in memory. With FILES_S3_TEST_ENDPOINT set they run once more against a real store
 *  (for example the Garage of docker-compose.yml), with FILES_S3_TEST_BUCKET, FILES_S3_TEST_ACCESS_KEY_ID,
 *  FILES_S3_TEST_SECRET_ACCESS_KEY and FILES_S3_TEST_REGION. */
import { describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import { S3Bucket, S3BucketError, s3BucketConfig, withFileStore, xmlText } from "../src/selfhost/storage/s3Bucket";

interface Stored {
  data: Uint8Array;
  headers: Record<string, string>;
  modified: Date;
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const xml = (body: string, status = 200) => new Response(`<?xml version="1.0" encoding="UTF-8"?>${body}`, { status, headers: { "Content-Type": "application/xml" } });
const md5hex = async (data: Uint8Array) => {
  const { createHash } = await import("node:crypto");
  return createHash("md5").update(data).digest("hex");
};

/** An S3 store in memory: path-style requests to http://s3.test/<bucket>/<key>. It checks that each request is signed. */
function fakeS3(bucket = "files") {
  const objects = new Map<string, Stored>();
  const uploads = new Map<string, { key: string; headers: Record<string, string>; parts: Map<number, Uint8Array> }>();
  const log: { method: string; url: string; headers: Headers }[] = [];
  let uploadIds = 0;
  const fetcher = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    log.push({ method: req.method, url: req.url, headers: req.headers });
    if (!req.headers.get("authorization")?.startsWith("AWS4-HMAC-SHA256 ")) return xml("<Error><Code>AccessDenied</Code><Message>Not signed</Message></Error>", 403);
    if (req.headers.get("x-amz-content-sha256") !== "UNSIGNED-PAYLOAD") return xml("<Error><Code>BadDigest</Code></Error>", 400);
    const [, b, ...rest] = url.pathname.split("/");
    if (b !== bucket) return xml("<Error><Code>NoSuchBucket</Code></Error>", 404);
    const key = rest.map(decodeURIComponent).join("/");
    const q = url.searchParams;
    const body = async () => new Uint8Array(await req.arrayBuffer());
    const missing = () => xml("<Error><Code>NoSuchKey</Code><Message>Key not found</Message></Error>", 404);

    if (!key) {
      if (req.method === "POST" && q.has("delete")) {
        const text = new TextDecoder().decode(await body());
        if (!req.headers.get("content-md5")) return xml("<Error><Code>InvalidRequest</Code><Message>Missing Content-MD5</Message></Error>", 400);
        for (const m of text.matchAll(/<Key>([\s\S]*?)<\/Key>/g)) objects.delete(xmlText(m[1]));
        return xml("<DeleteResult></DeleteResult>");
      }
      if (req.method === "GET" && q.get("list-type") === "2") {
        const prefix = q.get("prefix") ?? "";
        const max = Number(q.get("max-keys") ?? 1000);
        const after = q.get("continuation-token") ? atob(q.get("continuation-token")!) : "";
        const keys = [...objects.keys()].filter((k) => k.startsWith(prefix) && k > after).sort();
        const page = keys.slice(0, max);
        const truncated = keys.length > max;
        const contents = page.map((k) => `<Contents><Key>${esc(k)}</Key><LastModified>${objects.get(k)!.modified.toISOString()}</LastModified><ETag>&quot;x&quot;</ETag><Size>${objects.get(k)!.data.byteLength}</Size></Contents>`).join("");
        return xml(`<ListBucketResult><IsTruncated>${truncated}</IsTruncated>${truncated ? `<NextContinuationToken>${btoa(page[page.length - 1])}</NextContinuationToken>` : ""}${contents}</ListBucketResult>`);
      }
      return xml("<Error><Code>NotImplemented</Code></Error>", 501);
    }

    if (req.method === "POST" && q.has("uploads")) {
      const id = `up${++uploadIds}`;
      uploads.set(id, { key, headers: { "content-type": req.headers.get("content-type") ?? "binary/octet-stream" }, parts: new Map() });
      return xml(`<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`);
    }
    if (q.has("uploadId")) {
      const up = uploads.get(q.get("uploadId")!);
      if (!up) return xml("<Error><Code>NoSuchUpload</Code></Error>", 404);
      if (req.method === "PUT") {
        const data = await body();
        up.parts.set(Number(q.get("partNumber")), data);
        return new Response(null, { headers: { ETag: `"${await md5hex(data)}"` } });
      }
      if (req.method === "DELETE") {
        uploads.delete(q.get("uploadId")!);
        return new Response(null, { status: 204 });
      }
      if (req.method === "POST") {
        const text = new TextDecoder().decode(await body());
        const parts = [...text.matchAll(/<PartNumber>(\d+)<\/PartNumber><ETag>([\s\S]*?)<\/ETag>/g)].map((m) => Number(m[1]));
        const chunks = parts.map((n) => up.parts.get(n)!);
        const data = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0));
        let at = 0;
        for (const c of chunks) {
          data.set(c, at);
          at += c.byteLength;
        }
        objects.set(up.key, { data, headers: up.headers, modified: new Date() });
        uploads.delete(q.get("uploadId")!);
        return xml(`<CompleteMultipartUploadResult><Key>${esc(up.key)}</Key><ETag>&quot;m-${parts.length}&quot;</ETag></CompleteMultipartUploadResult>`);
      }
    }
    if (req.method === "PUT") {
      const headers: Record<string, string> = {};
      req.headers.forEach((v, k) => {
        if (k === "content-type" || k.startsWith("x-amz-meta-") || k === "cache-control") headers[k] = v;
      });
      const data = await body();
      objects.set(key, { data, headers, modified: new Date() });
      return new Response(null, { headers: { ETag: `"${await md5hex(data)}"` } });
    }
    if (req.method === "DELETE") {
      objects.delete(key);
      return new Response(null, { status: 204 });
    }
    if (req.method === "GET" || req.method === "HEAD") {
      const o = objects.get(key);
      if (!o) return req.method === "HEAD" ? new Response(null, { status: 404 }) : missing();
      const headers: Record<string, string> = { ...o.headers, ETag: `"${await md5hex(o.data)}"`, "Last-Modified": o.modified.toUTCString(), "Content-Length": String(o.data.byteLength) };
      const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.get("range") ?? "");
      if (range && req.method === "GET") {
        const size = o.data.byteLength;
        let from = range[1] ? Number(range[1]) : size - Number(range[2]);
        let to = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
        from = Math.max(0, from);
        if (from >= size) return xml("<Error><Code>InvalidRange</Code></Error>", 416);
        const part = o.data.subarray(from, to + 1);
        return new Response(part, { status: 206, headers: { ...headers, "Content-Length": String(part.byteLength), "Content-Range": `bytes ${from}-${to}/${size}` } });
      }
      return new Response(req.method === "HEAD" ? null : o.data, { headers });
    }
    return xml("<Error><Code>NotImplemented</Code></Error>", 501);
  };
  return { objects, uploads, log, fetcher };
}

const config = { endpoint: "http://s3.test/", bucket: "files", region: "garage", accessKeyId: "GKtest", secretAccessKey: "secret" };

/** The suite, run on a bucket and a way to read what it holds. */
function suite(name: string, make: () => { b: S3Bucket; prefix: string }) {
  describe(name, () => {
    const text = (s: string) => new TextEncoder().encode(s);

    it("put, head and get keep the bytes, the content type and the custom metadata", async () => {
      const { b, prefix } = make();
      const key = `${prefix}t/one/two words & (more)+ü.txt`;
      const put = await b.put(key, "hello world", { httpMetadata: { contentType: "text/plain; charset=utf-8" }, customMetadata: { by: "test" } });
      expect(put.key).toBe(key);
      expect(put.size).toBe(11);
      const head = await b.head(key);
      expect(head?.size).toBe(11);
      expect(head?.httpMetadata?.contentType).toBe("text/plain; charset=utf-8");
      expect(head?.customMetadata).toEqual({ by: "test" });
      expect(head?.uploaded).toBeInstanceOf(Date);
      const got = await b.get(key);
      expect(got?.size).toBe(11);
      expect(await got?.text()).toBe("hello world");
      const h = new Headers();
      got?.writeHttpMetadata(h);
      expect(h.get("Content-Type")).toBe("text/plain; charset=utf-8");
      expect(got?.httpEtag).toMatch(/^".+"$/);
      await b.delete(key);
    });

    it("get and head give null for a key that is not there", async () => {
      const { b, prefix } = make();
      expect(await b.get(`${prefix}nope`)).toBeNull();
      expect(await b.head(`${prefix}nope`)).toBeNull();
      expect(await b.get(`${prefix}nope`, { range: { offset: 0, length: 4 } })).toBeNull();
    });

    it("a range read gives those bytes, and the size of the whole object", async () => {
      const { b, prefix } = make();
      const key = `${prefix}range.bin`;
      await b.put(key, text("0123456789"));
      const part = await b.get(key, { range: { offset: 2, length: 4 } });
      expect(await part?.text()).toBe("2345");
      expect(part?.size).toBe(10);
      expect(part?.range).toEqual({ offset: 2, length: 4 });
      expect(await (await b.get(key, { range: { offset: 8, length: 100 } }))?.text()).toBe("89");
      expect(await (await b.get(key, { range: { offset: 7 } }))?.text()).toBe("789");
      expect(await (await b.get(key, { range: { suffix: 3 } }))?.text()).toBe("789");
      expect(new Uint8Array(await (await b.get(key, { range: { offset: 3, length: 2 } }))!.arrayBuffer())).toEqual(text("34"));
      await b.delete(key);
    });

    it("an empty object reads as empty, also with a range", async () => {
      const { b, prefix } = make();
      const key = `${prefix}empty`;
      expect((await b.put(key, new ArrayBuffer(0))).size).toBe(0);
      expect(await (await b.get(key))?.text()).toBe("");
      const ranged = await b.get(key, { range: { offset: 0, length: 10 } });
      expect(ranged?.size).toBe(0);
      expect(await ranged?.text()).toBe("");
      await b.delete(key);
    });

    it("put takes a stream and gives the size that the store kept", async () => {
      const { b, prefix } = make();
      const key = `${prefix}stream.bin`;
      const data = new Uint8Array(70_000).map((_, i) => i % 251);
      const stream = new Blob([data]).stream();
      const put = await b.put(key, stream, { httpMetadata: { contentType: "application/octet-stream" } });
      expect(put.size).toBe(70_000);
      expect(new Uint8Array(await (await b.get(key))!.arrayBuffer())).toEqual(data);
      await b.delete(key);
    });

    it("put of a view sends only the bytes of the view", async () => {
      const { b, prefix } = make();
      const key = `${prefix}view.bin`;
      const all = text("xxABCDyy");
      await b.put(key, new DataView(all.buffer, 2, 4));
      expect(await (await b.get(key))?.text()).toBe("ABCD");
      await b.put(key, all.subarray(2, 6));
      expect(await (await b.get(key))?.text()).toBe("ABCD");
      await b.delete(key);
    });

    it("list pages with the cursor, and delete takes one key or many", async () => {
      const { b, prefix } = make();
      const keys = Array.from({ length: 7 }, (_, i) => `${prefix}list/k${i}`);
      for (const k of keys) await b.put(k, k);
      const seen: string[] = [];
      let cursor: string | undefined;
      let pages = 0;
      do {
        const page = await b.list({ prefix: `${prefix}list/`, limit: 3, cursor });
        pages++;
        for (const o of page.objects) {
          seen.push(o.key);
          expect(o.size).toBe(o.key.length);
          expect(o.uploaded.getTime()).toBeGreaterThan(Date.now() - 600_000);
        }
        cursor = page.truncated ? page.cursor : undefined;
      } while (cursor);
      expect(seen).toEqual(keys);
      expect(pages).toBe(3);
      await b.delete(keys[0]);
      await b.delete(keys.slice(1, 2));
      await b.delete(keys.slice(2));
      await b.delete([`${prefix}list/not-there`, `${prefix}list/nor-this`]);
      await b.delete(`${prefix}list/not-there`);
      expect((await b.list({ prefix: `${prefix}list/` })).objects).toEqual([]);
    });

    it("a multipart upload joins its parts; an aborted one leaves nothing", async () => {
      const { b, prefix } = make();
      const key = `${prefix}big.tar`;
      const up = await b.createMultipartUpload(key, { httpMetadata: { contentType: "application/x-tar" } });
      const p1 = new Uint8Array(5 * 2 ** 20).fill(65);
      const p2 = text("tail");
      const parts = [await up.uploadPart(1, p1), await up.uploadPart(2, p2)];
      const done = await up.complete(parts);
      expect(done.size).toBe(p1.byteLength + 4);
      const head = await b.head(key);
      expect(head?.httpMetadata?.contentType).toBe("application/x-tar");
      expect(await (await b.get(key, { range: { offset: p1.byteLength - 2, length: 6 } }))?.text()).toBe("AAtail");
      await b.delete(key);

      const other = await b.createMultipartUpload(`${prefix}aborted.tar`);
      await other.uploadPart(1, text("x"));
      await other.abort();
      expect(await b.head(`${prefix}aborted.tar`)).toBeNull();
    });

    it("an upload resumed by its id (a later slice of an export) goes on with the same upload, and can abort it", async () => {
      const { b, prefix } = make();
      const key = `${prefix}resumed.tar`;
      const first = await b.createMultipartUpload(key, { httpMetadata: { contentType: "application/x-tar" } });
      const p1 = new Uint8Array(5 * 2 ** 20).fill(66);
      const part1 = await first.uploadPart(1, p1);
      // A new invocation knows only the key and the upload id.
      const later = b.resumeMultipartUpload(key, first.uploadId);
      expect(later.uploadId).toBe(first.uploadId);
      expect(later.key).toBe(key);
      const part2 = await later.uploadPart(2, text("end"));
      const done = await later.complete([part1, part2]);
      expect(done.size).toBe(p1.byteLength + 3);
      expect(await (await b.get(key, { range: { offset: p1.byteLength - 1, length: 4 } }))?.text()).toBe("Bend");
      await b.delete(key);

      const other = await b.createMultipartUpload(`${prefix}resumed-aborted.tar`);
      await other.uploadPart(1, text("x"));
      await b.resumeMultipartUpload(`${prefix}resumed-aborted.tar`, other.uploadId).abort();
      expect(await b.head(`${prefix}resumed-aborted.tar`)).toBeNull();
    });
  });
}

suite("S3Bucket on a fake S3", () => {
  const s3 = fakeS3();
  return { b: new S3Bucket(config, s3.fetcher as typeof fetch), prefix: "" };
});

const live = process.env.FILES_S3_TEST_ENDPOINT;
if (live) {
  suite(`S3Bucket on ${live}`, () => ({
    b: new S3Bucket({
      endpoint: live,
      bucket: process.env.FILES_S3_TEST_BUCKET ?? "plugboard-files",
      region: process.env.FILES_S3_TEST_REGION ?? "garage",
      accessKeyId: process.env.FILES_S3_TEST_ACCESS_KEY_ID ?? "",
      secretAccessKey: process.env.FILES_S3_TEST_SECRET_ACCESS_KEY ?? "",
    }),
    prefix: `test-${crypto.randomUUID()}/`,
  }));
}

describe("S3Bucket errors", () => {
  it("a refused request throws with the store's message", async () => {
    const b = new S3Bucket(config, (async () => xml("<Error><Code>AccessDenied</Code><Message>Forbidden by test</Message></Error>", 403)) as typeof fetch);
    await expect(b.put("k", "v")).rejects.toThrow(/Forbidden by test/);
    await expect(b.get("k")).rejects.toBeInstanceOf(S3BucketError);
    await expect(b.list()).rejects.toThrow(/Forbidden/);
  });

  it("a store that does not answer throws", async () => {
    const b = new S3Bucket(config, (async () => {
      throw new TypeError("connection refused");
    }) as typeof fetch);
    await expect(b.head("k")).rejects.toThrow(/did not answer.*connection refused/);
  });

  it("an error inside a 200 answer of a multipart completion throws", async () => {
    const s3 = fakeS3();
    const b = new S3Bucket(config, (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      if (req.method === "POST" && new URL(req.url).searchParams.has("uploadId")) return xml("<Error><Code>InternalError</Code><Message>Try again</Message></Error>");
      return s3.fetcher(input, init);
    }) as typeof fetch);
    const up = await b.createMultipartUpload("k");
    const part = await up.uploadPart(1, new Uint8Array(3));
    await expect(up.complete([part])).rejects.toThrow(/Try again/);
  });

  it("a key with a segment of dots is refused, so it cannot reach another key", async () => {
    const s3 = fakeS3();
    const b = new S3Bucket(config, s3.fetcher as typeof fetch);
    await expect(b.put("t/selfhost/w/f/..", "v")).rejects.toBeInstanceOf(S3BucketError);
    await expect(b.head("t/./x")).rejects.toThrow(/segment of dots/);
    expect(s3.log).toHaveLength(0);
  });

  it("a failed delete of many keys throws", async () => {
    const b = new S3Bucket(config, (async () => xml("<DeleteResult><Error><Key>a</Key><Code>AccessDenied</Code><Message>No</Message></Error></DeleteResult>")) as typeof fetch);
    await expect(b.delete(["a", "b"])).rejects.toThrow(/a No/);
  });
});

describe("the settings of the files bucket", () => {
  const env = (e: Record<string, string>) => ({ MODE: "selfhost", ...e }) as unknown as Env;
  const all = { FILES_S3_ENDPOINT: "http://garage:3900", FILES_S3_BUCKET: "plugboard-files", FILES_S3_ACCESS_KEY_ID: "GK1", FILES_S3_SECRET_ACCESS_KEY: "s" };

  it("no endpoint: no store, and the R2 binding stays", () => {
    const files = {} as R2Bucket;
    expect(s3BucketConfig({})).toBeNull();
    expect(withFileStore({ ...env({}), FILES: files }).FILES).toBe(files);
  });

  it("an endpoint without the other values is an error", () => {
    expect(() => s3BucketConfig({ FILES_S3_ENDPOINT: "http://garage:3900", FILES_S3_BUCKET: "b" })).toThrow(/FILES_S3_ACCESS_KEY_ID, FILES_S3_SECRET_ACCESS_KEY are not/);
  });

  it("an endpoint puts the S3 store in place of FILES, on a self-hosted server only", () => {
    const files = {} as R2Bucket;
    const out = withFileStore({ ...env(all), FILES: files, TENANT: "ns" as unknown as Env["TENANT"] });
    expect(out.FILES).toBeInstanceOf(S3Bucket);
    expect(out.TENANT).toBe("ns");
    expect(out.MODE).toBe("selfhost");
    const hosted = { ...env(all), MODE: "saas", FILES: files };
    expect(withFileStore(hosted).FILES).toBe(files);
  });
});
