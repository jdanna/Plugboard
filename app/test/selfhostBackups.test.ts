/** A self-hosted server's backups (src/selfhost/backups/): the schedule, what is kept, and a snapshot written to an
 *  S3-compatible store (a fake one, behind `fetch`) and read back for a board restore. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { listBoards, readBoard } from "../src/backups/restore";
import { runs } from "../src/backups/runs";
import { JOB_HANDLERS } from "../src/jobs";
import { createDestination, destination, destinationSources, testDestination } from "../src/selfhost/backups/destinations";
import { SNAPSHOT_JOB, queueSnapshot } from "../src/selfhost/backups/runner";
import { applyDump, readDump, resealFor } from "../src/selfhost/backups/server";
import { applyWorkspace as applyWorkspaceRaw } from "../src/selfhost/backups/workspace";
import { CHUNK, PassphraseError, encryptedStore, plainSize } from "../src/selfhost/backups/encrypt";
import { s3Store, type WritableStore } from "../src/selfhost/backups/s3";
import { actor } from "../src/services/actor";
import { dataTables } from "../src/backups/tables";
import { DEFAULTS, due, keep, localParts, merge, nextRun, zonedInstant } from "../src/selfhost/backups/settings";
import { type FakeBucket, bucket } from "./bucket";
import { ctx, db, seed } from "./rowQueryWorld";
import { registerKept } from "../src/kept";

/** How often the answers kept in memory for the test database were forgotten (a restore must forget them). */
let forgotten = 0;
registerKept((d) => {
  if (d === db) forgotten++;
});

/** The part of the S3 API that src/selfhost/backups/s3.ts uses, in memory. `deny`: every request answers 403. */
function fakeS3() {
  const objects = new Map<string, Uint8Array>();
  const uploads = new Map<string, Uint8Array[]>();
  const state = { deny: false, requests: 0 };
  const xml = (body: string, status = 200) => new Response(`<?xml version="1.0"?>${body}`, { status, headers: { "Content-Type": "application/xml" } });
  const fetcher = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const req = input instanceof Request ? input : new Request(input, init);
    state.requests++;
    if (!req.headers.get("Authorization")?.startsWith("AWS4-HMAC-SHA256")) return xml("<Error><Code>AccessDenied</Code><Message>Not signed</Message></Error>", 403);
    if (state.deny) return xml("<Error><Code>AccessDenied</Code><Message>Access Denied.</Message></Error>", 403);
    const url = new URL(req.url);
    const [, bucketName, ...rest] = url.pathname.split("/");
    if (bucketName !== "backups") return xml("<Error><Code>NoSuchBucket</Code><Message>No such bucket</Message></Error>", 404);
    const key = rest.map(decodeURIComponent).join("/");
    const q = url.searchParams;
    if (req.method === "GET" && !key) {
      const prefix = q.get("prefix") ?? "";
      const hits = [...objects.keys()].filter((k) => k.startsWith(prefix)).sort();
      return xml(`<ListBucketResult><IsTruncated>false</IsTruncated>${hits.map((k) => `<Contents><Key>${k}</Key><Size>${objects.get(k)!.length}</Size></Contents>`).join("")}</ListBucketResult>`);
    }
    if (req.method === "POST" && q.has("uploads")) {
      const id = `up-${uploads.size + 1}`;
      uploads.set(id, []);
      return xml(`<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`);
    }
    if (req.method === "PUT" && q.has("uploadId")) {
      uploads.get(q.get("uploadId")!)![Number(q.get("partNumber")) - 1] = new Uint8Array(await req.arrayBuffer());
      return new Response(null, { headers: { ETag: `"part-${q.get("partNumber")}"` } });
    }
    if (req.method === "POST" && q.has("uploadId")) {
      const parts = uploads.get(q.get("uploadId")!)!;
      const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
      let at = 0;
      for (const p of parts) { all.set(p, at); at += p.length; }
      objects.set(key, all);
      uploads.delete(q.get("uploadId")!);
      return xml("<CompleteMultipartUploadResult></CompleteMultipartUploadResult>");
    }
    if (req.method === "PUT") {
      objects.set(key, new Uint8Array(await req.arrayBuffer()));
      return new Response(null);
    }
    if (req.method === "DELETE") {
      objects.delete(key);
      return new Response(null, { status: 204 });
    }
    const data = objects.get(key);
    if (!data) return xml("<Error><Code>NoSuchKey</Code><Message>No such key</Message></Error>", 404);
    const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.get("Range") ?? "");
    return range ? new Response(data.slice(Number(range[1]), Number(range[2]) + 1), { status: 206 }) : new Response(data);
  };
  return { objects, uploads, state, fetcher };
}

function world() {
  const w = seed(40);
  const s3 = fakeS3();
  vi.stubGlobal("fetch", s3.fetcher);
  (ctx.env as unknown as { FILES: FakeBucket }).FILES = bucket();
  (ctx.env as { SECRETS_KEY?: string }).SECRETS_KEY = "a-test-key-of-enough-length-0123456789";
  // A self-hosted server has no key of its own in the Durable Object: SECRETS_KEY seals.
  Object.assign(ctx.owner, { secret: () => null });
  Object.assign(ctx.tenant, { slug: "main", origin: "https://plugboard.example" });
  return { w, s3 };
}

const add = () => createDestination(ctx, { name: "Offsite", kind: "s3", config: { endpoint: "https://s3.example.com/", bucket: "backups", path: "/plugboard/" },
  secrets: { access_key_id: "AKIDEXAMPLE", secret_access_key: "secret" } });

async function snapshot(trigger: "manual" | "nightly" = "manual") {
  const run = db.tx(() => queueSnapshot(ctx, { trigger }));
  await JOB_HANDLERS.get(SNAPSHOT_JOB)!(ctx, { run_id: run.id }, {} as never);
  return runs(ctx).find((r) => r.id === run.id)!;
}

afterEach(() => vi.unstubAllGlobals());

describe("the backup schedule", () => {
  const on = { ...DEFAULTS, enabled: true, time: "02:00", timezone: "Europe/Berlin" };

  it("reads a time zone's clock, and finds the instant of a local time", () => {
    expect(localParts(new Date("2026-07-01T00:30:00Z"), "Europe/Berlin")).toEqual({ date: "2026-07-01", time: "02:30" });
    expect(zonedInstant("2026-07-01", "02:00", "Europe/Berlin").toISOString()).toBe("2026-07-01T00:00:00.000Z");
    expect(zonedInstant("2026-12-01", "02:00", "Europe/Berlin").toISOString()).toBe("2026-12-01T01:00:00.000Z");
    expect(zonedInstant("2026-12-01", "23:30", "America/Los_Angeles").toISOString()).toBe("2026-12-02T07:30:00.000Z");
  });

  it("is due once a day, from the set time on", () => {
    expect(due({ ...on, enabled: false }, {}, new Date("2026-07-01T05:00:00Z"))).toBe(false);
    expect(due(on, {}, new Date("2026-06-30T23:59:00Z"))).toBe(false); // 01:59 in Berlin
    expect(due(on, {}, new Date("2026-07-01T00:00:00Z"))).toBe(true);
    expect(due(on, { scheduled_for: "2026-07-01" }, new Date("2026-07-01T09:00:00Z"))).toBe(false);
    // A server that was off at 02:00 catches up the same day.
    expect(due(on, { scheduled_for: "2026-06-30" }, new Date("2026-07-01T15:00:00Z"))).toBe(true);
  });

  it("says when it is next due", () => {
    expect(nextRun({ ...on, enabled: false }, {}, new Date("2026-07-01T05:00:00Z"))).toBeNull();
    expect(nextRun(on, {}, new Date("2026-06-30T22:30:00Z"))!.toISOString()).toBe("2026-07-01T00:00:00.000Z");
    expect(nextRun(on, { scheduled_for: "2026-07-01" }, new Date("2026-07-01T09:00:00Z"))!.toISOString()).toBe("2026-07-02T00:00:00.000Z");
    // Across the change to winter time (25 October 2026): 02:00 is then one hour later in UTC.
    expect(nextRun(on, { scheduled_for: "2026-10-24" }, new Date("2026-10-24T09:00:00Z"))!.toISOString()).toBe("2026-10-25T00:00:00.000Z");
    expect(nextRun(on, { scheduled_for: "2026-10-25" }, new Date("2026-10-25T09:00:00Z"))!.toISOString()).toBe("2026-10-26T01:00:00.000Z");
  });

  it("checks the settings", () => {
    expect(merge(DEFAULTS, { enabled: true, time: "23:15", keep_daily: 3, unknown: 1 })).toMatchObject({ enabled: true, time: "23:15", keep_daily: 3 });
    expect(() => merge(DEFAULTS, { time: "25:00" })).toThrow();
    expect(() => merge(DEFAULTS, { timezone: "Mars/Olympus" })).toThrow();
    expect(() => merge(DEFAULTS, { keep_daily: -1 })).toThrow();
    expect(() => merge(DEFAULTS, { keep_daily: 0, keep_weekly: 0, keep_monthly: 0 })).toThrow();
  });
});

describe("what is kept", () => {
  // One snapshot a day at 02:00 for 100 days, the newest on 2026-12-06 (a Sunday), and a second one on the last day.
  const day = (n: number) => new Date(Date.UTC(2026, 11, 6, 2) - n * 86_400_000).toISOString();
  const all = [{ id: "late", time: "2026-12-06T18:00:00.000Z" }, ...Array.from({ length: 100 }, (_, n) => ({ id: `d${n}`, time: day(n) }))];

  it("keeps the newest of each day, week and month", () => {
    expect([...keep(all, { keep_daily: 3, keep_weekly: 0, keep_monthly: 0 })]).toEqual(["late", "d1", "d2"]);
    // Weeks end on Sunday: the newest of this week, then the Sundays before.
    expect([...keep(all, { keep_daily: 0, keep_weekly: 3, keep_monthly: 0 })]).toEqual(["late", "d7", "d14"]);
    // The last of November is 6 days back, the last of October 36, the last of September 67.
    expect([...keep(all, { keep_daily: 0, keep_weekly: 0, keep_monthly: 4 })]).toEqual(["late", "d6", "d36", "d67"]);
    expect(keep(all, { keep_daily: 7, keep_weekly: 4, keep_monthly: 12 }).size).toBe(7 + 3 + 3);
    expect(keep([], DEFAULTS).size).toBe(0);
  });
});

describe("a destination", () => {
  it("seals its secrets, and a test writes, reads and deletes", async () => {
    const { s3 } = world();
    const d = await add();
    expect(JSON.stringify(db.meta("backup_destinations"))).not.toContain("AKIDEXAMPLE");
    expect(d.secrets_set).toEqual(["access_key_id", "secret_access_key"]);
    expect(await testDestination(ctx, d.id)).toEqual({ ok: true, error: null });
    expect(s3.objects.size).toBe(0);
    expect(destination(ctx, d.id).last_ok_at).not.toBeNull();

    s3.state.deny = true;
    expect(await testDestination(ctx, d.id)).toEqual({ ok: false, error: "Writing to the storage: Access Denied." });
    expect(destination(ctx, d.id).last_error).toBe("Writing to the storage: Access Denied.");
  });

  it("refuses a form with a field missing or an address that is none", async () => {
    world();
    await expect(createDestination(ctx, { name: "X", kind: "s3", config: { endpoint: "https://s3.example.com" }, secrets: {} })).rejects.toThrow(/Bucket is required/);
    await expect(createDestination(ctx, { name: "X", kind: "s3", config: { endpoint: "s3.example.com", bucket: "b" }, secrets: { access_key_id: "a", secret_access_key: "b" } })).rejects.toThrow(/address/);
    await expect(createDestination(ctx, { name: "X", kind: "ftp", config: {}, secrets: {} })).rejects.toThrow();
  });
});

describe("a snapshot", () => {
  it("goes to the destination with its index, leaves no local copy, and a board is read back from it", async () => {
    const { w, s3 } = world();
    const d = await add();
    const run = await snapshot();
    expect(run).toMatchObject({ status: "done", error: null });
    expect(run.result.destinations).toEqual({ [d.id]: { name: "Offsite", ok: true, added: run.result.size } });

    const keys = [...s3.objects.keys()].sort();
    expect(keys).toHaveLength(2);
    expect(keys[0]).toMatch(/^plugboard\/manual\/\d{8}T\d{6}-[0-9a-f]{8}\/.+\.tar$/);
    expect(keys[1]).toBe(`${keys[0]}.index.json`);
    expect(s3.uploads.size).toBe(0);
    expect((ctx.env.FILES as unknown as FakeBucket).objects.size).toBe(0);
    expect(destination(ctx, d.id)).toMatchObject({ snapshots: 1, last_error: null });
    expect(db.meta<{ last_success_at?: string }>("backup_state")?.last_success_at).toBeTruthy();

    const sources = destinationSources(ctx);
    const listed = (await Promise.all(sources.map((s) => s.list()))).flat();
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ tags: ["manual"], size: s3.objects.get(keys[0])!.length });
    const [source, name] = listed[0].id.split(".");
    const archive = (await sources.find((s) => s.name === source)!.open(name))!;
    expect((await listBoards(archive, w.ws)).map((b) => b.id)).toContain(w.main.id);
    const snap = await readBoard(archive, w.ws, w.main.id);
    expect(snap.main.items.length).toBe(db.value<number>('SELECT COUNT(*) FROM "row" WHERE board_id = ?', w.main.id));
  });

  it("removes what the settings no longer keep", async () => {
    const { s3 } = world();
    await add();
    db.setMeta("backup_settings", { keep_daily: 2, keep_weekly: 0, keep_monthly: 0, pre_restore_days: 30 });
    const old = (stamp: string, tag = "nightly") => {
      s3.objects.set(`plugboard/${tag}/${stamp}-0000abcd/plugboard.tar`, new Uint8Array(4));
      s3.objects.set(`plugboard/${tag}/${stamp}-0000abcd/plugboard.tar.index.json`, new Uint8Array(4));
    };
    old("20200101T020000");
    old("20200102T020000");
    old("20200103T020000");
    old("20200101T020000", "restore");
    const run = await snapshot("nightly");
    expect(run.status).toBe("done");
    const folders = new Set([...s3.objects.keys()].map((k) => k.split("/").slice(1, 3).join("/")));
    // Today's and the newest older one stay; the old copy made before a restore is past its 30 days.
    expect(folders.size).toBe(2);
    expect(folders.has("nightly/20200103T020000-0000abcd")).toBe(true);
  });

  it("fails with the storage's own words, and keeps no local copy", async () => {
    const { s3 } = world();
    const d = await add();
    s3.state.deny = true;
    const run = await snapshot();
    expect(run.status).toBe("failed");
    expect(run.error).toBe("Offsite: Starting the upload: Access Denied.");
    expect(destination(ctx, d.id).last_error).toBe("Starting the upload: Access Denied.");
    expect((ctx.env.FILES as unknown as FakeBucket).objects.size).toBe(0);
  });

  it("deletes what an earlier snapshot and a stopped download left in the files bucket, and keeps what a run needs", async () => {
    world();
    await add();
    const files = ctx.env.FILES as unknown as FakeBucket;
    const t = `t/${ctx.tenant.id}/`;
    const put = async (key: string, hoursOld: number) => {
      await files.put(t + key, "x");
      files.objects.get(t + key)!.uploaded = new Date(Date.now() - hoursOld * 3_600_000);
    };
    await put("exports/snapshots/20200101T000000-0000abcd/plugboard.tar", 1);
    await put("exports/20200101T000000-0000dead/plugboard.tar", 30); // a download that no run names
    await put("exports/20200101T000000-0000dead/export-state.json", 30);
    await put("exports/20200102T000000-0000beef/plugboard.tar", 30); // a download that a run names
    await put("exports/20200103T000000-0000cafe/export-state.json", 1); // a download that runs now
    await put("exports/restore/20200101T000000-00001234/board.tar", 1);
    db.setMeta("backup_runs", [{ id: 99, kind: "download", status: "done", result: { key: "exports/20200102T000000-0000beef/plugboard.tar" }, params: {} }]);
    const run = await snapshot();
    expect(run.status).toBe("done");
    expect([...files.objects.keys()].map((k) => k.slice(t.length)).sort()).toEqual([
      "exports/20200102T000000-0000beef/plugboard.tar",
      "exports/20200103T000000-0000cafe/export-state.json",
      "exports/restore/20200101T000000-00001234/board.tar",
    ]);
  });

  it("fails when no destination is on", async () => {
    world();
    const run = await snapshot();
    expect(run).toMatchObject({ status: "failed", error: "This server: No destination is on: add one, or turn one on" });
  });
});

describe("a restore of the whole server", () => {
  /** Every table's rows as text, by table. Not the counters: the snapshot's own run takes a number before the dump. */
  const everything = () => Object.fromEntries(dataTables(db).filter((t) => t !== "session" && t !== "job" && t !== "seq")
    .map((t) => [t, JSON.stringify(db.raw(`SELECT * FROM "${t}" ORDER BY rowid`))]));

  it("puts every table back as it was, keeps this server's destinations, and signs everyone out", async () => {
    const { w } = world();
    const d = await add();
    db.setMeta("instance_note", { kept: "from the snapshot" });
    const before = everything();
    expect((await snapshot()).status).toBe("done");

    // Since the snapshot: a board renamed, items deleted, a setting changed, a second destination, someone signed in.
    db.run("UPDATE board SET name = 'Changed' WHERE id = ?", w.main.id);
    db.run('DELETE FROM row_link');
    db.run('DELETE FROM "row" WHERE board_id = ?', w.clients.id);
    db.setMeta("instance_note", { kept: "changed" });
    const second = await createDestination(ctx, { name: "Second", kind: "s3", config: { endpoint: "https://s3.example.com", bucket: "backups", path: "two" },
      secrets: { access_key_id: "a", secret_access_key: "b" } });
    db.run('INSERT INTO session (id, userId, token, expiresAt, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)', "s1", w.users[0], "tok", "2099-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z");
    expect(everything()).not.toEqual(before);

    const sources = destinationSources(ctx, destination(ctx, d.id));
    const listed = (await Promise.all(sources.map((s) => s.list()))).flat()[0];
    const [source, name] = listed.id.split(".");
    const archive = (await sources.find((s) => s.name === source)!.open(name))!;
    expect(archive.manifest.database).toMatchObject({ rows: expect.any(Number) });
    const dump = await readDump(archive);
    const forgot = forgotten;
    const rows = applyDump(ctx, dump);
    expect(forgotten).toBe(forgot + 1);

    expect(rows).toBe(archive.manifest.database!.rows);
    expect(everything()).toEqual(before);
    expect(db.raw("PRAGMA foreign_key_check")).toEqual([]);
    expect(db.meta("instance_note")).toEqual({ kept: "from the snapshot" });
    // The destinations are this server's own: the one added since is still there.
    expect(destination(ctx, second.id).name).toBe("Second");
    expect(db.value("SELECT COUNT(*) FROM session")).toBe(0);
    // The triggers are back, and note a write again.
    expect(db.value("SELECT COUNT(*) FROM sqlite_master WHERE type = 'trigger'")).toBeGreaterThan(0);
    expect(db.meta("kept_values_quiet")).toBeUndefined();
  });

  it("seals the destinations with the snapshot's secret in the same transaction, so each one opens after the restore", async () => {
    world();
    // A server with a secret of its own (`_meta.secret`), as a real one has.
    Object.assign(ctx.owner, { secret: () => db.meta<string>("secret") ?? null });
    db.setMeta("secret", "a".repeat(64));
    const d = await add();
    expect((await snapshot()).status).toBe("done");
    const sources = destinationSources(ctx, destination(ctx, d.id));
    const listed = (await Promise.all(sources.map((x) => x.list()))).flat()[0];
    const dump = await readDump((await sources.find((x) => x.name === listed.source)!.open(listed.id.split(".")[1]))!);
    // The snapshot came from another server: it brings another secret.
    dump.info.meta.secret = JSON.stringify("b".repeat(64));
    const before = destination(ctx, d.id).secrets;

    const sealed = await resealFor(ctx, dump);
    expect(destination(ctx, d.id).secrets).toBe(before); // nothing is written before the dump goes in
    applyDump(ctx, dump, sealed);
    expect(db.meta("secret")).toBe("b".repeat(64));
    expect(destination(ctx, d.id).secrets).not.toBe(before);
    expect(await testDestination(ctx, d.id)).toEqual({ ok: true, error: null });
  });

  it("refuses a snapshot without a database, and one of a newer version", async () => {
    world();
    const { ArchiveReader } = await import("../src/backups/archive");
    const { writeFullExport } = await import("../src/backups/export");
    const { r2Source } = await import("../src/backups/sources");
    await writeFullExport(ctx, { includeFiles: false, folder: "exports/nightly/" });
    const source = r2Source(ctx, "nightly", "exports/nightly/", ["nightly"]);
    const plain = (await source.open((await source.list())[0].id.split(".")[1]))!;
    expect(plain).toBeInstanceOf(ArchiveReader);
    await expect(readDump(plain)).rejects.toThrow(/holds no database/);
    const newer = { json: async () => ({ schema_version: 9999, tables: [], sequences: [], meta: {} }) } as never;
    await expect(readDump(newer)).rejects.toThrow(/newer version/);
  });
});

describe("encrypted snapshots", () => {
  const base = () => s3Store({ endpoint: "https://s3.example.com", bucket: "backups" }, { access_key_id: "a", secret_access_key: "b" });

  it("seal every object, and read any range of one back", async () => {
    const { s3 } = world();
    const store = encryptedStore(base(), "correct horse battery");
    const plain = new Uint8Array(3 * CHUNK + 1234).map((_, i) => (i * 31 + (i >> 8)) & 255);
    const up = await store.upload("manual/x/a.tar");
    await up.part(plain.subarray(0, 2 * CHUNK));
    await up.part(plain.subarray(2 * CHUNK));
    await up.finish();
    await store.put("manual/x/a.tar.index.json", JSON.stringify({ hello: "world" }));

    const sealed = s3.objects.get("manual/x/a.tar")!;
    expect(plainSize(sealed.length)).toBe(plain.length);
    // Nothing of the content is there in the clear.
    expect(new TextDecoder().decode(s3.objects.get("manual/x/a.tar.index.json")!)).not.toContain("hello");
    expect(JSON.parse(new TextDecoder().decode(s3.objects.get("plugboard-key.json")!))).toMatchObject({ v: 1, rounds: 100000 });

    expect((await store.list("manual/")).map((o) => [o.key, o.size])).toEqual([["manual/x/a.tar", plain.length], ["manual/x/a.tar.index.json", 17]]);
    expect(await store.json("manual/x/a.tar.index.json")).toEqual({ hello: "world" });
    expect(await store.json("manual/x/none.json")).toBeNull();
    for (const [offset, length] of [[0, 10], [CHUNK - 5, 10], [CHUNK, CHUNK], [2 * CHUNK + 100, CHUNK + 1134], [0, plain.length], [plain.length - 1, 1]]) {
      expect([...(await store.range("manual/x/a.tar", offset, length))]).toEqual([...plain.subarray(offset, offset + length)]);
    }

    // Another server with the same passphrase reads it; a wrong passphrase is refused; a changed byte is noticed.
    expect(await encryptedStore(base(), "correct horse battery").json("manual/x/a.tar.index.json")).toEqual({ hello: "world" });
    await expect(encryptedStore(base(), "wrong passphrase!").list("manual/")).rejects.toThrow(/passphrase is not the one/);
    sealed[32 + CHUNK + 16 + 8] ^= 1;
    await expect(encryptedStore(base(), "correct horse battery").range("manual/x/a.tar", CHUNK, 10)).rejects.toThrow(/damaged/);
  });

  /** An object in the PBENC1 format that servers wrote before PBENC2, sealed with the destination's key file. */
  async function pbenc1(objects: Map<string, Uint8Array>, key: string, plain: Uint8Array, passphrase: string) {
    const file = JSON.parse(new TextDecoder().decode(objects.get("plugboard-key.json")!)) as { salt: string };
    const salt = Uint8Array.from(file.salt.match(/../g)!, (x) => parseInt(x, 16));
    const pass = await crypto.subtle.importKey("raw", new TextEncoder().encode(passphrase), "PBKDF2", false, ["deriveBits"]);
    const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: 100_000 }, pass, 256);
    const master = await crypto.subtle.importKey("raw", bits, "HKDF", false, ["deriveKey"]);
    const own = crypto.getRandomValues(new Uint8Array(16));
    const k = await crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: own, info: new TextEncoder().encode("plugboard snapshot object") }, master, { name: "AES-GCM", length: 256 }, false, ["encrypt"]);
    const head = new Uint8Array(32);
    head.set(new TextEncoder().encode("PBENC1\0\0"), 0);
    head.set(own, 8);
    new DataView(head.buffer).setUint32(24, CHUNK);
    const parts: Uint8Array[] = [head];
    for (let i = 0; i * CHUNK < plain.length; i++) {
      const iv = new Uint8Array(12);
      new DataView(iv.buffer).setUint32(8, i);
      parts.push(new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, k, plain.subarray(i * CHUNK, (i + 1) * CHUNK))));
    }
    const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) { all.set(p, at); at += p.length; }
    objects.set(key, all);
  }

  it("refuse an object that was cut, swapped, or had a chunk moved, and still read the PBENC1 format", async () => {
    const { store: raw, objects } = strictStore();
    const pass = "correct horse battery";
    const store = encryptedStore(raw, pass);
    const plain = new Uint8Array(3 * CHUNK).map((_, i) => (i * 13) & 255);
    await store.put("manual/x/a.tar", plain);
    await store.put("manual/x/b.tar", plain);
    expect([...(await store.range("manual/x/a.tar", 0, plain.length))]).toEqual([...plain]);
    const fresh = () => encryptedStore(raw, pass);

    // Cut after a whole chunk: the size says the object ends there, and its last chunk was not sealed as the last.
    const whole = objects.get("manual/x/a.tar")!;
    objects.set("manual/x/a.tar", whole.slice(0, whole.length - (CHUNK + 16)));
    await expect(fresh().range("manual/x/a.tar", CHUNK, 10)).rejects.toThrow(PassphraseError);
    // A range past the end is refused.
    await expect(fresh().range("manual/x/a.tar", 2 * CHUNK + 5, 10)).rejects.toThrow(/shorter/);
    objects.set("manual/x/a.tar", whole);
    // An object under another object's name.
    objects.set("manual/x/b.tar", whole);
    await expect(fresh().range("manual/x/b.tar", 0, 10)).rejects.toThrow(PassphraseError);
    // A chunk in another place of the same object.
    const moved = whole.slice();
    moved.set(whole.subarray(32, 32 + CHUNK + 16), 32 + CHUNK + 16);
    objects.set("manual/x/a.tar", moved);
    await expect(fresh().range("manual/x/a.tar", CHUNK, 10)).rejects.toThrow(PassphraseError);
    objects.set("manual/x/a.tar", whole);
    // An empty object still has a chunk, so it cannot be cut to its header.
    await store.put("manual/x/empty.json", "");
    expect(objects.get("manual/x/empty.json")!.length).toBe(32 + 16);

    await pbenc1(objects, "manual/y/old.tar", plain, pass);
    expect([...(await fresh().range("manual/y/old.tar", CHUNK - 3, CHUNK + 6))]).toEqual([...plain.subarray(CHUNK - 3, 2 * CHUNK + 3)]);
  });

  it("open the snapshots when the key file is lost: from a header, or from the server's copy, and write the file again", async () => {
    const { store: raw, objects } = strictStore();
    const pass = "correct horse battery";
    let copy: string | null = null;
    const keep = { get text() { return copy; }, save: (t: string) => void (copy = t) };
    const plain = new Uint8Array(CHUNK + 10).map((_, i) => i & 255);
    await encryptedStore(raw, pass, keep).put("manual/x/a.tar", plain);
    const file = objects.get("plugboard-key.json")!;
    expect(copy).toBe(new TextDecoder().decode(file));

    // PBENC2: the salt is in the header. No copy is needed.
    objects.delete("plugboard-key.json");
    await expect(encryptedStore(raw, "wrong passphrase!").list("")).rejects.toThrow(/passphrase is not the one/);
    expect([...(await encryptedStore(raw, pass).range("manual/x/a.tar", 0, plain.length))]).toEqual([...plain]);
    expect(JSON.parse(new TextDecoder().decode(objects.get("plugboard-key.json")!))).toEqual(JSON.parse(new TextDecoder().decode(file)));

    // PBENC1 only: the header has no salt. Without the copy the message names the missing file; with it, it reads.
    objects.delete("manual/x/a.tar");
    await pbenc1(objects, "manual/y/old.tar", plain, pass);
    objects.delete("plugboard-key.json");
    await expect(encryptedStore(raw, pass).list("")).rejects.toThrow(/encrypted snapshots, but its key file plugboard-key.json is missing/);
    expect([...(await encryptedStore(raw, pass, keep).range("manual/y/old.tar", 0, 10))]).toEqual([...plain.subarray(0, 10)]);
    expect(objects.has("plugboard-key.json")).toBe(true);
  });

  /** A store that keeps the rule of Cloudflare R2 for an upload in parts: every part but the last has the same
   *  size, and the last is not larger. `sizes` lists the parts of each finished upload. */
  function strictStore() {
    const objects = new Map<string, Uint8Array>();
    const sizes = new Map<string, number[]>();
    const store: WritableStore = {
      list: async (prefix) => [...objects].filter(([k]) => k.startsWith(prefix)).map(([key, v]) => ({ key, size: v.length })),
      range: async (key, offset, length) => objects.get(key)!.slice(offset, offset + length),
      json: async <T,>(key: string) => (objects.has(key) ? (JSON.parse(new TextDecoder().decode(objects.get(key)!)) as T) : null),
      put: async (key, body) => void objects.set(key, typeof body === "string" ? new TextEncoder().encode(body) : body),
      async upload(key) {
        const parts: Uint8Array[] = [];
        return {
          part: async (data) => void parts.push(data.slice()),
          async finish() {
            const lengths = parts.map((p) => p.length);
            if (lengths.slice(0, -1).some((n) => n !== lengths[0]) || lengths[lengths.length - 1] > lengths[0]) {
              throw new Error(`All non-trailing parts must have the same length (got ${lengths.join(", ")})`);
            }
            const all = new Uint8Array(lengths.reduce((n, l) => n + l, 0));
            let at = 0;
            for (const p of parts) { all.set(p, at); at += p.length; }
            objects.set(key, all);
            sizes.set(key, lengths);
          },
          abort: async () => undefined,
        };
      },
      delete: async (keys) => void keys.forEach((k) => objects.delete(k)),
    };
    return { store, objects, sizes };
  }

  it("send parts of one size to the storage (the last is shorter), and the object reads back", async () => {
    const { store: base, objects, sizes } = strictStore();
    const store = encryptedStore(base, "correct horse battery");
    const PART = 2 * CHUNK;
    const sealedPart = PART + 2 * 16;
    const pattern = (n: number) => new Uint8Array(n).map((_, i) => (i * 7 + (i >> 9)) & 255);

    // Four whole parts and a short one. Before the repair the first part was 32 bytes longer than the others.
    const plain = pattern(4 * PART + 4321);
    const up = await store.upload("manual/x/a.tar");
    for (let at = 0; at < plain.length; at += PART) await up.part(plain.subarray(at, at + PART));
    await up.finish();
    const lengths = sizes.get("manual/x/a.tar")!;
    expect(lengths.slice(0, -1)).toEqual([sealedPart, sealedPart, sealedPart, sealedPart]);
    expect(lengths[lengths.length - 1]).toBe(32 + 4321 + 16);
    // The object is the header, then the sealed chunks.
    const sealed = objects.get("manual/x/a.tar")!;
    expect(sealed.length).toBe(32 + plain.length + Math.ceil(plain.length / CHUNK) * 16);
    expect(new TextDecoder().decode(sealed.subarray(0, 6))).toBe("PBENC2");
    expect(plainSize(sealed.length)).toBe(plain.length);
    const back = await store.range("manual/x/a.tar", 0, plain.length);
    expect(back.length).toBe(plain.length);
    expect(back.every((b, i) => b === plain[i])).toBe(true);
    expect([...(await store.range("manual/x/a.tar", 3 * PART - 10, 30))]).toEqual([...plain.subarray(3 * PART - 10, 3 * PART + 20)]);

    // Whole parts only: the header's 32 bytes that are left over are the last part.
    const whole = pattern(3 * PART);
    const up2 = await store.upload("manual/x/b.tar");
    for (let at = 0; at < whole.length; at += PART) await up2.part(whole.subarray(at, at + PART));
    await up2.finish();
    expect(sizes.get("manual/x/b.tar")).toEqual([sealedPart, sealedPart, sealedPart, 32]);
    expect((await store.range("manual/x/b.tar", 0, whole.length)).every((b, i) => b === whole[i])).toBe(true);

    // A last part that fills a part of the storage with the bytes left over, and leaves some.
    const near = pattern(PART + PART - 10);
    const up3 = await store.upload("manual/x/c.tar");
    await up3.part(near.subarray(0, PART));
    await up3.part(near.subarray(PART));
    await up3.finish();
    expect(sizes.get("manual/x/c.tar")).toEqual([sealedPart, sealedPart, 32 - 10]);
    expect((await store.range("manual/x/c.tar", 0, near.length)).every((b, i) => b === near[i])).toBe(true);

    // One part only: one part of any size goes to the storage (no small first part, which S3 refuses).
    const small = pattern(1000);
    const up4 = await store.upload("manual/x/d.tar");
    await up4.part(small);
    await up4.finish();
    expect(sizes.get("manual/x/d.tar")).toEqual([32 + 1000 + 16]);
    expect([...(await store.range("manual/x/d.tar", 0, 1000))]).toEqual([...small]);

    // A part after a short one is still refused.
    const up5 = await store.upload("manual/x/e.tar");
    await up5.part(small);
    await expect(up5.part(small)).rejects.toThrow(/whole chunks/);
  });

  it("are written by a snapshot to a destination with a passphrase, and a board is read back", async () => {
    const { w, s3 } = world();
    const d = await createDestination(ctx, { name: "Sealed", kind: "s3", config: { endpoint: "https://s3.example.com", bucket: "backups" },
      secrets: { access_key_id: "a", secret_access_key: "b", passphrase: "correct horse battery" } });
    expect((await snapshot()).status).toBe("done");
    const tar = [...s3.objects.keys()].find((k) => k.endsWith(".tar"))!;
    expect(new TextDecoder().decode(s3.objects.get(tar)!.subarray(0, 6))).toBe("PBENC2");
    expect(new TextDecoder("latin1").decode(s3.objects.get(tar)!)).not.toContain("manifest.json");
    const sources = destinationSources(ctx, destination(ctx, d.id));
    const listed = (await Promise.all(sources.map((x) => x.list()))).flat()[0];
    const archive = (await sources.find((x) => x.name === listed.source)!.open(listed.id.split(".")[1]))!;
    expect((await readBoard(archive, w.ws, w.main.id)).main.items.length).toBeGreaterThan(0);
    expect((await readDump(archive)).info.tables.length).toBeGreaterThan(10);
  });

  it("refuse a short passphrase, and a storage that holds plain snapshots", async () => {
    const { s3 } = world();
    await expect(createDestination(ctx, { name: "X", kind: "s3", config: { endpoint: "https://s3.example.com", bucket: "backups" },
      secrets: { access_key_id: "a", secret_access_key: "b", passphrase: "short" } })).rejects.toThrow(/12 characters/);
    s3.objects.set("nightly/20200101T020000-0000abcd/plugboard.tar", new Uint8Array(4));
    await expect(encryptedStore(base(), "correct horse battery").list("nightly/")).rejects.toThrow(/not encrypted/);
  });
});

describe("a workspace restored from a snapshot", () => {
  const tables = () => dataTables(db).filter((t) => !["session", "job", "seq", "row_dirty", "board_dirty"].includes(t));
  /** Every table's rows as text, in an order that does not depend on when a row was written. */
  const everything = () => Object.fromEntries(tables().map((t) => [t, db.raw(`SELECT * FROM "${t}"`).map((r) => JSON.stringify(r)).sort().join("\n")]));
  const me = (w: { users: string[] }) => actor({ type: "user", user_id: w.users[0], label: "Ana" });
  /** The restore in a transaction, as the Durable Object runs it (the test database has none of its own). */
  const applyWorkspace: typeof applyWorkspaceRaw = (...args) => {
    db.run("BEGIN");
    try {
      const r = applyWorkspaceRaw(...args);
      db.run("COMMIT");
      return r;
    } catch (e) {
      db.run("ROLLBACK");
      throw e;
    }
  };

  async function taken(d: { id: string }) {
    expect((await snapshot()).status).toBe("done");
    const sources = destinationSources(ctx, destination(ctx, d.id));
    const listed = (await Promise.all(sources.map((x) => x.list()))).flat()[0];
    return readDump((await sources.find((x) => x.name === listed.source)!.open(listed.id.split(".")[1]))!);
  }

  it("in place: everything of the workspace is as it was, and another workspace is not touched", async () => {
    const { w } = world();
    db.run("PRAGMA foreign_keys = ON");
    const d = await add();
    // A second workspace with a board and an item, made before the snapshot and changed after it.
    db.insert("workspace", { id: "0b000000-0000-4000-8000-000000000001", name: "Other", created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z" });
    db.insert("board", { ...db.get<Record<string, unknown>>("board", w.clients.id)!, id: "0b000000-0000-4000-8000-000000000002", workspace_id: "0b000000-0000-4000-8000-000000000001", name: "Theirs" });
    const before = everything();
    const dump = await taken(d);

    db.run("UPDATE board SET name = 'Changed' WHERE id = ?", w.main.id);
    db.run('DELETE FROM "row" WHERE board_id = ?', w.clients.id);
    db.run("DELETE FROM board WHERE id = ?", w.sub.id);
    db.run("UPDATE board SET name = 'Theirs, renamed' WHERE id = '0b000000-0000-4000-8000-000000000002'");
    const forgot = forgotten;
    const r = applyWorkspace(ctx, me(w), dump, w.ws, "replace");
    expect(forgotten).toBe(forgot + 1);

    expect(r).toMatchObject({ workspace_id: w.ws, copy: false, dropped: 0 });
    const after = everything();
    expect(db.value("SELECT name FROM board WHERE id = '0b000000-0000-4000-8000-000000000002'")).toBe("Theirs, renamed");
    db.run("UPDATE board SET name = 'Theirs' WHERE id = '0b000000-0000-4000-8000-000000000002'");
    for (const t of tables()) {
      // Numbered logs get new numbers; everything else is the same text.
      if (["row_activity", "automation_run", "webhook_delivery", "external_record", "board"].includes(t)) continue;
      expect(after[t], t).toBe(before[t]);
    }
    expect(db.value("SELECT COUNT(*) FROM board")).toBe(before.board.split("\n").length);
    expect(db.raw("PRAGMA foreign_key_check")).toEqual([]);
    db.run("PRAGMA foreign_keys = OFF");
  });

  it("in place: a reference to an account that is gone is emptied, and its membership is left out", async () => {
    const { w } = world();
    db.run("PRAGMA foreign_keys = ON");
    const d = await add();
    const dump = await taken(d);
    const gone = w.users[1];
    const members = db.value<number>("SELECT COUNT(*) FROM workspace_member WHERE workspace_id = ?", w.ws)!;
    db.run('DELETE FROM "user" WHERE id = ?', gone);
    const r = applyWorkspace(ctx, me(w), dump, w.ws, "replace");
    expect(r.dropped).toBeGreaterThan(0);
    expect(db.value("SELECT COUNT(*) FROM workspace_member WHERE workspace_id = ?", w.ws)).toBe(members - 1);
    expect(db.value('SELECT COUNT(*) FROM "row" WHERE created_by = ?', gone)).toBe(0);
    expect(db.raw("PRAGMA foreign_key_check")).toEqual([]);
    db.run("PRAGMA foreign_keys = OFF");
  });

  it("as a copy: a new workspace with new ids and the same content, links inside it kept, and the first one as it is", async () => {
    const { w } = world();
    db.run("PRAGMA foreign_keys = ON");
    const d = await add();
    db.insert("public_link", { id: "0c000000-0000-4000-8000-000000000001", workspace_id: w.ws, board_id: w.main.id, kind: "board", token: "tok-1", created_by: w.users[0], created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z" });
    const before = everything();
    const count = (ws: string, sql: string) => db.value<number>(sql, ws)!;
    const ROWS = 'SELECT COUNT(*) FROM "row" r JOIN board b ON b.id = r.board_id WHERE b.workspace_id = ?';
    const LINKS = 'SELECT COUNT(*) FROM row_link l JOIN "row" r ON r.id = l.source_row_id JOIN "row" t ON t.id = l.target_row_id JOIN board b ON b.id = r.board_id JOIN board tb ON tb.id = t.board_id WHERE b.workspace_id = ? AND tb.workspace_id = b.workspace_id';
    const dump = await taken(d);
    const r = applyWorkspace(ctx, me(w), dump, w.ws, "copy", { name: "Second" });

    expect(r).toMatchObject({ copy: true, name: "Second" });
    expect(r.workspace_id).not.toBe(w.ws);
    expect(count(r.workspace_id, ROWS)).toBe(count(w.ws, ROWS));
    expect(count(r.workspace_id, LINKS)).toBe(count(w.ws, LINKS));
    expect(count(r.workspace_id, LINKS)).toBeGreaterThan(0);
    expect(count(r.workspace_id, "SELECT COUNT(*) FROM field f JOIN board b ON b.id = f.board_id WHERE b.workspace_id = ?")).toBe(count(w.ws, "SELECT COUNT(*) FROM field f JOIN board b ON b.id = f.board_id WHERE b.workspace_id = ?"));
    // Values are keyed by column id: the copy's items carry the copy's column ids.
    const row = db.raw<{ data: string; board_id: string }>('SELECT r.data, r.board_id FROM "row" r JOIN board b ON b.id = r.board_id WHERE b.workspace_id = ? AND r.data != \'{}\' LIMIT 1', r.workspace_id)[0];
    const own = new Set(db.raw<{ id: string }>("SELECT id FROM field WHERE board_id = ?", row.board_id).map((f) => f.id));
    expect(Object.keys(JSON.parse(row.data)).every((k) => own.has(k))).toBe(true);
    // One of a kind stays out; the restorer is the copy's admin; item numbers are new.
    expect(db.value("SELECT COUNT(*) FROM public_link WHERE workspace_id = ?", r.workspace_id)).toBe(0);
    expect(db.value("SELECT role FROM workspace_member WHERE workspace_id = ? AND user_id = ?", r.workspace_id, w.users[0])).toBe("admin");
    expect(db.value('SELECT COUNT(*) FROM (SELECT number FROM "row" GROUP BY number HAVING COUNT(*) > 1)')).toBe(0);
    expect(db.raw("PRAGMA foreign_key_check")).toEqual([]);
    // The first workspace did not change.
    db.run("DELETE FROM workspace WHERE id = ?", r.workspace_id);
    const after = everything();
    for (const t of tables()) expect(after[t], t).toBe(before[t]);
    db.run("PRAGMA foreign_keys = OFF");
  });

  it("as a copy: names nothing of the original's connections, keeps no file of a connected service, and leaves out what names them", async () => {
    const { w } = world();
    const d = await add();
    const T = "2026-01-01T00:00:00.000Z";
    const conn = "0d000000-0000-4000-8000-000000000001";
    const recordCol = "0d000000-0000-4000-8000-000000000002";
    const fileCol = "0d000000-0000-4000-8000-000000000003";
    const remoteFile = "0d000000-0000-4000-8000-000000000004";
    const localFile = "0d000000-0000-4000-8000-000000000005";
    db.insert("integration_connection", { id: conn, workspace_id: w.ws, provider: "quickbooks", name: "QB", status: "connected", webhook_token: "hook-1", created_at: T, updated_at: T });
    db.insert("field", { id: recordCol, board_id: w.main.id, name: "Invoice", type: "record", position: 90, config: { connection_id: conn, entity: "Invoice" }, created_at: T, updated_at: T });
    db.insert("field", { id: fileCol, board_id: w.main.id, name: "Files", type: "file", position: 91, config: { storage: { connection_id: conn, folder: "/x" } }, created_at: T, updated_at: T });
    db.insert("automation", { id: "0d000000-0000-4000-8000-000000000006", board_id: w.main.id, name: "On change", enabled: true,
      trigger: { type: "quickbooks.record_changed", config: { connection_id: conn } }, conditions: [], actions: [], created_at: T, updated_at: T });
    db.insert("automation", { id: "0d000000-0000-4000-8000-000000000007", board_id: w.main.id, name: "Plain", enabled: true,
      trigger: { type: "item.created", config: {} }, conditions: [], actions: [], created_at: T, updated_at: T });
    for (const [id, remote] of [[remoteFile, JSON.stringify({ connection_id: conn, path: "/x/a.pdf" })], [localFile, null]] as const) {
      db.insert("stored_file", { id, workspace_id: w.ws, storage_key: `files/${id}`, filename: "a.pdf", content_type: "application/pdf", size: 1, remote, created_at: T, updated_at: T });
    }
    db.run(`UPDATE "row" SET data = json_set(data, '$."${fileCol}"', json(?)) WHERE id = ?`, JSON.stringify([{ id: remoteFile, name: "a.pdf" }, { id: localFile, name: "a.pdf" }]), w.rows[0]);
    const dump = await taken(d);
    const r = applyWorkspace(ctx, me(w), dump, w.ws, "copy", { name: "Copy" });

    const copyIds = new Set([...db.raw<{ id: string }>("SELECT id FROM field WHERE board_id IN (SELECT id FROM board WHERE workspace_id = ?)", r.workspace_id).map((f) => f.id)]);
    const fields = db.all<{ name: string; config: Record<string, unknown> }>("field", "SELECT * FROM field WHERE board_id IN (SELECT id FROM board WHERE workspace_id = ?) AND name IN ('Invoice', 'Files')", r.workspace_id);
    expect(fields.find((f) => f.name === "Invoice")!.config).toMatchObject({ connection_id: null, entity: "Invoice" });
    expect(fields.find((f) => f.name === "Files")!.config.storage).toBeUndefined();
    const autos = db.raw<{ name: string }>("SELECT name FROM automation WHERE board_id IN (SELECT id FROM board WHERE workspace_id = ?)", r.workspace_id).map((a) => a.name);
    expect(autos).toContain("Plain");
    expect(autos).not.toContain("On change");
    expect(db.value("SELECT COUNT(*) FROM stored_file WHERE workspace_id = ? AND remote IS NOT NULL", r.workspace_id)).toBe(0);
    expect(db.value("SELECT COUNT(*) FROM stored_file WHERE workspace_id = ?", r.workspace_id)).toBe(1);
    // Nothing in the copy names the original's connection or its remote file.
    const text = JSON.stringify(db.raw('SELECT r.data FROM "row" r JOIN board b ON b.id = r.board_id WHERE b.workspace_id = ?', r.workspace_id))
      + JSON.stringify(db.raw("SELECT config FROM field WHERE board_id IN (SELECT id FROM board WHERE workspace_id = ?)", r.workspace_id))
      + JSON.stringify(db.raw("SELECT * FROM automation WHERE board_id IN (SELECT id FROM board WHERE workspace_id = ?)", r.workspace_id));
    expect(text).not.toContain(conn);
    expect(text).not.toContain(remoteFile);
    expect(text).not.toContain(localFile); // the local file is copied with a new id
    expect(copyIds.size).toBeGreaterThan(0);
    expect(r.dropped).toBe(2); // the automation and the remote file
  });
});
