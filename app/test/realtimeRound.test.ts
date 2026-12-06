/** The live feed's access checks (src/realtime.ts): after a wake and once a minute each socket is checked again. The
 *  checks of one round share what they work out per workspace and per user (`Round`), and the result is the same as a
 *  check per socket. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SESSION_COOKIE_NAMES } from "../src/api/deps";
import { Ctx } from "../src/ctx";
import type { Env, TenantInfo } from "../src/env";
import { Hub, REVALIDATE_SECONDS, Round } from "../src/realtime";
import { visibleBoards } from "../src/services/access";
import type { TenantDO } from "../src/tenant";
import { T0, board, db, uid } from "./rowQueryWorld";

// The session check itself (the cookie's signature, the session row) is not what these tests are about, and another
// change works on it: here a cookie is "<token>.<anything>", looked up in the session table.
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
const NOW = Date.parse("2026-06-01T12:00:00.000Z");

class FakeSocket {
  sent: string[] = [];
  closed: number | null = null;
  private attachment: unknown = null;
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

interface World {
  ws: string;
  ws2: string;
  users: string[];
  open: string;
  secret: string;
  other: string;
}

/** Ten members in one workspace; a board all of them see, one that only its maker sees, and a second workspace with
 *  two of them. */
function world(): World {
  const users = Array.from({ length: 10 }, (_, i) => {
    const id = uid();
    db.insert("user", { id, name: `U${i}`, email: `u${i}@x.test`, emailVerified: 1, createdAt: T0, updatedAt: T0 });
    db.insert("session", { id: uid(), expiresAt: "2030-01-01T00:00:00.000Z", token: `tok-${id}`, createdAt: T0, updatedAt: T0, userId: id });
    return id;
  });
  const ws = uid(), ws2 = uid();
  db.insert("workspace", { id: ws, name: "W", created_at: T0, updated_at: T0 });
  db.insert("workspace", { id: ws2, name: "W2", created_at: T0, updated_at: T0 });
  for (const u of users) db.insert("workspace_member", { id: uid(), workspace_id: ws, user_id: u, role: "member", created_at: T0 });
  for (const u of users.slice(0, 2)) db.insert("workspace_member", { id: uid(), workspace_id: ws2, user_id: u, role: "member", created_at: T0 });
  const open = board(ws, "Open").id;
  const secret = board(ws, "Secret", { visibility: "private", own_visibility: 1, created_by: users[0] }).id;
  const other = board(ws2, "Other").id;
  return { ws, ws2, users, open, secret, other };
}

const cookie = (userId: string) => ({ [SESSION_COOKIE_NAMES[0]]: `tok-${userId}.signature` });

/** A hub over fake sockets that were open before the object left memory: only their attachments are known. */
function sleepingHub(sockets: FakeSocket[]): Hub {
  const state = { setWebSocketAutoResponse: () => undefined, getWebSockets: () => sockets, acceptWebSocket: () => undefined };
  return new Hub(state as unknown as DurableObjectState, freshCtx);
}

function socketFor(userId: string): FakeSocket {
  const s = new FakeSocket();
  s.serializeAttachment({ id: uid(), u: userId, c: cookie(userId), sub: null });
  return s;
}

/** Count the loads of a workspace's boards (one per `Visibility.load`). */
function countLoads(): () => number {
  let n = 0;
  const exec = db.sql.exec.bind(db.sql);
  vi.spyOn(db.sql, "exec").mockImplementation(((q: string, ...p: unknown[]) => {
    if (q === "SELECT * FROM board WHERE workspace_id = ?") n++;
    return exec(q, ...(p as never[]));
  }) as typeof db.sql.exec);
  return () => n;
}

beforeEach(() => {
  vi.stubGlobal("WebSocketRequestResponsePair", class {});
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("a round of access checks", () => {
  it("gives each user exactly what a check of that user alone gives", () => {
    const w = world();
    const round = new Round(freshCtx());
    for (const u of w.users) expect(round.boards(u)).toEqual(visibleBoards(freshCtx(), u));
    // The data is what the test means it to be: only the maker sees the private board; two users have two workspaces.
    expect(round.boards(w.users[0]).get(w.ws)).toEqual(new Set([w.open, w.secret]));
    expect(round.boards(w.users[5]).get(w.ws)).toEqual(new Set([w.open]));
    expect([...round.boards(w.users[1]).keys()].sort()).toEqual([w.ws, w.ws2].sort());
    expect(round.boards(uid()).size).toBe(0);
  });

  it("gives each caller its own map, so one socket's change does not reach another", () => {
    const w = world();
    const round = new Round(freshCtx());
    const a = round.boards(w.users[0]);
    a.delete(w.ws);
    expect(round.boards(w.users[0]).has(w.ws)).toBe(true);
  });

  it("loads each workspace once for 50 sockets of 10 users after a wake", () => {
    const w = world();
    const sockets = w.users.flatMap((u) => Array.from({ length: 5 }, () => socketFor(u)));
    const hub = sleepingHub(sockets);
    const loads = countLoads();
    hub.warm();
    expect(loads()).toBe(2); // the two workspaces, not 50 sockets times their workspaces
    expect(sockets.every((s) => s.closed === null)).toBe(true);
  });

  it("loads each workspace once in the check after a minute, and still sends each event only to who may see it", () => {
    const w = world();
    const sockets = w.users.map((u) => socketFor(u));
    const hub = sleepingHub(sockets);
    hub.warm();
    vi.setSystemTime(NOW + REVALIDATE_SECONDS * 1000 + 1);
    const loads = countLoads();
    hub.broadcast([{ t: "row.updated", w: w.ws, b: w.secret, r: "r1" }, { t: "row.updated", w: w.ws, b: w.open, r: "r2" }, { t: "row.updated", w: w.ws2, b: w.other, r: "r3" }]);
    expect(loads()).toBe(2);
    const got = (i: number) => sockets[i].sent.map((m) => JSON.parse(m).r);
    expect(got(0)).toEqual(["r1", "r2", "r3"]);
    expect(got(1)).toEqual(["r2", "r3"]);
    expect(got(5)).toEqual(["r2"]);
  });

  it("still closes a socket whose session ended, and one whose user left the workspace hears nothing more", () => {
    const w = world();
    const sockets = w.users.map((u) => socketFor(u));
    const hub = sleepingHub(sockets);
    hub.warm();
    db.run("DELETE FROM session WHERE userId = ?", w.users[3]);
    db.run("DELETE FROM workspace_member WHERE user_id = ?", w.users[4]);
    // A second socket of the user whose session ended, with another session that is still valid: checked on its own.
    db.insert("session", { id: uid(), expiresAt: "2030-01-01T00:00:00.000Z", token: "tok-second", createdAt: T0, updatedAt: T0, userId: w.users[3] });
    const second = new FakeSocket();
    second.serializeAttachment({ id: uid(), u: w.users[3], c: { [SESSION_COOKIE_NAMES[0]]: "tok-second.sig" }, sub: null });
    sockets.push(second);
    hub.warm();

    vi.setSystemTime(NOW + REVALIDATE_SECONDS * 1000 + 1);
    hub.broadcast([{ t: "row.updated", w: w.ws, b: w.open, r: "r1" }]);
    expect(sockets[3].closed).toBe(4401);
    expect(sockets[3].sent).toEqual([]);
    expect(second.closed).toBeNull();
    expect(second.sent.length).toBe(1);
    expect(sockets[4].closed).toBeNull();
    expect(sockets[4].sent).toEqual([]);
    expect(sockets[5].sent.length).toBe(1);
  });

  it("does not check again within the minute", () => {
    const w = world();
    const sockets = w.users.map((u) => socketFor(u));
    const hub = sleepingHub(sockets);
    hub.warm();
    const loads = countLoads();
    vi.setSystemTime(NOW + 10_000);
    hub.broadcast([{ t: "row.updated", w: w.ws, b: w.open, r: "r1" }]);
    expect(loads()).toBe(0);
    expect(sockets[9].sent.length).toBe(1);
  });
});
