/** An R2 bucket in memory, for tests of the export and of restores: put, get (also a range), head, list by prefix, delete,
 *  and multipart uploads. */
export interface FakeObject {
  data: Uint8Array;
  contentType?: string;
  uploaded: Date;
}

async function bytesOf(value: unknown): Promise<Uint8Array> {
  if (typeof value === "string") return new TextEncoder().encode(value);
  if (value instanceof Uint8Array) return value.slice();
  if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0));
  return new Uint8Array(await new Response(value as ReadableStream).arrayBuffer());
}

export function bucket() {
  const objects = new Map<string, FakeObject>();
  const contentTypes = new Map<string, string | undefined>();
  const view = (key: string, o: FakeObject, data = o.data) => ({
    key,
    size: o.data.byteLength,
    uploaded: o.uploaded,
    httpMetadata: o.contentType ? { contentType: o.contentType } : undefined,
    text: async () => new TextDecoder().decode(data),
    json: async () => JSON.parse(new TextDecoder().decode(data)),
    arrayBuffer: async () => data.slice().buffer,
    get body() {
      return new Blob([data.slice()]).stream();
    },
  });
  return {
    objects,
    /** Counts the range reads, to prove that a restore does not read a whole archive. */
    rangeReads: 0,
    async get(key: string, opts?: { range?: { offset: number; length: number } }) {
      const o = objects.get(key);
      if (!o) return null;
      if (!opts?.range) return view(key, o);
      this.rangeReads++;
      return view(key, o, o.data.subarray(opts.range.offset, opts.range.offset + opts.range.length));
    },
    async head(key: string) {
      const o = objects.get(key);
      return o ? view(key, o) : null;
    },
    async put(key: string, value: unknown, opts?: { httpMetadata?: { contentType?: string } }) {
      objects.set(key, { data: await bytesOf(value), contentType: opts?.httpMetadata?.contentType, uploaded: new Date() });
    },
    async list({ prefix, limit = 1000 }: { prefix: string; limit?: number; cursor?: string }) {
      const keys = [...objects.keys()].filter((k) => k.startsWith(prefix)).sort();
      return { objects: keys.slice(0, limit).map((key) => view(key, objects.get(key)!)), truncated: keys.length > limit, cursor: undefined };
    },
    async delete(keys: string | string[]) {
      for (const k of Array.isArray(keys) ? keys : [keys]) objects.delete(k);
    },
    /** Multipart uploads by id: started, aborted, completed. */
    uploads: new Map<string, { key: string; parts: Uint8Array[]; state: "open" | "aborted" | "done" }>(),
    multipartStarted: 0,
    async createMultipartUpload(key: string, opts?: { httpMetadata?: { contentType?: string } }) {
      this.multipartStarted++;
      const uploadId = `up-${this.multipartStarted}-${Math.random().toString(36).slice(2, 8)}`;
      this.uploads.set(uploadId, { key, parts: [], state: "open" });
      contentTypes.set(uploadId, opts?.httpMetadata?.contentType);
      return this.resumeMultipartUpload(key, uploadId);
    },
    resumeMultipartUpload(key: string, uploadId: string) {
      const up = this.uploads.get(uploadId);
      if (!up || up.key !== key) throw new Error(`No upload ${uploadId} for ${key}`);
      return {
        key,
        uploadId,
        async uploadPart(n: number, data: Uint8Array) {
          if (up.state !== "open") throw new Error("The upload is not open");
          up.parts[n - 1] = data.slice();
          return { partNumber: n, etag: String(n) };
        },
        async complete(list?: { partNumber: number }[]) {
          if (up.state !== "open") throw new Error("The upload is not open");
          const parts = list ? list.map((p) => up.parts[p.partNumber - 1]) : up.parts;
          const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
          let at = 0;
          for (const p of parts) {
            all.set(p, at);
            at += p.length;
          }
          up.state = "done";
          objects.set(key, { data: all, contentType: contentTypes.get(uploadId), uploaded: new Date() });
        },
        async abort() {
          if (up.state === "open") up.state = "aborted";
        },
      };
    },
  };
}

export type FakeBucket = ReturnType<typeof bucket>;
