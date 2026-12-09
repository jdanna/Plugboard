/** A self-hosted server on plain workerd (src/selfhost.ts): the whole request body is read before the answer goes out.
 *
 *  An API route can answer before it reads the body (a refused upload: 409, 413, 422). workerd then sends the answer and
 *  closes the connection while the client, or Caddy in front of it, still sends the body. Caddy gets a broken pipe and
 *  gives the client 502 in place of the answer. `wrangler dev` read every body in its proxy first, so this did not
 *  happen there. Here the Worker passes the body on through a stream of its own. When the answer is ready, the rest of
 *  the body is read and dropped, and then the answer goes out. */
import type { Env } from "../env";

type Fetch = NonNullable<ExportedHandler<Env>["fetch"]>;

/** A stream for the body: of a known length when the request says it (R2 and S3 need that), else of any length. */
function passThrough(request: Request): ReadableWritablePair<Uint8Array, Uint8Array> {
  const header = request.headers.get("content-length");
  const length = header === null ? NaN : Number(header);
  if (Number.isSafeInteger(length) && length >= 0 && typeof FixedLengthStream === "function") return new FixedLengthStream(length);
  return new TransformStream<Uint8Array, Uint8Array>();
}

export function drainBodies(worker: ExportedHandler<Env>): ExportedHandler<Env> {
  const inner = worker.fetch as Fetch;
  const fetch: Fetch = async (request, env, ctx) => {
    if (!request.body) return inner(request, env, ctx);
    const pass = passThrough(request);
    const writer = pass.writable.getWriter();
    const reader = request.body.getReader();
    /** False once the receiver stopped reading: the rest of the body is read and dropped. */
    let forward = true;
    const pump = (async () => {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (forward) await writer.write(value).catch(() => (forward = false));
        }
        if (forward) await writer.close().catch(() => undefined);
      } catch (e) {
        // The client went away: the receiver gets the error, as it would from the request itself.
        forward = false;
        await writer.abort(e).catch(() => undefined);
      }
    })();
    let res: Response;
    try {
      // `duplex` is for Node's Request (the tests); workerd ignores it.
      const init = { body: pass.readable as ReadableStream, duplex: "half" } as RequestInit;
      res = await inner(new Request(request, init) as Parameters<Fetch>[0], env, ctx);
    } finally {
      // The answer is ready (or failed): a write that waits for a reader that will never come ends now.
      if (forward) {
        forward = false;
        writer.abort(new Error("answered")).catch(() => undefined);
      }
    }
    await pump;
    return res;
  };
  return { ...worker, fetch };
}
