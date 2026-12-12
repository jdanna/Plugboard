/** The app Worker's part of the board cache (boardCache/index.ts): a TenantDO answer that names a cached copy becomes a
 *  normal `rows/query` answer. The Worker reads the copy from the files bucket, leaves out the lines of the changed rows,
 *  adds their new versions, and streams `{"rows":[…],"total":N,"limit":L,"offset":0}` to the client.
 *
 *  The Worker acts only on the header of the TenantDO's own answer (it drops every `x-tsaas-*` header a client sends),
 *  and reads only a key under the tenant's own `board-cache/` prefix. */
import { CACHE_HEADER, FORMAT, SOURCE_HEADER } from "./index";

/** The TenantDO's answer when it names a copy. `total`: the rows of the merged answer (absent from an older TenantDO). */
export interface Delta {
  skip: string[];
  rows: unknown[];
  total?: number;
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

/** The largest request body that the Worker reads into memory to merge an answer. A row query is small. */
export const MERGE_BODY_BYTES = 1024 * 1024;

/** How the Worker sends a request on: `merge` (the body is read first, so the request can go again without the copy),
 *  `stream` (a mergeable path whose body has no `Content-Length` or a larger one: it goes on as a stream, without the
 *  board cache), or `plain` (no mergeable path). The Worker reads no body before the TenantDO checks the request,
 *  except a small one that it knows the length of. */
export function mergeMode(method: string, pathname: string, contentLength: string | null, hasBody: boolean): "merge" | "stream" | "plain" {
  if (!mergeable(method, pathname)) return "plain";
  if (method === "GET" || !hasBody) return "merge";
  const length = Number(contentLength ?? NaN);
  return contentLength !== null && contentLength.trim() !== "" && Number.isFinite(length) && length >= 0 && length <= MERGE_BODY_BYTES ? "merge" : "stream";
}

const PREFIX = new TextEncoder().encode('{"id":"');
const NEWLINE = 0x0a, QUOTE = 0x22, COMMA = 0x2c;
/** The size of the pieces the merge reads the copy in. Each piece costs a little JavaScript, so fewer is cheaper. */
const PIECE = 1 << 20;

/** The id of the line `bytes[from, to)`: each line starts with `{"id":"<id>"`, after the comma of every line but the
 *  first (copyText). Ids are ASCII (UUIDs). */
function lineId(bytes: Uint8Array, from: number, to: number): string {
  if (bytes[from] === COMMA) from++;
  if (to - from < PREFIX.length) throw new Error("board cache: a line without an id");
  for (let i = 0; i < PREFIX.length; i++) if (bytes[from + i] !== PREFIX[i]) throw new Error("board cache: a line without an id");
  const start = from + PREFIX.length;
  let end = start;
  while (end < to && bytes[end] !== QUOTE) end++;
  if (end >= to) throw new Error("board cache: a line without an id");
  return String.fromCharCode(...bytes.subarray(start, end));
}

/** A reader of the copy in pieces of about PIECE bytes: the runtime's `readAtLeast` (Workers, workerd) or a BYOB read
 *  where the stream has them, else small reads joined together. */
function pieces(copy: ReadableStream<Uint8Array>): { next(): Promise<Uint8Array | null>; cancel(reason?: unknown): Promise<void> } {
  let byob: (ReadableStreamBYOBReader & { readAtLeast?: (min: number, view: Uint8Array) => Promise<ReadableStreamReadResult<Uint8Array>> }) | null = null;
  try {
    byob = copy.getReader({ mode: "byob" });
  } catch {
    byob = null;
  }
  if (byob) {
    const r = byob;
    return {
      async next() {
        if (r.readAtLeast) {
          const { value, done } = await r.readAtLeast(PIECE, new Uint8Array(PIECE));
          return value && value.length ? value : done ? null : new Uint8Array(0);
        }
        const { value, done } = await r.read(new Uint8Array(PIECE));
        return value && value.length ? value : done ? null : new Uint8Array(0);
      },
      cancel: (reason) => r.cancel(reason),
    };
  }
  const r = copy.getReader();
  return {
    async next() {
      const parts: Uint8Array[] = [];
      let size = 0;
      while (size < PIECE) {
        const { value, done } = await r.read();
        if (done) break;
        parts.push(value);
        size += value.length;
      }
      if (!parts.length) return null;
      if (parts.length === 1) return parts[0];
      const out = new Uint8Array(size);
      let at = 0;
      for (const p of parts) {
        out.set(p, at);
        at += p.length;
      }
      return out;
    },
    cancel: (reason) => r.cancel(reason),
  };
}

/** The merged answer as a stream of bytes: the lines of `copy` whose ids are not in `delta.skip`, then `delta.rows`.
 *  The copy is a JSON array's content already (copyText: a comma before every line but the first), so kept lines pass on
 *  as they are.
 *  - Nothing to skip and a known total: the runtime streams the copy itself (`pipeTo`); no JavaScript touches its bytes.
 *  - Else the copy is read in large pieces, and each run of kept lines goes out as one slice of a piece. Only the first
 *    kept line can need a change: the comma in front of it goes. */
export function mergeStream(copy: ReadableStream<Uint8Array>, delta: Delta): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  const rowsText = delta.rows.map((r) => JSON.stringify(r)).join(",");
  const end = (total: number, after: boolean) =>
    enc.encode(`${rowsText ? (after ? "," : "") + rowsText : ""}],"total":${total},"limit":${delta.limit},"offset":${delta.offset}}`);
  if (!delta.skip.length && !delta.rows.length && delta.total !== undefined) return piped(copy, enc.encode('{"rows":['), end(delta.total, false));

  const skip = new Set(delta.skip);
  const reader = pieces(copy);
  /** The start of a line that the last piece did not end. */
  let rest: Uint8Array = new Uint8Array(0);
  let count = 0;
  let started = false;
  let done = false;

  /** The runs of kept lines of `bytes` (whole lines only; the part after the last newline goes to `rest`). `last`: the
   *  end of the copy, where a line needs no newline. */
  const runs = (bytes: Uint8Array, last: boolean): Uint8Array[] => {
    const out: Uint8Array[] = [];
    let run = -1;
    let from = 0;
    const close = (to: number) => {
      if (run >= 0 && to > run) out.push(bytes.subarray(run, to));
      run = -1;
    };
    for (;;) {
      let to = bytes.indexOf(NEWLINE, from);
      if (to < 0) {
        if (!last) break;
        to = bytes.length;
      }
      if (to > from) {
        if (skip.has(lineId(bytes, from, to))) close(from);
        else {
          if (run < 0) {
            run = from;
            // The first kept line of the answer must not keep the comma that a skipped first line needed.
            if (count === 0 && bytes[from] === COMMA) run++;
          }
          count++;
        }
      }
      from = Math.min(to + 1, bytes.length);
      if (from >= bytes.length) break;
    }
    close(from);
    rest = from < bytes.length ? bytes.slice(from) : new Uint8Array(0);
    return out;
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
          const piece = await reader.next();
          if (!piece) {
            for (const r of rest.length ? runs(rest, true) : []) controller.enqueue(r);
            controller.enqueue(end(delta.total ?? count + delta.rows.length, count > 0));
            done = true;
            break;
          }
          if (!piece.length) continue;
          let bytes = piece;
          if (rest.length) {
            bytes = new Uint8Array(rest.length + piece.length);
            bytes.set(rest);
            bytes.set(piece, rest.length);
          }
          for (const r of runs(bytes, false)) {
            controller.enqueue(r);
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

/** `head`, the whole of `body`, then `tail`, streamed by the runtime: in Workers both ends are the runtime's own streams,
 *  so `pipeTo` moves the bytes without JavaScript. */
function piped(body: ReadableStream<Uint8Array>, head: Uint8Array, tail: Uint8Array): ReadableStream<Uint8Array> {
  const Identity = (globalThis as { IdentityTransformStream?: typeof TransformStream }).IdentityTransformStream ?? TransformStream;
  const { readable, writable } = new Identity() as TransformStream<Uint8Array, Uint8Array>;
  void (async () => {
    try {
      let w = writable.getWriter();
      await w.write(head);
      w.releaseLock();
      await body.pipeTo(writable, { preventClose: true });
      w = writable.getWriter();
      await w.write(tail);
      await w.close();
    } catch (e) {
      await writable.abort(e).catch(() => undefined);
    }
  })();
  return readable;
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
