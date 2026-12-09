/** A self-hosted server on plain workerd reads the whole request body before its answer goes out (src/selfhost/drain.ts):
 *  an early answer must not reach the client as a broken connection. */
import { describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import { drainBodies } from "../src/selfhost/drain";

/** A request body of `chunks` chunks of `size` bytes that counts what was read from it. */
function counted(chunks: number, size: number, failAt?: number) {
  const seen = { bytes: 0, done: false };
  let n = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (failAt !== undefined && n === failAt) {
        controller.error(new Error("client went away"));
        return;
      }
      if (n++ >= chunks) {
        seen.done = true;
        controller.close();
        return;
      }
      seen.bytes += size;
      controller.enqueue(new Uint8Array(size).fill(n));
    },
  });
  return { body, seen };
}

const env = {} as Env;
const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
const request = (body: ReadableStream<Uint8Array> | null, length?: number) =>
  new Request("http://app/api/v1/files/raw", { method: body ? "PUT" : "GET", body, headers: length !== undefined ? { "content-length": String(length) } : {}, duplex: "half" } as RequestInit);

describe("the whole request body is read before the answer", () => {
  it("an answer that does not read the body still waits until the body is read whole", async () => {
    const { body, seen } = counted(20, 64 * 1024);
    const worker = drainBodies({ fetch: async () => new Response("refused", { status: 409 }) });
    const res = await worker.fetch!(request(body) as Request<unknown, IncomingRequestCfProperties>, env, ctx);
    expect(res.status).toBe(409);
    expect(await res.text()).toBe("refused");
    expect(seen.done).toBe(true);
    expect(seen.bytes).toBe(20 * 64 * 1024);
  });

  it("an answer that reads part of the body, then answers: the rest is read and dropped", async () => {
    const { body, seen } = counted(10, 1000);
    const worker = drainBodies({
      fetch: async (req) => {
        const reader = req.body!.getReader();
        await reader.read();
        reader.releaseLock();
        return new Response(null, { status: 413 });
      },
    });
    const res = await worker.fetch!(request(body) as Request<unknown, IncomingRequestCfProperties>, env, ctx);
    expect(res.status).toBe(413);
    expect(seen.done).toBe(true);
  });

  it("a receiver that reads the body gets every byte, and the headers", async () => {
    const { body } = counted(5, 3000);
    const worker = drainBodies({
      fetch: async (req) => new Response(`${req.headers.get("content-length")} ${(await req.arrayBuffer()).byteLength}`),
    });
    const res = await worker.fetch!(request(body, 15000) as Request<unknown, IncomingRequestCfProperties>, env, ctx);
    expect(await res.text()).toBe("15000 15000");
  });

  it("a client that goes away: the receiver gets an error", async () => {
    const { body } = counted(10, 1000, 3);
    const worker = drainBodies({
      fetch: async (req) => {
        try {
          await req.arrayBuffer();
          return new Response("whole");
        } catch {
          return new Response("broken", { status: 422 });
        }
      },
    });
    const res = await worker.fetch!(request(body) as Request<unknown, IncomingRequestCfProperties>, env, ctx);
    expect(await res.text()).toBe("broken");
  });

  it("a request without a body goes through as it is", async () => {
    const worker = drainBodies({ fetch: async (req) => new Response(req.method) });
    const req = request(null);
    expect(await (await worker.fetch!(req as Request<unknown, IncomingRequestCfProperties>, env, ctx)).text()).toBe("GET");
  });

  it("an answer that fails still lets the error out", async () => {
    const { body } = counted(3, 10);
    const worker = drainBodies({
      fetch: async () => {
        throw new Error("boom");
      },
    });
    await expect(worker.fetch!(request(body) as Request<unknown, IncomingRequestCfProperties>, env, ctx)).rejects.toThrow("boom");
  });
});
