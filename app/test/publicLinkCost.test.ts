/** What a public page costs the customer's thread (audit findings PERF-7 and SURF-12): the version a page polls reads no
 *  row of a board with a board cache row and is kept in memory, and the member list and the search text are kept for
 *  the page's version. Each has its own rate limit. */
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HonoEnv } from "../src/api/app";
import { SEARCH_REUSE_MS, SEARCH_SLICE_ROWS, SEARCH_STALE_MS, SEARCH_TEXT_MAX, publicRouter, searchLimits, searchStoreOf } from "../src/api/routes/publicLinks";
import { forgetKept } from "../src/kept";
import * as cache from "../src/boardCache/index";
import type { PublicLink } from "../src/models";
import { backfill, settle } from "../src/services/computed";
import * as pl from "../src/services/publicLinks";
import { LIMITS, limiter } from "../src/services/ratelimit";
import { T0, type World, ctx, db, seed, uid } from "./rowQueryWorld";

const NOW = Date.parse("2026-06-01T00:00:00.000Z"); // the start of a time bucket

function viewLink(w: World): PublicLink {
  const view = uid();
  db.insert("board_view", { id: view, board_id: w.main.id, name: "V", type: "table", config: { filters: [] }, position: 0, created_at: T0, updated_at: T0 });
  const link = { id: uid(), workspace_id: w.ws, token: `tok${uid()}`, kind: "view", board_id: w.main.id, view_id: view, pane_id: null,
    notebook_id: null, label: null, password_hash: null, form: null, created_by: w.users[0], created_at: T0, updated_at: T0 };
  db.insert("public_link", link);
  return link as unknown as PublicLink;
}

/** The statements that run while `fn` runs. */
function statements(fn: () => unknown): string[] {
  const sql = db.sql as unknown as { exec: (q: string, ...p: unknown[]) => unknown };
  const orig = sql.exec;
  const seen: string[] = [];
  sql.exec = (q: string, ...p: unknown[]) => {
    seen.push(q);
    return orig.call(db.sql, q, ...p);
  };
  try {
    fn();
  } finally {
    sql.exec = orig;
  }
  return seen;
}

const readsRows = (qs: string[]) => qs.some((q) => /FROM\s+"row"/.test(q));

function app(): Hono<HonoEnv> {
  const api = new Hono<HonoEnv>();
  api.onError((err, c) => c.json({ detail: err.message }, ((err as { status?: number }).status ?? 500) as 404));
  api.use("*", async (c, next) => {
    c.set("ctx", ctx);
    await next();
  });
  api.route("/api/v1", publicRouter);
  return api;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  limiter.reset();
});
afterEach(() => vi.useRealTimers());

describe("the version of a public page", () => {
  const versionOf = (link: PublicLink, now = NOW) => pl.contentVersion(ctx, pl.load(ctx, link), now);

  it("reads no row of a board with a stored copy, and still changes with the rows and kept values", () => {
    const w = seed(20);
    const link = viewLink(w);
    db.run("INSERT INTO board_cache (board_id, object_key, seq) VALUES (?, 'k0', 0)", w.main.id);
    const ls = pl.load(ctx, link);
    expect(readsRows(statements(() => pl.contentVersion(ctx, ls, NOW)))).toBe(false);

    let last = versionOf(link);
    expect(versionOf(link)).toBe(last);
    const changed = () => {
      const v = versionOf(link);
      expect(v).not.toBe(last);
      last = v;
    };
    db.run(`UPDATE "row" SET data = json_set(data, '$."${w.f.notes}"', 'a much longer text than any the seed wrote') WHERE id = ?`, w.rows[0]);
    changed();
    db.run(`UPDATE "row" SET deleted_at = ? WHERE id = ?`, T0, w.rows[1]);
    changed();
    db.run(`UPDATE "row" SET position = position + 1000 WHERE id = ?`, w.rows[2]);
    changed();
    const linked = db.raw<{ id: string }>("SELECT target_row_id AS id FROM row_link WHERE field_id = ? LIMIT 1", w.f.client)[0].id;
    db.run(`UPDATE "row" SET data = json_set(data, '$."${w.cf.name}"', 'A client with a much longer name') WHERE id = ?`, linked);
    settle(ctx);
    changed();
    // A copy that a build stores, and a cache row that is deleted, change the version too.
    db.run("UPDATE board_cache SET object_key = 'k1', seq = 99, built_at = ? WHERE board_id = ?", T0, w.main.id);
    changed();
    db.run("DELETE FROM board_cache WHERE board_id = ?", w.main.id);
    db.run("DELETE FROM board_change WHERE board_id = ?", w.main.id);
    changed();
    // A cache row without a copy counts as none: the board's rows are read.
    db.run("INSERT INTO board_cache (board_id, queued_at) VALUES (?, ?)", w.main.id, new Date(NOW).toISOString());
    expect(versionOf(link)).toBe(last);
    expect(readsRows(statements(() => pl.contentVersion(ctx, pl.load(ctx, link), NOW)))).toBe(true);
  });

  it("changes after a write through every path that deletes copies or changes (build, drop, failed build, sweep, forget)", async () => {
    const saved = { ...cache.limits };
    Object.assign(cache.limits, { minRows: 5, rebuildGapMs: 0 });
    const objects = new Map<string, { uploaded: Date }>();
    Object.assign(ctx.env, { FILES: {
      async put(key: string) { objects.set(key, { uploaded: new Date(0) }); return { key }; },
      async delete(keys: string | string[]) { for (const k of Array.isArray(keys) ? keys : [keys]) objects.delete(k); },
      async list() { return { objects: [...objects].map(([key, o]) => ({ key, uploaded: o.uploaded })), truncated: false, delimitedPrefixes: [] }; },
    } });
    try {
      const w = seed(30);
      const link = viewLink(w);
      const seen = new Set<string>();
      let n = 0;
      // Each write gives a version that the page has never seen.
      const write = () => {
        db.run(`UPDATE "row" SET position = position + 1000 WHERE id = ?`, w.rows[n++ % w.rows.length]);
        const v = versionOf(link);
        expect(seen.has(v)).toBe(false);
        seen.add(v);
      };
      const build = async () => {
        const p = cache.prepareBuild(ctx, w.main.id)!;
        write(); // a write while the copy is stored
        const key = `board-cache/${w.main.id}/${uid()}.ndjson`;
        await ctx.env.FILES.put(key, "");
        expect(cache.finishBuild(ctx, p, key)).toBe(true);
      };
      write();
      await build();
      write();
      write();
      await build(); // deletes the changes up to the new copy's seq
      write();
      cache.dropBoardCache(ctx, [w.main.id]);
      write();
      await build();
      write();
      // A build that fails leaves a row without a copy; the sweep deletes it, and a new failed build makes the same row.
      cache.dropBoardCache(ctx, [w.main.id]);
      for (let round = 0; round < 2; round++) {
        const p = cache.prepareBuild(ctx, w.main.id)!;
        db.run("UPDATE board SET computed_version = computed_version + 1 WHERE id = ?", w.main.id);
        expect(cache.finishBuild(ctx, p, "k")).toBe(false);
        backfill(ctx, 10_000);
        write();
        write();
        await cache.sweep(ctx, Date.now() + 365 * 86_400_000);
        write();
      }
      // The sweep keeps a copy that a row names, and its changes.
      await build();
      write();
      await cache.sweep(ctx, Date.now() + 365 * 86_400_000);
      write();
      cache.forgetAllCopies(db);
      write();
    } finally {
      Object.assign(cache.limits, saved);
    }
  });

  it("is kept while the database has no write, and computed again after a write or in a new time bucket", () => {
    const w = seed(10);
    const link = viewLink(w);
    let loads = 0;
    const scope = () => {
      loads++;
      return pl.load(ctx, link);
    };
    const first = pl.keptVersion(ctx, link, scope);
    expect(statements(() => expect(pl.keptVersion(ctx, link, scope)).toBe(first))).toEqual([]);
    expect(loads).toBe(1);

    db.run(`UPDATE "row" SET position = position + 1000 WHERE id = ?`, w.rows[0]);
    // A write: the kept version is still given for VERSION_REUSE_MS, then the new one.
    vi.setSystemTime(NOW + pl.VERSION_REUSE_MS - 1);
    expect(pl.keptVersion(ctx, link, scope)).toBe(first);
    vi.setSystemTime(NOW + pl.VERSION_REUSE_MS);
    const second = pl.keptVersion(ctx, link, scope);
    expect(second).not.toBe(first);
    expect(loads).toBe(2);
    expect(pl.keptVersion(ctx, link, scope)).toBe(second);
    // The safety bucket ends: computed again with no write.
    vi.setSystemTime(NOW + pl.SAFETY_MS);
    expect(pl.keptVersion(ctx, link, scope)).not.toBe(second);
    expect(loads).toBe(3);
  });

  it("takes from its own limit only when the version must be computed: kept polls cost only the page limit", async () => {
    const w = seed(5);
    const link = viewLink(w);
    const api = app();
    const get = (ip = "203.0.113.9") => api.request(`https://x/api/v1/public/${link.token}/version`, { headers: { "cf-connecting-ip": ip } });
    // Many tabs behind one address poll a kept version: more than the version limit, and none is refused.
    for (let i = 0; i < LIMITS.publicVersion * 3; i++) expect((await get()).status).toBe(200);
    // A version that must be computed takes from the bucket of the address and the link.
    db.run(`UPDATE "row" SET position = position + 1000 WHERE id = ?`, w.rows[0]);
    vi.setSystemTime(NOW + pl.VERSION_REUSE_MS);
    for (let i = 0; i < LIMITS.publicVersion; i++) limiter.hit(`${ctx.tenant.id}:public-version:203.0.113.9:${link.token}`, LIMITS.publicVersion);
    expect((await get()).status).toBe(429);
    expect((await get("203.0.113.10")).status).toBe(200);
    // Now kept again: the empty bucket does not matter.
    expect((await get()).status).toBe(200);
  });
});

describe("search and members on a public page", () => {
  // The builds of the search text run after the answer (`ctx.readInBackground`): the tests wait for them. `stop` stands
  // for the object's `stopReads` (a delete, a promote, a move).
  const builds: Promise<unknown>[] = [];
  let stop = false;
  type Owner = { readInBackground?: (run: (stopped: () => boolean) => Promise<unknown>) => void };
  const saved = { ...searchLimits };
  beforeEach(() => {
    stop = false;
    (ctx.owner as unknown as Owner).readInBackground = (run) => builds.push(run(() => stop));
  });
  afterEach(() => {
    delete (ctx.owner as unknown as Owner).readInBackground;
    Object.assign(searchLimits, saved);
  });
  const built = async () => {
    while (builds.length) await builds.shift();
  };

  async function search(api: Hono<HonoEnv>, link: PublicLink, w: World, q: string, extra: Record<string, unknown> = {}, ip = "203.0.113.9") {
    const res = await api.request(`https://x/api/v1/public/${link.token}/boards/${w.main.id}/rows/query`,
      { method: "POST", body: JSON.stringify({ filters: [], q, ...extra }), headers: { "content-type": "application/json", "cf-connecting-ip": ip } });
    return { status: res.status, json: (await res.json()) as { rows: { id: string; values: Record<string, unknown> }[]; total: number } };
  }

  /** The rows whose shown text holds `q`, in the order of the same query without search. */
  async function expected(api: Hono<HonoEnv>, link: PublicLink, w: World, q: string, sort: unknown[] = []): Promise<string[]> {
    const ls = pl.load(ctx, link);
    const scope = ls.scopes.get(w.main.id)![0];
    const g = new (await import("../src/services/graph")).DataGraph(ctx);
    const rows = db.all<import("../src/models").Row>("row", 'SELECT * FROM "row" WHERE board_id = ? AND deleted_at IS NULL', w.main.id);
    g.load(rows);
    const fields = (ls.columns.get(w.main.id) ?? []).filter((f) => scope.fields.has(f.id));
    const hit = new Set(rows.filter((r) => fields.some((f) => pl.publicText(g, r, f).toLowerCase().includes(q))).map((r) => r.id));
    const res = await api.request(`https://x/api/v1/public/${link.token}/boards/${w.main.id}/rows/query`,
      { method: "POST", body: JSON.stringify({ filters: [], sort }), headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.1" } });
    const all = ((await res.json()) as { rows: { id: string }[] }).rows.map((r) => r.id);
    return all.filter((id) => hit.has(id));
  }

  it("finds the rows whose shown text holds the words, in the asked order, and pages them", async () => {
    const w = seed(60);
    const link = viewLink(w);
    const api = app();
    // The first search reads the rows itself; the others use the kept text, built after the first answer.
    for (const round of [0, 1]) {
      for (const q of ["acme", "beta", "notes", "a/b", "zzz"]) {
        const got = await search(api, link, w, q);
        expect(got.status).toBe(200);
        const want = await expected(api, link, w, q);
        expect(got.json.rows.map((r) => r.id), `${q} ${round}`).toEqual(want);
        expect(got.json.total).toBe(want.length);
      }
      const sort = [{ field_id: w.f.value, dir: "desc" }];
      const want = await expected(api, link, w, "a", sort);
      const page = await search(api, link, w, "a", { sort, offset: 2, limit: 5 });
      expect(page.json.rows.map((r) => r.id)).toEqual(want.slice(2, 7));
      expect(page.json.total).toBe(want.length);
      await built();
    }
  });

  /** The statements of `fn`. */
  async function sqlOf(fn: () => Promise<unknown>): Promise<string[]> {
    const seen: string[] = [];
    const sql = db.sql as unknown as { exec: (q: string, ...p: unknown[]) => unknown };
    const orig = sql.exec;
    sql.exec = (q: string, ...p: unknown[]) => {
      seen.push(q);
      return orig.call(db.sql, q, ...p);
    };
    try {
      await fn();
    } finally {
      sql.exec = orig;
    }
    return seen;
  }
  const readsAll = (qs: string[]) => qs.some((q) => q.includes("r.data"));

  it("builds the text after the answer, in slices, and uses it for later searches and changes", async () => {
    const w = seed(SEARCH_SLICE_ROWS + 50);
    const link = viewLink(w);
    const api = app();
    // No text yet: the search reads the rows itself; the build waits for the answer.
    expect(readsAll(await sqlOf(() => search(api, link, w, "acme")))).toBe(true);
    expect(builds).toHaveLength(1);
    // The build reads the rows in slices of SEARCH_SLICE_ROWS, never all at once.
    const slices = (await sqlOf(built)).filter((q) => /json_each\(\?\)\)\s+AND board_id = \? AND deleted_at IS NULL/.test(q));
    expect(slices).toHaveLength(2);
    // A search with the text reads only the order of the rows and the page.
    expect(readsAll(await sqlOf(() => search(api, link, w, "beta")))).toBe(false);
    expect(builds).toHaveLength(0);

    db.run(`UPDATE "row" SET data = json_set(data, '$."${w.f.notes}"', 'quixotic') WHERE id = ?`, w.rows[3]);
    // Within SEARCH_REUSE_MS the text of before answers and no build starts.
    expect((await search(api, link, w, "quixotic")).json.rows).toEqual([]);
    expect(builds).toHaveLength(0);
    // After it, the text of before still answers, and a build starts after the answer.
    vi.setSystemTime(NOW + SEARCH_REUSE_MS);
    expect(readsAll(await sqlOf(() => search(api, link, w, "quixotic")))).toBe(false);
    expect(builds).toHaveLength(1);
    await built();
    expect((await search(api, link, w, "quixotic")).json.rows.map((r) => r.id)).toEqual([w.rows[3]]);
    // A row deleted meanwhile never comes back, also from a kept text.
    db.run(`UPDATE "row" SET deleted_at = ? WHERE id = ?`, T0, w.rows[3]);
    expect((await search(api, link, w, "quixotic")).json.rows).toEqual([]);
    // A new row is found at once: a search reads the rows that are not in the text.
    const id = uid();
    db.insert("row", { id, board_id: w.main.id, group_id: db.value<string>("SELECT group_id FROM \"row\" WHERE id = ?", w.rows[0]),
      position: 99999, number: 99999, data: { [w.f.notes]: "zygomorphic" }, created_at: T0, updated_at: T0 });
    expect((await search(api, link, w, "zygomorphic")).json.rows.map((r) => r.id)).toEqual([id]);
    // A text older than SEARCH_STALE_MS is not used: the search reads the rows itself again.
    vi.setSystemTime(NOW + SEARCH_REUSE_MS + SEARCH_STALE_MS + 1);
    expect(readsAll(await sqlOf(() => search(api, link, w, "acme")))).toBe(true);
    await built();
  });

  /** A pane link with `n` summary widgets of the board, each with a filter of its own (a scope each). */
  function paneLink(w: World, n: number): { link: PublicLink; filters: Record<string, unknown>[][] } {
    const filters = Array.from({ length: n }, (_, i) => [{ field_id: w.f.value, op: "gt", value: i }]);
    const widgets = filters.map((f, i) => ({ id: `s${i}`, type: "summary", x: 0, y: i * 3, w: 4, h: 3, title: null,
      sources: [{ board_id: w.main.id, filters: f, fields: [w.f.value] }] }));
    const pane = uid();
    db.insert("pane", { id: pane, workspace_id: w.ws, name: "P", widgets, tabs: [], position: 1, created_by: w.users[0], created_at: T0, updated_at: T0 });
    const link = { id: uid(), workspace_id: w.ws, token: `tok${uid()}`, kind: "pane", board_id: null, view_id: null, pane_id: pane, notebook_id: null,
      label: null, password_hash: null, form: null, created_by: w.users[0], created_at: T0, updated_at: T0 };
    db.insert("public_link", link);
    return { link: link as unknown as PublicLink, filters };
  }

  it("lets one visitor search a pane of 6 widgets with many texts: only searches without a kept text count", async () => {
    const w = seed(40);
    const { link, filters } = paneLink(w, 6);
    const api = app();
    // The searches that take from the search limits: those without a kept text.
    const hit = vi.spyOn(limiter, "hit");
    const cold = () => hit.mock.calls.filter(([key]) => key.includes(":public-search:")).length;
    for (let t = 0; t < 60; t++) {
      for (const f of filters) expect((await search(api, link, w, `a${t % 10}`, { filters: f })).status).toBe(200);
      await built();
    }
    const counted = cold();
    hit.mockRestore();
    // One build at a time: the 6 texts take a few rounds, then every search uses its text.
    expect(counted).toBeGreaterThanOrEqual(6);
    expect(counted).toBeLessThan(30);
    expect(searchStoreOf(db).keys.length).toBeGreaterThanOrEqual(6);
  });

  it("has its own limits for searches without a kept text, for each client address and each link", async () => {
    const w = seed(5);
    const link = viewLink(w);
    const api = app();
    // No build ever ends (each stops at once), so every search reads the rows itself.
    stop = true;
    for (let i = 0; i < LIMITS.publicSearch; i++) expect((await search(api, link, w, "a")).status).toBe(200);
    expect((await search(api, link, w, "a")).status).toBe(429);
    expect((await search(api, link, w, "")).status).toBe(200);
    // The link's bucket is empty too (both are 300): another address is refused as well.
    expect(LIMITS.publicSearchLink).toBe(LIMITS.publicSearch);
    expect((await search(api, link, w, "a", {}, "203.0.113.10")).status).toBe(429);
    await built();
  });

  it("keeps at most the store's limits of texts and row texts, the least recently used leave first", async () => {
    const w = seed(30);
    const api = app();
    const links = Array.from({ length: 6 }, () => viewLink(w));
    searchLimits.texts = 4;
    for (const link of links) {
      await search(api, link, w, "a");
      await built();
    }
    let store = searchStoreOf(db);
    expect(store.keys).toHaveLength(4);
    expect(store.rows).toBeLessThanOrEqual(4 * 30);
    // The texts of the first links left: their search reads the rows itself again.
    expect(readsAll(await sqlOf(() => search(api, links[0], w, "a")))).toBe(true);
    await built();
    expect(readsAll(await sqlOf(() => search(api, links[5], w, "a")))).toBe(false);
    // The row limit: two texts of 30 rows do not fit in 40.
    searchLimits.rows = 40;
    await search(api, links[1], w, "a");
    await built();
    store = searchStoreOf(db);
    expect(store.rows).toBeLessThanOrEqual(40);
    // A scope with more rows than the store keeps is never built: no build starts for it again.
    searchLimits.rows = 10;
    await search(api, links[2], w, "a");
    await built();
    await search(api, links[2], w, "a");
    expect(builds).toHaveLength(0);
    expect(readsAll(await sqlOf(() => search(api, links[2], w, "a")))).toBe(true);
  });

  it("keeps at most SEARCH_TEXT_MAX characters of a column, and still finds words past the cut", async () => {
    const w = seed(40);
    const link = viewLink(w);
    const api = app();
    const long = (word: string, at: number) => `${"lorem ipsum ".repeat(Math.ceil(at / 12)).slice(0, at)} ${word} ${"dolor ".repeat(400)}`;
    const set = (row: string, text: string) => db.run(`UPDATE "row" SET data = json_set(data, '$."${w.f.notes}"', ?) WHERE id = ?`, text, row);
    set(w.rows[1], long("xylophonic", SEARCH_TEXT_MAX + 500)); // past the cut
    set(w.rows[2], long("quodlibet", 100)); // before the cut, in a long text
    set(w.rows[3], long("xylophonic", 50)); // the same word before the cut
    await search(api, link, w, "warm");
    await built();
    const store = searchStoreOf(db);
    expect(store.cut).toBe(3);
    expect(store.chars).toBeLessThanOrEqual(store.rows * 10 * SEARCH_TEXT_MAX);
    for (const q of ["xylophonic", "quodlibet", "dolor dolor", "ipsum xylophonic"]) {
      const got = await search(api, link, w, q);
      expect(got.json.rows.map((r) => r.id), q).toEqual(await expected(api, link, w, q));
    }
    expect((await search(api, link, w, "xylophonic")).json.rows.map((r) => r.id).sort()).toEqual([w.rows[1], w.rows[3]].sort());
  });

  it("keeps at most the store's characters, and never builds a scope with more", async () => {
    const w = seed(30);
    const api = app();
    const [a, b] = [viewLink(w), viewLink(w)];
    for (const row of w.rows) db.run(`UPDATE "row" SET data = json_set(data, '$."${w.f.notes}"', ?) WHERE id = ?`, "word ".repeat(300), row);
    await search(api, a, w, "x");
    await built();
    const one = searchStoreOf(db).chars;
    expect(one).toBeGreaterThan(30 * 1000);
    // Room for one text: the second one takes the place of the first.
    searchLimits.chars = Math.floor(one * 1.5);
    await search(api, b, w, "x");
    await built();
    expect(searchStoreOf(db).chars).toBeLessThanOrEqual(searchLimits.chars);
    expect(readsAll(await sqlOf(() => search(api, b, w, "x")))).toBe(false);
    // A scope with more characters than the store keeps: the build stops, and no build starts again.
    searchLimits.chars = Math.floor(one / 2);
    forgetKept(db);
    await search(api, a, w, "x");
    await built();
    expect(searchStoreOf(db).chars).toBe(0);
    await search(api, a, w, "x");
    expect(builds).toHaveLength(0);
  });

  it("forgets the kept texts and versions of a database (a restore, a move in, stopReads)", async () => {
    const w = seed(20);
    const link = viewLink(w);
    const api = app();
    await search(api, link, w, "a");
    await built();
    let loads = 0;
    const scope = () => {
      loads++;
      return pl.load(ctx, link);
    };
    pl.keptVersion(ctx, link, scope);
    pl.keptVersion(ctx, link, scope);
    expect(loads).toBeLessThanOrEqual(1);
    expect(searchStoreOf(db).keys).toHaveLength(1);
    forgetKept(db);
    expect(searchStoreOf(db).keys).toHaveLength(0);
    const before = loads;
    pl.keptVersion(ctx, link, scope);
    expect(loads).toBe(before + 1);
    // A search after it reads the rows itself, and builds the text again.
    expect(readsAll(await sqlOf(() => search(api, link, w, "a")))).toBe(true);
    await built();
  });

  it("runs one build at a time, and stops a build when its text leaves the store or the object stops its reads", async () => {
    const w = seed(SEARCH_SLICE_ROWS * 3);
    const api = app();
    const [a, b, c] = [viewLink(w), viewLink(w), viewLink(w)];
    await search(api, a, w, "a");
    await search(api, b, w, "a");
    // The second search starts no build while the first runs.
    expect(builds).toHaveLength(1);
    expect(searchStoreOf(db).building).toBe(true);
    // A delete (or a promote, a move) stops the build between two slices: no text is kept, and nothing runs.
    stop = true;
    await built();
    expect(searchStoreOf(db).building).toBe(false);
    expect(searchStoreOf(db).rows).toBe(0);
    stop = false;
    // A text that leaves the store while its build runs: the build stops too.
    searchLimits.texts = 1;
    await search(api, c, w, "a");
    expect(builds).toHaveLength(1);
    await search(api, a, w, "a"); // takes the one place
    await built();
    expect(searchStoreOf(db).keys).toHaveLength(1);
    expect(searchStoreOf(db).rows).toBe(0);
    expect(searchStoreOf(db).building).toBe(false);
  });

  it("gives only the asked columns of those the page shows with `fields`", async () => {
    const w = seed(10);
    const link = viewLink(w);
    const api = app();
    const all = (await search(api, link, w, "")).json.rows;
    expect(Object.keys(all[0].values).length).toBeGreaterThan(2);
    const some = (await search(api, link, w, "", { fields: [w.f.value, w.f.status, "not-shown"] })).json.rows;
    expect(some.map((r) => r.id)).toEqual(all.map((r) => r.id));
    for (const [i, r] of some.entries()) {
      expect(Object.keys(r.values).every((k) => k === w.f.value || k === w.f.status)).toBe(true);
      expect(r.values).toEqual(Object.fromEntries(Object.entries(all[i].values).filter(([k]) => k === w.f.value || k === w.f.status)));
    }
  });

  it("keeps the member list for the page's version", async () => {
    const w = seed(20);
    const link = viewLink(w);
    const api = app();
    const get = () => api.request(`https://x/api/v1/public/${link.token}/workspaces/${w.ws}/members`, { headers: { "cf-connecting-ip": "203.0.113.9" } });
    const first = await (await get()).json();
    const seen: string[] = [];
    const sql = db.sql as unknown as { exec: (q: string, ...p: unknown[]) => unknown };
    const orig = sql.exec;
    sql.exec = (q: string, ...p: unknown[]) => {
      seen.push(q);
      return orig.call(db.sql, q, ...p);
    };
    let again: unknown;
    try {
      again = await (await get()).json();
    } finally {
      sql.exec = orig;
    }
    expect(again).toEqual(first);
    expect(readsRows(seen)).toBe(false);
    // Owners named on a row: after a change the list is read again.
    const fresh = uid();
    db.insert("user", { id: fresh, name: "Eve", email: "eve@x.test", emailVerified: 1, createdAt: T0, updatedAt: T0 });
    expect((first as { id: string }[]).map((u) => u.id)).not.toContain(fresh);
    db.run(`UPDATE "row" SET data = json_set(data, '$."${w.f.owner}"', json(?)) WHERE id = ?`, JSON.stringify([fresh]), w.rows[0]);
    vi.setSystemTime(NOW + pl.VERSION_REUSE_MS);
    const after = (await (await get()).json()) as { id: string }[];
    expect(after.map((u) => u.id)).toContain(fresh);
  });
});
