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

/** Whether the Worker may merge the answer of this request: `POST /api/v1/boards/<id>/rows/query`. */
export function mergeable(method: string, pathname: string): boolean {
  return method === "POST" && ROWS_QUERY.test(pathname);
}

/** The id of a line of a copy: each line starts with `{"id":"<id>"`. */
function lineId(line: string): string | null {
  if (!line.startsWith('{"id":"')) return null;
  const end = line.indexOf('"', 7);
  return end < 0 ? null : line.slice(7, end);
}

/** The merged answer as a stream of bytes: the lines of `copy` whose ids are not in `delta.skip`, then `delta.rows`. */
export function mergeStream(copy: ReadableStream<Uint8Array>, delta: Delta): ReadableStream<Uint8Array> {
  const skip = new Set(delta.skip);
  const enc = new TextEncoder();
  const reader = copy.pipeThrough(new TextDecoderStream()).getReader();
  let rest = "";
  let count = 0;
  let started = false;
  let done = false;
  const take = (line: string, out: string[]) => {
    if (!line) return;
    const id = lineId(line);
    if (id === null) throw new Error("board cache: a line without an id");
    if (skip.has(id)) return;
    out.push(count++ ? "," + line : line);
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
        const out: string[] = [];
        while (!done && !out.length) {
          const { value, done: end } = await reader.read();
          if (end) {
            take(rest, out);
            rest = "";
            for (const r of delta.rows) out.push((count++ ? "," : "") + JSON.stringify(r));
            out.push(`],"total":${count},"limit":${delta.limit},"offset":${delta.offset}}`);
            done = true;
            break;
          }
          const lines = (rest + value).split("\n");
          rest = lines.pop() ?? "";
          for (const l of lines) take(l, out);
        }
        if (out.length) controller.enqueue(enc.encode(out.join("")));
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
