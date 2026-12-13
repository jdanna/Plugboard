/** The integrations audit of 2026-12-11: the hourly prune in one pass, a Dropbox page of deletions and a cursor reset,
 *  Google Drive's folders asked together, its upload folder made once and the paths under a renamed folder, QuickBooks'
 *  references asked once, and Paddle's price names past the first page. `fetch` is a fake that counts the requests in
 *  flight; nothing goes to the network. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../src/integrations";
import { type RemoteChange, recordData } from "../src/integrations/base";
import * as connections from "../src/integrations/connections";
import * as crypto from "../src/integrations/crypto";
import { getProvider } from "../src/integrations/registry";
import * as records from "../src/integrations/records";
import * as sync from "../src/integrations/sync";
import type { Board, IntegrationConnection } from "../src/models";
import { wakeBoards } from "../src/integrations/wake";
import { BoardService } from "../src/services/boards";
import { FieldService } from "../src/services/fields";
import { admin, automation, board, connection, ctx, db, fresh, recordColumn, row } from "./integrationBaselineWorld";

const OLD = "2026-01-01T00:00:00.000Z";
type Call = { method: string; url: URL; body: string };
let calls: Call[] = [];
let inFlight = 0, peak = 0;

/** Each request waits a moment, so requests that are asked together overlap. */
function serve(handler: (c: Call) => unknown): void {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const call = { method: init.method ?? "GET", url: new URL(String(input)), body: typeof init.body === "string" ? init.body : "" };
    calls.push(call);
    inFlight++;
    peak = Math.max(peak, inFlight);
    await new Promise((ok) => setTimeout(ok, 5));
    inFlight--;
    const out = handler(call);
    return out instanceof Response ? out : new Response(JSON.stringify(out), { status: 200, headers: { "content-type": "application/json" } });
  });
}

async function ready(provider: string, settings: Record<string, unknown> = {}, tokens: Record<string, unknown> = {}, values: Record<string, unknown> = {}): Promise<IntegrationConnection> {
  const c = connection(provider, provider, settings, values);
  db.run("UPDATE integration_connection SET credentials = ?, tokens = ? WHERE id = ?", await crypto.seal(ctx(), {}),
    await crypto.seal(ctx(), { access_token: "tok", expires_at: Math.floor(Date.now() / 1000) + 3000, ...tokens }), c.id);
  return db.get<IntegrationConnection>("integration_connection", c.id)!;
}
const apiOf = (c: IntegrationConnection) => connections.api(ctx(), c);

function cache(c: IntegrationConnection, entity: string, id: string, fields: Record<string, unknown> = {}, at = OLD, deleted = 0): void {
  db.run(`INSERT INTO external_record (connection_id, entity, external_id, display, status, fields, version, deleted, fetched_at, pending) VALUES (?,?,?,?,?,?,?,?,?,0)`,
    c.id, entity, id, String(fields.name ?? id), null, JSON.stringify(fields), "1", deleted, at);
}
const cachedIds = () => db.raw<{ k: string }>("SELECT entity || ':' || external_id AS k FROM external_record ORDER BY 1").map((r) => r.k);

beforeEach(() => {
  fresh();
  calls = [];
  inFlight = 0;
  peak = 0;
});
afterEach(() => vi.unstubAllGlobals());

describe("prune of cached records", () => {
  it("keeps what a row links (live or trashed, as text or as a number) and what was read lately", () => {
    const qb = connection("quickbooks", "QB"), other = connection("quickbooks", "QB 2", {}, { account_id: "other" });
    const b = board("B");
    const invoices = recordColumn(b, qb, "Invoice", "Invoice");
    for (const id of ["1", "2", "3", "4", "5"]) cache(qb, "Invoice", id);
    cache(qb, "Invoice", "6", {}, new Date().toISOString());
    cache(qb, "Customer", "1"); // the id of a linked invoice, another kind
    cache(other, "Invoice", "1"); // the same id, another connection
    row(b, { [invoices.id]: "1" });
    row(b, { [invoices.id]: 2 });
    row(b, { [invoices.id]: "3" }, { deleted_at: OLD });
    expect(sync.prune(ctx())).toBe(4);
    expect(cachedIds()).toEqual(["Invoice:1", "Invoice:2", "Invoice:3", "Invoice:6"]);
    expect(sync.prune(ctx())).toBe(0);
  });

  it("PERF2-5: a second pass after one that deleted nothing reads no row, and a record unlinked later goes after the time", () => {
    const qb = connection("quickbooks", "QB");
    const b = board("B");
    const invoices = recordColumn(b, qb, "Invoice", "Invoice");
    for (const id of ["1", "2"]) cache(qb, "Invoice", id);
    const r1 = row(b, { [invoices.id]: "1" });
    row(b, { [invoices.id]: "2" });
    expect(sync.prune(ctx())).toBe(0);
    const raw = vi.spyOn(db, "raw");
    expect(sync.prune(ctx())).toBe(0);
    expect(raw.mock.calls.filter(([q]) => String(q).includes('"row"'))).toEqual([]);
    raw.mockRestore();
    // The link goes away: the record stays for the time, then goes.
    db.run(`UPDATE "row" SET data = '{}' WHERE id = ?`, r1.id);
    expect(sync.prune(ctx())).toBe(0);
    expect(sync.prune(ctx(), -1)).toBe(1);
    expect(cachedIds()).toEqual(["Invoice:2"]);
  });

  it("PERF2-5: reads only the columns of a connection and kind with an old record", () => {
    const qb = connection("quickbooks", "QB");
    const b = board("B");
    const invoices = recordColumn(b, qb, "Invoice", "Invoice");
    const customers = recordColumn(b, qb, "Customer", "Customer");
    cache(qb, "Invoice", "1");
    cache(qb, "Customer", "1", {}, new Date().toISOString());
    row(b, { [invoices.id]: "1", [customers.id]: "1" });
    const raw = vi.spyOn(db, "raw");
    expect(sync.prune(ctx())).toBe(0);
    const scans = raw.mock.calls.filter(([q]) => String(q).includes('"row"')).map(([, p]) => String(p));
    expect(scans).toEqual([`$."${invoices.id}"`]);
    raw.mockRestore();
  });

  it("reads no row when no record is old", () => {
    const qb = connection("quickbooks", "QB");
    cache(qb, "Invoice", "1", {}, new Date().toISOString());
    const raw = vi.spyOn(db, "raw");
    expect(sync.prune(ctx())).toBe(0);
    expect(raw).not.toHaveBeenCalled();
  });
});

describe("PERF2-6: the record cache", () => {
  it("does not write a record again when nothing changed, and keeps the return value", () => {
    const qb = connection("quickbooks", "QB");
    const recs = [recordData("1", "Inv 1", { status: "Open", fields: { total: 5 }, version: "3" }), recordData("2", "Inv 2", { fields: {} })];
    const first = records.store(ctx(), qb.id, "Invoice", recs);
    const w = db.writes;
    const again = records.store(ctx(), qb.id, "Invoice", recs);
    expect(db.writes).toBe(w);
    expect(again.map(([s, r, unfed]) => [s?.display, r.external_id, r.pending, unfed])).toEqual([["Inv 1", "1", records.NEW_TO_FEED, true],
      ["Inv 2", "2", records.NEW_TO_FEED, true]]);
    expect(again.map(([, r]) => r.id)).toEqual(first.map(([, r]) => r.id));
    // The feed clears the mark: a write.
    records.store(ctx(), qb.id, "Invoice", recs, { fed: true });
    expect(db.writes).toBe(w + 2);
    const w2 = db.writes;
    records.store(ctx(), qb.id, "Invoice", recs, { fed: true });
    expect(db.writes).toBe(w2);
    // A change: a write of that record only.
    records.store(ctx(), qb.id, "Invoice", [recordData("1", "Inv 1", { status: "Paid", fields: { total: 5 }, version: "3" }), recs[1]], { fed: true });
    expect(db.writes).toBe(w2 + 1);
    expect(db.value("SELECT status FROM external_record WHERE external_id = '1'")).toBe("Paid");
  });

  it("writes an unchanged record again when it was read more than a day ago, so the prune keeps it", () => {
    const qb = connection("quickbooks", "QB");
    cache(qb, "Invoice", "1", {});
    const before = db.value<string>("SELECT fetched_at FROM external_record WHERE external_id = '1'");
    records.store(ctx(), qb.id, "Invoice", [recordData("1", "1", { fields: {}, version: "1" })], { fed: true });
    expect(db.value<string>("SELECT fetched_at FROM external_record WHERE external_id = '1'")! > before!).toBe(true);
  });
});

describe("PERF2-7: a connection that nothing uses", () => {
  const jobs = () => db.value<number>("SELECT COUNT(*) FROM job WHERE kind = 'integration_sync'");
  const hoursAhead = (c: IntegrationConnection) => (Date.parse(db.get<IntegrationConnection>("integration_connection", c.id)!.next_sync_at!) - Date.now()) / 3_600_000;

  it("gets no sync job from the due pass, and the next look in a day", () => {
    const qb = connection("quickbooks", "QB");
    sync.duePass(ctx());
    expect(jobs()).toBe(0);
    expect(hoursAhead(qb)).toBeGreaterThan(23);
  });

  it("its first record column brings the next sync to now, and the due pass then queues one", () => {
    const qb = connection("quickbooks", "QB");
    sync.duePass(ctx());
    const b = board("B");
    ctx().db.tx(() => new FieldService(ctx(), admin).create(b, "Invoice", "record", { connection_id: qb.id, entity: "Invoice" }));
    expect(hoursAhead(qb)).toBeLessThanOrEqual(0);
    sync.duePass(ctx());
    expect(jobs()).toBe(1);
  });

  it("a change of a record column brings its next sync to now; no column changes into a record column", () => {
    const qb = connection("quickbooks", "QB");
    const b = board("B");
    const fs = new FieldService(ctx(), admin);
    const col = ctx().db.tx(() => fs.create(b, "Invoice", "record", { connection_id: qb.id, entity: "Invoice" }));
    db.run("UPDATE integration_connection SET next_sync_at = ?", new Date(Date.now() + 86_400_000).toISOString());
    ctx().db.tx(() => fs.update(col, { config: { connection_id: qb.id, entity: "Invoice" } }));
    expect(hoursAhead(qb)).toBeLessThanOrEqual(0);
    // A record column is made as one (`typeLocked`): a text column cannot become one, so `onCreated` sees every new use.
    const plain = ctx().db.tx(() => fs.create(b, "Notes", "text"));
    expect(() => ctx().db.tx(() => fs.update(plain, { type: "record", config: { connection_id: qb.id, entity: "Invoice" } }))).toThrow(/cannot change type/);
  });

  it("a copied board, and a board that a restore brings back, wake the connections of its columns and enabled automations", () => {
    const named = connection("quickbooks", "QB");
    const col = connection("quickbooks", "QB 2", {}, { account_id: "col" });
    const off = connection("quickbooks", "QB 3", {}, { account_id: "off" });
    const b = board("B");
    automation(b, "Named", { type: "quickbooks.record_changed", connection_id: named.id }, []);
    automation(b, "Off", { type: "quickbooks.record_changed", connection_id: off.id }, [], { enabled: false });
    const later = new Date(Date.now() + 86_400_000).toISOString();
    db.run("UPDATE integration_connection SET next_sync_at = ?", later);
    // The restore's call: the board's own automations and columns.
    wakeBoards(ctx(), [b.id]);
    expect(hoursAhead(named)).toBeLessThanOrEqual(0);
    expect(hoursAhead(col)).toBeGreaterThan(23);
    expect(hoursAhead(off)).toBeGreaterThan(23);
    // A copy of the board (the copy keeps the automation's "on").
    recordColumn(b, col, "Invoice", "Invoice");
    db.run("UPDATE integration_connection SET next_sync_at = ?", later);
    ctx().db.tx(() => new BoardService(ctx(), admin).copyLayout(db.get<Board>("board", b.id)!, "Copy"));
    expect(hoursAhead(named)).toBeLessThanOrEqual(0);
    expect(hoursAhead(col)).toBeLessThanOrEqual(0);
    expect(hoursAhead(off)).toBeGreaterThan(23);
  });

  it("an enabled automation that names it keeps its syncs; a column keeps them too", () => {
    const gh = connection("quickbooks", "QB");
    const b = board("B");
    automation(b, "Named", { type: "quickbooks.record_changed", connection_id: gh.id }, []);
    sync.duePass(ctx());
    expect(jobs()).toBe(1);
    const other = connection("quickbooks", "QB 2", {}, { account_id: "other" });
    recordColumn(b, other, "Invoice", "Invoice");
    db.run("DELETE FROM job");
    db.run("UPDATE integration_connection SET next_sync_at = NULL");
    sync.duePass(ctx());
    expect(jobs()).toBe(2);
  });

  it("a sync writes the connection in one statement and keeps a refusal's reason", async () => {
    const c = await ready("quickbooks");
    db.run("UPDATE integration_connection SET status = 'needs_reauth', last_error = 'Refused' WHERE id = ?", c.id);
    const spy = vi.spyOn(db, "run");
    serve(() => ({ QueryResponse: {} }));
    await sync.sync(ctx(), c, getProvider("quickbooks"));
    expect(spy.mock.calls.filter(([q]) => /^\s*UPDATE integration_connection/.test(String(q))).length).toBe(1);
    expect(db.get<IntegrationConnection>("integration_connection", c.id)!.last_error).toBe("Refused");
  });
});

describe("Dropbox", () => {
  const gone = (path: string): RemoteChange => ({ entity: "file", record: recordData("path:" + path, "", { deleted: true }), op: "deleted" });
  const deleted = (list: RemoteChange[]) => list.map((c) => `${c.op}:${c.record.id}`);

  it("settle: a deleted path is the cached file at it and the files under it, in the entry's place", () => {
    const c = connection("dropbox", "D");
    cache(c, "file", "id:1", { path: "/Clients/Acme/Jobs/a.pdf" });
    cache(c, "file", "id:2", { path: "/Clients/Acme/b.pdf" });
    cache(c, "file", "id:3", { path: "/Clients/Acme 2/c.pdf" });
    cache(c, "file", "id:4", { path: "/top.pdf" });
    cache(c, "file", "id:5", { path: "/Clients/Acme/gone.pdf" }, OLD, 1);
    cache(c, "file", "id:6", {});
    const seen: RemoteChange = { entity: "file", record: recordData("id:9", "new.pdf"), op: "seen" };
    const p = getProvider("dropbox");
    expect(deleted(p.settle(ctx(), c.id, [gone("/clients/acme"), seen, gone("/top.pdf"), gone("/nothing")])))
      .toEqual(["deleted:id:1", "deleted:id:2", "seen:id:9", "deleted:id:4"]);
    // A folder and a folder in it: a file is told for each entry.
    expect(deleted(p.settle(ctx(), c.id, [gone("/clients"), gone("/clients/acme/jobs")]))).toEqual(["deleted:id:1", "deleted:id:2", "deleted:id:3", "deleted:id:1"]);
    expect(deleted(p.settle(ctx(), c.id, [gone("")]))).toEqual(["deleted:id:1", "deleted:id:2", "deleted:id:3", "deleted:id:4"]);
    expect(deleted(p.settle(ctx(), c.id, [gone("/clients/acme/")]))).toEqual(["deleted:id:1", "deleted:id:2"]);
    expect(p.settle(ctx(), c.id, [seen])).toEqual([seen]);
  });

  it("settle: a path with an upper-case letter outside A to Z matches its deleted entry (GAPE-7)", () => {
    const c = connection("dropbox", "D");
    cache(c, "file", "id:1", { path: "/Ärzte/Datei.PDF" });
    cache(c, "file", "id:2", { path: "/Übersicht/Plan.pdf" });
    const p = getProvider("dropbox");
    expect(deleted(p.settle(ctx(), c.id, [gone("/ärzte")]))).toEqual(["deleted:id:1"]);
    expect(deleted(p.settle(ctx(), c.id, [gone("/übersicht/plan.pdf")]))).toEqual(["deleted:id:2"]);
  });

  it("settle: a move is no deletion, whatever the order of its two entries (GAPE-8)", () => {
    const c = connection("dropbox", "D");
    cache(c, "file", "id:1", { path: "/a/x.pdf" });
    const moved: RemoteChange = { entity: "file", record: recordData("id:1", "x.pdf", { fields: { path: "/b/x.pdf" } }), op: "seen" };
    const p = getProvider("dropbox");
    expect(deleted(p.settle(ctx(), c.id, [moved, gone("/a/x.pdf")]))).toEqual(["seen:id:1"]);
    expect(deleted(p.settle(ctx(), c.id, [gone("/a/x.pdf"), moved]))).toEqual(["seen:id:1"]);
    expect(deleted(p.settle(ctx(), c.id, [moved, gone("/a")]))).toEqual(["seen:id:1"]);
    // Changed and then deleted at the same path: still a deletion.
    const edited: RemoteChange = { entity: "file", record: recordData("id:1", "x.pdf", { fields: { path: "/a/x.pdf" } }), op: "seen" };
    expect(deleted(p.settle(ctx(), c.id, [edited, gone("/a/x.pdf")]))).toEqual(["seen:id:1", "deleted:id:1"]);
  });

  it("fetch asks the files together and keeps their order", async () => {
    const c = await ready("dropbox");
    serve(({ body }) => ({ ".tag": "file", id: JSON.parse(body).path, name: "a.pdf", path_display: "/a.pdf", rev: "1" }));
    const ids = Array.from({ length: 12 }, (_, i) => `id:${i}`);
    const recs = await getProvider("dropbox").fetch(await apiOf(c), "file", [...ids, "path:/x"]);
    expect(recs.map((r) => r.id)).toEqual(ids);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(5);
  });

  it("a reset cursor: the new cursor is kept at once, and the linked files are read a batch a sync", async () => {
    const c = await ready("dropbox");
    serve(({ url, body }) => {
      if (url.pathname.endsWith("/list_folder/continue")) return new Response(JSON.stringify({ error_summary: "reset/..", error: { ".tag": "reset" } }), { status: 409 });
      if (url.pathname.endsWith("/get_latest_cursor")) return { cursor: "fresh" };
      return { ".tag": "file", id: JSON.parse(body).path, name: "a.pdf", path_display: "/a.pdf", rev: "1" };
    });
    const p = getProvider("dropbox");
    const linked = new Map([["file", new Set(Array.from({ length: 250 }, (_, i) => `id:${String(i).padStart(3, "0")}`))]]);
    const first = await p.changes(await apiOf(c), new Set(["file"]), { cursor: "old" }, linked);
    expect(first.changes.length).toBe(100);
    expect(first.cursor).toEqual({ cursor: "fresh", reread: "id:099" });
    expect(first.more).toBe(true);
    const second = await p.changes(await apiOf(c), new Set(["file"]), first.cursor, linked);
    expect(second.cursor).toEqual({ cursor: "fresh", reread: "id:199" });
    const third = await p.changes(await apiOf(c), new Set(["file"]), second.cursor, linked);
    expect(third.changes.map((x) => x.record.id)).toEqual(Array.from({ length: 50 }, (_, i) => `id:${200 + i}`));
    expect(third.cursor).toEqual({ cursor: "fresh" });
    expect(third.more).toBe(false);
  });
});

describe("Google Drive", () => {
  const FULL = { scope: "https://www.googleapis.com/auth/drive" };
  /** Projects / Year b<n % 4> / Client c<n>. */
  const folder = (id: string) => {
    if (id === "root") return { id: "ROOT" };
    if (id.startsWith("c")) return { name: `Client ${id}`, parents: [`b${Number(id.slice(1)) % 4}`] };
    if (id.startsWith("b")) return { name: `Year ${id}`, parents: ["a"] };
    if (id === "a") return { name: "Projects", parents: ["ROOT"] };
    return null;
  };
  const one = (url: URL) => /\/files\/([^/?]+)$/.exec(url.pathname)?.[1] ?? null;

  it("a search reads each folder once, the folders of a level together", async () => {
    const c = await ready("gdrive", {}, FULL);
    const files = Array.from({ length: 20 }, (_, i) => ({ id: `f${i}`, name: `Report ${i}.pdf`, mimeType: "application/pdf", parents: [`c${i}`] }));
    serve(({ url }) => (one(url) ? folder(one(url)!) ?? new Response("{}", { status: 404 }) : { files }));
    const recs = await getProvider("gdrive").search(await apiOf(c), "file", "Report", 20);
    expect(recs.map((r) => r.fields.path)).toEqual(files.map((f, i) => `/Projects/Year b${i % 4}/Client c${i}/${f.name}`));
    expect(calls.length).toBe(1 + 1 + 20 + 4 + 1); // the search, the root, 20 clients, 4 years, Projects
    expect(peak).toBeGreaterThan(1);
  });

  it("fetch asks the files together and keeps their order", async () => {
    const c = await ready("gdrive", {}, FULL);
    serve(({ url }) => {
      const id = one(url)!;
      return id.startsWith("file") ? { id, name: `${id}.pdf`, mimeType: "application/pdf", parents: ["a"] } : folder(id) ?? new Response("{}", { status: 404 });
    });
    const ids = Array.from({ length: 8 }, (_, i) => `file${i}`);
    const recs = await getProvider("gdrive").fetch(await apiOf(c), "file", ids);
    expect(recs.map((r) => r.id)).toEqual(ids);
    expect(recs[0].fields.path).toBe("/Projects/file0.pdf");
    expect(peak).toBeGreaterThan(1);
  });

  it("uploads that start together make the upload folder once", async () => {
    const c = await ready("gdrive", { upload_folder: "Plugboard/Uploads" }, { scope: "https://www.googleapis.com/auth/drive.file" });
    const made: { id: string; name: string; parent: string }[] = [];
    let sessions = 0;
    serve(({ url, method, body }) => {
      if (url.pathname === "/upload/drive/v3/files" && method === "POST") {
        return new Response("{}", { status: 200, headers: { location: `https://www.googleapis.com/upload/drive/v3/files?upload_id=${++sessions}&parent=${JSON.parse(body).parents[0]}` } });
      }
      if (url.pathname === "/upload/drive/v3/files") return { id: `file${url.searchParams.get("upload_id")}`, name: "x.pdf", mimeType: "application/pdf", parents: [url.searchParams.get("parent")] };
      if (url.pathname.endsWith("/files") && method === "GET") {
        const q = url.searchParams.get("q") ?? "";
        const parent = /^'([^']+)' in parents/.exec(q)?.[1], name = /name = '([^']+)'/.exec(q)?.[1];
        return { files: made.filter((f) => f.parent === parent && f.name === name).map((f) => ({ id: f.id, name: f.name })) };
      }
      if (url.pathname.endsWith("/files") && method === "POST") {
        const b = JSON.parse(body);
        made.push({ id: `folder${made.length + 1}`, name: b.name, parent: b.parents[0] });
        return { id: made[made.length - 1].id };
      }
      const f = made.find((x) => x.id === one(url));
      return f ? { name: f.name, parents: [f.parent] } : one(url) === "root" ? { id: "ROOT" } : new Response("{}", { status: 404 });
    });
    const p = getProvider("gdrive");
    // Each upload has its own Api, as each request has.
    const recs = await Promise.all(Array.from({ length: 5 }, async (_, i) => p.upload(await apiOf(c), "file", new Blob(["x"]), `x${i}.pdf`, "application/pdf", 1)));
    expect(made.map((f) => f.name)).toEqual(["Plugboard", "Uploads"]);
    expect(new Set(recs.map((r) => r.fields.parent))).toEqual(new Set(["folder2"]));
    // A later upload finds the folders.
    await p.upload(await apiOf(c), "file", new Blob(["x"]), "later.pdf", "application/pdf", 1);
    expect(made.length).toBe(2);
  });

  it("a renamed folder gives the cached files under it their new path", async () => {
    const c = await ready("gdrive", {}, FULL);
    cache(c, "file", "f1", { name: "a.pdf", parent: "fold", folder: "/Old", path: "/Old/a.pdf" });
    cache(c, "file", "f2", { name: "b.pdf", parent: "sub", folder: "/Old/Sub", path: "/Old/Sub/b.pdf" });
    cache(c, "file", "f3", { name: "c.pdf", parent: "x", folder: "/Older", path: "/Older/c.pdf" });
    cache(c, "file", "f4", { name: "d.pdf", parent: "fold", folder: "/Old", path: "/Old/d.pdf" });
    serve(({ url }) => {
      if (url.pathname.endsWith("/changes")) {
        return { newStartPageToken: "2", changes: [
          { changeType: "file", fileId: "fold", file: { id: "fold", name: "New", mimeType: "application/vnd.google-apps.folder", parents: ["ROOT"] } },
          { changeType: "file", fileId: "f4", file: { id: "f4", name: "d2.pdf", mimeType: "application/pdf", parents: ["fold"], version: "2" } }] };
      }
      return one(url) === "root" ? { id: "ROOT" } : one(url) === "fold" ? { name: "New", parents: ["ROOT"] } : new Response("{}", { status: 404 });
    });
    const out = await getProvider("gdrive").changes(await apiOf(c), new Set(["file"]), { page: "1" }, new Map([["file", new Set(["f1", "f2", "f3", "f4"])]]));
    expect(out.changes.map((x) => [x.record.id, x.record.fields.path])).toEqual([["f1", "/New/a.pdf"], ["f2", "/New/Sub/b.pdf"], ["f4", "/New/d2.pdf"]]);
    expect(out.changes[1].record.fields.folder).toBe("/New/Sub");
    expect(out.changes[0].record.version).toBe("1");
  });
});

describe("QuickBooks", () => {
  const company = () => ready("quickbooks", { environment: "sandbox" }, {}, { account_id: "123" });
  const queryOf = (c: Call) => c.url.searchParams.get("query") ?? "";

  it("the lines of an invoice ask once for each product", async () => {
    const c = await company();
    serve((call) => {
      if (call.method === "POST") return { Invoice: { Id: "9", DocNumber: "1009", CustomerRef: { value: "1", name: "Acme" }, TotalAmt: 10, Balance: 10 } };
      if (/from Customer/.test(queryOf(call))) return { QueryResponse: { Customer: [{ Id: "1", DisplayName: "Acme" }] } };
      return { QueryResponse: { Item: [{ Id: /Design/.test(queryOf(call)) ? "5" : "6", Name: "x" }] } };
    });
    const lines = Array.from({ length: 20 }, (_, i) => ({ item: i % 2 ? "Design" : "Print", quantity: "1", rate: "10" }));
    await getProvider("quickbooks").create(await apiOf(c), "Invoice", { customer: "Acme" }, lines);
    expect(calls.filter((x) => /from Item/.test(queryOf(x))).length).toBe(2);
    const sent = JSON.parse(calls.find((x) => x.method === "POST")!.body);
    expect(sent.Line.map((l: any) => l.SalesItemLineDetail.ItemRef.value)).toEqual(lines.map((_, i) => (i % 2 ? "5" : "6")));
  });

  it("a name that QuickBooks lacks is asked again", async () => {
    const c = await company();
    let have = false;
    serve(() => ({ QueryResponse: have ? { Item: [{ Id: "7", Name: "Design" }] } : {} }));
    const p = getProvider("quickbooks") as unknown as { ref(api: unknown, entity: string, value: unknown): Promise<Record<string, string>> };
    const api = await apiOf(c);
    await expect(p.ref(api, "Item", "Design")).rejects.toThrow(/no .* named/);
    have = true;
    expect(await p.ref(api, "Item", "Design")).toEqual({ value: "7" });
  });

  it("a time entry: only a missing employee tries the vendors", async () => {
    const c = await company();
    serve(() => new Response(JSON.stringify({ Fault: { Error: [{ Message: "boom", code: "500" }] } }), { status: 400 }));
    const p = getProvider("quickbooks") as unknown as { logTime(api: unknown, values: Record<string, unknown>): Promise<string> };
    await expect(p.logTime(await apiOf(c), { worker: "Sam", hours: 1 })).rejects.toThrow();
    expect(calls.every((x) => /from Employee/.test(queryOf(x)))).toBe(true);
    calls = [];
    serve((call) => (call.method === "POST" ? { TimeActivity: { Id: "3" } }
      : { QueryResponse: /from Vendor/.test(queryOf(call)) ? { Vendor: [{ Id: "4", DisplayName: "Sam" }] } : {} }));
    await p.logTime(await apiOf(c), { worker: "Sam", hours: 1 });
    expect(JSON.parse(calls.find((x) => x.method === "POST")!.body).VendorRef).toEqual({ value: "4" });
  });
});

describe("Paddle", () => {
  it("a price name past the first page of prices is found", async () => {
    const c = await ready("paddle");
    serve(({ url }) => {
      const after = url.searchParams.get("after");
      return after ? { data: [{ id: "pri_far", name: "Far away" }], meta: { pagination: { has_more: false } } }
        : { data: [{ id: "pri_1", name: "Near" }], meta: { pagination: { has_more: true } } };
    });
    const p = getProvider("paddle") as unknown as { items(api: unknown, lines: Record<string, unknown>[], currency: string): Promise<Record<string, unknown>[]> };
    const api = await apiOf(c);
    expect(await p.items(api, [{ price: "far away" }, { price: "Near", quantity: 2 }, { price: "Far away" }], "USD"))
      .toEqual([{ price_id: "pri_far", quantity: 1 }, { price_id: "pri_1", quantity: 2 }, { price_id: "pri_far", quantity: 1 }]);
    expect(calls.length).toBe(2);
    await expect(p.items(api, [{ price: "No such" }], "USD")).rejects.toThrow("Paddle has no price named");
  });
});
