/** A self-hosted server (MODE=selfhost) serves nothing under the runtime's own paths (src/worker.ts `RUNTIME_PATH`):
 *  `wrangler dev` keeps local tools there. The hosted service is not changed. */
import { describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import { RUNTIME_PATH, type Router, makeWorker } from "../src/worker";

/** A router that records the paths it was asked about and ends each request with 418. */
function probe() {
  const seen: string[] = [];
  const router: Router = {
    async resolve(_env, url) {
      seen.push(url.pathname);
      return new Response("resolved", { status: 418 });
    },
  };
  const worker = makeWorker(router);
  const get = (mode: string, path: string) => worker.fetch!(new Request(`http://localhost${path}`) as never, { MODE: mode } as Env, {} as ExecutionContext);
  return { seen, get };
}

describe("the runtime's paths", () => {
  it("are /cdn-cgi/ and /__cf_local/, in any case and behind extra slashes", () => {
    for (const p of ["/cdn-cgi", "/cdn-cgi/", "/cdn-cgi/explorer/api/local/workers", "/cdn-cgi/local/r2/s3", "/CDN-CGI/x", "//cdn-cgi/x", "/__cf_local/stream"]) {
      expect(RUNTIME_PATH.test(p), p).toBe(true);
    }
    for (const p of ["/", "/api/v1/meta", "/cdn-cgi-x", "/x/cdn-cgi/y", "/p/cdn-cgi", "/__setup/owner"]) expect(RUNTIME_PATH.test(p), p).toBe(false);
  });

  it("answer 404 on a self-hosted server, before the router", async () => {
    const { seen, get } = probe();
    const res = await get("selfhost", "/cdn-cgi/explorer/api/local/workers");
    expect(res.status).toBe(404);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect((await get("selfhost", "/__cf_local/stream/x")).status).toBe(404);
    expect(seen).toEqual([]);
    expect((await get("selfhost", "/api/v1/meta")).status).toBe(418);
  });

  it("go to the router on the hosted service and in development, as before", async () => {
    const { seen, get } = probe();
    expect((await get("saas", "/cdn-cgi/trace")).status).toBe(418);
    expect((await get("dev", "/cdn-cgi/trace")).status).toBe(418);
    expect(seen).toEqual(["/cdn-cgi/trace", "/cdn-cgi/trace"]);
  });
});
