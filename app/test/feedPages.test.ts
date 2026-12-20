/** One sync reads several pages of a change feed (`readPages` in src/integrations/base.ts): Dropbox and Google Drive
 *  name every change of the account, so a backlog took one quick sync for each page. `fetch` is a fake; nothing goes to
 *  the network. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../src/integrations";
import { type ChangeSet, FEED_PAGES, FEED_RESERVE_MS, readPages, recordData } from "../src/integrations/base";
import * as connections from "../src/integrations/connections";
import * as crypto from "../src/integrations/crypto";
import type { Api } from "../src/integrations/http";
import { getProvider } from "../src/integrations/registry";
import * as sync from "../src/integrations/sync";
import type { IntegrationConnection } from "../src/models";
import { board, connection, ctx, db, fresh, recordColumn, row } from "./integrationBaselineWorld";

type Call = { url: URL; body: string };
let calls: Call[] = [];

function serve(handler: (c: Call) => unknown): void {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const call = { url: new URL(String(input)), body: typeof init.body === "string" ? init.body : "" };
    calls.push(call);
    const out = handler(call);
    return out instanceof Response ? out : new Response(JSON.stringify(out), { status: 200, headers: { "content-type": "application/json" } });
  });
}

async function ready(provider: string, tokens: Record<string, unknown> = {}): Promise<IntegrationConnection> {
  const c = connection(provider, provider);
  db.run("UPDATE integration_connection SET credentials = ?, tokens = ? WHERE id = ?", await crypto.seal(ctx(), {}),
    await crypto.seal(ctx(), { access_token: "tok", expires_at: Math.floor(Date.now() / 1000) + 3000, ...tokens }), c.id);
  return db.get<IntegrationConnection>("integration_connection", c.id)!;
}
const apiOf = (c: IntegrationConnection) => connections.api(ctx(), c);
const conn = (id: string) => db.get<IntegrationConnection>("integration_connection", id)!;

/** A Dropbox file entry. */
const entry = (id: string) => ({ ".tag": "file", id, name: `${id}.pdf`, path_display: `/${id}.pdf`, path_lower: `/${id}.pdf`, rev: "1" });
const continues = () => calls.filter((c) => c.url.pathname.endsWith("/list_folder/continue")).map((c) => JSON.parse(c.body).cursor);

beforeEach(() => {
  fresh();
  calls = [];
});
afterEach(() => vi.unstubAllGlobals());

describe("readPages", () => {
  const api = (deadline: number | null = null) => ({ deadline }) as unknown as Api;
  /** Page n of `last` pages: one change, cursor n. */
  const pages = (last: number) => async (c: Record<string, any>): Promise<ChangeSet> => {
    const n = Number(c.at) + 1;
    return { changes: [{ entity: "x", record: recordData(String(n), ""), op: "updated" }], cursor: { at: n }, more: n < last };
  };
  const ids = (cs: ChangeSet) => cs.changes.map((c) => c.record.id);

  it("reads on until the feed has no more", async () => {
    const out = await readPages(api(), { at: 0 }, pages(3));
    expect(ids(out)).toEqual(["1", "2", "3"]);
    expect(out).toMatchObject({ cursor: { at: 3 }, more: false });
  });

  it("stops after FEED_PAGES, with more to read", async () => {
    const out = await readPages(api(), { at: 0 }, pages(100));
    expect(out.changes.length).toBe(FEED_PAGES);
    expect(out).toMatchObject({ cursor: { at: FEED_PAGES }, more: true });
  });

  it("asks for no next page when the sync's time is nearly used", async () => {
    const out = await readPages(api(Date.now() + FEED_RESERVE_MS - 1000), { at: 0 }, pages(5));
    expect(ids(out)).toEqual(["1"]);
    expect(out.more).toBe(true);
  });

  it("a later page that fails: the pages before it count, and the next sync asks that page again", async () => {
    const read = pages(5);
    const out = await readPages(api(), { at: 0 }, async (c) => (c.at === 2 ? Promise.reject(new Error("busy")) : read(c)));
    expect(ids(out)).toEqual(["1", "2"]);
    expect(out).toMatchObject({ cursor: { at: 2 }, more: true });
  });

  it("the first page that fails fails the read", async () => {
    await expect(readPages(api(), { at: 0 }, async () => Promise.reject(new Error("busy")))).rejects.toThrow("busy");
  });

  it("a page that gives the same cursor again ends the read", async () => {
    const read = pages(5);
    const out = await readPages(api(), { at: 0 }, async (c) => (c.at === 1 ? { changes: [], cursor: { at: 1 }, more: true } : read(c)));
    expect(ids(out)).toEqual(["1"]);
    expect(out).toMatchObject({ cursor: { at: 1 }, more: true });
  });
});

describe("Dropbox", () => {
  /** Pages c0 → c1 → … → c<last>; page n holds file f<n>. */
  const feed = (last: number) => serve(({ url, body }) => {
    if (url.pathname.endsWith("/list_folder/continue")) {
      const n = Number(String(JSON.parse(body).cursor).slice(1)) + 1;
      return { entries: [entry(`id:f${n}`)], cursor: `c${n}`, has_more: n < last };
    }
    if (url.pathname.endsWith("/get_metadata")) return entry(JSON.parse(body).path);
    return new Response("{}", { status: 404 });
  });

  it("one read gives the pages of a backlog", async () => {
    const c = await ready("dropbox");
    feed(4);
    const out = await getProvider("dropbox").changes(await apiOf(c), new Set(["file"]), { cursor: "c0" }, new Map());
    expect(out.changes.map((x) => x.record.id)).toEqual(["id:f1", "id:f2", "id:f3", "id:f4"]);
    expect(out).toMatchObject({ cursor: { cursor: "c4" }, more: false });
    expect(continues()).toEqual(["c0", "c1", "c2", "c3"]);
  });

  it("a reset on a later page ends the read with the new cursor; its files are read a batch a sync", async () => {
    const c = await ready("dropbox");
    serve(({ url, body }) => {
      if (url.pathname.endsWith("/list_folder/continue")) {
        if (JSON.parse(body).cursor === "c1") return new Response(JSON.stringify({ error_summary: "reset/..", error: { ".tag": "reset" } }), { status: 409 });
        return { entries: [entry("id:f1")], cursor: "c1", has_more: true };
      }
      if (url.pathname.endsWith("/get_latest_cursor")) return { cursor: "fresh" };
      return entry(JSON.parse(body).path);
    });
    const linked = new Map([["file", new Set(Array.from({ length: 150 }, (_, i) => `id:${String(i).padStart(3, "0")}`))]]);
    const out = await getProvider("dropbox").changes(await apiOf(c), new Set(["file"]), { cursor: "c0" }, linked);
    expect(out.changes.length).toBe(1 + 100);
    expect(out).toMatchObject({ cursor: { cursor: "fresh", reread: "id:099" }, more: true });
    expect(continues()).toEqual(["c0", "c1"]);
  });

  it("a sync reads a backlog of several pages at once: the next sync is at the usual time, and no message", async () => {
    const c = await ready("dropbox");
    const b = board("B");
    const files = recordColumn(b, c, "file", "File");
    row(b, { [files.id]: "id:f3" });
    db.run("UPDATE integration_connection SET cursor = ? WHERE id = ?", JSON.stringify({ cursor: "c0" }), c.id);
    feed(6);
    await sync.sync(ctx(), conn(c.id), getProvider("dropbox"));
    expect(continues()).toEqual(["c0", "c1", "c2", "c3", "c4", "c5"]);
    const after = conn(c.id);
    expect(after.cursor).toMatchObject({ cursor: "c6" });
    expect(after.cursor.more_rounds).toBeUndefined();
    expect(after.last_error).toBeNull();
    expect(Date.parse(after.next_sync_at!)).toBeGreaterThan(Date.now() + 60_000);
  });
});

describe("Google Drive", () => {
  it("one read gives the pages of a backlog", async () => {
    const c = await ready("gdrive", { scope: "https://www.googleapis.com/auth/drive" });
    serve(({ url }) => {
      if (url.pathname.endsWith("/changes")) {
        const n = Number(url.searchParams.get("pageToken")) + 1;
        const file = { id: `f${n}`, name: `f${n}.pdf`, mimeType: "application/pdf", parents: ["ROOT"], version: "1" };
        return { changes: [{ changeType: "file", fileId: file.id, file }], ...(n < 3 ? { nextPageToken: String(n) } : { newStartPageToken: "9" }) };
      }
      if (url.pathname.endsWith("/files/root")) return { id: "ROOT" };
      return new Response("{}", { status: 404 });
    });
    const out = await getProvider("gdrive").changes(await apiOf(c), new Set(["file"]), { page: "0" }, new Map([["file", new Set(["f1", "f2", "f3"])]]));
    expect(out.changes.map((x) => x.record.id)).toEqual(["f1", "f2", "f3"]);
    expect(out).toMatchObject({ cursor: { page: "9" }, more: false });
    expect(calls.filter((x) => x.url.pathname.endsWith("/changes")).map((x) => x.url.searchParams.get("pageToken"))).toEqual(["0", "1", "2"]);
  });
});
