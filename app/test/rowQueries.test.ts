/** Row queries in SQL (api/routes/rows.ts `rowQuery`, services/filters.ts `sqlFilters`, services/computed.ts) against the
 *  all-JS reference (`useSql: false`): every column type, operator, sort and search answers the same rows in the same
 *  order. Also: the values rows keep follow writes (triggers, `settle`), column changes (`backfill`) and volatile columns. */
import { beforeEach, describe, expect, it } from "vitest";
import { type RowQueryIn, rowQuery } from "../src/api/routes/rows";
import { Ctx } from "../src/ctx";
import type { Db } from "../src/db/sql";
import type { Env, TenantInfo } from "../src/env";
import { typeClass } from "../src/fields";
import type { Board, Field } from "../src/models";
import { RowGate } from "../src/services/access";
import { backfill, ready, searchSql, settle, valueSql } from "../src/services/computed";
import { type Filter, lightFilters } from "../src/services/filters";
import { DataGraph } from "../src/services/graph";
import type { TenantDO } from "../src/tenant";
import { memoryDb } from "./sqlite";

const T0 = "2026-01-01T00:00:00.000Z";
let db: Db;
let ctx: Ctx;
let seq = 0;
const uid = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, "0")}`;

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

interface World {
  ws: string;
  users: string[];
  main: Board;
  clients: Board;
  sub: Board;
  f: Record<string, string>;
  cf: Record<string, string>;
  opts: Record<string, { id: string; label: string }[]>;
  rows: string[];
  clientRows: string[];
}

function board(ws: string, name: string, extra: Record<string, unknown> = {}): Board {
  return db.insert("board", { id: uid(), workspace_id: ws, name, kind: "board", position: seq, created_at: T0, updated_at: T0, ...extra }) as unknown as Board;
}

function field(b: Board, name: string, type: string, config: Record<string, unknown> = {}, primary = false): string {
  const id = uid();
  db.insert("field", { id, board_id: b.id, name, type, config, position: seq, is_primary: primary, created_at: T0, updated_at: T0 });
  return id;
}

let number = 1;
function addRow(b: Board, data: Record<string, unknown>, extra: Record<string, unknown> = {}): string {
  const id = uid();
  db.insert("row", { id, number: number++, board_id: b.id, position: number, data, created_at: T0, updated_at: T0, ...extra });
  return id;
}

function link(fieldId: string, from: string, to: string): void {
  db.insert("row_link", { id: uid(), field_id: fieldId, source_row_id: from, target_row_id: to, position: 0, created_at: T0 });
}

const TEXTS = ["Alpha", "alpha", "Beta launch", "  spaced  ", "", "Ünïcode café", "123", "12.5", "zeta", "Acme rollout", "ACME", "a/b"];

function seed(n = 160): World {
  const r = rng(7);
  const pick = <T>(xs: T[]): T => xs[Math.floor(r() * xs.length)];
  const users = ["Ana", "Ben", "Cara", "Dan"].map((name, i) => {
    const id = uid();
    db.insert("user", { id, name, email: `${name.toLowerCase()}${i}@x.test`, emailVerified: 1, createdAt: T0, updatedAt: T0 });
    return id;
  });
  const ws = uid();
  db.insert("workspace", { id: ws, name: "W", created_at: T0, updated_at: T0 });
  for (const u of users) db.insert("workspace_member", { id: uid(), workspace_id: ws, user_id: u, role: "member", created_at: T0 });
  const opt = (labels: string[]) => labels.map((label, i) => ({ id: `opt_${i}_${label.toLowerCase().replace(/\W/g, "")}`, label, color: "blue" }));
  const opts = { status: opt(["Todo", "Doing", "Done", "Blocked"]), tags: opt(["Red", "Green", "Blue", "x"]), industry: opt(["Software", "Retail"]) };

  const clients = board(ws, "Clients");
  const cf: Record<string, string> = {};
  cf.name = field(clients, "Name", "text", {}, true);
  cf.industry = field(clients, "Industry", "single_select", { options: opts.industry });
  cf.size = field(clients, "Size", "number");
  const clientRows = Array.from({ length: 12 }, (_, i) => addRow(clients, { [cf.name]: `${pick(["Acme", "Bolt", "Core"])} ${i}`,
    [cf.industry]: pick(opts.industry).id, [cf.size]: i % 4 ? i * 10 : null }));

  const main = board(ws, "Deals");
  const f: Record<string, string> = {};
  f.name = field(main, "Name", "text", {}, true);
  f.notes = field(main, "Notes", "long_text");
  f.email = field(main, "Email", "email");
  f.value = field(main, "Value", "number", { format: "currency", decimals: 0, prefix: "$" });
  f.rating = field(main, "Rating", "rating");
  f.done = field(main, "Done", "checkbox");
  f.due = field(main, "Due", "date");
  f.at = field(main, "Meeting", "date", { include_time: true });
  f.status = field(main, "Status", "single_select", { options: opts.status });
  f.tags = field(main, "Tags", "multi_select", { options: opts.tags });
  f.owner = field(main, "Owner", "people");
  f.time = field(main, "Time", "time_tracking");
  f.client = field(main, "Client", "connection", { target_board_id: clients.id, inverse_field_id: null, two_way: false, multiple: true });
  f.industry = field(main, "Industry", "reference", { connection_field_id: f.client, target_field_id: cf.industry, aggregate: "list" });
  f.clientSize = field(main, "Client size", "reference", { connection_field_id: f.client, target_field_id: cf.size, aggregate: "sum" });
  f.weighted = field(main, "Weighted", "formula", { expression: `{${f.value}} * {${f.rating}} / 5`, decimals: 1 });
  f.label = field(main, "Label", "formula", { expression: `CONCAT({${f.name}}, " / ", {${f.status}})` });
  f.broken = field(main, "Broken", "formula", { expression: `{${f.value}} / 0` });
  f.created = field(main, "Created", "created_at");
  f.creator = field(main, "Creator", "created_by");
  f.id = field(main, "ID", "auto_number");
  const groups = ["Open", "Closed", "Later"].map((name, i) =>
    (db.insert("board_group", { id: uid(), board_id: main.id, name, position: i, created_at: T0, updated_at: T0 }) as { id: string }).id);
  const sub = board(ws, "Deals subitems", { kind: "subitems", parent_board_id: main.id });
  const sf = { name: field(sub, "Name", "text", {}, true), hours: field(sub, "Hours", "number") };
  f.subHours = field(main, "Hours", "subitem_math", { target_field_id: sf.hours, aggregate: "sum" });

  const days = ["2026-02-27", "2026-02-28", "2026-03-01", "2026-03-05", "2026-03-31", "2026-04-01", "2025-12-31"];
  const rows: string[] = [];
  for (let i = 0; i < n; i++) {
    const maybe = <T>(v: T): T | null => (r() < 0.15 ? null : v);
    const data: Record<string, unknown> = {
      [f.name]: maybe(`${pick(TEXTS)} ${i % 7 ? "" : "Acme"}`.trim()),
      [f.notes]: maybe(`${pick(TEXTS)} notes ${pick(TEXTS)}`),
      [f.email]: maybe(`${pick(["ana", "ben", "x"])}@${pick(["acme.com", "bolt.io"])}`),
      [f.value]: maybe(pick([0, 1, 12.5, 100, 2500, -3, 1e6, 99.99])),
      [f.rating]: maybe(pick([1, 2, 3, 4, 5])),
      [f.done]: r() < 0.4 ? true : r() < 0.5 ? false : null,
      [f.due]: maybe(r() < 0.2 ? `${pick(days)}/${pick(days)}`.split("/").sort().join("/") : pick(days)),
      [f.at]: maybe(`${pick(days)}T${pick(["00:30", "12:00", "23:45"])}:00+00:00`),
      [f.status]: maybe(pick(opts.status).id),
      [f.tags]: maybe(opts.tags.filter(() => r() < 0.4).map((o) => o.id)),
      [f.owner]: maybe(users.filter(() => r() < 0.3)),
      [f.time]: maybe({ seconds: pick([0, 60, 3600, 5400]) }),
    };
    for (const k of Object.keys(data)) if (data[k] === null) delete data[k];
    const id = addRow(main, data, { group_id: r() < 0.1 ? null : pick(groups), created_by: pick([...users, null]),
      created_at: `2026-03-0${1 + (i % 5)}T${String(i % 24).padStart(2, "0")}:00:00.000Z` });
    rows.push(id);
    for (const c of clientRows) if (r() < 0.12) link(f.client, id, c);
    if (r() < 0.3) for (let k = 0; k < 1 + Math.floor(r() * 3); k++) addRow(sub, { [sf.name]: `task ${k}`, [sf.hours]: maybe(pick([1, 2, 5])) }, { parent_row_id: id });
  }
  backfill(ctx, 60_000);
  return { ws, users, main, clients, sub, f, cf, opts, rows, clientRows };
}

/** Both paths, ids only and full pages; the SQL path must agree with the JS reference. */
function agree(w: World, q: RowQueryIn, gate: RowGate | null = null, pages = true): string[] {
  const js = rowQuery(ctx, w.main, q, gate, { idsOnly: true, useSql: false });
  const sql = rowQuery(ctx, w.main, q, gate, { idsOnly: true });
  expect(sql[1], JSON.stringify(q)).toEqual(js[1]);
  expect(sql[3]).toBe(js[3]);
  if (!pages) return js[1];
  const page = rowQuery(ctx, w.main, { ...q, offset: 3, limit: 7 }, gate);
  expect(page[1]).toEqual(js[1].slice(3, 10));
  expect(page[0].map((r) => r.id)).toEqual(page[1]);
  return js[1];
}

function graph(): DataGraph {
  const g = new DataGraph(ctx);
  return g;
}

beforeEach(() => {
  db = memoryDb();
  ctx = new Ctx(db, {} as Env, { id: "t" } as unknown as TenantInfo, { background() {} } as unknown as TenantDO);
  seq = 0;
  number = 1;
});

describe("row queries in SQL agree with the JS reference", () => {
  it("every column, operator and operand", { timeout: 120_000 }, () => {
    const w = seed();
    const g = graph();
    g.loadSchema([w.main.id]);
    const operands = (f: Field): unknown[] => {
      const t = g.ftype(f);
      const out = new Set<unknown>(["a", "acme", "1", 12.5, "2026-03-01", "today-30", true]);
      const vals = db.raw<{ v: string }>(`SELECT DISTINCT data -> '$."${f.id}"' AS v FROM "row" WHERE board_id = ? LIMIT 3`, w.main.id);
      for (const { v } of vals) if (v !== null) {
        const parsed = JSON.parse(v);
        out.add(Array.isArray(parsed) ? parsed[0] : parsed);
        out.add(t.text(parsed, g));
      }
      out.add(w.opts.status[2].label);
      out.add(w.opts.status[1].id);
      out.add([w.opts.tags[0].id, w.opts.tags[2].id]);
      out.add(w.users[1]);
      out.add("Ben");
      return [...out];
    };
    let checked = 0;
    for (const f of g.boardFields(w.main.id)) {
      const t = g.ftype(f);
      if (!t.hasValue) continue;
      for (const op of typeClass(f.type)!.operators) {
        for (const value of operands(f)) {
          for (const tz of ["date", "created_at"].includes(f.type) ? [null, "America/New_York"] : [null]) {
            agree(w, { filters: [{ field_id: f.id, op, value }], tz }, null, false);
            checked++;
          }
        }
      }
    }
    expect(checked).toBeGreaterThan(700);
    console.log(`${checked} filters checked`);
  });

  it("SQL reads stored, system and kept columns", () => {
    const w = seed();
    const g = graph();
    g.loadSchema([w.main.id]);
    for (const key of ["name", "value", "due", "status", "tags", "owner", "client", "industry", "weighted", "created", "id", "subHours"]) {
      expect(lightFilters(g, w.main, [{ field_id: w.f[key], op: "not_empty", value: null }], []), key).toBeTypeOf("function");
    }
  });

  it("and/or clauses, groups, item metadata, row gates", () => {
    const w = seed();
    const groups = db.raw<{ id: string }>("SELECT id FROM board_group ORDER BY position").map((x) => x.id);
    const cases: Filter[][] = [
      [{ field_id: w.f.status, op: "eq", value: w.opts.status[0].id }, { field_id: w.f.value, op: "gt", value: 50, join: "and" },
        { field_id: w.f.done, op: "eq", value: true, join: "or" }],
      [{ field_id: "$group", op: "eq", value: groups[1] }],
      [{ field_id: "$group", op: "neq", value: [groups[0], groups[2]] }],
      [{ field_id: "$group", op: "empty", value: null }],
      [{ field_id: "$created_at", op: "gt", value: "2026-03-02" }],
      [{ field_id: "$created_by", op: "eq", value: w.users[0] }],
      [{ field_id: "Status", op: "eq", value: "Done" }],
    ];
    for (const filters of cases) agree(w, { filters });
    const gate = new RowGate(w.main, [[{ field_id: w.f.status, op: "eq", value: w.opts.status[2].id }], [{ field_id: w.f.done, op: "eq", value: true }]], false);
    agree(w, {}, gate);
    agree(w, { filters: [{ field_id: w.f.value, op: "gte", value: 12.5 }], sort: [{ field_id: w.f.name, dir: "asc" }] }, gate);
    agree(w, {}, new RowGate(w.main, [], false));
    agree(w, {}, new RowGate(w.main, [[]], false));
  });

  it("every sort, both ways, and two keys", () => {
    const w = seed();
    const g = graph();
    for (const f of g.boardFields(w.main.id)) {
      if (!g.ftype(f).hasValue) continue;
      expect(valueSql(g, f), f.name).not.toBeNull(); // no volatile column here: every sort runs in SQL
      for (const dir of ["asc", "desc"]) agree(w, { sort: [{ field_id: f.id, dir }] });
    }
    agree(w, { sort: [{ field_id: w.f.status, dir: "asc" }, { field_id: w.f.value, dir: "desc" }] });
    agree(w, { sort: [{ field_id: "$created_at", dir: "desc" }] });
    agree(w, { filters: [{ field_id: w.f.done, op: "eq", value: true }], sort: [{ field_id: w.f.weighted, dir: "desc" }] });
  });

  it("search, alone and with filters and sorts", () => {
    const w = seed();
    expect(searchSql(graph(), w.main.id, "acme")).not.toBeNull();
    for (const q of ["acme", "ALPHA", "café", "$1", "todo", "ana", "software", "12.5", "/", " notes ", "zzz", "2026-03-01"]) {
      agree(w, { q });
      agree(w, { q, filters: [{ field_id: w.f.done, op: "eq", value: true }], sort: [{ field_id: w.f.value, dir: "asc" }] });
    }
  });

  it("subitems and groups of one board", () => {
    const w = seed();
    const parent = db.value<string>('SELECT parent_row_id FROM "row" WHERE board_id = ? LIMIT 1', w.sub.id)!;
    const js = rowQuery(ctx, w.sub, { parent_row_id: parent }, null, { idsOnly: true, useSql: false });
    expect(rowQuery(ctx, w.sub, { parent_row_id: parent }, null, { idsOnly: true })[1]).toEqual(js[1]);
    const gid = db.value<string>("SELECT id FROM board_group ORDER BY position LIMIT 1")!;
    agree(w, { group_id: gid, sort: [{ field_id: w.f.value, dir: "desc" }] });
  });
});

describe("kept values follow writes", () => {
  it("a write marks its row; settling recomputes it and what shows it", () => {
    const w = seed(40);
    const g = graph();
    expect(ready(g, w.main.id)).toBe(true);
    // A client's new name shows on every deal linked to it (connection text), found by search.
    const client = w.clientRows[0];
    db.run(`UPDATE "row" SET data = json_set(data, '$."${w.cf.name}"', 'Zanzibar Ltd') WHERE id = ?`, client);
    expect(db.value("SELECT count(*) FROM row_dirty")).toBe(1);
    const hits = agree(w, { q: "zanzibar" });
    expect(hits.length).toBe(db.value<number>("SELECT count(*) FROM row_link WHERE field_id = ? AND target_row_id = ?", w.f.client, client));
    expect(db.value("SELECT count(*) FROM row_dirty")).toBe(0);
    // A new link: the deal's reference sum changes.
    const deal = w.rows[1];
    link(w.f.client, deal, w.clientRows[3]);
    agree(w, { filters: [{ field_id: w.f.clientSize, op: "gte", value: 30 }] });
    agree(w, { sort: [{ field_id: w.f.clientSize, dir: "desc" }] });
    // A subitem's hours roll up to its parent.
    db.run(`UPDATE "row" SET data = json_set(data, '$.x', 1) WHERE board_id = ?`, w.sub.id);
    agree(w, { sort: [{ field_id: w.f.subHours, dir: "asc" }] });
    // Trash and restore.
    db.run(`UPDATE "row" SET deleted_at = ? WHERE id = ?`, T0, w.clientRows[1]);
    agree(w, { filters: [{ field_id: w.f.industry, op: "not_empty", value: null }] });
    db.run(`UPDATE "row" SET deleted_at = NULL WHERE id = ?`, w.clientRows[1]);
    agree(w, { filters: [{ field_id: w.f.industry, op: "not_empty", value: null }] });
  });

  it("a column change makes its board, and boards reading it, unknown until the backfill", () => {
    const w = seed(40);
    db.run(`UPDATE field SET config = json_set(config, '$.expression', ?) WHERE id = ?`, `{${w.f.value}} * 2`, w.f.weighted);
    settle(ctx);
    expect(ready(graph(), w.main.id)).toBe(false);
    expect(ready(graph(), w.clients.id)).toBe(true);
    agree(w, { sort: [{ field_id: w.f.weighted, dir: "desc" }] }); // JS meanwhile
    expect(db.meta("kept_values_pending")).toBe(true);
    backfill(ctx, 60_000);
    expect(db.meta("kept_values_pending")).toBe(false);
    expect(ready(graph(), w.main.id)).toBe(true);
    agree(w, { sort: [{ field_id: w.f.weighted, dir: "desc" }] });
    // An option renamed on the clients board: the deals' Industry lookup reads it.
    db.run(`UPDATE field SET config = json_set(config, '$.options[0].label', 'Software Inc') WHERE id = ?`, w.cf.industry);
    settle(ctx);
    expect(ready(graph(), w.main.id)).toBe(false);
    backfill(ctx, 60_000);
    agree(w, { q: "software inc" });
    expect(agree(w, { q: "software inc" }).length).toBeGreaterThan(0);
  });

  it("a volatile column leaves its filters, sorts and its board's search to JS, which still agree", () => {
    const w = seed(40);
    const today = field(w.main, "Age", "formula", { expression: `DAYS(TODAY(), {${w.f.due}})` });
    settle(ctx);
    backfill(ctx, 60_000);
    const g = graph();
    g.loadSchema([w.main.id]);
    expect(lightFilters(g, w.main, [{ field_id: today, op: "gt", value: 3 }], [])).toBeNull();
    agree(w, { filters: [{ field_id: today, op: "gt", value: 3 }], sort: [{ field_id: today, dir: "asc" }] });
    agree(w, { q: "acme" });
    expect(db.value('SELECT count(*) FROM "row" WHERE board_id = ? AND search_text IS NOT NULL', w.main.id)).toBe(0);
  });

  it("a move's load notes nothing while it is quiet", () => {
    const w = seed(5);
    db.setMeta("kept_values_quiet", true);
    addRow(w.main, { [w.f.name]: "quiet" });
    expect(db.value("SELECT count(*) FROM row_dirty")).toBe(0);
    db.run("DELETE FROM _meta WHERE key = 'kept_values_quiet'");
    addRow(w.main, { [w.f.name]: "noted" });
    expect(db.value("SELECT count(*) FROM row_dirty")).toBe(1);
  });
});
