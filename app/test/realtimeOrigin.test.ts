/** The origin of a live message (src/realtime.ts, `notify` in src/services/events.ts): a request stamps its messages
 *  with the client id of its browser tab, the hub gives the stamp only to that tab's socket, and the socket's id is
 *  still known after hibernation. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SESSION_COOKIE_NAMES } from "../src/api/deps";
import { Ctx, clientId } from "../src/ctx";
import type { Env, TenantInfo } from "../src/env";
import { Hub } from "../src/realtime";
import { notify, notifyUser } from "../src/services/events";
import type { TenantDO } from "../src/tenant";
import { T0, board, db, uid } from "./rowQueryWorld";

// As in realtimeRound.test.ts: a cookie is "<token>.<anything>", looked up in the session table.
vi.mock("../src/api/deps", async (original) => ({
  ...(await original<typeof import("../src/api/deps")>()),
  userFromCookie: (c: Ctx, cookies: Record<string, string>) => {
    for (const raw of Object.values(cookies)) {
      const user = c.db.one("user", 'SELECT u.* FROM "user" u JOIN session s ON s.userId = u.id WHERE s.token = ? AND s.expiresAt > ?',
        raw.split(".", 1)[0], new Date().toISOString());
      if (user) return user;
    }
    return undefined;
  },
}));

const freshCtx = () => new Ctx(db, {} as Env, { id: "t" } as unknown as TenantInfo, { background() {} } as unknown as TenantDO);
const TAB_A = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const TAB_B = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

class FakeSocket {
  sent: string[] = [];
  closed: number | null = null;
  attachment: unknown = null;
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
  messages(): Record<string, unknown>[] {
    return this.sent.map((m) => JSON.parse(m));
  }
}

/** The sockets of the object. A new hub over the same list is the object after hibernation: only attachments stay. */
let sockets: FakeSocket[] = [];
const newHub = () => new Hub({
  setWebSocketAutoResponse: () => undefined,
  getWebSockets: () => sockets,
  acceptWebSocket: (ws: FakeSocket) => void sockets.push(ws),
} as unknown as DurableObjectState, freshCtx);

function user(): string {
  const id = uid();
  db.insert("user", { id, name: "U", email: `${id}@x.test`, emailVerified: 1, createdAt: T0, updatedAt: T0 });
  db.insert("session", { id: uid(), expiresAt: "2030-01-01T00:00:00.000Z", token: `tok-${id}`, createdAt: T0, updatedAt: T0, userId: id });
  return id;
}

function world() {
  const ws = uid();
  db.insert("workspace", { id: ws, name: "W", created_at: T0, updated_at: T0 });
  const users = [user(), user()];
  for (const u of users) db.insert("workspace_member", { id: uid(), workspace_id: ws, user_id: u, role: "member", created_at: T0 });
  return { ws, users, board: board(ws, "Open").id };
}

/** Open a socket as the route does: the request's context holds the client id, `authorize` passes it to `accept`. */
function open(hub: Hub, userId: string, client: string | null): FakeSocket {
  const ctx = freshCtx();
  ctx.client = client;
  const auth = Hub.authorize(ctx, { [SESSION_COOKIE_NAMES[0]]: `tok-${userId}.signature` });
  expect(auth).not.toBeNull();
  hub.accept(auth!);
  return sockets.at(-1)!;
}

beforeEach(() => {
  sockets = [];
  vi.stubGlobal("WebSocketRequestResponsePair", class {});
  vi.stubGlobal("WebSocketPair", class { 0 = new FakeSocket(); 1 = new FakeSocket(); });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("clientId", () => {
  it("accepts 16 to 64 characters of letters, digits, _ and -, and nothing else", () => {
    expect(clientId(TAB_A)).toBe(TAB_A);
    expect(clientId("Ab0_-Ab0_-Ab0_-A")).toBe("Ab0_-Ab0_-Ab0_-A");
    expect(clientId("a".repeat(64))).toBe("a".repeat(64));
    expect(clientId("a".repeat(15))).toBeNull();
    expect(clientId("a".repeat(65))).toBeNull();
    expect(clientId("aaaaaaaaaaaaaaaa\n")).toBeNull();
    expect(clientId('aaaaaaaaaaaaaaaa"}')).toBeNull();
    expect(clientId("")).toBeNull();
    expect(clientId(undefined)).toBeNull();
    expect(clientId(42)).toBeNull();
  });
});

describe("the stamp on a live message", () => {
  it("is the client id of the request, on each message it publishes", () => {
    const ctx = freshCtx();
    ctx.client = TAB_A;
    notify(ctx, { t: "row.updated", w: "w", b: "b", r: "r", u: "u" });
    notifyUser(ctx, "someone");
    expect(ctx.live).toEqual([{ t: "row.updated", w: "w", b: "b", r: "r", u: "u", o: TAB_A }, { t: "inbox.changed", to: "someone", o: TAB_A }]);
  });

  it("is absent for a job or an alarm, which have no client id", () => {
    const ctx = freshCtx();
    notify(ctx, { t: "row.updated", w: "w", b: "b", r: "r", u: null });
    expect(ctx.live).toEqual([{ t: "row.updated", w: "w", b: "b", r: "r", u: null }]);
  });

  it("comes only from the request: a stamp in the payload is dropped", () => {
    const ctx = freshCtx();
    notify(ctx, { t: "row.updated", w: "w", b: "b", r: "r", o: TAB_B });
    expect(ctx.live).toEqual([{ t: "row.updated", w: "w", b: "b", r: "r" }]);
  });

  it("stays on a message that is too large and shrinks to its routing keys", () => {
    const ctx = freshCtx();
    ctx.client = TAB_A;
    notify(ctx, { t: "row.updated", w: "w", b: "b", r: "r", big: "x".repeat(8000) });
    expect(ctx.live).toEqual([{ t: "row.updated", w: "w", b: "b", r: "r", o: TAB_A }]);
  });
});

describe("the hub and the origin of a message", () => {
  it("sends a message to every socket as before, and the stamp only to the socket of the origin tab", () => {
    const w = world();
    const hub = newHub();
    const a = open(hub, w.users[0], TAB_A);
    const sameUserOtherTab = open(hub, w.users[0], TAB_B);
    const other = open(hub, w.users[1], null);
    const msg = { t: "row.updated", w: w.ws, b: w.board, r: "r1", u: w.users[0] };
    hub.broadcast([{ ...msg, o: TAB_A }]);
    expect(a.messages()).toEqual([{ ...msg, o: TAB_A }]);
    expect(sameUserOtherTab.messages()).toEqual([msg]);
    expect(other.messages()).toEqual([msg]);
  });

  it("sends a message of a job, which has no stamp, to every socket without one", () => {
    const w = world();
    const hub = newHub();
    const a = open(hub, w.users[0], TAB_A);
    const msg = { t: "row.updated", w: w.ws, b: w.board, r: "r1", u: null };
    hub.broadcast([msg]);
    expect(a.messages()).toEqual([msg]);
  });

  it("stamps a message to one user only for the origin tab", () => {
    const w = world();
    const hub = newHub();
    const a = open(hub, w.users[0], TAB_A);
    const b = open(hub, w.users[0], TAB_B);
    hub.broadcast([{ t: "inbox.changed", to: w.users[0], o: TAB_B }]);
    expect(a.messages()).toEqual([{ t: "inbox.changed", to: w.users[0] }]);
    expect(b.messages()).toEqual([{ t: "inbox.changed", to: w.users[0], o: TAB_B }]);
  });

  it("ignores an id that is not valid, at the socket and on a message", () => {
    const w = world();
    const hub = newHub();
    const bad = open(hub, w.users[0], "short");
    expect((bad.attachment as { o?: string }).o).toBeUndefined();
    hub.broadcast([{ t: "row.updated", w: w.ws, b: w.board, r: "r1", o: "short" }]);
    expect(bad.messages()).toEqual([{ t: "row.updated", w: w.ws, b: w.board, r: "r1" }]);
  });

  it("keeps the id in the socket's attachment, so it is known after hibernation and after a subscription", () => {
    const w = world();
    const a = open(newHub(), w.users[0], TAB_A);
    const b = open(newHub(), w.users[1], TAB_B);
    expect((a.attachment as { o?: string }).o).toBe(TAB_A);

    // The object left memory: a new hub knows the sockets only from their attachments.
    const woken = newHub();
    const msg = { t: "row.updated", w: w.ws, b: w.board, r: "r1", u: w.users[0] };
    woken.broadcast([{ ...msg, o: TAB_A }]);
    expect(a.messages()).toEqual([{ ...msg, o: TAB_A }]);
    expect(b.messages()).toEqual([msg]);

    // A subscription writes the attachment again. The id must stay in it.
    woken.message(a as unknown as WebSocket, JSON.stringify({ subscribe: [w.board] }));
    expect((a.attachment as { o?: string; sub?: string[] })).toMatchObject({ o: TAB_A, sub: [w.board] });
    const again = newHub();
    again.broadcast([{ ...msg, r: "r2", o: TAB_A }]);
    expect(a.messages().at(-1)).toEqual({ ...msg, r: "r2", o: TAB_A });
    expect(b.messages().at(-1)).toEqual({ ...msg, r: "r2" });
  });
});
