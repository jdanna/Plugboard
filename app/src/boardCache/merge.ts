/** The app Worker's part of the board cache (boardCache/index.ts): a TenantDO answer that names a cached copy becomes a
 *  normal `rows/query` answer. The Worker reads the copy from the files bucket, leaves out the lines of the changed rows,
 *  adds their new versions, and streams `{"rows":[…],"total":N,"limit":L,"offset":0}` to the client.
 *
 *  The Worker acts only on the header of the TenantDO's own answer (it drops every `x-tsaas-*` header a client sends),
 *  and reads only a key under the tenant's own `board-cache/` prefix. */
import { CACHE_HEADER, FORMAT, SOURCE_HEADER } from "./index";

/** The TenantDO's answer when it names a copy. */
export interface Delta {
  skip: string[];
  rows: unknown[];
  limit: number;
  offset: number;
}

const ROWS_QUERY = /^\/api\/v1\/boards\/[0-9a-fA-F-]{36}\/rows\/query$/;
const ROWS_LIST = /^\/api\/v1\/boards\/[0-9a-fA-F-]{36}\/rows$/;

/** Whether the Worker may merge the answer of this request: `POST /api/v1/boards/<id>/rows/query` (the board page, the
 *  API) or `GET /api/v1/boards/<id>/rows` (the API). */
export function mergeable(method: string, pathname: string): boolean {
  return (method === "POST" && ROWS_QUERY.test(pathname)) || (method === "GET" && ROWS_LIST.test(pathname));
}

const PREFIX = new TextEncoder().encode('{"id":"');
const NEWLINE = 0x0a, QUOTE = 0x22, COMMA = 0x2c;

/** The id of the line `bytes[from, to)`: each line starts with `{"id":"<id>"`. Ids are ASCII (UUIDs). */
function lineId(bytes: Uint8Array, from: number, to: number): string {
  if (to - from < PREFIX.length) throw new Error("board cache: a line without an id");
  for (let i = 0; i < PREFIX.length; i++) if (bytes[from + i] !== PREFIX[i]) throw new Error("board cache: a line without an id");
  const start = from + PREFIX.length;
  let end = start;
  while (end < to && bytes[end] !== QUOTE) end++;
  if (end >= to) throw new Error("board cache: a line without an id");
  return String.fromCharCode(...bytes.subarray(start, end));
}

/** The merged answer as a stream of bytes: the lines of `copy` whose ids are not in `delta.skip`, then `delta.rows`.
 *  It works on the bytes: a line is copied as it is, with a comma in place of its newline. Text decoding and encoding of
 *  the whole copy would cost more CPU than the rest (a self-hosted server runs this on the TenantDO's thread). */
export function mergeStream(copy: ReadableStream<Uint8Array>, delta: Delta): ReadableStream<Uint8Array> {
  const skip = new Set(delta.skip);
  const enc = new TextEncoder();
  const reader = copy.getReader();
  /** The start of a line that the last chunk did not end. */
  let rest: Uint8Array = new Uint8Array(0);
  let count = 0;
  let started = false;
  let done = false;

  /** The whole lines of `bytes`, without the skipped ones, as one array; the part after the last newline goes to
   *  `rest`. `last`: the end of the copy, where a line needs no newline. */
  const lines = (bytes: Uint8Array, last: boolean): Uint8Array | null => {
    const out = new Uint8Array(bytes.length + 1);
    let n = 0;
    let from = 0;
    for (;;) {
      let to = bytes.indexOf(NEWLINE, from);
      if (to < 0) {
        if (!last) break;
        to = bytes.length;
      }
      if (to > from) {
        if (!skip.has(lineId(bytes, from, to))) {
          if (count++) out[n++] = COMMA;
          out.set(bytes.subarray(from, to), n);
          n += to - from;
        }
      }
      from = to + 1;
      if (from >= bytes.length) break;
    }
    rest = from < bytes.length ? bytes.slice(from) : new Uint8Array(0);
    return n ? out.subarray(0, n) : null;
  };

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        if (!started) {
          started = true;
          controller.enqueue(enc.encode('{"rows":['));
          return;
        }
        // A pull must enqueue something (or close): else the stream does not pull again and the reader waits for ever.
        let sent = false;
        while (!done && !sent) {
          const { value, done: end } = await reader.read();
          if (end) {
            const tail = rest.length ? lines(rest, true) : null;
            if (tail) controller.enqueue(tail);
            const more = delta.rows.map((r) => (count++ ? "," : "") + JSON.stringify(r)).join("");
            controller.enqueue(enc.encode(`${more}],"total":${count},"limit":${delta.limit},"offset":${delta.offset}}`));
            done = true;
            break;
          }
          let bytes = value;
          if (rest.length) {
            bytes = new Uint8Array(rest.length + value.length);
            bytes.set(rest);
            bytes.set(value, rest.length);
          }
          const out = lines(bytes, false);
          if (out) {
            controller.enqueue(out);
            sent = true;
          }
        }
        if (done) controller.close();
      } catch (e) {
        done = true;
        controller.error(e);
        await reader.cancel().catch(() => undefined);
      }
    },
    async cancel(reason) {
      await reader.cancel(reason).catch(() => undefined);
    },
  });
}

/** The merged answer for a TenantDO answer `res` with CACHE_HEADER, or the answer of `retry` (the TenantDO again, told
 *  not to use the copy) when the copy cannot be read. A key outside `prefix` is refused (500). */
export async function mergeAnswer(res: Response, files: R2Bucket, prefix: string, retry: () => Promise<Response>): Promise<Response> {
  const key = res.headers.get(CACHE_HEADER) ?? "";
  if (!key.startsWith(prefix) || key.includes("..")) {
    console.error("board cache: a key outside the tenant's prefix", key);
    await res.body?.cancel();
    return new Response(JSON.stringify({ detail: "Internal error" }), { status: 500, headers: { "content-type": "application/json" } });
  }
  let obj: R2ObjectBody | null = null;
  try {
    obj = await files.get(key);
  } catch (e) {
    console.error("board cache: reading the copy failed", e);
  }
  if (!obj || obj.customMetadata?.format !== FORMAT) {
    await obj?.body.cancel();
    await res.body?.cancel();
    return retry();
  }
  const delta = (await res.json()) as Delta;
  const headers = new Headers(res.headers);
  headers.delete(CACHE_HEADER);
  headers.delete("content-length");
  headers.set("content-type", "application/json");
  headers.set(SOURCE_HEADER, "cache");
  return new Response(mergeStream(obj.body, delta), { status: 200, headers });
}
