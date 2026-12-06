/** Row query benchmark: boards of 5,000 to 20,000 rows.
 *
 *  - `js`: the all-JS reference (`rowQuery` with `useSql: false`): what the app did before row queries moved to SQL.
 *  - `sql`: the app's row query (`rowQuery`): filters, sorts and search in SQL, kept values (services/computed.ts).
 *  - `paged`: a 200-row page in board order with group counts and sums from SQL, as paged board loading would ask.
 *  - `write`: what keeping values costs: a write and the `settle` after it; a column change's backfill.
 *
 *  Run: `npm run bench -w app`. Sizes: `BENCH_SIZES=5000,10000` (default 5000,10000,15000,20000).
 *  Results: `$BENCH_OUT.md` and `$BENCH_OUT.json` when BENCH_OUT is set. */
import { writeFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

vi.mock("../src/services/limits", async (orig) => {
  const m = await orig<typeof import("../src/services/limits")>();
  return { ...m, MAX_BOARD_ROWS: 20_000 };
});

import { type RowQueryIn, rowQuery, rowsPayload } from "../src/api/routes/rows";
import { Ctx } from "../src/ctx";
import type { Db } from "../src/db/sql";
import type { Env, TenantInfo } from "../src/env";
import { type Board, ROW_COLUMNS, type Row } from "../src/models";
import { backfill, settle } from "../src/services/computed";
import { DataGraph } from "../src/services/graph";
import type { TenantDO } from "../src/tenant";
import { memoryDb } from "../test/sqlite";

declare const process: { env: Record<string, string | undefined>; memoryUsage(): { heapUsed: number } };
const gc: (() => void) | undefined = (globalThis as { gc?: () => void }).gc;

const SIZES = (process.env.BENCH_SIZES ?? "5000,10000,15000,20000").split(",").map(Number);
const PAGE = 200;
const RUNS = Number(process.env.BENCH_RUNS ?? 7);

// ── data ──

const COMPANIES = ["Acme", "Northwind", "Bluebird", "Copper", "Summit", "Harbor", "Juniper", "Lumen", "Maple", "Orchid",
  "Pinnacle", "Quartz", "Redwood", "Sable", "Tidewater", "Umber", "Vertex", "Willow", "Zephyr", "Atlas", "Beacon", "Cobalt",
  "Delta", "Ember", "Falcon", "Granite", "Helix", "Ironwood", "Jasper", "Keystone", "Lattice", "Meridian", "Nimbus",
  "Onyx", "Prism", "Quill", "Riverstone", "Sterling", "Tundra", "Upland", "Vantage", "Wren", "Yarrow", "Zenith", "Aspen",
  "Birch", "Cedar", "Dune", "Elm", "Fjord"];
const THINGS = ["rollout", "pilot", "renewal", "upgrade", "audit", "migration", "launch", "review", "support plan", "training"];
const WORDS = ("call the client about the contract and send the revised quote before the meeting next week then update " +
  "the forecast check budget approval with finance follow up on open questions from legal").split(" ");

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Seeded {
  db: Db;
  ctx: Ctx;
  board: Board;
  f: Record<string, string>;
  status: string[];
  users: string[];
  groups: string[];
  clientRows: string[];
}

export function seed(n: number): Seeded {
  const db = memoryDb();
  const ctx = new Ctx(db, {} as Env, { id: "bench" } as unknown as TenantInfo, { background() {} } as unknown as TenantDO);
  const r = rng(n);
  const pick = <T>(xs: T[]) => xs[Math.floor(r() * xs.length)];
  const now = "2026-01-01T00:00:00.000Z";
  const uid = () => crypto.randomUUID();
  const users = Array.from({ length: 8 }, (_, i) => {
    const id = uid();
    db.insert("user", { id, name: `Person ${i}`, email: `p${i}@bench.local`, emailVerified: 1, createdAt: now, updatedAt: now });
    return id;
  });
  const ws = uid();
  db.insert("workspace", { id: ws, name: "Bench", created_at: now, updated_at: now });
  for (const u of users) db.insert("workspace_member", { id: uid(), workspace_id: ws, user_id: u, role: "member", created_at: now });
  let pos = 0;
  const board = (name: string): Board => db.insert("board", { id: uid(), workspace_id: ws, name, kind: "board", position: pos++,
    created_at: now, updated_at: now }) as unknown as Board;
  const field = (b: Board, name: string, type: string, config: Record<string, unknown> = {}, primary = false): string => {
    const id = uid();
    db.insert("field", { id, board_id: b.id, name, type, config, position: pos++, is_primary: primary, created_at: now, updated_at: now });
    return id;
  };
  const opts = (labels: string[]) => labels.map((label, i) => ({ id: `opt_${label.replace(/\W/g, "").toLowerCase()}_${i}`, label, color: "blue" }));
  let number = 1;

  // A small board the main one links to.
  const clients = board("Clients");
  const industries = opts(["Software", "Retail", "Health", "Finance"]);
  const cName = field(clients, "Name", "text", {}, true);
  const cInd = field(clients, "Industry", "single_select", { options: industries });
  const clientRows: string[] = [];
  db.tx(() => {
    for (let i = 0; i < 300; i++) {
      const id = uid();
      clientRows.push(id);
      db.insert("row", { id, number: number++, board_id: clients.id, position: i, data: { [cName]: `${pick(COMPANIES)} ${i}`,
        [cInd]: pick(industries).id }, created_at: now, updated_at: now });
    }
  });

  const main = board("Deals");
  const statusOpts = opts(["Not started", "In progress", "Blocked", "Done"]);
  const tagOpts = opts(["Urgent", "Q1", "Q2", "Enterprise", "SMB", "Renewal"]);
  const f: Record<string, string> = {};
  f.name = field(main, "Name", "text", {}, true);
  f.status = field(main, "Status", "single_select", { options: statusOpts });
  f.owner = field(main, "Owner", "people", { multiple: false });
  f.value = field(main, "Value", "number", { format: "currency", decimals: 0 });
  f.prob = field(main, "Probability", "number", { format: "percent" });
  f.due = field(main, "Due", "date", { include_time: false });
  f.tags = field(main, "Tags", "multi_select", { options: tagOpts });
  f.notes = field(main, "Notes", "long_text");
  f.done = field(main, "Done", "checkbox");
  f.client = field(main, "Client", "connection", { target_board_id: clients.id, inverse_field_id: null, two_way: false, multiple: false });
  f.industry = field(main, "Industry", "reference", { connection_field_id: f.client, target_field_id: cInd, aggregate: "first" });
  f.weighted = field(main, "Weighted value", "formula", { expression: `{${f.value}} * {${f.prob}} / 100`, decimals: 0, prefix: "$", suffix: "" });
  const groups = ["Backlog", "This quarter", "Next quarter", "Won", "Lost"].map((name, i) =>
    (db.insert("board_group", { id: uid(), board_id: main.id, name, position: i, created_at: now, updated_at: now }) as { id: string }).id);

  db.tx(() => {
    for (let i = 0; i < n; i++) {
      const id = uid();
      const day = new Date(Date.UTC(2026, 0, 1) + Math.floor(r() * 365) * 86_400_000).toISOString().slice(0, 10);
      const notes = Array.from({ length: 10 + Math.floor(r() * 20) }, () => pick(WORDS)).join(" ");
      const data: Record<string, unknown> = {
        [f.name]: `${pick(COMPANIES)} ${pick(THINGS)} ${i}`,
        [f.status]: pick(statusOpts).id,
        [f.owner]: r() < 0.9 ? [pick(users)] : null,
        [f.value]: r() < 0.95 ? Math.round(r() * 100_000) : null,
        [f.prob]: Math.round(r() * 100),
        [f.due]: r() < 0.9 ? day : null,
        [f.tags]: tagOpts.filter(() => r() < 0.25).map((o) => o.id),
        [f.notes]: notes,
        [f.done]: r() < 0.3,
      };
      db.insert("row", { id, number: number++, board_id: main.id, group_id: groups[i % groups.length], position: i,
        data, created_at: now, updated_at: now });
      db.insert("row_link", { id: uid(), field_id: f.client, source_row_id: id, target_row_id: pick(clientRows), position: 0, created_at: now });
    }
  });

  backfill(ctx, 600_000);
  return { db, ctx, board: db.get<Board>("board", main.id)!, f, status: statusOpts.map((o) => o.id), users, groups, clientRows };
}

// ── the queries ──

type Filter = { field_id: string; op: string; value: unknown; join?: string };
type Sort = { field_id: string; dir: "asc" | "desc" };

/** Four kinds of question the app asks. */
export function questions(s: Seeded): Record<string, { filters: Filter[]; sort: Sort[]; q?: string }> {
  return {
    "status + sort by value": { filters: [{ field_id: s.f.status, op: "eq", value: s.status[1] }], sort: [{ field_id: s.f.value, dir: "desc" }] },
    "value > 50k and due < Jun": { filters: [{ field_id: s.f.value, op: "gt", value: 50_000 }, { field_id: s.f.due, op: "lt", value: "2026-06-01" }],
      sort: [{ field_id: s.f.due, dir: "asc" }] },
    "owner is X": { filters: [{ field_id: s.f.owner, op: "contains", value: s.users[2] }], sort: [] },
    "search \"acme\"": { filters: [], sort: [], q: "acme" },
    "sort by formula": { filters: [], sort: [{ field_id: s.f.weighted, dir: "desc" }] },
  };
}

// ── paged board loading: pages in board order, aggregates in SQL ──

const R_COLUMNS = ROW_COLUMNS.split(", ").map((c) => `r.${c}`).join(", ");
type Cursor = { group: number; position: number; number: number } | null;

/** One page in board order: group by group, each group read through `ix_row_live_board_order` from the cursor on. */
function boardPage(s: Seeded, after: Cursor, limit = PAGE): [Row[], Cursor] {
  const out: Row[] = [];
  for (let gi = after?.group ?? 0; gi < s.groups.length && out.length < limit; gi++) {
    const from = after && gi === after.group ? after : null;
    const rows = s.db.all<Row>("row", `SELECT ${R_COLUMNS} FROM "row" r WHERE r.board_id = ? AND r.group_id = ? AND r.deleted_at IS NULL
      ${from ? "AND (r.position, r.number) > (?, ?)" : ""} ORDER BY r.position, r.number LIMIT ?`,
      s.board.id, s.groups[gi], ...(from ? [from.position, from.number] : []), limit - out.length);
    out.push(...rows);
    if (out.length >= limit) {
      const last = out[out.length - 1];
      return [out, { group: gi, position: last.position, number: last.number }];
    }
  }
  return [out, null];
}

/** Group counts and the summary row (sum of Value) without loading rows. */
function aggregates(s: Seeded): unknown[] {
  return s.db.raw(`SELECT group_id, count(*) AS n, sum(json_extract(data, '$."${s.f.value}"')) AS value FROM "row"
    WHERE board_id = ? AND deleted_at IS NULL GROUP BY group_id`, s.board.id);
}

function pagePayload(s: Seeded, rows: Row[], total: number): Record<string, unknown> {
  const g = new DataGraph(s.ctx);
  g.loadBoards([s.board.id]);
  g.load(rows);
  return rowsPayload(s.ctx, s.board, rows, "values", g, [total, PAGE, 0]);
}

// ── measuring ──

interface Sample { ms: number; kb?: number; heapMb?: number; total?: number }

function measure(fn: () => unknown, opts: { heap?: boolean } = {}): Sample {
  fn(); // warm up
  const times: number[] = [];
  let out: unknown;
  for (let i = 0; i < RUNS; i++) {
    gc?.();
    const t = performance.now();
    out = fn();
    times.push(performance.now() - t);
  }
  times.sort((a, b) => a - b);
  const sample: Sample = { ms: +times[Math.floor(times.length / 2)].toFixed(1) };
  if (typeof out === "string") sample.kb = Math.round(out.length / 1024);
  if (opts.heap && gc) {
    gc();
    const before = process.memoryUsage().heapUsed;
    const keep = fn();
    const after = process.memoryUsage().heapUsed;
    sample.heapMb = +((after - before) / 1048576).toFixed(1);
    void keep;
  }
  return sample;
}

const json = (x: unknown) => JSON.stringify(x);

describe("row queries by board size", () => {
  it("measures the shipped row query against the JS reference", () => {
    const results: Record<string, Record<string, Sample>> = {};
    for (const n of SIZES) {
      const t0 = performance.now();
      const s = seed(n);
      console.log(`seeded ${n} rows in ${Math.round(performance.now() - t0)} ms`);
      const r: Record<string, Sample> = {};
      const qs = questions(s);
      const run = (q: RowQueryIn, useSql: boolean, idsOnly = false) => {
        const [rows, pageIds, g, total] = rowQuery(s.ctx, s.board, q, null, { useSql, idsOnly });
        return idsOnly ? json({ ids: pageIds, total }) : json(rowsPayload(s.ctx, s.board, rows, "values", g, [total, q.limit ?? 20_000, 0]));
      };
      for (const mode of ["js", "sql"] as const) {
        const useSql = mode === "sql";
        r[`${mode} head (200 rows)`] = measure(() => run({ limit: PAGE }, useSql));
        r[`${mode} whole board`] = measure(() => run({}, useSql), { heap: useSql });
        for (const [name, q] of Object.entries(qs)) {
          r[`${mode} order: ${name}`] = measure(() => run(q, useSql, true));
          r[`${mode} page of 200: ${name}`] = measure(() => run({ ...q, limit: PAGE }, useSql));
        }
      }
      // Every answer above agreed: the SQL path's order equals the reference's.
      for (const q of Object.values(qs)) expect(rowQuery(s.ctx, s.board, q, null, { idsOnly: true })[1]).toEqual(rowQuery(s.ctx, s.board, q, null, { idsOnly: true, useSql: false })[1]);

      let mid: Cursor = null;
      for (let i = 0; i < Math.floor(n / PAGE / 2); i++) mid = boardPage(s, mid)[1];
      r["paged first page + aggregates"] = measure(() => json({ page: pagePayload(s, boardPage(s, null)[0], n), groups: aggregates(s) }));
      r["paged middle page"] = measure(() => json(pagePayload(s, boardPage(s, mid)[0], n)));

      const one = s.db.value<string>('SELECT id FROM "row" WHERE board_id = ? LIMIT 1', s.board.id)!;
      let k = 0;
      r["write: one cell + settle"] = measure(() => {
        s.db.run(`UPDATE "row" SET data = json_set(data, '$."${s.f.value}"', ?) WHERE id = ?`, ++k, one);
        settle(s.ctx);
      });
      r["write: 1,000 rows + settle"] = measure(() => {
        s.db.run(`UPDATE "row" SET data = json_set(data, '$."${s.f.prob}"', ?) WHERE id IN (SELECT id FROM "row" WHERE board_id = ? LIMIT 1000)`, ++k % 100, s.board.id);
        settle(s.ctx);
      });
      const linked = s.db.value<number>("SELECT count(*) FROM row_link WHERE target_row_id = ?", s.clientRows[0]);
      r[`write: client shown on ${linked} rows + settle`] = measure(() => {
        s.db.run(`UPDATE "row" SET data = json_set(data, '$.x', ?) WHERE id = ?`, ++k, s.clientRows[0]);
        s.db.run(`UPDATE "row" SET title = ? WHERE id = ?`, `c${k}`, s.clientRows[0]);
        settle(s.ctx);
      });
      r["column change: backfill whole board"] = measure(() => {
        s.db.run("UPDATE board SET computed_version = computed_version + 1 WHERE id = ?", s.board.id);
        backfill(s.ctx, 600_000);
      });
      results[n] = r;
    }
    report(results);
  });
});

function report(results: Record<string, Record<string, Sample>>): void {
  const sizes = Object.keys(results);
  const names = Object.keys(results[sizes[0]]);
  const cell = (x?: Sample) => !x ? "" : `${x.ms} ms${x.kb !== undefined ? ` / ${x.kb} KB` : ""}${x.heapMb !== undefined ? ` / ${x.heapMb} MB heap` : ""}`;
  const lines = [`| query | ${sizes.join(" | ")} |`, `| --- |${sizes.map(() => " --- |").join("")}`];
  for (const name of names) lines.push(`| ${name} | ${sizes.map((n) => cell(results[n][name])).join(" | ")} |`);
  console.log(lines.join("\n"));
  if (process.env.BENCH_OUT) {
    writeFileSync(`${process.env.BENCH_OUT}.json`, JSON.stringify(results, null, 2));
    writeFileSync(`${process.env.BENCH_OUT}.md`, `${lines.join("\n")}\n\ngc: ${gc ? "on" : "off"}\n`);
  }
}
