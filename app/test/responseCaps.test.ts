/** Readers that must stop at a limit: the response of a webhook (services/webhooks.ts) and the picture inside an Office
 *  file (previews/index.ts). The peer chooses the size of both. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_THUMB, inflateCapped, zipThumbnail } from "../src/previews";
import { MAX_RESPONSE_BYTES, readStart, send } from "../src/services/webhooks";
import { zip } from "./zip";

/** A body that never ends: 64 KiB of `x` for each read. */
function endless(): { body: ReadableStream<Uint8Array>; state: { pulled: number; cancelled: boolean } } {
  const state = { pulled: 0, cancelled: false };
  const chunk = new Uint8Array(65_536).fill(120);
  const body = new ReadableStream<Uint8Array>({
    pull(c) {
      state.pulled += chunk.length;
      c.enqueue(chunk);
    },
    cancel() {
      state.cancelled = true;
    },
  }, { highWaterMark: 0 });
  return { body, state };
}

describe("the response of a webhook", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("is read to the byte limit only, and the rest is cancelled", async () => {
    const { body, state } = endless();
    const text = await readStart(new Response(body), MAX_RESPONSE_BYTES);
    expect(text).toBe("x".repeat(MAX_RESPONSE_BYTES));
    expect(state.cancelled).toBe(true);
    expect(state.pulled).toBeLessThanOrEqual(2 * 65_536);
  });

  it("gives a short body whole, and text with characters of several bytes", async () => {
    expect(await readStart(new Response('{"ok":true}'), MAX_RESPONSE_BYTES)).toBe('{"ok":true}');
    expect(await readStart(new Response(null, { status: 204 }), MAX_RESPONSE_BYTES)).toBe("");
    const long = "é€😀".repeat(3000);
    // The first 4,000 characters are the same as with a full read.
    expect((await readStart(new Response(long), MAX_RESPONSE_BYTES)).slice(0, 4000)).toBe(long.slice(0, 4000));
  });

  it("send() keeps 4,000 characters of an endless response", async () => {
    const { body, state } = endless();
    vi.stubGlobal("fetch", async () => new Response(body, { status: 200 }));
    const res = await send("https://example.com/hook", { body: "{}" });
    expect(res.status).toBe(200);
    expect(res.text).toBe("x".repeat(4000));
    expect(state.cancelled).toBe(true);
  });
});

describe("the picture inside an Office file", () => {
  const jpeg = new Uint8Array(5000).map((_, i) => i % 251);

  it("is read from a deflated and from a stored entry", async () => {
    for (const store of [false, true]) {
      const thumb = await zipThumbnail(await zip({ "word/document.xml": "<w/>", "docProps/thumbnail.jpeg": jpeg }, { store }));
      expect(thumb && [...thumb]).toEqual([...jpeg]);
    }
    expect(await zipThumbnail(await zip({ "word/document.xml": "<w/>" }))).toBeNull();
  });

  it("is refused when it inflates past the limit, whatever size the zip declares", async () => {
    const bomb = new Uint8Array(MAX_THUMB + 4 * 2 ** 20); // zeros: about 12 KB deflated
    const docx = await zip({ "docProps/thumbnail.jpeg": bomb }, { declared: 1000 });
    expect(docx.length).toBeLessThan(100_000);
    expect(await zipThumbnail(docx)).toBeNull();
  });

  it("stops the inflation soon after the limit", async () => {
    const packed = new Uint8Array(await new Response(new Blob([new Uint8Array(64 * 2 ** 20)]).stream().pipeThrough(new CompressionStream("deflate-raw"))).arrayBuffer());
    expect(await inflateCapped(packed, 1 * 2 ** 20)).toBeNull();
    expect((await inflateCapped(packed, 65 * 2 ** 20))?.length).toBe(64 * 2 ** 20);
  });
});
