/** Row queries in SQL (api/routes/rows.ts `rowQuery`, services/filters.ts `sqlFilters`, services/computed.ts) against the
 *  all-JS reference (`useSql: false`): every column type, operator, sort and search answers the same rows in the same
 *  order. Also: the values rows keep follow writes (triggers, `settle`), column changes (`backfill`) and volatile columns.
 *  The test of every operator and operand is in rowQueryFilters.*.test.ts (four parts that run at the same time). */
import { describe, expect, it } from "vitest";
import { rowQuery } from "../src/api/routes/rows";
import { RowGate } from "../src/services/access";
import { backfill, ready, searchSql, settle, valueSql } from "../src/services/computed";
import { type Filter, lightFilters } from "../src/services/filters";
import { T0, addRow, agree, board, ctx, db, field, graph, link, seed } from "./rowQueryWorld";

describe("row queries in SQL agree with the JS reference", () => {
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
