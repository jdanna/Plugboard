/** The orphaned-file sweep of the retention pass (src/services/retention.ts `sweepFiles`): a file that a row or a
 *  notebook still holds is never deleted, a file that nothing holds is deleted after the retention time, and one pass
 *  does a bounded amount of work. Also the prune of expired sessions (`pruneAuth`). */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Board } from "../src/models";
import { SWEEP_FILES, pruneAuth, referencedFiles, remoteStorage, sweepFiles } from "../src/services/retention";
import { type FakeBucket, bucket } from "./bucket";
import { T0, addRow, board, ctx, db, field, uid } from "./rowQueryWorld";

const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();

interface W {
  ws: string;
  b: Board;
  files: string;
  notes: string;
  name: string;
}

function world(): W {
  (ctx.env as unknown as { FILES: FakeBucket }).FILES = bucket();
  const ws = uid();
  db.insert("workspace", { id: ws, name: "W", created_at: T0, updated_at: T0 });
  const b = board(ws, "Docs");
  const name = field(b, "Name", "text", {}, true);
  return { ws, b, name, files: field(b, "Files", "file"), notes: field(b, "Notes", "long_text") };
}

function file(w: { ws: string }, extra: Record<string, unknown> = {}): string {
  const id = (extra.id as string) ?? uid();
  db.insert("stored_file", { id, workspace_id: w.ws, storage_key: `files/${id}`, filename: "a.txt", content_type: "text/plain", size: 1,
    needs_check: true, created_at: T0, updated_at: T0, ...extra });
  return id;
}

const state = (id: string) => db.one<{ unreferenced_since: string | null; needs_check: boolean }>("stored_file",
  "SELECT unreferenced_since, needs_check FROM stored_file WHERE id = ?", id);
const exists = (id: string) => state(id) !== undefined;

afterEach(() => {
  vi.restoreAllMocks();
  delete remoteStorage.deletesRemoved;
  delete remoteStorage.trash;
  delete remoteStorage.isUnavailable;
});

describe("a file that something holds", () => {
  it("in a Files column: is never marked or deleted, however old its mark is", async () => {
    const w = world();
    const fresh = file(w);
    const marked = file(w, { needs_check: false, unreferenced_since: ago(400) });
    addRow(w.b, { [w.files]: [{ id: fresh, name: "a.txt" }, { id: marked, name: "b.txt" }] });

    expect(await sweepFiles(ctx, 30)).toBe(0);
    expect(state(fresh)).toEqual({ unreferenced_since: null, needs_check: false });
    // The check immediately before the delete found the file held again: the mark goes, the file stays.
    expect(state(marked)).toEqual({ unreferenced_since: null, needs_check: false });
  });

  it("in a trashed row, a notebook, or a long text: stays", async () => {
    const w = world();
    const inTrash = file(w, { needs_check: false, unreferenced_since: ago(400) });
    const inNotebook = file(w, { needs_check: false, unreferenced_since: ago(400) });
    const inText = file(w, { needs_check: false, unreferenced_since: ago(400) });
    addRow(w.b, { [w.files]: [{ id: inTrash }] }, { deleted_at: T0 });
    db.insert("notebook", { id: uid(), workspace_id: w.ws, name: "N", file_ids: [inNotebook], created_at: T0, updated_at: T0 });
    addRow(w.b, { [w.notes]: `see ![x](/api/v1/files/${inText}/content) here` });

    expect(await sweepFiles(ctx, 30)).toBe(0);
    for (const id of [inTrash, inNotebook, inText]) expect(state(id)).toEqual({ unreferenced_since: null, needs_check: false });
  });

  it("is found in a text also when ids overlap or have no space around them", () => {
    const w = world();
    const a = file(w), b = file(w);
    addRow(w.b, { [w.notes]: `x${a}${b}y` });
    addRow(w.b, { [w.notes]: "no id here, only a-b-c" });
    expect(referencedFiles(ctx, [{ id: a, workspace_id: w.ws }, { id: b, workspace_id: w.ws }])).toEqual(new Set([a, b]));
  });

  it("only by a row of the file's own workspace", async () => {
    const w = world();
    const other = uid();
    db.insert("workspace", { id: other, name: "Other", created_at: T0, updated_at: T0 });
    const f = file({ ws: other }, { needs_check: false, unreferenced_since: ago(400) });
    addRow(w.b, { [w.files]: [{ id: f }], [w.notes]: `text ${f}` });
    expect(await sweepFiles(ctx, 30)).toBe(1);
    expect(exists(f)).toBe(false);
  });

  it("with an id of another shape is still protected (the per-file check)", async () => {
    const w = world();
    const odd = file(w, { id: "LEGACY-FILE-1", needs_check: false, unreferenced_since: ago(400) });
    addRow(w.b, { [w.notes]: "kept: LEGACY-FILE-1" });
    expect(await sweepFiles(ctx, 30)).toBe(0);
    expect(state(odd)).toEqual({ unreferenced_since: null, needs_check: false });
  });
});

describe("a file that nothing holds", () => {
  it("is marked first, stays for the retention time, and is deleted after it, with its object", async () => {
    const w = world();
    const f = file(w);
    const files = (ctx.env as unknown as { FILES: FakeBucket }).FILES;
    await files.put(`t/t/files/${f}`, "x");

    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-06-01T00:00:00.000Z") });
    try {
      expect(await sweepFiles(ctx, 30)).toBe(0);
      expect(state(f)).toEqual({ unreferenced_since: "2026-06-01T00:00:00.000Z", needs_check: false });

      vi.setSystemTime(Date.parse("2026-06-30T00:00:00.000Z"));
      expect(await sweepFiles(ctx, 30)).toBe(0);
      expect(exists(f)).toBe(true);

      vi.setSystemTime(Date.parse("2026-07-01T00:00:01.000Z"));
      expect(await sweepFiles(ctx, 30)).toBe(1);
      expect(exists(f)).toBe(false);
      expect(await files.head(`t/t/files/${f}`)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("is marked but never deleted when the retention has no limit", async () => {
    const w = world();
    const old = file(w, { needs_check: false, unreferenced_since: ago(4000) });
    const fresh = file(w);
    expect(await sweepFiles(ctx, null)).toBe(0);
    expect(exists(old)).toBe(true);
    expect(state(fresh)!.unreferenced_since).not.toBeNull();
  });

  it("that a row drops again keeps its first mark", async () => {
    const w = world();
    const f = file(w, { needs_check: true, unreferenced_since: ago(10) });
    await sweepFiles(ctx, 30);
    expect(Date.parse(state(f)!.unreferenced_since!)).toBeLessThan(Date.now() - 9 * DAY);
  });
});

describe("one pass", () => {
  /** Count the statements that read the rows of boards (the costly part). */
  function countRowScans(): () => number {
    let n = 0;
    const exec = db.sql.exec.bind(db.sql);
    vi.spyOn(db.sql, "exec").mockImplementation(((q: string, ...p: unknown[]) => {
      if (/JOIN "row" r/.test(q)) n++;
      return exec(q, ...(p as never[]));
    }) as typeof db.sql.exec);
    return () => n;
  }

  it("reads the rows a fixed number of times, whatever the number of files", async () => {
    const w = world();
    const held = Array.from({ length: 150 }, () => file(w));
    const loose = Array.from({ length: 150 }, () => file(w, { needs_check: false, unreferenced_since: ago(400) }));
    for (let i = 0; i < 150; i += 3) addRow(w.b, { [w.files]: held.slice(i, i + 3).map((id) => ({ id })) });
    const scans = countRowScans();

    expect(await sweepFiles(ctx, 30)).toBe(150);
    // One statement for Files columns and one for long texts; not one per file.
    expect(scans()).toBe(2);
    for (const id of held) expect(state(id)).toEqual({ unreferenced_since: null, needs_check: false });
    for (const id of loose) expect(exists(id)).toBe(false);
  });

  it("reads no rows when no file is flagged or due", async () => {
    const w = world();
    const waiting = file(w, { needs_check: false, unreferenced_since: ago(3) });
    addRow(w.b, { [w.name]: "x" });
    const scans = countRowScans();
    expect(await sweepFiles(ctx, 30)).toBe(0);
    expect(scans()).toBe(0);
    expect(state(waiting)!.unreferenced_since).not.toBeNull();
  });

  it("takes at most SWEEP_FILES files, and the next passes reach every other file", async () => {
    const w = world();
    const n = SWEEP_FILES + 500;
    db.tx(() => {
      for (let i = 0; i < n; i++) file(w, { needs_check: false, unreferenced_since: ago(400 + (i % 7)) });
    });
    const left = () => Number(db.value("SELECT count(*) FROM stored_file"));
    expect(await sweepFiles(ctx, 30)).toBe(SWEEP_FILES);
    expect(left()).toBe(500);
    expect(await sweepFiles(ctx, 30)).toBe(500);
    expect(left()).toBe(0);
  });

  it("checks flagged files first when there are more than SWEEP_FILES, and clears their flags", async () => {
    const w = world();
    db.tx(() => {
      for (let i = 0; i < SWEEP_FILES + 100; i++) file(w);
    });
    const flagged = () => Number(db.value("SELECT count(*) FROM stored_file WHERE needs_check = 1"));
    await sweepFiles(ctx, 30);
    expect(flagged()).toBe(100);
    await sweepFiles(ctx, 30);
    expect(flagged()).toBe(0);
  });

  it("uses the partial index for its two lists of files", () => {
    world();
    const plan = (q: string, ...p: (string | number)[]) => db.raw<{ detail: string }>(`EXPLAIN QUERY PLAN ${q}`, ...p).map((r) => r.detail).join("; ");
    expect(plan("SELECT id FROM stored_file WHERE needs_check = 1 ORDER BY id LIMIT ?", 10)).toContain("ix_stored_file_to_check");
    expect(plan("SELECT id FROM stored_file WHERE unreferenced_since < ? AND needs_check = 0 AND remote IS NULL ORDER BY unreferenced_since, id LIMIT ?", "2026", 10))
      .toContain("ix_stored_file_to_check");
  });
});

describe("a file kept in a service", () => {
  it("goes to the service's trash and its record goes, unless a row holds it again", async () => {
    const w = world();
    const gone = file(w, { needs_check: false, unreferenced_since: ago(400), remote: { provider: "p", path: "/a" } });
    const held = file(w, { needs_check: false, unreferenced_since: ago(400), remote: { provider: "p", path: "/b" } });
    addRow(w.b, { [w.files]: [{ id: held }] });
    const trashed: string[] = [];
    remoteStorage.deletesRemoved = () => true;
    remoteStorage.trash = async (_c, _ws, remote) => void trashed.push(remote.path);

    expect(await sweepFiles(ctx, 30)).toBe(1);
    expect(trashed).toEqual(["/a"]);
    expect(exists(gone)).toBe(false);
    expect(state(held)).toEqual({ unreferenced_since: null, needs_check: false });
  });

  it("stays when a row takes it while the service is asked (the check before the delete)", async () => {
    const w = world();
    const f = file(w, { needs_check: false, unreferenced_since: ago(400), remote: { provider: "p", path: "/a" } });
    remoteStorage.deletesRemoved = () => true;
    remoteStorage.trash = async () => void addRow(w.b, { [w.files]: [{ id: f }] });
    expect(await sweepFiles(ctx, 30)).toBe(0);
    expect(exists(f)).toBe(true);
  });

  it("that the service cannot take now does not keep the next files from their turn", async () => {
    const w = world();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const ids = Array.from({ length: 250 }, (_, i) => file(w, { needs_check: false, unreferenced_since: ago(400), remote: { provider: "p", path: `/${i}` } })).sort();
    remoteStorage.deletesRemoved = () => true;
    // The first 100 by id never go.
    const stuck = new Set(ids.slice(0, 100));
    const byPath = new Map(ids.map((id) => [db.one<{ remote: { path: string } }>("stored_file", "SELECT remote FROM stored_file WHERE id = ?", id)!.remote.path, id]));
    remoteStorage.trash = async (_c, _ws, remote) => {
      if (stuck.has(byPath.get(remote.path)!)) throw new Error("down");
    };
    expect(await sweepFiles(ctx, 30)).toBe(0);
    expect(await sweepFiles(ctx, 30)).toBe(100);
    expect(await sweepFiles(ctx, 30)).toBe(50);
    expect(Number(db.value("SELECT count(*) FROM stored_file"))).toBe(100);
  });
});

describe("expired sessions", () => {
  it("and verification values are deleted, and current ones stay", () => {
    const user = uid();
    db.insert("user", { id: user, name: "A", email: "a@x.test", emailVerified: 1, createdAt: T0, updatedAt: T0 });
    const session = (id: string, expiresAt: string) => db.insert("session", { id, expiresAt, token: id, createdAt: T0, updatedAt: T0, userId: user });
    session("old", ago(1));
    session("live", ago(-1));
    db.insert("verification", { id: "v-old", identifier: "i", value: "v", expiresAt: ago(1), createdAt: T0, updatedAt: T0 });
    db.insert("verification", { id: "v-live", identifier: "i", value: "v", expiresAt: ago(-1), createdAt: T0, updatedAt: T0 });

    expect(pruneAuth(ctx)).toBe(2);
    expect(db.raw<{ id: string }>("SELECT id FROM session").map((r) => r.id)).toEqual(["live"]);
    expect(db.raw<{ id: string }>("SELECT id FROM verification").map((r) => r.id)).toEqual(["v-live"]);
  });
});
