/** The live feed's hub (realtime.py + api/routes/realtime.py): fan-out of the messages requests and jobs publish
 *  (`ctx.live`) to WebSocket clients.
 *
 *  Each client only hears about workspaces it belongs to and, within them, boards it can see. Events that can change who
 *  sees what (`"v": 1`: a page created, deleted, moved or made private, a subitems board added, a folder's visibility
 *  changed or it was deleted) first refresh the visibility of that workspace's clients, with one snapshot of the
 *  workspace. A client may also subscribe to the boards it shows; it then hears row and schema events only for those, and
 *  board events for the whole workspace. Notebook and pane events carry the page's id as their board and are filtered the
 *  same way; clients don't subscribe to them, so they hear every notebook and pane they can see.
 *
 *  Sockets use the Hibernation API: the TenantDO may leave memory between events while the sockets stay open. What must
 *  outlive that is in each socket's attachment (who it is, its session cookie, its subscription); what each client can see
 *  is worked out again when the object wakes (`warm`, before the waking request or alarm writes anything, so "what the
 *  client saw before" is still known when a board goes out of its sight).
 *
 *  The session, memberships and visibility are re-checked every minute. The original did so on a timer; a timer would
 *  keep the object in memory, so here the check runs before the first message sent to, or taken from, a client whose
 *  minute is up: sign-out, removal or lost access still cuts the feed before anything else is relayed.
 *
 *  Origin: a browser tab sends its client id with each request and when it opens its socket. A message that a request
 *  caused carries that id as `o` (`notify`). The hub sends every message to the same sockets as before. Only the socket
 *  that was opened with the same id gets `o`; every other socket gets the message without it. Thus a tab learns which
 *  messages its own requests caused, and no client learns the id of another. The id decides nothing about access.
 *
 *  Rows: a member whose grant on a board covers only some of its views hears a row's id only when the row gate lets
 *  them see the row (`RowSight`). For any other row of the board they get the message without the row and the person
 *  (`r` and `u` null): their lists load again, and the row, which they may have seen before, leaves them. */
import { SESSION_COOKIE_NAMES, userFromCookie } from "./api/deps";
import { type Ctx, clientId } from "./ctx";
import { edition } from "./edition";
import type { Board, Row } from "./models";
import { boardGrant, rootBoardId, rowGate, workspaceVisibility } from "./services/access";
import { actor } from "./services/actor";
import { getMembership } from "./services/memberships";
import { EVENT_TYPES } from "./services/events";

export const REVALIDATE_SECONDS = 60;
export const MAX_SUBSCRIPTIONS = 1000;
/** An attachment holds 16,384 bytes at most; a subscription to more boards than this is kept in `_meta` instead. */
const ATTACHED_SUBSCRIPTIONS = 300;
const SUB_KEY = "live:sub:";
/** The open sockets of one person in one object. A browser tab has one or two; more is a script. */
export const MAX_SOCKETS_PER_USER = 20;
/** Subscription changes that a socket may make in a minute. Over that, it hears every visible board until the minute
 *  ends. */
export const MAX_SUBSCRIBE_PER_MINUTE = 10;

interface Attachment {
  id: string;
  /** User id. */
  u: string;
  /** The session cookies the socket was opened with (name → value), for the re-checks. */
  c: Record<string, string>;
  /** Subscribed board ids; null or absent: every visible board. */
  sub?: string[] | null;
  /** The subscription is in `_meta` under `live:sub:<id>`. */
  big?: boolean;
  /** The client id of the browser tab. It is in the attachment so that it is still known after hibernation. */
  o?: string;
}

interface Client {
  userId: string;
  /** Workspace id → visible board ids. */
  boards: Map<string, Set<string>>;
  /** Boards the client shows; null = every visible board. */
  subscribed: Set<string> | null;
  checked: number;
  /** The client id of the browser tab, or null if it sent none. */
  origin: string | null;
  /** Subscription messages taken in the current minute (`subsSince` starts it). */
  subs?: number;
  subsSince?: number;
}

/** What `Hub.authorize` gives and `Hub.accept` takes. */
export interface LiveAuth {
  userId: string;
  cookies: Record<string, string>;
  boards: Map<string, Set<string>>;
  /** The client id of the request that opens the socket (`ctx.client`). */
  client?: string | null;
}

/** One round of access checks: what each user can see, worked out once per workspace and once per user, and shared by
 *  every socket that is checked in the round. A round lives for one synchronous stretch (one `warm`, `message` or
 *  `broadcast`), so everything in it comes from one state of the database.
 *
 *  The check is the same as before, per socket: its session is looked up from its own cookies each time. Only the
 *  result that depends on nothing but the user (the visible boards) is shared. Without the round, each socket loaded
 *  every workspace of its user again: 50 sockets of 10 users in one workspace were 50 loads, and are now one. */
export class Round {
  private readonly users = new Map<string, Map<string, Set<string>>>();
  private readonly workspaces = new Map<string, Map<string, Set<string>>>();

  constructor(private readonly ctx: Ctx) {}

  /** User id → visible page ids for every member of the workspace (`services/access.ts` `workspaceVisibility`). */
  workspace(workspaceId: string): Map<string, Set<string>> {
    let found = this.workspaces.get(workspaceId);
    if (!found) this.workspaces.set(workspaceId, (found = workspaceVisibility(this.ctx, workspaceId)));
    return found;
  }

  /** Workspace id → ids of every board, notebook and pane the user can see: what `visibleBoards` gives. Each call
   *  returns a new map, because a client replaces single workspaces in its own map (`broadcast`). The sets are shared
   *  and are never changed. */
  boards(userId: string): Map<string, Set<string>> {
    let found = this.users.get(userId);
    if (!found) {
      found = new Map();
      for (const m of this.ctx.db.raw<{ workspace_id: string }>("SELECT workspace_id FROM workspace_member WHERE user_id = ?", userId)) {
        const seen = this.workspace(m.workspace_id).get(userId);
        if (seen) found.set(m.workspace_id, seen);
      }
      this.users.set(userId, found);
    }
    return new Map(found);
  }
}

/** About a page as a whole (`EventType.page`: boards, and notebooks and panes, whose id rides in the board slot): every
 *  client that can see the page hears it, whatever it subscribed to. */
function pageEvent(kind: string): boolean {
  const t = EVENT_TYPES[kind];
  return t !== undefined && t.page !== undefined && t.page !== null;
}

function hears(c: Client, wsId: unknown, boardId: unknown, boardEvent = false): boolean {
  const boards = typeof wsId === "string" ? c.boards.get(wsId) : undefined;
  if (!boards) return false;
  if (boardId === null || boardId === undefined) return true;
  const b = String(boardId);
  return boards.has(b) && (boardEvent || c.subscribed === null || c.subscribed.has(b));
}

/** A UUID in any form Python's `uuid.UUID` takes, as its canonical text; null if it isn't one. */
function canonicalUuid(x: unknown): string | null {
  const hex = String(x).replace(/^urn:uuid:/i, "").replace(/^\{|\}$/g, "").replaceAll("-", "").toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(hex)) return null;
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Whether two subscriptions name the same boards (null: every visible board). */
export function sameSubscription(a: Set<string> | null, b: Set<string> | null): boolean {
  if (a === null || b === null) return a === b;
  if (a.size !== b.size) return false;
  for (const id of a) if (!b.has(id)) return false;
  return true;
}

/** Board ids from `{"subscribe": [ids]}`; null (every visible board) for `null` or too many; false if not one. */
export function subscription(msg: string): Set<string> | null | false {
  let data: unknown;
  try {
    data = JSON.parse(msg);
  } catch {
    return false;
  }
  if (!data || typeof data !== "object" || Array.isArray(data) || !("subscribe" in data)) return false;
  const list = (data as { subscribe: unknown }).subscribe;
  if (!Array.isArray(list) || list.length > MAX_SUBSCRIPTIONS) return null;
  const out = new Set<string>();
  for (const x of list) {
    const id = canonicalUuid(x);
    if (id) out.add(id);
  }
  return out;
}

/** One broadcast's answers to "may this person hear the id of this row?". Only members whose grant on the board
 *  covers some views ask the row gate; everyone else who sees the board sees its rows. */
class RowSight {
  private readonly boards = new Map<string, Board | null>();
  private readonly limited = new Map<string, boolean>();
  private readonly answers = new Map<string, boolean>();

  constructor(private readonly ctx: Ctx) {}

  sees(userId: string, boardId: string, rowId: string): boolean {
    let board = this.boards.get(boardId);
    if (board === undefined) this.boards.set(boardId, (board = this.ctx.db.get<Board>("board", boardId) ?? null));
    if (!board) return true; // a notebook or a pane: no rows
    let some = this.limited.get(board.workspace_id);
    if (some === undefined) {
      some = this.ctx.db.value("SELECT 1 FROM workspace_member WHERE workspace_id = ? AND restricted = 1 LIMIT 1", board.workspace_id) !== undefined;
      this.limited.set(board.workspace_id, some);
    }
    if (!some) return true;
    const grant = boardGrant(getMembership(this.ctx, board.workspace_id, userId), rootBoardId(board));
    if (grant !== null && grant.views === null) return true;
    const key = `${userId}:${boardId}:${rowId}`;
    let ok = this.answers.get(key);
    if (ok === undefined) {
      const row = this.ctx.db.get<Row>("row", rowId);
      const gate = row ? rowGate(this.ctx, board, actor({ type: "user", user_id: userId })) : null;
      ok = row !== undefined && (gate === null || gate.allows(this.ctx, [row], { includeDeleted: true }).has(row.id));
      this.answers.set(key, ok);
    }
    return ok;
  }
}

export class Hub {
  private readonly clients = new Map<WebSocket, Client>();
  private swept = false;

  constructor(private readonly state: DurableObjectState, private readonly makeCtx: () => Ctx) {
    // Keep-alive pings are answered without waking the object.
    state.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  /** (session cookies, workspace → visible board ids) for a request's cookies, or null if they hold no valid session.
   *  `round`: the round of checks this one belongs to, when more sockets are checked in the same stretch.
   *  `client` is the client id of the request (`ctx.client`), which `accept` keeps for the socket. */
  static authorize(ctx: Ctx, cookies: Record<string, string>, round = new Round(ctx)): LiveAuth | null {
    // An object without sessions (src/edition.ts `liveUser`): what the socket kept names the account.
    const other = edition.liveUser?.(ctx, cookies);
    if (other !== undefined) return other ? { userId: other.id, cookies, boards: round.boards(other.id), client: ctx.client } : null;
    const kept = Object.fromEntries(SESSION_COOKIE_NAMES.filter((n) => cookies[n]).map((n) => [n, cookies[n]]));
    const user = userFromCookie(ctx, kept);
    if (!user) return null;
    // The edition's rule for browser sessions (src/edition.ts `sessionRule`): a person that it stops gets no socket,
    // and an open socket closes at its next check.
    try {
      edition.sessionRule?.(ctx, user, null);
    } catch {
      return null;
    }
    return { userId: user.id, cookies: kept, boards: round.boards(user.id), client: ctx.client };
  }

  /** True when the person has MAX_SOCKETS_PER_USER open sockets here: a new one is refused. */
  full(userId: string): boolean {
    return this.state.getWebSockets(userId.slice(0, 256)).length >= MAX_SOCKETS_PER_USER;
  }

  /** Take a new socket for an authorized session; returns the client's end. */
  accept(auth: LiveAuth): WebSocket {
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    const origin = clientId(auth.client);
    this.state.acceptWebSocket(server, [auth.userId.slice(0, 256)]);
    server.serializeAttachment({ id: crypto.randomUUID(), u: auth.userId, c: auth.cookies, sub: null, ...(origin ? { o: origin } : {}) } satisfies Attachment);
    this.clients.set(server, { userId: auth.userId, boards: auth.boards, subscribed: null, checked: Date.now(), origin });
    return client;
  }

  /** Know every open socket's client again after the object was out of memory. Call before a request or alarm writes. */
  warm(): void {
    const sockets = this.state.getWebSockets();
    if (!this.swept) {
      this.swept = true;
      this.sweep(sockets);
    }
    if (sockets.every((ws) => this.clients.has(ws))) return;
    const ctx = this.makeCtx();
    const round = new Round(ctx);
    for (const ws of sockets) if (!this.clients.has(ws)) this.restore(ctx, ws, round);
  }

  /** Subscriptions kept in `_meta` whose sockets are gone (closed while the object was down). */
  private sweep(sockets: WebSocket[]): void {
    const ctx = this.makeCtx();
    const kept = ctx.db.raw<{ key: string }>("SELECT key FROM _meta WHERE key LIKE ?", `${SUB_KEY}%`);
    if (!kept.length) return;
    const open = new Set(sockets.map((ws) => (ws.deserializeAttachment() as Attachment | null)?.id));
    for (const { key } of kept) if (!open.has(key.slice(SUB_KEY.length))) ctx.db.run("DELETE FROM _meta WHERE key = ?", key);
  }

  private restore(ctx: Ctx, ws: WebSocket, round: Round): Client | null {
    const a = ws.deserializeAttachment() as Attachment | null;
    const auth = a ? Hub.authorize(ctx, a.c, round) : null;
    if (!a || !auth || auth.userId !== a.u) {
      this.drop(ws, 4401);
      return null;
    }
    const sub = a.big ? ctx.db.meta<string[]>(SUB_KEY + a.id) ?? null : a.sub ?? null;
    const client: Client = { userId: a.u, boards: auth.boards, subscribed: sub ? new Set(sub) : null, checked: Date.now(), origin: clientId(a.o) };
    this.clients.set(ws, client);
    return client;
  }

  /** Re-check a client whose minute is up; false (and the socket is closed) if its session is no longer valid. */
  private current(ctx: Ctx, ws: WebSocket, client: Client, round: Round): boolean {
    if (Date.now() - client.checked < REVALIDATE_SECONDS * 1000) return true;
    const a = ws.deserializeAttachment() as Attachment | null;
    const auth = a ? Hub.authorize(ctx, a.c, round) : null;
    if (!auth || auth.userId !== client.userId) {
      this.drop(ws, 4401);
      return false;
    }
    client.boards = auth.boards;
    client.checked = Date.now();
    return true;
  }

  private send(ws: WebSocket, payload: string): void {
    try {
      ws.send(payload);
    } catch {
      this.remove(ws);
    }
  }

  private drop(ws: WebSocket, code: number): void {
    this.remove(ws);
    try {
      ws.close(code);
    } catch {
      // already closed
    }
  }

  /** Close every socket of these people now (a socket's tag is its person's id). Their browsers open a new one, which
   *  is checked as any new socket. Returns the number closed. */
  closeUsers(userIds: Iterable<string>, code = 4401, reason = "Signed out"): number {
    let n = 0;
    for (const id of new Set(userIds)) {
      for (const ws of this.state.getWebSockets(id.slice(0, 256))) {
        this.remove(ws);
        try {
          ws.close(code, reason);
        } catch {
          // already closed
        }
        n++;
      }
    }
    return n;
  }

  /** Forget a socket (it closed or failed). */
  remove(ws: WebSocket): void {
    this.clients.delete(ws);
    let a: Attachment | null = null;
    try {
      a = ws.deserializeAttachment() as Attachment | null;
    } catch {
      // nothing attached
    }
    if (a?.big) this.makeCtx().db.run("DELETE FROM _meta WHERE key = ?", SUB_KEY + a.id);
  }

  /** Narrow row events to these boards. Only filters: visibility still decides what the client hears. */
  private subscribe(ctx: Ctx, ws: WebSocket, client: Client, boardIds: Set<string> | null): void {
    // The same list as now: nothing to write.
    if (sameSubscription(client.subscribed, boardIds)) return;
    // A few narrowed lists a minute for each socket: a page shows other boards when a person moves. Over that, the socket
    // hears every board it can see until the minute ends. That loses no event and writes no large `_meta` row. The next
    // list after the minute narrows it again.
    const now = Date.now();
    if (!client.subsSince || now - client.subsSince >= 60_000) {
      client.subsSince = now;
      client.subs = 0;
    }
    if ((client.subs ?? 0) >= MAX_SUBSCRIBE_PER_MINUTE) {
      if (client.subscribed === null) return;
      boardIds = null;
    } else client.subs = (client.subs ?? 0) + 1;
    client.subscribed = boardIds;
    const a = ws.deserializeAttachment() as Attachment;
    const list = boardIds ? [...boardIds] : null;
    const big = list !== null && list.length > ATTACHED_SUBSCRIPTIONS;
    if (big) ctx.db.setMeta(SUB_KEY + a.id, list);
    else if (a.big) ctx.db.run("DELETE FROM _meta WHERE key = ?", SUB_KEY + a.id);
    ws.serializeAttachment({ id: a.id, u: a.u, c: a.c, sub: big ? null : list, big, ...(a.o ? { o: a.o } : {}) } satisfies Attachment);
  }

  /** A message from a client: `ping`, or `{"subscribe": [board ids] | null}`. Anything else is ignored. */
  message(ws: WebSocket, msg: string | ArrayBuffer): void {
    this.warm();
    const ctx = this.makeCtx();
    const round = new Round(ctx);
    const client = this.clients.get(ws) ?? this.restore(ctx, ws, round);
    if (!client || !this.current(ctx, ws, client, round)) return;
    if (typeof msg !== "string") return;
    if (msg === "ping") {
      this.send(ws, "pong");
      return;
    }
    const ids = subscription(msg);
    if (ids !== false) this.subscribe(ctx, ws, client, ids);
  }

  /** Send the messages of a finished request or job, in order, each to the clients that may hear it. */
  broadcast(messages: readonly Record<string, unknown>[]): void {
    if (!messages.length) return;
    this.warm();
    if (!this.clients.size) return;
    const ctx = this.makeCtx();
    // What each client saw in the workspaces whose visibility these messages may change, before any re-check.
    const refreshing = new Set(messages.filter((m) => !m.to && m.v && typeof m.w === "string").map((m) => m.w as string));
    const before = new Map<string, Map<WebSocket, Set<string>>>();
    for (const wsId of refreshing) {
      const seen = new Map<WebSocket, Set<string>>();
      for (const [ws, c] of this.clients) if (c.boards.has(wsId)) seen.set(ws, new Set(c.boards.get(wsId)));
      before.set(wsId, seen);
    }
    // One round for every client whose minute is up: each user and each workspace is worked out once.
    const round = new Round(ctx);
    for (const [ws, c] of [...this.clients]) this.current(ctx, ws, c, round);
    const refreshed = new Set<string>();
    const sight = new RowSight(ctx);

    for (const full of messages) {
      // `o`: the client id of the tab whose request caused the message. Only that tab's socket gets it.
      const { o, ...msg } = full;
      const origin = clientId(o);
      const plain = JSON.stringify(msg);
      const own = origin ? JSON.stringify({ ...msg, o: origin }) : plain;
      // A row message for a client that may not see the row: the board only.
      const rowId = typeof msg.r === "string" && typeof msg.b === "string" ? msg.r : null;
      const blind = rowId ? JSON.stringify({ ...msg, r: null, u: null }) : plain;
      const payload = (c: Client) => (rowId && !sight.sees(c.userId, msg.b as string, rowId) ? blind
        : origin !== null && c.origin === origin ? own : plain);
      if (msg.to) {
        for (const [ws, c] of [...this.clients]) if (c.userId === msg.to) this.send(ws, payload(c));
        continue;
      }
      const wsId = msg.w, boardId = msg.b, kind = String(msg.t ?? "");
      if (!msg.v || typeof wsId !== "string") {
        for (const [ws, c] of [...this.clients]) if (hears(c, wsId, boardId, pageEvent(kind))) this.send(ws, payload(c));
        continue;
      }
      const seen = before.get(wsId)!;
      if (!refreshed.has(wsId)) {
        refreshed.add(wsId);
        // The same stretch as the checks above, so the round's snapshot of the workspace is current.
        const fresh = round.workspace(wsId);
        for (const ws of seen.keys()) {
          const c = this.clients.get(ws);
          if (!c) continue;
          // Only this workspace changes; one the user has left drops out.
          const now = fresh.get(c.userId);
          if (now) c.boards.set(wsId, now);
          else c.boards.delete(wsId);
        }
      }
      for (const [ws, was] of seen) {
        const c = this.clients.get(ws);
        // Also tell clients that just lost sight of the board, so it leaves their sidebar.
        if (c && ((typeof boardId === "string" && was.has(boardId)) || hears(c, wsId, boardId, true))) this.send(ws, payload(c));
      }
    }
  }
}
