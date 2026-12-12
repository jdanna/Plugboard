/** The app Worker reads the body of a mergeable row query into memory only when it is small and has a known length
 *  (src/boardCache/merge.ts `mergeMode`, src/worker.ts). Any other body goes on as a stream, without the board cache. */
import { describe, expect, it } from "vitest";
import { MERGE_BODY_BYTES, mergeMode } from "../src/boardCache/merge";
import { TENANT_HEADERS, type Env } from "../src/env";
import { type Router, makeWorker } from "../src/worker";

const B = "11111111-2222-3333-4444-555555555555";
const QUERY = `/api/v1/boards/${B}/rows/query`;

describe("the merge mode of a request", () => {
  it("merges a small body with a known length, and a GET", () => {
    expect(mergeMode("POST", QUERY, "120", true)).toBe("merge");
    expect(mergeMode("POST", QUERY, String(MERGE_BODY_BYTES), true)).toBe("merge");
    expect(mergeMode("POST", QUERY, null, false)).toBe("merge");
    expect(mergeMode("GET", `/api/v1/boards/${B}/rows`, null, false)).toBe("merge");
  });

  it("streams a large body and one without a length", () => {
    expect(mergeMode("POST", QUERY, String(2 * 1024 * 1024), true)).toBe("stream");
    expect(mergeMode("POST", QUERY, String(MERGE_BODY_BYTES + 1), true)).toBe("stream");
    expect(mergeMode("POST", QUERY, null, true)).toBe("stream");
    expect(mergeMode("POST", QUERY, "", true)).toBe("stream");
    expect(mergeMode("POST", QUERY, "abc", true)).toBe("stream");
  });

  it("is plain for every other path", () => {
    expect(mergeMode("POST", `/api/v1/boards/${B}/rows`, "10", true)).toBe("plain");
    expect(mergeMode("GET", "/api/v1/me", null, false)).toBe("plain");
  });
});

describe("the Worker with a large row query", () => {
  it("passes the body on as a stream and asks for no cached copy", async () => {
    let got: Request | undefined;
    const stub = { fetch: async (r: Request) => ((got = r), new Response("{}", { status: 200 })) };
    const env = { MODE: "saas", TENANT: { idFromName: (n: string) => n, get: () => stub } } as unknown as Env;
    const router: Router = { resolve: async () => ({ slug: "acme", route: { id: "t1", status: "active" } }) };
    const worker = makeWorker(router);
    const big = new Uint8Array(2 * 1024 * 1024);
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        if (pulled >= big.length) return c.close();
        c.enqueue(big.subarray(pulled, pulled + 65536));
        pulled += 65536;
      },
    });
    const req = new Request(`https://acme.plugboard.cc${QUERY}`, {
      method: "POST", body, headers: { "content-type": "application/json", "content-length": String(big.length), [TENANT_HEADERS.noBoardCache]: "0" },
      duplex: "half",
    } as RequestInit);
    const res = await worker.fetch!(req as never, env, {} as ExecutionContext);
    expect(res.status).toBe(200);
    expect(got!.headers.get(TENANT_HEADERS.noBoardCache)).toBe("1");
    // The Worker did not read the body: the TenantDO gets the stream.
    expect(pulled).toBeLessThan(big.length);
    expect(got!.body).not.toBeNull();
  });
});
