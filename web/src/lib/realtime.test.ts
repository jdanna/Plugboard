// @vitest-environment happy-dom
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../edition", () => ({ noteResponse: () => {} }));
const { connectRealtime, heardTooLate, reconnectDelay } = await import("./realtime");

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
