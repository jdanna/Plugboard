/** The streamed upload (src/services/files.ts `storeStream`): the file goes to R2 as a stream of a known length. The
 *  limits are those of `storeUpload`. A streamed upload does not wait at the gate for large bodies. */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { actor } from "../src/services/actor";
import { LimitReached } from "../src/services/entitlements";
import { Invalid } from "../src/services/errors";
import { hasLargeBody, isStreamedUpload, storeStream } from "../src/services/files";
import { type FakeBucket, bucket } from "./bucket";
import { ctx, db, seed } from "./rowQueryWorld";

/** `FixedLengthStream` exists only in the Workers runtime. This one has the same rule: an error when the bytes are
 *  more or fewer than the length. */
class FixedLength extends TransformStream<Uint8Array, Uint8Array> {
  constructor(length: number) {
    let seen = 0;
    super({
      transform(chunk, controller) {
        seen += chunk.byteLength;
        if (seen > length) controller.error(new TypeError("too many bytes"));
        else controller.enqueue(chunk);
      },
      flush(controller) {
        if (seen !== length) controller.error(new TypeError("too few bytes"));
      },
    });
  }
}

const streamOf = (...chunks: string[]) => new ReadableStream<Uint8Array>({
  start(controller) {
    for (const c of chunks) controller.enqueue(new TextEncoder().encode(c));
    controller.close();
  },
});

describe("a streamed upload", () => {
  let files: FakeBucket;
  let background: Promise<unknown>[];
  let world: ReturnType<typeof seed>;
  let act: ReturnType<typeof actor>;
  const stored = () => [...files.objects.keys()].filter((k) => !k.includes("previews/"));
  const entitle = (storage_bytes: number) => db.setMeta("entitlements", { plan: "standard", seats: 10, storage_bytes, automation_runs_per_month: 0,
    api_requests_per_minute: 0, features: {}, flags: {}, updated_at: "2026-12-01T00:00:00.000Z" });

  beforeAll(() => void ((globalThis as unknown as { FixedLengthStream: unknown }).FixedLengthStream = FixedLength));
  afterAll(() => void delete (globalThis as unknown as { FixedLengthStream?: unknown }).FixedLengthStream);
  beforeEach(() => {
    world = seed(5);
    files = bucket();
    (ctx.env as unknown as { FILES: FakeBucket }).FILES = files;
    background = [];
    Object.assign(ctx.owner, { background: (p: Promise<unknown>) => void background.push(p) });
    act = actor({ type: "user", user_id: world.users[0] });
  });

  it("stores the bytes and the record", async () => {
    const f = await storeStream(ctx, act, world.ws, { name: "dir/notes.txt", type: null, size: 11, body: streamOf("hello ", "world") });
    expect(f).toMatchObject({ filename: "notes.txt", content_type: "text/plain", size: 11, workspace_id: world.ws, uploaded_by: world.users[0] });
    expect(db.value("SELECT size FROM stored_file WHERE id = ?", f.id)).toBe(11);
    const key = `t/${ctx.tenant.id}/${f.storage_key}`;
    expect(new TextDecoder().decode(files.objects.get(key)!.data)).toBe("hello world");
    expect(files.objects.get(key)!.contentType).toBe("text/plain");
  });

  it("keeps the type the request gives, and stores an empty file", async () => {
    const f = await storeStream(ctx, act, world.ws, { name: "a.txt", type: "image/png", size: 0, body: null });
    expect(f).toMatchObject({ content_type: "image/png", size: 0 });
    expect(stored()).toHaveLength(1);
  });

  it("refuses a file over the size limit before any write", async () => {
    db.run("INSERT OR REPLACE INTO instance_setting (key, value, updated_at) VALUES ('max_upload_mb', '1', '2026-12-01T00:00:00.000Z')");
    let read = false;
    const body = new ReadableStream<Uint8Array>({ pull() { read = true; } }, { highWaterMark: 0 });
    await expect(storeStream(ctx, act, world.ws, { name: "big.bin", size: 2 * 2 ** 20, body })).rejects.toBeInstanceOf(Invalid);
    expect(read).toBe(false);
    expect(stored()).toHaveLength(0);
    for (const size of [-1, 1.5, NaN]) await expect(storeStream(ctx, act, world.ws, { name: "x", size, body: null })).rejects.toBeInstanceOf(Invalid);
    db.run("DELETE FROM instance_setting WHERE key = 'max_upload_mb'");
  });

  it("refuses a file the plan's storage cannot take, before any write", async () => {
    entitle(1000);
    await expect(storeStream(ctx, act, world.ws, { name: "a.txt", size: 1001, body: streamOf("x".repeat(1001)) })).rejects.toBeInstanceOf(LimitReached);
    expect(stored()).toHaveLength(0);
  });

  it("checks the storage again after the write, and deletes the object of the refused upload", async () => {
    entitle(1000);
    const upload = (name: string) => storeStream(ctx, act, world.ws, { name, size: 600, body: streamOf("x".repeat(600)) });
    const results = await Promise.allSettled([upload("a.txt"), upload("b.txt")]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect((results.find((r) => r.status === "rejected") as PromiseRejectedResult).reason).toBeInstanceOf(LimitReached);
    expect(Number(db.value("SELECT coalesce(sum(size), 0) FROM stored_file"))).toBe(600);
    await Promise.all(background);
    expect(stored()).toHaveLength(1);
  });

  it("refuses a body shorter or longer than the declared length, and keeps nothing", async () => {
    for (const body of [streamOf("only five"), streamOf("this is ", "too long by far")]) {
      await expect(storeStream(ctx, act, world.ws, { name: "a.txt", size: 12, body })).rejects.toBeInstanceOf(Invalid);
    }
    await expect(storeStream(ctx, act, world.ws, { name: "a.txt", size: 12, body: null })).rejects.toBeInstanceOf(Invalid);
    await Promise.all(background);
    expect(stored()).toHaveLength(0);
    expect(db.value("SELECT count(*) FROM stored_file")).toBe(0);
  });

  it("refuses an object whose stored size is not the declared one, and deletes it", async () => {
    const put = files.put.bind(files);
    files.put = async (key, value, opts) => (await put(key, value, opts), { size: 3 }) as never;
    await expect(storeStream(ctx, act, world.ws, { name: "a.txt", size: 5, body: streamOf("hello") })).rejects.toBeInstanceOf(Invalid);
    await Promise.all(background);
    expect(stored()).toHaveLength(0);
  });

  it("gives an R2 failure as it is when the whole body arrived", async () => {
    files.put = async (_key, value) => {
      await new Response(value as ReadableStream).arrayBuffer();
      throw new Error("R2 is down");
    };
    await expect(storeStream(ctx, act, world.ws, { name: "a.txt", size: 5, body: streamOf("hello") })).rejects.toThrow("R2 is down");
    expect(db.value("SELECT count(*) FROM stored_file")).toBe(0);
  });
});

describe("the gate for large bodies", () => {
  const req = (method: string, url: string, length: string | null) =>
    ({ method, url, body: {}, headers: new Headers(length === null ? {} : { "content-length": length }) }) as unknown as Request;

  it("lets a streamed upload pass, of any length", () => {
    const raw = "https://acme.plugboard.cc/api/v1/files/raw?name=a.bin&workspace_id=x";
    expect(isStreamedUpload(req("PUT", raw, "104857600"))).toBe(true);
    expect(hasLargeBody(req("PUT", raw, "104857600"))).toBe(false);
    expect(hasLargeBody(req("PUT", raw, null))).toBe(false);
    // Only that route and that method.
    expect(hasLargeBody(req("POST", raw, "104857600"))).toBe(true);
    expect(hasLargeBody(req("PUT", "https://acme.plugboard.cc/api/v1/files/raw/x", "104857600"))).toBe(true);
    expect(hasLargeBody(req("PUT", "https://acme.plugboard.cc/api/v1/files?x=/api/v1/files/raw", "104857600"))).toBe(true);
    expect(hasLargeBody(req("POST", "https://acme.plugboard.cc/api/v1/files", "104857600"))).toBe(true);
  });
});
