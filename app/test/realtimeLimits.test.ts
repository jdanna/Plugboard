/** Limits of the live feed (src/realtime.ts): one person has at most MAX_SOCKETS_PER_USER sockets in an object, and a
 *  socket narrows its subscription at most MAX_SUBSCRIBE_PER_MINUTE times a minute. Over that it hears every visible
 *  board until the minute ends, so no event is lost. The same list writes nothing. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SESSION_COOKIE_NAMES } from "../src/api/deps";
import { Ctx } from "../src/ctx";
import type { Env, TenantInfo } from "../src/env";
import { Hub, MAX_SOCKETS_PER_USER, MAX_SUBSCRIBE_PER_MINUTE, sameSubscription } from "../src/realtime";
import type { TenantDO } from "../src/tenant";
import { T0, board, db, uid } from "./rowQueryWorld";

vi.mock("../src/api/deps", async (original) => ({
  ...(await original<typeof import("../src/api/deps")>()),
  userFromCookie: (c: Ctx, cookies: Record<string, string>) => {
    for (const raw of Object.values(cookies)) {
      const user = c.db.one("user", 'SELECT u.* FROM "user" u JOIN session s ON s.userId = u.id WHERE s.token = ?', raw.split(".", 1)[0]);
      if (user) return user;
    }
    return undefined;
  },
}));

const freshCtx = () => new Ctx(db, {} as Env, { id: "t" } as unknown as TenantInfo, { background() {} } as unknown as TenantDO);

class FakeSocket {
  sent: string[] = [];
  closed: number | null = null;
  private attachment: unknown = null;
  constructor(readonly tag: string) {}
  serializeAttachment(a: unknown) {
    this.attachment = JSON.parse(JSON.stringify(a));
  }
  deserializeAttachment() {
    return this.attachment;
  }
  send(m: string) {
    this.sent.push(m);
  }
  close(code: number) {
    this.closed = code;
  }
}

function hubWith(sockets: FakeSocket[]): Hub {
  const state = {
    setWebSocketAutoResponse: () => undefined,
    getWebSockets: (tag?: string) => (tag === undefined ? sockets : sockets.filter((s) => s.tag === tag)),
    acceptWebSocket: () => undefined,
  };
  return new Hub(state as unknown as DurableObjectState, freshCtx);
}

function person(): string {
  const id = uid();
  db.insert("user", { id, name: "U", email: `${id}@x.test`, emailVerified: 1, createdAt: T0, updatedAt: T0 });
  db.insert("session", { id: uid(), expiresAt: "2030-01-01T00:00:00.000Z", token: `tok-${id}`, createdAt: T0, updatedAt: T0, userId: id });
  return id;
}

function socketFor(userId: string): FakeSocket {
  const s = new FakeSocket(userId);
  s.serializeAttachment({ id: uid(), u: userId, c: { [SESSION_COOKIE_NAMES[0]]: `tok-${userId}.sig` }, sub: null });
  return s;
}

/** Count the writes of kept subscriptions (`_meta` rows `live:sub:…`). */
function countSubWrites(): () => number {
  let n = 0;
  const set = db.setMeta.bind(db);
  vi.spyOn(db, "setMeta").mockImplementation(((k: string, v: unknown) => {
    if (k.startsWith("live:sub:")) n++;
    return set(k, v);
  }) as typeof db.setMeta);
  return () => n;
}

beforeEach(() => {
  vi.stubGlobal("WebSocketRequestResponsePair", class {});
  vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-12-12T12:00:00Z") });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("the sockets of one person", () => {
  it("are full at the limit, for that person only", () => {
    const a = person(), b = person();
    const sockets = Array.from({ length: MAX_SOCKETS_PER_USER - 1 }, () => socketFor(a));
    const hub = hubWith(sockets);
    expect(hub.full(a)).toBe(false);
    sockets.push(socketFor(a));
    expect(hub.full(a)).toBe(true);
    expect(hub.full(b)).toBe(false);
  });
});

describe("subscriptions", () => {
  it("compares lists as sets", () => {
    expect(sameSubscription(null, null)).toBe(true);
    expect(sameSubscription(null, new Set())).toBe(false);
    expect(sameSubscription(new Set(["a", "b"]), new Set(["b", "a"]))).toBe(true);
    expect(sameSubscription(new Set(["a"]), new Set(["b"]))).toBe(false);
  });

  function member() {
    const u = person();
    const ws = uid();
    db.insert("workspace", { id: ws, name: "W", created_at: T0, updated_at: T0 });
    db.insert("workspace_member", { id: uid(), workspace_id: ws, user_id: u, role: "member", created_at: T0 });
    return { u, ws };
  }

  it("writes a large list once, ignores the same list, and writes no large list over the limit", () => {
    const { u, ws } = member();
    board(ws, "B");
    const s = socketFor(u);
    const hub = hubWith([s]);
    const writes = countSubWrites();
    const list = (n: number) => JSON.stringify({ subscribe: Array.from({ length: 301 }, (_, i) => `00000000-0000-4000-8000-${String(n * 1000 + i).padStart(12, "0")}`) });
    hub.message(s as unknown as WebSocket, list(1));
    expect(writes()).toBe(1);
    for (let i = 0; i < 20; i++) hub.message(s as unknown as WebSocket, list(1));
    expect(writes()).toBe(1);
    for (let i = 2; i < 30; i++) hub.message(s as unknown as WebSocket, list(i));
    expect(writes()).toBe(MAX_SUBSCRIBE_PER_MINUTE);
    // Over the limit the socket hears every board: its large list is gone from `_meta`.
    expect((s.deserializeAttachment() as { sub: unknown; big: boolean })).toMatchObject({ sub: null, big: false });
    expect(db.raw("SELECT key FROM _meta WHERE key LIKE 'live:sub:%'")).toHaveLength(0);
    vi.setSystemTime(Date.now() + 61_000);
    hub.message(s as unknown as WebSocket, list(99));
    expect(writes()).toBe(MAX_SUBSCRIBE_PER_MINUTE + 1);
  });

  it("still hears the newest board after many changes in a minute, and narrows again after the minute", () => {
    const { u, ws } = member();
    const boards = Array.from({ length: 14 }, (_, i) => board(ws, `B${i}`).id);
    const s = socketFor(u);
    const hub = hubWith([s]);
    const heard = (b: string) => {
      s.sent = [];
      hub.broadcast([{ t: "row.updated", w: ws, b, r: uid() }]);
      return s.sent.length > 0;
    };
    // The web app sends one list for each board that a person opens.
    for (const b of boards.slice(0, 12)) {
      hub.message(s as unknown as WebSocket, JSON.stringify({ subscribe: [b] }));
      expect(heard(b), b).toBe(true);
    }
    expect(heard(boards[0])).toBe(true); // every visible board, over the limit
    vi.setSystemTime(Date.now() + 61_000);
    hub.message(s as unknown as WebSocket, JSON.stringify({ subscribe: [boards[13]] }));
    expect(heard(boards[13])).toBe(true);
    expect(heard(boards[0])).toBe(false);
  });
});
