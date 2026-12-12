/** Public link routes check the rate limit and the token before they read a body (src/api/routes/publicLinks.ts), and
 *  an unknown token costs no kept write. */
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HonoEnv } from "../src/api/app";
import { publicRouter } from "../src/api/routes/publicLinks";
import { Ctx } from "../src/ctx";
import type { Db } from "../src/db/sql";
import type { Env } from "../src/env";
import { hashPassword } from "../src/services/publicLinks";
import { KEPT_META, LIMITS, limiter } from "../src/services/ratelimit";
import type { TenantDO } from "../src/tenant";
import { memoryDb } from "./sqlite";

const AT = "2026-12-12T00:00:00.000Z";
const B = "11111111-2222-3333-4444-555555555555";
let db: Db;
let n = 0;
let tenantId: string;

function app(): Hono<HonoEnv> {
  const api = new Hono<HonoEnv>();
  api.onError((err, c) => c.json({ detail: err.message }, ((err as { status?: number }).status ?? 500) as 404));
  api.use("*", async (c, next) => {
    c.set("ctx", new Ctx(db, { MODE: "dev" } as unknown as Env, { id: tenantId, slug: "acme", origin: "https://acme.example" } as never, {} as TenantDO));
    await next();
  });
  api.route("/api/v1", publicRouter);
  return api;
}

const post = (api: Hono<HonoEnv>, path: string, body: string, ip = "203.0.113.9") =>
  api.request(`https://acme.example${path}`, { method: "POST", body, headers: { "content-type": "application/json", "cf-connecting-ip": ip } });

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(AT));
  limiter.reset();
  tenantId = `t${++n}`;
  db = memoryDb();
  db.run(`INSERT INTO "user" (id, name, email, createdAt, updatedAt) VALUES ('u1', 'Ann', 'ann@example.com', ?, ?)`, AT, AT);
  db.run("INSERT INTO workspace (id, name, created_by, created_at, updated_at) VALUES ('w1', 'W', 'u1', ?, ?)", AT, AT);
});
afterEach(() => vi.useRealTimers());

describe("the public row query", () => {
  it("answers 404 for an unknown token without a read of the body", async () => {
    const api = app();
    const big = JSON.stringify({ q: "x".repeat(1024 * 1024) });
    const res = await post(api, `/api/v1/public/AAAAAAAAAAAAAAAA/boards/${B}/rows/query`, big);
    expect(res.status).toBe(404);
  });

  it("counts requests for unknown tokens in the per-address limit", async () => {
    const api = app();
    for (let i = 0; i < LIMITS.public; i++) expect((await post(api, `/api/v1/public/AAAA${i}/boards/${B}/rows/query`, "{}")).status).toBe(404);
    expect((await post(api, `/api/v1/public/AAAA/boards/${B}/rows/query`, "{}")).status).toBe(429);
  });

  it("refuses a body over 256 KB and a long search text for a link that exists", async () => {
    db.run("INSERT INTO public_link (id, workspace_id, token, kind, created_by, created_at, updated_at) VALUES ('l1', 'w1', 'tokPANE', 'pane', 'u1', ?, ?)", AT, AT);
    const api = app();
    expect((await post(api, `/api/v1/public/tokPANE/boards/${B}/rows/query`, JSON.stringify({ q: "x".repeat(300 * 1024) }))).status).toBe(413);
    expect((await post(api, `/api/v1/public/tokPANE/boards/${B}/rows/query`, JSON.stringify({ q: "x".repeat(501) }))).status).toBe(422);
  });
});

describe("unlock", () => {
  it("writes no kept limit for unknown tokens", async () => {
    const api = app();
    for (let i = 0; i < 100; i++) {
      const res = await post(api, `/api/v1/public/nope${i}/unlock`, JSON.stringify({ password: "p" }), `198.51.${i}.1`);
      expect(res.status).toBe(404);
    }
    expect(db.meta(KEPT_META)).toBeUndefined();
  });

  it("limits unknown tokens per address in memory", async () => {
    const api = app();
    for (let i = 0; i < LIMITS.unlock; i++) expect((await post(api, `/api/v1/public/nope${i}/unlock`, "{}")).status).toBe(404);
    expect((await post(api, "/api/v1/public/nope/unlock", "{}")).status).toBe(429);
  });

  it("keeps the tries of a link with a password", async () => {
    db.run("INSERT INTO public_link (id, workspace_id, token, kind, password_hash, created_by, created_at, updated_at) VALUES ('l1', 'w1', 'tokLOCK', 'pane', ?, 'u1', ?, ?)",
      hashPassword("right"), AT, AT);
    const api = app();
    expect((await post(api, "/api/v1/public/tokLOCK/unlock", JSON.stringify({ password: "wrong" }))).status).toBe(403);
    expect(Object.keys(db.meta<Record<string, number>>(KEPT_META) ?? {}).sort()).toEqual(["unlock-link:tokLOCK", "unlock:203.0.113.9"]);
    expect((await post(api, "/api/v1/public/tokLOCK/unlock", JSON.stringify({ password: "right" }))).status).toBe(200);
  });
});
