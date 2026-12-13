/** The shared parts of the board cache tests (boardCache.test.ts, boardCache.random.*.test.ts): a files bucket in
 *  memory, the helpers, and the random-write check `fuzz`. Vitest runs one file in one worker, so the slow random seeds
 *  are files of their own and run at the same time as the other tests. Each file that imports this module gets its
 *  own database (rowQueryWorld) and the hooks below. */
import { afterEach, beforeEach, expect } from "vitest";
import { rowQuery, rowsPayload } from "../src/api/routes/rows";
import { FORMAT, buildBoardCache, copyText, finishBuild, limits, prepareBuild, queueBuild, serveWholeBoard, type Prepared } from "../src/boardCache/index";
import { mergeStream } from "../src/boardCache/merge";
import { Ctx } from "../src/ctx";
import type { Env, TenantInfo } from "../src/env";
import type { Board } from "../src/models";
import { actor as makeActor } from "../src/services/actor";
import { backfill, settle } from "../src/services/computed";
import { RowService, getRow } from "../src/services/rows";
import type { TenantDO } from "../src/tenant";
import { T0, addRow, board, ctx, db, field, rng, seed, uid, type World } from "./rowQueryWorld";

// ── a files bucket in memory, with what the cache uses ──

interface Stored { text: string; meta: Record<string, string>; uploaded: Date }

export function fakeFiles() {
  const objects = new Map<string, Stored>();
  const files = {
    objects,
    gets: 0,
    async put(key: string, value: string, opts?: { customMetadata?: Record<string, string> }) {
      objects.set(key, { text: value, meta: opts?.customMetadata ?? {}, uploaded: new Date() });
      return { key };
    },
    async get(key: string) {
      files.gets++;
      const o = objects.get(key);
      if (!o) return null;
      return { key, customMetadata: o.meta, body: new Blob([o.text]).stream(), text: async () => o.text };
    },
    async delete(keys: string | string[]) {
      for (const k of Array.isArray(keys) ? keys : [keys]) objects.delete(k);
    },
    async list(opts: { prefix?: string; cursor?: string }) {
      const all = [...objects].filter(([k]) => k.startsWith(opts.prefix ?? "")).map(([key, o]) => ({ key, uploaded: o.uploaded }));
      const start = Number(opts.cursor ?? 0);
      const page = all.slice(start, start + 2);
      const truncated = start + 2 < all.length;
      return { objects: page, truncated, cursor: truncated ? String(start + 2) : undefined, delimitedPrefixes: [] };
    },
  };
  return files;
}

export let files: ReturnType<typeof fakeFiles>;
/** The limits as the code sets them; the hooks put them back after each test. */
export const saved = { ...limits };

beforeEach(() => {
  files = fakeFiles();
  Object.assign(ctx.env, { FILES: files });
  Object.assign(limits, { minRows: 50, rebuildAt: 40, maxChanges: 80, rebuildGapMs: 0 });
});
afterEach(() => {
  Object.assign(limits, saved);
});

// ── helpers ──

export function fresh(b: Board): Board {
  return db.get<Board>("board", b.id)!;
}

export function reference(b: Board): Record<string, unknown>[] {
  const [rows, , g, total] = rowQuery(ctx, fresh(b), {});
  return rowsPayload(ctx, fresh(b), rows, "values", g, [total, total, 0]).rows as Record<string, unknown>[];
}

export const byId = (rows: Record<string, unknown>[]) => [...rows].sort((a, b) => String(a.id).localeCompare(String(b.id)));

/** What the browser gets for a whole-board load, the way the Worker makes it. */
export async function load(b: Board, refuse = false): Promise<{ source: "cache" | "rows" | "computed"; rows: Record<string, unknown>[]; total: number }> {
  const a = serveWholeBoard(ctx, fresh(b), { refuse });
  if (!a) {
    const rows = reference(b);
    return { source: "computed", rows, total: rows.length };
  }
  if (a.kind === "rows") return { source: "rows", rows: a.rows, total: a.rows.length };
  const obj = await files.get(a.key);
  if (!obj) return load(b, true);
  const text = await new Response(mergeStream(obj.body, { skip: a.skip, rows: a.rows, total: a.total, limit: 10_000, offset: 0 })).text();
  const out = JSON.parse(text) as { rows: Record<string, unknown>[]; total: number; limit: number; offset: number };
  expect(out.limit).toBe(10_000);
  expect(out.offset).toBe(0);
  return { source: "cache", rows: out.rows, total: out.total };
}

/** Run the build jobs that wait, as the alarm would. */
export async function runBuilds(): Promise<number> {
  const jobs = db.raw<{ id: number; payload: string }>("SELECT id, payload FROM job WHERE kind = 'board_cache' AND status = 'pending'");
  for (const j of jobs) {
    db.run("DELETE FROM job WHERE id = ?", j.id);
    await buildBoardCache(ctx, JSON.parse(j.payload).board_id);
  }
  return jobs.length;
}

export async function check(b: Board, why = ""): Promise<string> {
  const got = await load(b);
  const want = reference(b);
  expect(got.total, why).toBe(want.length);
  expect(byId(got.rows), why).toEqual(byId(want));
  return got.source;
}

export function changes(boardId: string): string[] {
  return db.raw<{ row_id: string }>("SELECT row_id FROM board_change WHERE board_id = ? ORDER BY row_id", boardId).map((r) => r.row_id);
}

export function liveRows(b: Board): string[] {
  return db.raw<{ id: string }>('SELECT id FROM "row" WHERE board_id = ? AND deleted_at IS NULL', b.id).map((r) => r.id);
}

export async function cached(w: World): Promise<void> {
  queueBuild(ctx, w.main.id);
  await runBuilds();
  expect(db.value("SELECT object_key FROM board_cache WHERE board_id = ?", w.main.id)).toBeTruthy();
}

// ── the random-write check ──

const systemActor = makeActor({ type: "system", label: "test" });

/** Random writes of every kind that changes a row's answer; after each one, the merged answer must equal
 *  `rowsPayload`. Builds run when queued, and some builds race with writes. */
export async function fuzz(seedNo: number, n: number, ops: number): Promise<Record<string, number>> {
  const w = seed(n);
  const r = rng(seedNo);
  const pick = <T>(xs: T[]): T => xs[Math.floor(r() * xs.length)];
  const other = board(w.ws, "Other");
  field(other, "Name", "text", {}, true);
  const groups = db.raw<{ id: string }>("SELECT id FROM board_group WHERE board_id = ?", w.main.id).map((g) => g.id);
  const sources: Record<string, number> = { cache: 0, rows: 0, computed: 0 };
  const rowOf = (id: string) => db.get<{ id: string; data: Record<string, unknown>; board_id: string; deleted_at: string | null }>("row", id);
  const anyRow = () => pick(db.raw<{ id: string }>('SELECT id FROM "row" WHERE board_id = ?', w.main.id)).id;
  const setData = (id: string, patch: Record<string, unknown>) => {
    const row = rowOf(id);
    if (row) db.update("row", { data: { ...row.data, ...patch }, updated_at: new Date(Date.now() + r() * 1e9).toISOString() }, "id = ?", id);
  };
  const subs = () => db.raw<{ id: string }>('SELECT id FROM "row" WHERE board_id = ?', w.sub.id).map((x) => x.id);
  const comments = () => db.raw<{ id: string }>("SELECT id FROM row_comment").map((x) => x.id);
  const links = () => db.raw<{ id: string }>("SELECT id FROM row_link").map((x) => x.id);
  let racing = null as Prepared | null;
  // A client column that only a formula of the main board reads, through `{Client[Note]}` (PERF2-1).
  const clientsId = db.value<string>("SELECT board_id FROM field WHERE id = ?", w.cf.name)!;
  const note = field({ id: clientsId } as Board, "Note", "text");
  field(w.main, "Client note", "formula", { expression: `{${w.f.client}[Note]}` });
  /** A write through RowService in a request of its own, as a route makes it: it notes its columns
   *  (services/computed.ts `noteWritten`). Half of the requests settle at once, the others leave their rows dirty. */
  const viaService = (rowId: string | undefined, values: Record<string, unknown>) => {
    const c = new Ctx(db, {} as Env, { id: "t" } as unknown as TenantInfo, { background() {} } as unknown as TenantDO);
    const row = rowId ? getRow(c, rowId) : undefined;
    if (!row || row.deleted_at) return;
    c.db.tx(() => new RowService(c, systemActor).update(row, values));
    if (r() < 0.5) settle(c);
  };

  const actions: [string, () => void][] = [
    ["edit name", () => setData(anyRow(), { [w.f.name]: pick(["A", "b", "", "Zed", "Ünï"]) })],
    ["edit number", () => setData(anyRow(), { [w.f.value]: pick([0, 5, -1, 1e6, null]) })],
    ["edit status", () => setData(anyRow(), { [w.f.status]: pick([...w.opts.status.map((o) => o.id), null]) })],
    ["edit people", () => setData(anyRow(), { [w.f.owner]: w.users.filter(() => r() < 0.4) })],
    ["move group", () => db.update("row", { group_id: pick([...groups, null]) }, "id = ?", anyRow())],
    ["move position", () => db.update("row", { position: r() * 1000 }, "id = ?", anyRow())],
    ["trash", () => db.run('UPDATE "row" SET deleted_at = ? WHERE id = ?', T0, anyRow())],
    ["restore", () => db.run('UPDATE "row" SET deleted_at = NULL WHERE id = ?', anyRow())],
    ["delete", () => db.run('DELETE FROM "row" WHERE id = ?', anyRow())],
    ["add", () => addRow(w.main, { [w.f.name]: "New", [w.f.value]: 3 }, { group_id: pick([...groups, null]) })],
    ["to other board", () => db.run('UPDATE "row" SET board_id = ? WHERE id = ?', other.id, anyRow())],
    ["back from other board", () => {
      const id = db.value<string>('SELECT id FROM "row" WHERE board_id = ?', other.id);
      if (id) db.run('UPDATE "row" SET board_id = ? WHERE id = ?', w.main.id, id);
    }],
    ["add subitem", () => addRow(w.sub, {}, { parent_row_id: anyRow() })],
    ["edit subitem hours", () => {
      const s = subs();
      if (s.length) setData(pick(s), { [db.value<string>("SELECT id FROM field WHERE board_id = ? AND type = 'number'", w.sub.id)!]: pick([1, 2, 7, null]) });
    }],
    ["trash subitem", () => {
      const s = subs();
      if (s.length) db.run('UPDATE "row" SET deleted_at = CASE WHEN deleted_at IS NULL THEN ? END WHERE id = ?', T0, pick(s));
    }],
    ["move subitem", () => {
      const s = subs();
      if (s.length) db.update("row", { parent_row_id: anyRow() }, "id = ?", pick(s));
    }],
    ["delete subitem", () => {
      const s = subs();
      if (s.length) db.run('DELETE FROM "row" WHERE id = ?', pick(s));
    }],
    ["comment", () => db.insert("row_comment", { id: uid(), row_id: anyRow(), body: "c", created_at: T0, updated_at: T0 })],
    ["trash comment", () => {
      const c = comments();
      if (c.length) db.run("UPDATE row_comment SET deleted_at = CASE WHEN deleted_at IS NULL THEN ? END WHERE id = ?", T0, pick(c));
    }],
    ["delete comment", () => {
      const c = comments();
      if (c.length) db.run("DELETE FROM row_comment WHERE id = ?", pick(c));
    }],
    ["link", () => db.run("INSERT OR IGNORE INTO row_link (id, field_id, source_row_id, target_row_id, position, created_at) VALUES (?, ?, ?, ?, 0, ?)",
      uid(), w.f.client, anyRow(), pick(w.clientRows), T0)],
    ["unlink", () => {
      const l = links();
      if (l.length) db.run("DELETE FROM row_link WHERE id = ?", pick(l));
    }],
    ["edit client", () => {
      const c = pick(w.clientRows);
      const row = rowOf(c)!;
      db.update("row", { data: { ...row.data, [w.cf.name]: pick(["Acme X", "Bolt", ""]), [w.cf.size]: pick([1, 50, null]),
        [w.cf.industry]: pick(w.opts.industry).id } }, "id = ?", c);
    }],
    ["trash client", () => db.run('UPDATE "row" SET deleted_at = CASE WHEN deleted_at IS NULL THEN ? END WHERE id = ?', T0, pick(w.clientRows))],
    ["delete group", () => {
      if (groups.length > 1) db.run("DELETE FROM board_group WHERE id = ?", groups.splice(Math.floor(r() * groups.length), 1)[0]);
    }],
    ["rename user", () => {
      db.run('UPDATE "user" SET name = ? WHERE id = ?', `U${Math.floor(r() * 100)}`, pick(w.users));
      db.run("UPDATE board SET computed_version = computed_version + 1 WHERE workspace_id = ?", w.ws);
    }],
    ["add column", () => field(w.main, `Col ${uid()}`, pick(["text", "number"]))],
    ["settle", () => settle(ctx)],
    ["service: edit name", () => viaService(anyRow(), { [w.f.name]: pick(["Svc", "x", ""]) })],
    ["service: edit number", () => viaService(anyRow(), { [w.f.value]: pick([1, 9, null]) })],
    ["service: edit client name", () => viaService(pick(w.clientRows), { [w.cf.name]: pick(["Delta", "Echo", ""]) })],
    ["service: edit client size", () => viaService(pick(w.clientRows), { [w.cf.size]: pick([2, 30, null]) })],
    ["service: edit client note", () => viaService(pick(w.clientRows), { [note]: pick(["n1", "n2", ""]) })],
    ["service: edit client industry", () => viaService(pick(w.clientRows), { [w.cf.industry]: pick(w.opts.industry).id })],
    ["start a racing build", () => {
      if (!racing) racing = prepareBuild(ctx, w.main.id);
    }],
  ];

  for (let i = 0; i < ops; i++) {
    const [name, act] = pick(actions);
    act();
    if (racing && r() < 0.3) {
      const p = racing;
      racing = null;
      const key = `t/t/board-cache/${w.main.id}/race-${i}.ndjson`;
      await files.put(key, copyText(p.lines), { customMetadata: { format: FORMAT } });
      finishBuild(ctx, p, key);
    }
    if (r() < 0.7) {
      backfill(ctx, 100_000);
      await runBuilds();
    }
    const source = await check(w.main, `seed ${seedNo}, op ${i}: ${name}`);
    sources[source]++;
  }
  return sources;
}
