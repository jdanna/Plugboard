/** The loop guard across servers (services/actor.ts `DEPTH_HEADER`): outgoing webhooks name the automation depth, and a
 *  request that comes in with it starts at that depth. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { API_KEY_HASH, authenticate } from "../src/api/deps";
import "../src/automations";
import { MAX_DEPTH, matchingAutomations, runAutomation } from "../src/automations/engine";
import { Ctx } from "../src/ctx";
import type { Db } from "../src/db/sql";
import type { Env } from "../src/env";
import type { Board } from "../src/models";
import { DEPTH_HEADER, MAX_HOP_DEPTH, actor, hopDepth } from "../src/services/actor";
import { type DomainEvent, ROW_CREATED } from "../src/services/events";
import { fanOut, send } from "../src/services/webhooks";
import type { TenantDO } from "../src/tenant";
import { memoryDb } from "./sqlite";

let db: Db;
let n = 0;
const id = () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;
const T0 = "2026-01-01T00:00:00.000Z";
const ctx = () => new Ctx(db, {} as Env, { id: "t1", slug: "t", origin: "https://t.example", status: "active" }, { background: () => undefined } as unknown as TenantDO);
let ws = "";
let user = "";
let board: Board;

beforeEach(() => {
  db = memoryDb();
  n = 0;
  user = id();
  ws = id();
  db.insert("user", { id: user, name: "Ana", email: "ana@x.test", emailVerified: 1, createdAt: T0, updatedAt: T0 });
  db.insert("workspace", { id: ws, name: "W", created_at: T0, updated_at: T0 });
  db.insert("workspace_member", { id: id(), workspace_id: ws, user_id: user, role: "owner", created_at: T0 });
  board = db.insert("board", { id: id(), workspace_id: ws, name: "B", kind: "board", position: 0, created_at: T0, updated_at: T0 }) as unknown as Board;
  db.insert("field", { id: id(), board_id: board.id, name: "Name", type: "text", config: {}, position: 0, is_primary: true, created_at: T0, updated_at: T0 });
});

afterEach(() => vi.unstubAllGlobals());

const event = (rowId: string, depth: number): DomainEvent => ({ id: crypto.randomUUID(), type: ROW_CREATED, workspace_id: ws, board_id: board.id,
  row_id: rowId, actor: actor({ type: "hook", user_id: user, label: "Hook", depth }), data: {}, occurred_at: new Date().toISOString() }) as DomainEvent;

describe("the depth header", () => {
  it("reads a number, caps it, and ignores anything else", () => {
    const h = (v?: string) => new Headers(v === undefined ? {} : { [DEPTH_HEADER]: v });
    expect(hopDepth(h())).toBe(0);
    expect(hopDepth(h("3"))).toBe(3);
    expect(hopDepth(h("99"))).toBe(MAX_HOP_DEPTH);
    expect(hopDepth(h("-1"))).toBe(0);
    expect(hopDepth(h("x"))).toBe(0);
    expect(MAX_HOP_DEPTH).toBe(MAX_DEPTH + 1);
  });

  it("is sent by \"Send a webhook\" with the depth of the run", async () => {
    const seen: string[] = [];
    vi.stubGlobal("fetch", async (_u: string, init: RequestInit) => {
      seen.push(new Headers(init.headers).get(DEPTH_HEADER) ?? "");
      return new Response("ok");
    });
    const rowId = id();
    db.insert("row", { id: rowId, number: 1, board_id: board.id, position: 0, data: {}, created_at: T0, updated_at: T0 });
    const aid = id();
    db.insert("automation", { id: aid, board_id: board.id, name: "A", enabled: true, trigger: { type: "row_created" }, conditions: [],
      actions: [{ type: "send_webhook", url: "https://hooks.example/x", headers: { [DEPTH_HEADER]: "0" } }], created_by: user, run_count: 0, created_at: T0, updated_at: T0 });
    expect((await runAutomation(ctx(), aid, event(rowId, 2))).status).toBe("success");
    expect(seen).toEqual(["3"]);
  });

  it("is sent by a delivery when given", async () => {
    const seen: (string | null)[] = [];
    vi.stubGlobal("fetch", async (_u: string, init: RequestInit) => {
      seen.push(new Headers(init.headers).get(DEPTH_HEADER));
      return new Response("ok");
    });
    await send("https://hooks.example/x", { body: "{}", depth: 1 });
    await send("https://hooks.example/x", { body: "{}" });
    expect(seen).toEqual(["1", null]);
  });

  it("starts an API key's actor at the depth it asks for", () => {
    const keyHash = "h".repeat(64);
    db.insert("api_key", { id: id(), user_id: user, name: "n8n", key_hash: keyHash, prefix: "pb_x", read_only: false, created_at: T0 });
    const c = ctx();
    c.info.set(API_KEY_HASH, keyHash);
    const req = new Request("https://t.example/api/v1/me", { headers: { authorization: "Bearer x", [DEPTH_HEADER]: "5" } });
    expect(authenticate(c, req).actor.depth).toBe(5);
    const plain = new Request("https://t.example/api/v1/me", { headers: { authorization: "Bearer x" } });
    expect(authenticate(c, plain).actor.depth).toBe(0);
  });

  it("an event at the depth limit starts no automation, and an event past it sends no webhook", () => {
    const rowId = id();
    db.insert("row", { id: rowId, number: 1, board_id: board.id, position: 0, data: {}, created_at: T0, updated_at: T0 });
    db.insert("automation", { id: id(), board_id: board.id, name: "A", enabled: true, trigger: { type: "row_created" }, conditions: [],
      actions: [{ type: "send_webhook", url: "https://hooks.example/x" }], created_by: user, run_count: 0, created_at: T0, updated_at: T0 });
    db.insert("webhook_subscription", { id: id(), name: "Y", workspace_id: ws, board_id: null, url: "https://hooks.example/y", events: ["*"], secret: "s",
      enabled: true, created_by: null, created_at: T0, updated_at: T0 });
    expect(matchingAutomations(ctx(), event(rowId, 0))).toHaveLength(1);
    expect(matchingAutomations(ctx(), event(rowId, MAX_DEPTH))).toHaveLength(0);
    const c = ctx();
    expect(c.db.tx(() => fanOut(c, event(rowId, MAX_DEPTH)))).toBe(1);
    expect(db.value<string>("SELECT json_extract(payload, '$.depth') FROM job WHERE kind = 'deliver_webhook'")).toBe(MAX_HOP_DEPTH);
    expect(c.db.tx(() => fanOut(c, event(rowId, MAX_HOP_DEPTH)))).toBe(0);
  });
});
