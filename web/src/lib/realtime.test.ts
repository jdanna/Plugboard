// @vitest-environment happy-dom
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../edition", () => ({ noteResponse: () => {} }));
const { CLIENT_ID } = await import("./api");
const { registerEventTypes } = await import("./events");
const { setShownWorkspace, shownWorkspaceId } = await import("./storage");
const { MAX_ROW_FETCHES, ORDER_GAP_MS, RELOAD_FIRST_MS, UPDATE_ROW_KEY, connectRealtime, feedPath, heardTooLate, ownRowEdits, reconnectDelay,
  rowEditEvent } = await import("./realtime");

/** A WebSocket that the test opens, answers and drops by hand. */
class FakeSocket {
  static all: FakeSocket[] = [];
  readyState = 0;
  sent: string[] = [];
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  constructor(public url: string) { FakeSocket.all.push(this); }
  send(data: string) { this.sent.push(data); }
  close() { this.closed = true; this.readyState = 3; }
  open() { this.readyState = 1; this.onopen?.(); }
  receive(data: string) { this.onmessage?.({ data }); }
}

describe("reconnectDelay", () => {
  it("doubles up to 32 s, with jitter between half and all of it", () => {
    expect(reconnectDelay(1, () => 0)).toBe(500);
    expect(reconnectDelay(1, () => 1)).toBe(1000);
    expect(reconnectDelay(3, () => 0.5)).toBe(3000);
    expect(reconnectDelay(6, () => 1)).toBe(32_000);
    expect(reconnectDelay(9, () => 1)).toBe(32_000);
  });
});

describe("connectRealtime", () => {
  beforeEach(() => {
    FakeSocket.all = [];
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeSocket);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("closes a socket that does not answer a ping, and opens a new one", () => {
    const stop = connectRealtime(new QueryClient());
    const first = FakeSocket.all[0];
    first.open();
    vi.advanceTimersByTime(25_000);
    expect(first.sent).toContain("ping");
    first.receive("pong");
    vi.advanceTimersByTime(25_000 + 9_000); // the second ping, 9 s on
    expect(first.closed).toBe(false);
    first.receive("pong"); // answered in time
    vi.advanceTimersByTime(16_000); // the third ping
    vi.advanceTimersByTime(9_999);
    expect(first.closed).toBe(false);
    vi.advanceTimersByTime(1);
    expect(first.closed).toBe(true); // no answer to the third ping in 10 s
    expect(FakeSocket.all).toHaveLength(1);
    vi.advanceTimersByTime(1_000);
    expect(FakeSocket.all).toHaveLength(2);
    stop();
    expect(FakeSocket.all[1].closed).toBe(true);
  });

  it("reconnects after a drop, and stops for good on clean-up", () => {
    const stop = connectRealtime(new QueryClient());
    FakeSocket.all[0].open();
    FakeSocket.all[0].onclose?.();
    vi.advanceTimersByTime(1_000);
    expect(FakeSocket.all).toHaveLength(2);
    stop();
    FakeSocket.all[1].onclose?.();
    vi.advanceTimersByTime(60_000);
    expect(FakeSocket.all).toHaveLength(2);
  });

  it("after a reconnect, refetches after a random delay, not at once", () => {
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, "invalidateQueries");
    const stop = connectRealtime(qc);
    FakeSocket.all[0].open();
    spy.mockClear();
    FakeSocket.all[0].onclose?.();
    vi.advanceTimersByTime(1_000);
    FakeSocket.all[1].open();
    expect(spy).not.toHaveBeenCalledWith();
    vi.advanceTimersByTime(5_000);
    expect(spy).toHaveBeenCalledWith();
    stop();
  });
});

describe("heardTooLate", () => {
  it("names the board queries that arrived before the first open, not other queries or those arriving later", () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const qc = new QueryClient();
    qc.setQueryData(["rows", "b", { filters: [] }], { rows: [], total: 0, limit: 0, offset: 0 });
    qc.setQueryData(["board", "b"], { id: "b" });
    qc.setQueryData(["me"], { id: "u" });
    vi.setSystemTime(3_000);
    qc.setQueryData(["row", "r"], { id: "r" });
    const keys = heardTooLate(qc, 2_000).map((q) => q.queryKey[0]).sort();
    expect(keys).toEqual(["board", "rows"]);
    // An observer alone does not matter: the query's data time does.
    new QueryObserver(qc, { queryKey: ["order", "b"], enabled: false });
    expect(heardTooLate(qc, 2_000)).toHaveLength(2);
    vi.useRealTimers();
  });
});

/** The flags of the server's registry (`EVENT_TYPES` in app/src/services/events.ts) for the events these tests send. */
const FLAGS = {
  public: false, page: null, renames: false, schema: false, structural: false, columns: false, row: null, linking: false,
  comments: false, subitems: false, bulk: false, trash: false, inbox: false, reset: false, visibility: "never",
};
const EVENTS = {
  "row.updated": { ...FLAGS, public: true, row: "patch", linking: true },
  "row.reordered": { ...FLAGS, row: "place" },
  "row.restored": { ...FLAGS, public: true, row: "place", linking: true, trash: true },
  "subitems.changed": { ...FLAGS, row: "patch", subitems: true },
  "comment.created": { ...FLAGS, public: true, row: "patch", comments: true },
  "rows.bulk": { ...FLAGS, structural: true, bulk: true, trash: true },
};

describe("this tab's own live messages", () => {
  const ROW = { id: "r1", board_id: "b", group_id: "g", position: 1, values: { f: "new" }, updated_at: "2026-06-01T12:00:00.000Z" };
  const msg = (extra: Record<string, unknown> = {}) => JSON.stringify({ t: "row.updated", w: "w", b: "b", r: "r1", u: "u", ...extra });
  let qc: QueryClient;
  let fetched: string[];
  let spy: { mock: { calls: unknown[] } };
  let sock: FakeSocket;
  let stop: () => void;

  /** One `useUpdateRow` edit as the mutation cache sees it: the same key and variables, with `answer` as the request. */
  const edit = (rowId: string, answer: () => Promise<unknown> = async () => ROW) =>
    qc.getMutationCache().build(qc, { mutationKey: [UPDATE_ROW_KEY], mutationFn: answer }).execute({ rowId }).catch(() => undefined);
  const rowFetches = () => fetched.filter((u) => u.includes("/rows/r1"));
  const flushed = () => vi.advanceTimersByTimeAsync(600);

  beforeEach(() => {
    FakeSocket.all = [];
    fetched = [];
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeSocket);
    vi.stubGlobal("fetch", async (url: string) => {
      fetched.push(url);
      return new Response(JSON.stringify(ROW), { status: 200 });
    });
    registerEventTypes({ events: EVENTS } as never);
    qc = new QueryClient();
    qc.setQueryData(["rows", "b", { filters: [] }], { rows: [ROW], total: 1, limit: 0, offset: 0 });
    spy = vi.spyOn(qc, "invalidateQueries");
    stop = connectRealtime(qc);
    sock = FakeSocket.all[0];
    sock.open();
    (spy as unknown as { mockClear: () => void }).mockClear();
  });
  afterEach(() => {
    stop();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const keys = () => (spy.mock.calls as [{ queryKey?: unknown[] }?][]).map(([f]) => JSON.stringify(f?.queryKey));

  it("opens the socket with the tab's client id, which is 32 hexadecimal characters", () => {
    expect(CLIENT_ID).toMatch(/^[0-9a-f]{32}$/);
    expect(sock.url.endsWith(`/api/ws?client=${CLIENT_ID}`)).toBe(true);
  });

  it("does not fetch the row again after its own edit, but still refetches the orders and filtered lists", async () => {
    await edit("r1");
    sock.receive(msg({ o: CLIENT_ID }));
    await flushed();
    expect(rowFetches()).toEqual([]);
    expect(keys()).not.toContain('["row","r1"]');
    expect(keys()).not.toContain('["activity","r1"]');
    expect(keys()).toContain('["order","b"]');
    expect(keys()).toContain('["rows","b"]');
    expect(keys()).toContain('["notebook-refs"]');
  });

  it("does not fetch the row when the message comes before the edit's answer", async () => {
    let answer!: (row: unknown) => void;
    const done = edit("r1", () => new Promise((r) => { answer = r; }));
    await vi.advanceTimersByTimeAsync(0);
    sock.receive(msg({ o: CLIENT_ID }));
    await flushed();
    expect(rowFetches()).toEqual([]);
    answer(ROW);
    await done;
  });

  it("does not fetch the row after its own edit that only moved it", async () => {
    await edit("r1");
    sock.receive(msg({ t: "row.reordered", o: CLIENT_ID }));
    await flushed();
    expect(rowFetches()).toEqual([]);
  });

  it("fetches the row for a message of another tab, of another person, or of a job", async () => {
    await edit("r1");
    sock.receive(msg());
    await flushed();
    expect(rowFetches()).toEqual(["/api/v1/rows/r1?format=values"]);
    expect(keys()).toContain('["row","r1"]');
    expect(keys()).toContain('["activity","r1"]');
  });

  it("fetches the row for a message with another client id", async () => {
    await edit("r1");
    sock.receive(msg({ o: "f".repeat(32) }));
    await flushed();
    expect(rowFetches()).toHaveLength(1);
  });

  it("fetches the row for its own request that is not a `useUpdateRow` edit", async () => {
    sock.receive(msg({ o: CLIENT_ID }));
    await flushed();
    expect(rowFetches()).toHaveLength(1);
  });

  it("fetches the row when the edit of this tab was of another row", async () => {
    await edit("r2");
    sock.receive(msg({ o: CLIENT_ID }));
    await flushed();
    expect(rowFetches()).toHaveLength(1);
  });

  it("fetches the row when its edit failed", async () => {
    await edit("r1", async () => { throw new Error("no"); });
    sock.receive(msg({ o: CLIENT_ID }));
    await flushed();
    expect(rowFetches()).toHaveLength(1);
  });

  it("fetches the row when the same batch also holds a message about it from somewhere else", async () => {
    await edit("r1");
    sock.receive(msg({ o: CLIENT_ID }));
    sock.receive(msg());
    await flushed();
    expect(rowFetches()).toHaveLength(1);
    await edit("r1");
    sock.receive(msg());
    sock.receive(msg({ o: CLIENT_ID }));
    await flushed();
    expect(rowFetches()).toHaveLength(2);
  });

  it("lets one edit cover one message: two own messages after one edit fetch the row", async () => {
    await edit("r1");
    sock.receive(msg({ o: CLIENT_ID }));
    sock.receive(msg({ o: CLIENT_ID }));
    await flushed();
    expect(rowFetches()).toHaveLength(1);
  });

  it("covers two own messages in one batch with two edits", async () => {
    await edit("r1");
    await edit("r1");
    sock.receive(msg({ o: CLIENT_ID }));
    sock.receive(msg({ o: CLIENT_ID }));
    await flushed();
    expect(rowFetches()).toEqual([]);
  });

  it("handles its own messages of other kinds in full", async () => {
    await edit("r1");
    sock.receive(msg({ t: "comment.created", o: CLIENT_ID }));
    await flushed();
    expect(rowFetches()).toHaveLength(1);
    expect(keys()).toContain('["comments","r1"]');
    expect(keys()).toContain('["row","r1"]');
  });

  it("fetches the row for an own message that comes long after the edit's answer", async () => {
    await edit("r1");
    await vi.advanceTimersByTimeAsync(6_000);
    sock.receive(msg({ o: CLIENT_ID }));
    await flushed();
    expect(rowFetches()).toHaveLength(1);
  });
});

describe("a stream of live changes on a big board", () => {
  const row = (i: number) => ({ id: `r${i}`, board_id: "b", group_id: "g", position: i, values: { f: `v${i}` }, updated_at: "2026-06-01T12:00:00.000Z" });
  const ROWS = Array.from({ length: 150 }, (_, i) => row(i));
  const msg = (i: number) => JSON.stringify({ t: "row.updated", w: "w", b: "b", r: `r${i}`, u: "u" });
  let qc: QueryClient;
  let requests: { url: string; body: unknown }[];
  let hidden: Set<string>;
  let spy: { mock: { calls: unknown[] }; mockClear: () => void };
  let sock: FakeSocket;
  let stop: () => void;

  beforeEach(() => {
    FakeSocket.all = [];
    requests = [];
    hidden = new Set();
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeSocket);
    vi.stubGlobal("fetch", async (url: string, init?: { body?: string }) => {
      const body = init?.body ? JSON.parse(init.body) : null;
      requests.push({ url, body });
      if (url.endsWith("/rows/batch")) {
        const rows = (body.ids as string[]).filter((id) => !hidden.has(id)).map((id) => ({ ...row(Number(id.slice(1))), values: { f: "fresh" } }));
        return new Response(JSON.stringify({ rows }), { status: 200 });
      }
      return new Response(JSON.stringify(row(Number(url.match(/rows\/r(\d+)/)?.[1] ?? 0))), { status: 200 });
    });
    registerEventTypes({ events: EVENTS } as never);
    qc = new QueryClient();
    qc.setQueryData(["rows", "b", {}], { rows: ROWS, total: ROWS.length, limit: 0, offset: 0 });
    qc.setQueryData(["rows", "b", { sort: [{ field_id: "f" }] }], { rows: ROWS, total: ROWS.length, limit: 0, offset: 0 });
    spy = vi.spyOn(qc, "invalidateQueries") as never;
    stop = connectRealtime(qc);
    sock = FakeSocket.all[0];
    sock.open();
    spy.mockClear();
  });
  afterEach(() => {
    stop();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const calls = () => spy.mock.calls as [{ queryKey?: unknown[]; exact?: boolean }?][];
  const orderFetches = () => calls().filter(([f]) => JSON.stringify(f?.queryKey) === '["order","b"]').length;
  const wholeReloads = () => calls().filter(([f]) => f?.exact && JSON.stringify(f.queryKey) === '["rows","b",{}]').length;
  const rowReads = () => requests.filter((r) => r.url.includes("/rows/"));
  const batch = async (from: number, n: number) => {
    for (let i = from; i < from + n; i++) sock.receive(msg(i));
    await vi.advanceTimersByTimeAsync(600);
  };

  it("reads the changed rows of a board with one request for each batch, and its ordered lists once in ORDER_GAP_MS", async () => {
    await batch(0, 10);
    await batch(10, 10);
    await batch(20, 10);
    expect(rowReads().map((r) => r.url)).toEqual(Array(3).fill("/api/v1/boards/b/rows/batch"));
    expect(rowReads().map((r) => (r.body as { ids: string[] }).ids.length)).toEqual([10, 10, 10]);
    // The rows of the answer are in the caches.
    const whole = qc.getQueryData<{ rows: { id: string; values: { f: string } }[] }>(["rows", "b", {}])!;
    expect(whole.rows.find((r) => r.id === "r25")!.values.f).toBe("fresh");
    // The first batch fetches the ordered lists at once; the others wait for the end of ORDER_GAP_MS, together.
    expect(orderFetches()).toBe(1);
    await vi.advanceTimersByTimeAsync(ORDER_GAP_MS);
    expect(orderFetches()).toBe(2);
    await vi.advanceTimersByTimeAsync(ORDER_GAP_MS * 3);
    expect(orderFetches()).toBe(2);
    expect(wholeReloads()).toBe(0);
  });

  it("reads one changed row with GET /rows/{id}", async () => {
    await batch(7, 1);
    expect(rowReads().map((r) => r.url)).toEqual(["/api/v1/rows/r7?format=values"]);
  });

  it("reloads the lists when the answer leaves out a row the reader cannot see", async () => {
    hidden.add("r3");
    await batch(0, 5);
    expect(wholeReloads()).toBe(1);
  });

  it("reloads the whole lists for more than MAX_ROW_FETCHES rows, and waits longer while such batches keep coming", async () => {
    await batch(0, MAX_ROW_FETCHES + 1);
    expect(rowReads()).toEqual([]);
    expect(wholeReloads()).toBe(1);
    await batch(0, MAX_ROW_FETCHES + 1);
    expect(wholeReloads()).toBe(1);
    await vi.advanceTimersByTimeAsync(RELOAD_FIRST_MS);
    expect(wholeReloads()).toBe(2);
    // The next wait is twice as long.
    await batch(0, MAX_ROW_FETCHES + 1);
    await vi.advanceTimersByTimeAsync(RELOAD_FIRST_MS);
    expect(wholeReloads()).toBe(2);
    await vi.advanceTimersByTimeAsync(RELOAD_FIRST_MS);
    expect(wholeReloads()).toBe(3);
  });
});

describe("rowEditEvent", () => {
  it("is true only for a change of one row's values, group or position", () => {
    const ev = (name: keyof typeof EVENTS) => EVENTS[name] as never;
    expect(rowEditEvent(ev("row.updated"))).toBe(true);
    expect(rowEditEvent(ev("row.reordered"))).toBe(true);
    expect(rowEditEvent(ev("row.restored"))).toBe(false);
    expect(rowEditEvent(ev("subitems.changed"))).toBe(false);
    expect(rowEditEvent(ev("comment.created"))).toBe(false);
    expect(rowEditEvent(ev("rows.bulk"))).toBe(false);
  });
});

describe("ownRowEdits", () => {
  it("stops listening on `stop`", async () => {
    const qc = new QueryClient();
    const own = ownRowEdits(qc);
    own.stop();
    await qc.getMutationCache().build(qc, { mutationKey: [UPDATE_ROW_KEY], mutationFn: async () => ({}) }).execute({ rowId: "r1" });
    expect(own.covers("r1")).toBe(false);
  });

  it("ignores mutations with another key", async () => {
    const qc = new QueryClient();
    const own = ownRowEdits(qc);
    await qc.getMutationCache().build(qc, { mutationKey: ["other"], mutationFn: async () => ({}) }).execute({ rowId: "r1" });
    expect(own.covers("r1")).toBe(false);
    own.stop();
  });

  it("uses the mutation key that `useUpdateRow` has", async () => {
    const { readFileSync } = await import("node:fs");
    const hooks = readFileSync("src/lib/hooks.ts", "utf8"); // Vitest runs in `web/`
    expect(hooks).toContain(`const UPDATE_ROW = ["${UPDATE_ROW_KEY}"];`);
    expect(hooks).toMatch(/export function useUpdateRow\(\) \{[\s\S]{0,200}mutationKey: UPDATE_ROW,/);
  });
});

describe("the socket of a workspace whose data is kept apart", () => {
  const me = (feeds?: string[]) => ({ workspaces: [{ id: "w1" }, { id: "w2" }], ...(feeds ? { feeds } : {}) }) as never;

  it("is for the shown workspace only when /me names it in feeds", () => {
    expect(feedPath(me(), "w2")).toBeNull();
    expect(feedPath(undefined, "w2")).toBeNull();
    expect(feedPath(me(["w2"]), "w1")).toBeNull();
    expect(feedPath(me(["w2"]), "w2")).toBe(`/api/ws?w=w2&client=${CLIENT_ID}`);
    // Without a stored workspace, or with one that is gone, the page shows the first of the list.
    expect(feedPath(me(["w1"]), null)).toBe(`/api/ws?w=w1&client=${CLIENT_ID}`);
    expect(feedPath(me(["w1"]), "gone")).toBe(`/api/ws?w=w1&client=${CLIENT_ID}`);
  });

  it("opens next to the main socket, follows the workspace and gets the subscription", async () => {
    const qc = new QueryClient();
    localStorage.setItem("plugboard:workspace", "w2");
    qc.setQueryData(["me"], { workspaces: [{ id: "w1" }, { id: "w2" }], feeds: ["w2"] });
    FakeSocket.all = [];
    vi.stubGlobal("WebSocket", FakeSocket);
    const stop = connectRealtime(qc);
    expect(FakeSocket.all.map((s) => s.url.replace(/^.*\/api/, "/api"))).toEqual([`/api/ws?client=${CLIENT_ID}`, `/api/ws?w=w2&client=${CLIENT_ID}`]);
    FakeSocket.all[1].open();
    expect(FakeSocket.all[1].sent).toEqual([JSON.stringify({ subscribe: [] })]);
    // The page changes to a workspace that the main socket carries: the second socket closes.
    localStorage.setItem("plugboard:workspace", "w1");
    qc.setQueryData(["me"], { workspaces: [{ id: "w1" }, { id: "w2" }], feeds: ["w2"] });
    await Promise.resolve();
    await Promise.resolve();
    expect(FakeSocket.all[1].closed).toBe(true);
    expect(FakeSocket.all.length).toBe(2);
    stop();
    localStorage.removeItem("plugboard:workspace");
    vi.unstubAllGlobals();
  });

  it("follows the workspace that this tab shows, not the one that another tab stored", async () => {
    const qc = new QueryClient();
    qc.setQueryData(["me"], { workspaces: [{ id: "w1" }, { id: "w2" }], feeds: ["w2"] });
    localStorage.setItem("plugboard:workspace", "w2"); // another tab switched to w2
    setShownWorkspace("w1");
    expect(shownWorkspaceId()).toBe("w1");
    FakeSocket.all = [];
    vi.stubGlobal("WebSocket", FakeSocket);
    const stop = connectRealtime(qc);
    expect(FakeSocket.all.length).toBe(1);
    // A cache event (a burst) does not move this tab's socket to the stored workspace.
    qc.setQueryData(["me"], { workspaces: [{ id: "w1" }, { id: "w2" }], feeds: ["w2"] });
    await Promise.resolve();
    await Promise.resolve();
    expect(FakeSocket.all.length).toBe(1);
    // This tab switches to w2: its socket opens at once.
    setShownWorkspace("w2");
    expect(FakeSocket.all.map((s) => s.url.replace(/^.*\/api/, "/api"))).toEqual([`/api/ws?client=${CLIENT_ID}`, `/api/ws?w=w2&client=${CLIENT_ID}`]);
    stop();
    setShownWorkspace(null);
    localStorage.removeItem("plugboard:workspace");
    vi.unstubAllGlobals();
  });
});
