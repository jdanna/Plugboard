/** A self-hosted server's backups (src/selfhost/backups/): the schedule, what is kept, and a snapshot written to an
 *  S3-compatible store (a fake one, behind `fetch`) and read back for a board restore. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { listBoards, readBoard } from "../src/backups/restore";
import { runs } from "../src/backups/runs";
import { JOB_HANDLERS } from "../src/jobs";
import { createDestination, destination, destinationSources, testDestination } from "../src/selfhost/backups/destinations";
import { SNAPSHOT_JOB, queueSnapshot } from "../src/selfhost/backups/runner";
import { applyDump, readDump } from "../src/selfhost/backups/server";
import { dataTables } from "../src/backups/tables";
import { DEFAULTS, due, keep, localParts, merge, nextRun, zonedInstant } from "../src/selfhost/backups/settings";
import { type FakeBucket, bucket } from "./bucket";
import { ctx, db, seed } from "./rowQueryWorld";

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
    const rows = applyDump(ctx, dump);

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
