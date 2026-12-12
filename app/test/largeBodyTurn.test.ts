/** The turn for a large body in memory (src/api/deps.ts `largeBodyTurn`): only a route that reads a large body into
 *  memory takes it, after it checked who asks. A request without a session or a key never holds it, and the request
 *  middleware (src/api/app.ts) ends the turn when the request ends. A JSON body has a time limit (`limitedText`). */
import { afterEach, describe, expect, it, vi } from "vitest";
import { handle } from "../src/api/app";
import { BodyTimeout, limitedText } from "../src/api/validate";
import { Ctx } from "../src/ctx";
import type { Db } from "../src/db/sql";
import type { Env } from "../src/env";
import { LargeBodyGate } from "../src/services/files";
import { sha256Hex } from "../src/services/validation";
import type { TenantDO } from "../src/tenant";
import { memoryDb } from "./sqlite";

const AT = "2026-12-12T00:00:00.000Z";
const W = "11111111-2222-3333-4444-555555555555";

function tenant(db: Db) {
  const gate = new LargeBodyGate(50, 1);
  const enter = vi.spyOn(gate, "enter");
  const fake = {
    largeBodies: gate,
    bindings: {} as Env,
    requestCtx(): Ctx {
      return new Ctx(db, { MODE: "dev" } as unknown as Env, { id: "t1", slug: "acme", status: "active", origin: "https://acme.example" } as never, fake as unknown as TenantDO);
    },
    afterRequest() {},
    afterFailedRequest() {},
    background() {},
  };
  return { fake: fake as unknown as TenantDO, gate, enter };
}

/** A body without Content-Length, sent in pieces. */
function chunked(bytes = 64): ReadableStream<Uint8Array> {
  let sent = false;
  return new ReadableStream<Uint8Array>({
    pull(c) {
      if (sent) return c.close();
      sent = true;
      c.enqueue(new TextEncoder().encode(`{"x":"${"a".repeat(bytes)}"}`));
    },
  });
}

const post = (path: string, headers: Record<string, string> = {}) =>
  new Request(`https://acme.example${path}`, { method: "POST", body: chunked(), headers: { "content-type": "application/json", ...headers }, duplex: "half" } as RequestInit);

afterEach(() => vi.useRealTimers());

describe("the turn for a large body", () => {
  it("is not taken by a request without a session, with a body of unknown length", async () => {
    const db = memoryDb();
    const { fake, enter } = tenant(db);
    expect((await handle(post("/api/v1/public/nope/unlock"), fake)).status).toBe(404);
    expect((await handle(post("/api/v1/me/avatar"), fake)).status).toBe(401);
    expect((await handle(post(`/api/v1/workspaces/${W}/import`), fake)).status).toBe(401);
    expect(enter).not.toHaveBeenCalled();
  });

  it("is taken by an import with a key, and ends with the request", async () => {
    const db = memoryDb();
    db.run(`INSERT INTO "user" (id, name, email, createdAt, updatedAt) VALUES ('u1', 'Ann', 'ann@example.com', ?, ?)`, AT, AT);
    db.run("INSERT INTO api_key (id, user_id, name, prefix, key_hash, created_at) VALUES ('k1', 'u1', 'n', 'tsk_', ?, ?)", await sha256Hex("tsk_k"), AT);
    const { fake, gate, enter } = tenant(db);
    const res = await handle(post(`/api/v1/workspaces/${W}/import`, { authorization: "Bearer tsk_k" }), fake);
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(enter).toHaveBeenCalledTimes(1);
    // The turn is free again: a new request gets it at once.
    const next = await gate.enter();
    expect(next).not.toBeNull();
    next!();
  });
});

describe("the time limit of a JSON body", () => {
  it("refuses a body that does not arrive in time", async () => {
    const stalled = new ReadableStream<Uint8Array>({ pull: () => new Promise(() => undefined) });
    const req = new Request("https://acme.example/x", { method: "POST", body: stalled, duplex: "half" } as RequestInit);
    await expect(limitedText(req, 1024, 30)).rejects.toBeInstanceOf(BodyTimeout);
  });

  it("reads a body that arrives in time", async () => {
    const req = new Request("https://acme.example/x", { method: "POST", body: '{"a":1}' });
    expect(await limitedText(req, 1024)).toBe('{"a":1}');
  });
});
