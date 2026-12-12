/** Limits on uploads: one large request body at a time (src/services/files.ts `LargeBodyGate`, used by api/deps.ts `largeBodyTurn`),
 *  the declared length of an upload (src/api/routes/files.ts), and the plan's storage, checked again after the write. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { declaredLength } from "../src/api/routes/files";
import { actor } from "../src/services/actor";
import { LimitReached } from "../src/services/entitlements";
import { LARGE_BODY_BYTES, LargeBodyGate, hasLargeBody, storeUpload } from "../src/services/files";
import { type FakeBucket, bucket } from "./bucket";
import { ctx, db, seed } from "./rowQueryWorld";

const req = (method: string, length: string | null, body: unknown = {}) =>
  ({ method, body, headers: new Headers(length === null ? {} : { "content-length": length }) }) as unknown as Request;

describe("a large request body", () => {
  it("is one above 16 MiB, or one of unknown length", () => {
    expect(hasLargeBody(req("POST", "1000"))).toBe(false);
    expect(hasLargeBody(req("POST", String(LARGE_BODY_BYTES)))).toBe(false);
    expect(hasLargeBody(req("POST", String(LARGE_BODY_BYTES + 1)))).toBe(true);
    expect(hasLargeBody(req("PUT", "104857600"))).toBe(true);
    expect(hasLargeBody(req("POST", null))).toBe(true);
    expect(hasLargeBody(req("POST", "abc"))).toBe(true);
    // No body, or a method that has none.
    expect(hasLargeBody(req("POST", null, null))).toBe(false);
    expect(hasLargeBody(req("GET", "104857600"))).toBe(false);
  });

  it("the declared length of an upload is a whole number, or nothing", () => {
    expect(declaredLength("1048576")).toBe(1048576);
    expect(declaredLength(" 12 ")).toBe(12);
    expect(declaredLength("0")).toBe(0);
    for (const bad of [null, undefined, "", "-1", "1.5", "1e9", "12, 12", "0x10"]) expect(declaredLength(bad)).toBeNull();
  });
});

describe("the gate for large bodies", () => {
  afterEach(() => vi.useRealTimers());

  it("lets one in, and the next ones in their order", async () => {
    const gate = new LargeBodyGate();
    const order: string[] = [];
    const first = await gate.enter();
    expect(first).toBeTypeOf("function");
    const second = gate.enter().then((r) => (order.push("second"), r));
    const third = gate.enter().then((r) => (order.push("third"), r));
    await Promise.resolve();
    expect(order).toEqual([]);
    first!();
    first!(); // a second call ends nothing more
    const releaseSecond = await second;
    await Promise.resolve();
    expect(order).toEqual(["second"]);
    releaseSecond!();
    const releaseThird = await third;
    expect(order).toEqual(["second", "third"]);
    releaseThird!();
    // Free again: the next one does not wait.
    const again = await gate.enter();
    expect(again).toBeTypeOf("function");
  });

  it("refuses when too many wait, and when the wait is too long", async () => {
    vi.useFakeTimers();
    const gate = new LargeBodyGate(1000, 1);
    const first = await gate.enter();
    const waits = gate.enter();
    expect(await gate.enter()).toBeNull(); // one waits already
    await vi.advanceTimersByTimeAsync(1001);
    expect(await waits).toBeNull();
    // The one that gave up is not woken later: the turn goes to a new request.
    first!();
    expect(await gate.enter()).toBeTypeOf("function");
  });
});

describe("the plan's storage", () => {
  it("is checked again after the write: uploads that ran together do not pass it, and the object is deleted", async () => {
    const world = seed(5);
    const files = bucket();
    (ctx.env as unknown as { FILES: FakeBucket }).FILES = files;
    const background: Promise<unknown>[] = [];
    Object.assign(ctx.owner, { background: (p: Promise<unknown>) => void background.push(p) });
    const act = actor({ type: "user", user_id: world.users[0] });
    db.setMeta("entitlements", { plan: "standard", seats: 10, storage_bytes: 1000, automation_runs_per_month: 0, api_requests_per_minute: 0, features: {}, flags: {},
      updated_at: "2026-12-01T00:00:00.000Z" });
    const upload = (name: string) => storeUpload(ctx, act, world.ws, { name, type: "text/plain", size: 600, body: "x".repeat(600) });
    // Both pass the check before the write (600 of 1000 bytes each); only one record fits.
    const results = await Promise.allSettled([upload("a.txt"), upload("b.txt")]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    const refused = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(refused.reason).toBeInstanceOf(LimitReached);
    expect(Number(db.value("SELECT coalesce(sum(size), 0) FROM stored_file"))).toBe(600);
    // The object of the refused upload is deleted in the background.
    await Promise.all(background);
    expect([...files.objects.keys()].filter((k) => k.endsWith(".txt")).length).toBe(1);
    // A third upload is refused before any write.
    await expect(upload("c.txt")).rejects.toBeInstanceOf(LimitReached);
    expect([...files.objects.keys()].filter((k) => k.endsWith(".txt")).length).toBe(1);
  });
});
