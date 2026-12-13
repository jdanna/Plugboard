/** AUTO-9 and AUTH-4: a member whose grant covers only some views of a board hears a row's id only for a row that the
 *  views show; and the sockets of a person close in the same request when their sessions end, when they leave a
 *  workspace, or when their grants change (src/services/sockets.ts). */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SESSION_COOKIE_NAMES } from "../src/api/deps";
import { Ctx, clientId } from "../src/ctx";
import type { Env, TenantInfo } from "../src/env";
import { Hub } from "../src/realtime";
import { closeLive, closeLocal } from "../src/services/sockets";
import { edition } from "../src/edition";
import type { TenantDO } from "../src/tenant";
import { T0, addRow, board, db, field, uid } from "./rowQueryWorld";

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
const tags = new Map<FakeSocket, string[]>();
const newHub = () => new Hub({
  setWebSocketAutoResponse: () => undefined,
  getWebSockets: (tag?: string) => (tag === undefined ? sockets : sockets.filter((ws) => tags.get(ws)?.includes(tag))),
  acceptWebSocket: (ws: FakeSocket, t: string[] = []) => void (sockets.push(ws), tags.set(ws, t)),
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
  const b = board(ws, "Deals");
  const stage = field(b, "Stage", "text");
  const view = uid();
  db.insert("board_view", { id: view, board_id: b.id, name: "Mine", type: "table", position: 0, created_at: T0, updated_at: T0,
    config: { filters: [{ field_id: stage, op: "eq", value: "open" }] } });
  const m = db.one<{ id: string }>("workspace_member", "SELECT id FROM workspace_member WHERE workspace_id = ? AND user_id = ?", ws, users[1])!;
  db.run("UPDATE workspace_member SET restricted = 1 WHERE id = ?", m.id);
  db.insert("member_access", { member_id: m.id, page_type: "board", page_id: b.id, view_ids: [view] });
  const shown = addRow(b, { [stage]: "open" }), hidden = addRow(b, { [stage]: "won" });
  return { ws, users, board: b.id, shown, hidden };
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


describe("row messages for a member with a view grant (AUTO-9)", () => {
  it("name only the rows that the views show", () => {
    const w = world();
    const hub = newHub();
    const [full, limited] = [open(hub, w.users[0], null), open(hub, w.users[1], null)];
    const ev = (r: string) => ({ t: "row.updated", w: w.ws, b: w.board, r, u: w.users[0] });
    hub.broadcast([ev(w.shown), ev(w.hidden), { t: "rows.bulk", w: w.ws, b: w.board, r: null, u: w.users[0] }]);
    expect(full.messages().map((m) => m.r)).toEqual([w.shown, w.hidden, null]);
    expect(limited.messages()).toEqual([ev(w.shown), { t: "row.updated", w: w.ws, b: w.board, r: null, u: null },
      { t: "rows.bulk", w: w.ws, b: w.board, r: null, u: w.users[0] }]);
  });

  it("give a row that is gone only the board", () => {
    const w = world();
    const hub = newHub();
    const limited = open(hub, w.users[1], null);
    const gone = uid();
    hub.broadcast([{ t: "row.deleted", w: w.ws, b: w.board, r: gone, u: w.users[0] }]);
    expect(limited.messages()).toEqual([{ t: "row.deleted", w: w.ws, b: w.board, r: null, u: null }]);
  });
});

describe("sockets that close at once (AUTH-4, AUTO-9)", () => {
  it("closeLocal closes the sockets of the people named, in this object", () => {
    const w = world();
    const hub = newHub();
    const [a, b] = [open(hub, w.users[0], null), open(hub, w.users[1], null)];
    const ctx = new Ctx(db, {} as Env, { id: "t" } as unknown as TenantInfo, { background() {}, hub } as unknown as TenantDO);
    expect(closeLocal(ctx, [w.users[1]], "Removed from a workspace")).toBe(1);
    expect([a.closed, b.closed]).toEqual([null, 4401]);
  });

  it("closeLive also asks the edition to close them in the other objects", async () => {
    const w = world();
    const hub = newHub();
    const a = open(hub, w.users[0], null);
    const ctx = new Ctx(db, {} as Env, { id: "t" } as unknown as TenantInfo, { background() {}, hub } as unknown as TenantDO);
    const asked: string[][] = [];
    edition.sessionsEnded = async (_c, ids) => void asked.push(ids);
    try {
      await closeLive(ctx, [w.users[0]]);
    } finally {
      delete edition.sessionsEnded;
    }
    expect(a.closed).toBe(4401);
    expect(asked).toEqual([[w.users[0]]]);
  });
});
