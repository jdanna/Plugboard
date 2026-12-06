/** An S3-compatible bucket as the place a self-hosted server keeps its snapshots: AWS S3, Cloudflare R2, Backblaze B2's
 *  S3 endpoint, Wasabi, MinIO. Requests are path-style (`<endpoint>/<bucket>/<key>`), which all of them accept, and are
 *  signed with aws4fetch. */
import { AwsClient } from "aws4fetch";
import type { ObjectStore } from "../../backups/sources";

export interface S3Config {
  endpoint: string;
  bucket: string;
  /** A folder inside the bucket, or "". */
  path?: string;
  region?: string;
}

export interface S3Secrets {
  access_key_id: string;
  secret_access_key: string;
}

export class StoreError extends Error {}

const unescape = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
const escape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const tag = (xml: string, name: string): string | null => {
  const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(xml);
  return m ? unescape(m[1]) : null;
};

/** A store that also takes writes: the snapshot runner copies an archive to it a part at a time. */
export interface WritableStore extends ObjectStore {
  put(key: string, body: Uint8Array | string, contentType?: string): Promise<void>;
  /** A large object, written in parts of the same size (the last aside), each at least 5 MiB. */
  upload(key: string, contentType?: string): Promise<{ part(data: Uint8Array): Promise<void>; finish(): Promise<void>; abort(): Promise<void> }>;
  delete(keys: string[]): Promise<void>;
  /** Ends a connection the store holds (SFTP). */
  close?(): void | Promise<void>;
}

export function s3Store(config: S3Config, secrets: S3Secrets, fetcher: typeof fetch = fetch): WritableStore {
  const client = new AwsClient({ accessKeyId: secrets.access_key_id, secretAccessKey: secrets.secret_access_key, service: "s3", region: config.region || "auto" });
  const base = `${config.endpoint.replace(/\/+$/, "")}/${encodeURIComponent(config.bucket)}`;
  const root = (config.path ?? "").replace(/^\/+|\/+$/g, "");
  const full = (key: string) => (root ? `${root}/${key}` : key);
  const url = (key: string, query = "") => `${base}/${full(key).split("/").map(encodeURIComponent).join("/")}${query}`;

  async function send(target: string, init: RequestInit, what: string, okStatus: number[] = []): Promise<Response> {
    let res: Response;
    try {
      res = await fetcher(await client.sign(target, init));
    } catch (e) {
      throw new StoreError(`${what}: the storage did not answer (${e instanceof Error ? e.message : String(e)})`);
    }
    if (res.ok || okStatus.includes(res.status)) return res;
    const text = await res.text().catch(() => "");
    throw new StoreError(`${what}: ${tag(text, "Message") ?? tag(text, "Code") ?? `the storage answered ${res.status}`}`);
  }

  return {
    async list(prefix) {
      const out: { key: string; size: number }[] = [];
      let token: string | null = null;
      do {
        const q = new URLSearchParams({ "list-type": "2", prefix: full(prefix), "max-keys": "1000" });
        if (token) q.set("continuation-token", token);
        const xml = await (await send(`${base}?${q}`, { method: "GET" }, "Listing the backups")).text();
        for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
          const key = tag(m[1], "Key") ?? "";
          out.push({ key: root ? key.slice(root.length + 1) : key, size: Number(tag(m[1], "Size") ?? 0) });
        }
        token = tag(xml, "IsTruncated") === "true" ? tag(xml, "NextContinuationToken") : null;
      } while (token);
      return out;
    },
    async range(key, offset, length) {
      const res = await send(url(key), { method: "GET", headers: { Range: `bytes=${offset}-${offset + length - 1}` } }, "Reading the backup");
      return new Uint8Array(await res.arrayBuffer());
    },
    async json<T>(key: string) {
      const res = await send(url(key), { method: "GET" }, "Reading the backup", [404]);
      return res.status === 404 ? null : ((await res.json()) as T);
    },
    async put(key, body, contentType = "application/octet-stream") {
      await send(url(key), { method: "PUT", body, headers: { "Content-Type": contentType } }, "Writing to the storage");
    },
    async upload(key, contentType = "application/x-tar") {
      const started = await (await send(url(key, "?uploads"), { method: "POST", headers: { "Content-Type": contentType } }, "Starting the upload")).text();
      const id = tag(started, "UploadId");
      if (!id) throw new StoreError("Starting the upload: the storage gave no upload id");
      const q = `uploadId=${encodeURIComponent(id)}`;
      const etags: string[] = [];
      return {
        async part(data) {
          const res = await send(url(key, `?partNumber=${etags.length + 1}&${q}`), { method: "PUT", body: data }, "Uploading the backup");
          etags.push(res.headers.get("ETag") ?? "");
        },
        async finish() {
          const xml = `<CompleteMultipartUpload>${etags.map((e, i) => `<Part><PartNumber>${i + 1}</PartNumber><ETag>${escape(e)}</ETag></Part>`).join("")}</CompleteMultipartUpload>`;
          const res = await send(url(key, `?${q}`), { method: "POST", body: xml, headers: { "Content-Type": "application/xml" } }, "Finishing the upload");
          // S3 can answer 200 with an error in the body.
          const text = await res.text();
          if (/<Error>/.test(text)) throw new StoreError(`Finishing the upload: ${tag(text, "Message") ?? "the storage refused it"}`);
        },
        async abort() {
          await send(url(key, `?${q}`), { method: "DELETE" }, "Stopping the upload", [404]).catch(() => undefined);
        },
      };
    },
    async delete(keys) {
      for (const key of keys) await send(url(key), { method: "DELETE" }, "Deleting an old backup", [404]);
    },
  };
}
