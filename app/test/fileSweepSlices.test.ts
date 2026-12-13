/** The orphan sweep of files at scale (src/services/retention.ts):
 *  - PERF-5: the scan reads only the boards of the files' workspaces; a write that names a file clears its flag, so a
 *    new upload costs the sweep nothing; a big scan runs as a job, one board at a time (`sweepSlice`);
 *  - DATA-1: the purge flags the files that the long texts of purged items name, and a one-time walk flags the files
 *    that an older purge left without a flag. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Board } from "../src/models";
import { actor } from "../src/services/actor";
import { NotebookService } from "../src/services/notebooks";
import { IN_CHECK, RECHECK_BATCH, SWEEP_JOB, pruneTrash, recheckSome, sweepFiles, sweepLimits, sweepSlice } from "../src/services/retention";
import { RowService, getRow } from "../src/services/rows";
import { type FakeBucket, bucket } from "./bucket";
import { T0, addRow, board, ctx, db, field, uid } from "./rowQueryWorld";

const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();
const me = actor({ type: "system", label: "test" });

interface W {
  ws: string;
  b: Board;
  files: string;
  notes: string;
}

function world(name = "W"): W {
  const ws = uid();
  db.insert("workspace", { id: ws, name, created_at: T0, updated_at: T0 });
  const b = board(ws, "Docs");
  field(b, "Name", "text", {}, true);
  return { ws, b, files: field(b, "Files", "file"), notes: field(b, "Notes", "long_text") };
}

function file(w: { ws: string }, extra: Record<string, unknown> = {}): string {
  const id = uid();
  db.insert("stored_file", { id, workspace_id: w.ws, storage_key: `${w.ws}/${id}/a.txt`, filename: "a.txt", content_type: "text/plain", size: 1,
    needs_check: true, created_at: T0, updated_at: T0, ...extra });
  return id;
}

const raw = (id: string) => db.raw<{ unreferenced_since: string | null; needs_check: number }>(
  "SELECT unreferenced_since, needs_check FROM stored_file WHERE id = ?", id)[0];
const exists = (id: string) => raw(id) !== undefined;
/** The walk of old files is done: the tests below look at the other rules alone. */
const walkDone = () => db.setMeta("file_sweep:recheck", "done");

beforeEach(() => {
  (ctx.env as unknown as { FILES: FakeBucket }).FILES = bucket();
});

afterEach(() => {
  vi.restoreAllMocks();
  sweepLimits.syncRows = 20_000;
});

describe("the scan of a sweep", () => {
  it("reads only the boards of the files' workspaces", async () => {
    walkDone();
    const a = world("A"), b = world("B");
    const f = file(a);
    addRow(b.b, { [b.notes]: `text ${uid()}` });
    const params: unknown[][] = [];
    const exec = db.sql.exec.bind(db.sql);
    vi.spyOn(db.sql, "exec").mockImplementation(((q: string, ...p: unknown[]) => {
      if (/JOIN "row" r/.test(q)) params.push(p);
      return exec(q, ...(p as never[]));
    }) as typeof db.sql.exec);
    await sweepFiles(ctx, 30);
    expect(params.length).toBe(2);
    for (const p of params) expect(JSON.parse(String(p[0]))).toEqual([a.ws]);
    expect(raw(f).unreferenced_since).not.toBeNull();
  });
});

describe("a write that names a file", () => {
  it("in a Files column, a long text or a notebook clears its flag and its mark", () => {
    walkDone();
    const w = world();
    const user = uid();
    const inFiles = file(w), inText = file(w), inNotebook = file(w, { needs_check: false, unreferenced_since: ago(3), uploaded_by: user });
    const id = addRow(w.b, {});
    db.tx(() => new RowService(ctx, me).update(getRow(ctx, id)!, { [w.files]: [inFiles], [w.notes]: `see {{file:${inText}}}` }));
    expect(raw(inFiles)).toEqual({ unreferenced_since: null, needs_check: 0 });
    expect(raw(inText)).toEqual({ unreferenced_since: null, needs_check: 0 });
    const nb = db.insert("notebook", { id: uid(), workspace_id: w.ws, name: "N", body: "", file_ids: [], created_at: T0, updated_at: T0 });
    db.tx(() => new NotebookService(ctx, actor({ type: "user", user_id: user, label: "Ana" })).update(db.get("notebook", nb.id)!, { body: `{{file:${inNotebook}}}` }));
    expect(raw(inNotebook)).toEqual({ unreferenced_since: null, needs_check: 0 });
  });

  it("leaves a file of another workspace as it is", () => {
    walkDone();
    const w = world(), other = world("Other");
    const f = file(other);
    const id = addRow(w.b, {});
    expect(() => db.tx(() => new RowService(ctx, me).update(getRow(ctx, id)!, { [w.files]: [f] }))).toThrow();
    expect(raw(f).needs_check).toBe(1);
  });

  it("so a sweep after an upload that a row holds reads no row", async () => {
    walkDone();
    const w = world();
    const f = file(w);
    const id = addRow(w.b, {});
    db.tx(() => new RowService(ctx, me).update(getRow(ctx, id)!, { [w.files]: [f] }));
    let scans = 0;
    const exec = db.sql.exec.bind(db.sql);
    vi.spyOn(db.sql, "exec").mockImplementation(((q: string, ...p: unknown[]) => {
      if (/JOIN "row" r/.test(q)) scans++;
      return exec(q, ...(p as never[]));
    }) as typeof db.sql.exec);
    await sweepFiles(ctx, 30);
    expect(scans).toBe(0);
  });
});

describe("a sliced sweep", () => {
  /** Run the job's slices until it is done. */
  async function slices(): Promise<number> {
    let n = 0;
    for (;;) {
      const { more } = sweepSlice(ctx, 1);
      n++;
      if (!more) return n;
    }
  }

  it("decides as the one-stretch sweep: held files stay, lost files are marked, due files go", async () => {
    walkDone();
    sweepLimits.syncRows = 0;
    const w = world();
    const b2 = board(w.ws, "More");
    const notes2 = field(b2, "Notes", "long_text");
    const held = file(w), inText = file(w), lost = file(w), due = file(w, { needs_check: false, unreferenced_since: ago(400) });
    const inNotebook = file(w);
    addRow(w.b, { [w.files]: [{ id: held }] });
    addRow(w.b, { [w.files]: [] });
    addRow(b2, { [notes2]: `x ${inText} y` });
    db.insert("notebook", { id: uid(), workspace_id: w.ws, name: "N", file_ids: [inNotebook], created_at: T0, updated_at: T0 });

    expect(await sweepFiles(ctx, 30)).toBe(0);
    // Queued, not read: the files wait in check.
    expect(db.value("SELECT count(*) FROM job WHERE kind = ?", SWEEP_JOB)).toBe(1);
    for (const id of [held, inText, lost, due, inNotebook]) expect(raw(id).needs_check).toBe(IN_CHECK);
    // A second pass while the job waits starts no second one.
    await sweepFiles(ctx, 30);
    expect(db.value("SELECT count(*) FROM job WHERE kind = ?", SWEEP_JOB)).toBe(1);

    expect(await slices()).toBeGreaterThan(1);
    for (const id of [held, inText, inNotebook]) expect(raw(id)).toEqual({ unreferenced_since: null, needs_check: 0 });
    expect(raw(lost).unreferenced_since).not.toBeNull();
    expect(raw(lost).needs_check).toBe(0);
    expect(exists(due)).toBe(false);
    expect(db.meta("file_sweep")).toBeUndefined();
  });

  it("keeps a file that a write between two slices put on a board read already, and a flag set meanwhile", async () => {
    walkDone();
    sweepLimits.syncRows = 0;
    const w = world();
    const b2 = board(w.ws, "Later");
    field(b2, "Notes", "long_text");
    const due = file(w, { needs_check: false, unreferenced_since: ago(400) });
    const dropped = file(w);
    const holder = addRow(w.b, { [w.files]: [{ id: dropped }] });
    await sweepFiles(ctx, 30);
    const boards = db.meta<{ boards: string[] }>("file_sweep")!.boards;
    expect(boards.length).toBe(2);
    // The first slice reads one board only (its row limit is 1).
    const first = sweepSlice(ctx, 1);
    expect(first.more).toBe(true);
    expect(raw(dropped).needs_check).toBe(0);
    // Now a copy of a row puts the due file on the first board (raw SQL: no field write clears the check), and a row
    // drops the other file.
    addRow(db.get<Board>("board", boards[0])!, { [w.files]: [{ id: due }] });
    db.run("UPDATE \"row\" SET data = '{}' WHERE id = ?", holder);
    db.run("UPDATE stored_file SET needs_check = 1 WHERE id = ?", dropped);
    await slices();
    // The new check before the delete found the due file.
    expect(raw(due)).toEqual({ unreferenced_since: null, needs_check: 0 });
    // The flag of the drop stays for the next pass.
    expect(raw(dropped).needs_check).toBe(1);
  });

  it("whose job stopped for good: the next pass flags its files again", async () => {
    walkDone();
    sweepLimits.syncRows = 0;
    const w = world();
    const f = file(w);
    addRow(w.b, {});
    await sweepFiles(ctx, 30);
    expect(raw(f).needs_check).toBe(IN_CHECK);
    db.run("UPDATE job SET status = 'failed' WHERE kind = ?", SWEEP_JOB);
    sweepLimits.syncRows = 20_000;
    await sweepFiles(ctx, 30);
    expect(raw(f).needs_check).toBe(0);
    expect(raw(f).unreferenced_since).not.toBeNull();
  });
});

describe("the purge of items", () => {
  it("flags the files that their long texts name, and two sweeps past the time delete them", async () => {
    walkDone();
    const w = world();
    const f = file(w, { needs_check: false });
    const kept = file(w, { needs_check: false });
    addRow(w.b, { [w.notes]: `a picture ![x](/api/v1/files/${f}/content)` }, { deleted_at: ago(100) });
    addRow(w.b, { [w.notes]: `stays {{file:${kept}}}` });
    expect(pruneTrash(ctx, 30)).toBe(1);
    expect(raw(f).needs_check).toBe(1);
    expect(raw(kept).needs_check).toBe(0);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    try {
      await sweepFiles(ctx, 30);
      expect(raw(f).unreferenced_since).not.toBeNull();
      vi.setSystemTime(Date.now() + 31 * DAY);
      expect(await sweepFiles(ctx, 30)).toBe(1);
      expect(exists(f)).toBe(false);
      expect(exists(kept)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("of a whole board flags the files of its long texts", () => {
    walkDone();
    const w = world();
    const f = file(w, { needs_check: false });
    addRow(w.b, { [w.notes]: `{{file:${f}}}` });
    db.run("UPDATE board SET deleted_at = ? WHERE id = ?", ago(100), w.b.id);
    pruneTrash(ctx, 30);
    expect(raw(f).needs_check).toBe(1);
  });
});

describe("the one-time walk of old files", () => {
  it("flags every file without a flag, a mark or a service, a batch at a time, and then ends", () => {
    const w = world(), v = world("V");
    const plain = Array.from({ length: RECHECK_BATCH + 20 }, (_, i) => file(i % 2 ? w : v, { needs_check: false }));
    const marked = file(w, { needs_check: false, unreferenced_since: ago(3) });
    const remote = file(w, { needs_check: false, remote: { provider: "p", path: "/a" } });
    // The first batch holds RECHECK_BATCH files; the marked and the service file among them keep their state.
    expect(recheckSome(ctx) + recheckSome(ctx)).toBe(RECHECK_BATCH + 20);
    expect(recheckSome(ctx)).toBe(0);
    expect(db.meta("file_sweep:recheck")).toBe("done");
    for (const id of plain) expect(raw(id).needs_check).toBe(1);
    expect(raw(marked).needs_check).toBe(0);
    expect(raw(remote).needs_check).toBe(0);
    // Done: no more reads.
    expect(recheckSome(ctx)).toBe(0);
  });

  it("flags each file once, and waits while the sweep has not checked its flagged files yet", () => {
    const w = world();
    const plain = Array.from({ length: RECHECK_BATCH * 2 + 5 }, () => file(w, { needs_check: false }));
    expect(recheckSome(ctx)).toBe(RECHECK_BATCH);
    const cursor = db.meta("file_sweep:recheck");
    // The sweep has not run: the walk waits, and its cursor stays.
    expect(recheckSome(ctx)).toBe(0);
    expect(db.meta("file_sweep:recheck")).toEqual(cursor);
    // The sweep checked them (held: flag off). The walk goes on after them and never flags them again.
    db.run("UPDATE stored_file SET needs_check = 0");
    expect(recheckSome(ctx)).toBe(RECHECK_BATCH);
    db.run("UPDATE stored_file SET needs_check = 0");
    expect(recheckSome(ctx)).toBe(5);
    db.run("UPDATE stored_file SET needs_check = 0");
    expect(recheckSome(ctx)).toBe(0);
    expect(plain.filter((id) => raw(id).needs_check === 1)).toEqual([]);
  });

  it("uses the workspace index", () => {
    const plan = db.raw<{ detail: string }>(`EXPLAIN QUERY PLAN SELECT workspace_id AS w, rowid AS r FROM stored_file INDEXED BY ix_stored_file_workspace_id
      WHERE (workspace_id, rowid) > (?, ?) ORDER BY workspace_id, rowid LIMIT ?`, "", 0, 5).map((r) => r.detail).join("; ");
    expect(plan).toContain("ix_stored_file_workspace_id");
    expect(plan).not.toContain("TEMP B-TREE");
  });

  it("lets the sweep find a file that an older purge left behind", async () => {
    const w = world();
    const lostBefore = file(w, { needs_check: false });
    await sweepFiles(ctx, 30);
    expect(raw(lostBefore).unreferenced_since).not.toBeNull();
  });
});
