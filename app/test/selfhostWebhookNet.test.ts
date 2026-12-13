/** Webhooks on a self-hosted server (services/webhooks.ts `outbound`, `checkUrl`): they go through the network service
 *  PUBLIC_NET, which reaches only public addresses, and the guard refuses the compose services, names without a dot and
 *  private address literals. The owner setting `webhooks_private` allows private addresses. The hosted service and
 *  `MODE=dev` keep the checks as they were. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Ctx } from "../src/ctx";
import type { Db } from "../src/db/sql";
import type { Env } from "../src/env";
import { getSettingsDict, updateSettings } from "../src/services/instance";
import { Invalid } from "../src/services/errors";
import { BlockedURL, checkUrl, outbound, send } from "../src/services/webhooks";
import type { TenantDO } from "../src/tenant";
import { memoryDb } from "./sqlite";

let db: Db;
const calls: string[] = [];
const net = { fetch: vi.fn(async (input: RequestInfo | URL) => { calls.push(`net ${String(input)}`); return new Response("ok"); }) };
const ctxOf = (env: Partial<Env>) => new Ctx(db, env as Env, { id: "t1", slug: "main", origin: "https://p.example", status: "active" }, { background: () => undefined } as unknown as TenantDO);

beforeEach(() => {
  db = memoryDb();
  calls.length = 0;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => { calls.push(`global ${String(input)}`); return new Response("ok"); }));
});
afterEach(() => vi.unstubAllGlobals());

describe("webhooks on a self-hosted server", () => {
  it("go through PUBLIC_NET while the owner setting is off", async () => {
    const ctx = ctxOf({ MODE: "selfhost", PUBLIC_NET: net as unknown as Fetcher });
    const res = await send("https://hooks.example.com/x", { body: "{}", net: outbound(ctx) });
    expect(res.status).toBe(200);
    expect(calls).toEqual(["net https://hooks.example.com/x"]);
  });

  it("refuse the compose services, names without a dot and private literals while the setting is off", () => {
    const ctx = ctxOf({ MODE: "selfhost", PUBLIC_NET: net as unknown as Fetcher });
    const o = outbound(ctx);
    for (const url of ["http://mailer:8025/", "http://app:8787/", "http://migrate-files/", "http://nas/", "http://10.0.0.5/", "http://192.168.1.20/", "http://[fd00::1]/", "http://172.20.0.3/"]) {
      expect(() => checkUrl(url, o), url).toThrow(BlockedURL);
    }
    expect(checkUrl("https://hooks.example.com/x", o)).toBe(true);
    expect(checkUrl("https://8.8.8.8/x", o)).toBe(true);
  });

  it("reach private addresses with the setting on, through the default transport, and still refuse the compose services", async () => {
    const ctx = ctxOf({ MODE: "selfhost", PUBLIC_NET: net as unknown as Fetcher });
    updateSettings(ctx, { webhooks_private: true });
    const o = outbound(ctx)!;
    expect(o.allowPrivate).toBe(true);
    expect(checkUrl("http://192.168.1.20/hook", o)).toBe(false);
    // A name without a dot is on the local network: allowed, and its answer counts as private.
    expect(checkUrl("http://nas/hook", o)).toBe(false);
    expect(checkUrl("https://hooks.example.com/x", o)).toBe(true);
    expect(() => checkUrl("http://garage:3900/", o)).toThrow(BlockedURL);
    expect(() => checkUrl("http://127.0.0.1/", o)).toThrow(BlockedURL);
    const res = await send("http://192.168.1.20/hook", { body: "{}", net: o });
    expect(res.public).toBe(false);
    expect(calls).toEqual(["global http://192.168.1.20/hook"]);
  });

  it("is a setting of a self-hosted server only", () => {
    const self = ctxOf({ MODE: "selfhost" });
    expect(getSettingsDict(self).webhooks_private).toBe(false);
    expect(() => updateSettings(self, { webhooks_private: "yes" })).toThrow(Invalid);
    const hosted = ctxOf({ MODE: "saas" });
    expect("webhooks_private" in getSettingsDict(hosted)).toBe(false);
    expect(() => updateSettings(hosted, { webhooks_private: true })).toThrow(Invalid);
  });

  it("keeps the hosted service and MODE=dev as they were", async () => {
    for (const MODE of ["saas", "dev"]) {
      const ctx = ctxOf({ MODE, PUBLIC_NET: net as unknown as Fetcher });
      expect(outbound(ctx)).toBeNull();
      expect(checkUrl("http://10.0.0.5/hook", outbound(ctx))).toBe(false);
      expect(checkUrl("http://nas/hook", outbound(ctx))).toBe(true);
    }
    calls.length = 0;
    await send("https://hooks.example.com/x", { body: "{}", net: outbound(ctxOf({ MODE: "saas" })) });
    expect(calls).toEqual(["global https://hooks.example.com/x"]);
  });

  it("refuses private literals on a self-hosted server without the binding too (wrangler dev)", async () => {
    const o = outbound(ctxOf({ MODE: "selfhost" }));
    await expect(send("http://10.1.2.3/x", { body: "{}", net: o })).rejects.toThrow(BlockedURL);
    await send("https://hooks.example.com/x", { body: "{}", net: o });
    expect(calls).toEqual(["global https://hooks.example.com/x"]);
  });
});
