/** The API's description is a static file at /api/openapi.json (src/worker.ts `OPENAPI_PATH`), in both editions: no
 *  TenantDO runs for it, and a missing file is a 404, never the SPA's page. */
import { describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import { OPENAPI_PATH, type Router, makeWorker } from "../src/worker";

function world(asset: Response | null) {
  const assets: string[] = [];
  const tenants: string[] = [];
  const router: Router = { async resolve() { return { slug: "acme", route: { id: "t1", status: "active" } }; } };
  const env = {
    MODE: "selfhost",
    ASSETS: { fetch: async (r: Request) => { assets.push(new URL(r.url).pathname); return asset ?? new Response("<html>", { headers: { "content-type": "text/html" } }); } },
    TENANT: { idFromName: (n: string) => n, get: () => ({ fetch: async (r: Request) => { tenants.push(new URL(r.url).pathname); return new Response("{}"); } }) },
  } as unknown as Env;
  const worker = makeWorker(router);
  const send = (path: string, method = "GET") => worker.fetch!(new Request(`https://acme.example${path}`, { method }) as never, env, {} as ExecutionContext);
  return { assets, tenants, send };
}

describe("/api/openapi.json", () => {
  it("is the static file, with no TenantDO call", async () => {
    const w = world(new Response('{"openapi":"3.1.0"}', { headers: { "content-type": "application/json" } }));
    const res = await w.send(OPENAPI_PATH);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('{"openapi":"3.1.0"}');
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(res.headers.get("content-security-policy")).toBe("default-src 'none'");
    expect(w.assets).toEqual([OPENAPI_PATH]);
    expect(w.tenants).toEqual([]);
  });

  it("is a 404 when the build has no such file", async () => {
    const w = world(null);
    expect((await w.send(OPENAPI_PATH)).status).toBe(404);
  });

  it("goes to the TenantDO for another method, as any /api/ path", async () => {
    const w = world(null);
    await w.send(OPENAPI_PATH, "POST");
    expect(w.tenants).toEqual([OPENAPI_PATH]);
  });

  it("matches the web build's file name", async () => {
    const { readFileSync } = await import("node:fs");
    const config = readFileSync(new URL("../../web/vite.config.ts", import.meta.url), "utf8");
    expect(config).toContain(`fileName: "${OPENAPI_PATH.slice(1)}"`);
  });
});
