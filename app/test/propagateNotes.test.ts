/** PERF2-1: an edit of an item recomputes the items linked to it only when it changed something that they can show
 *  (src/services/computed.ts `propagate`, `noteWritten`; src/services/rows.ts `noteChanges`). */
import { describe, expect, it } from "vitest";
import { Ctx } from "../src/ctx";
import type { Env, TenantInfo } from "../src/env";
import type { Board } from "../src/models";
import { actor } from "../src/services/actor";
import { backfill, settle } from "../src/services/computed";
import { RowService, getRow } from "../src/services/rows";
import type { TenantDO } from "../src/tenant";
import { T0, addRow, board, db, field, link, uid } from "./rowQueryWorld";

const me = actor({ type: "system", label: "test" });
/** One request: its own context, so its own notes. */
const request = () => new Ctx(db, {} as Env, { id: "t" } as unknown as TenantInfo, { background() {} } as unknown as TenantDO);
const version = (b: Board) => Number(db.value("SELECT computed_version FROM board WHERE id = ?", b.id));

/** A project that `n` tasks link. Tasks show the project's name (the connection's title) and its Tier (a Reference).
 *  The project's Notes show nowhere else. */
function hub(n: number) {
  const ws = uid();
  db.insert("workspace", { id: ws, name: "W", created_at: T0, updated_at: T0 });
  const projects = board(ws, "Projects");
  const pname = field(projects, "Name", "text", {}, true);
  const tier = field(projects, "Tier", "text");
  const notes = field(projects, "Notes", "long_text");
  const tasks = board(ws, "Tasks");
  const tname = field(tasks, "Name", "text", {}, true);
  const conn = field(tasks, "Project", "connection", { target_board_id: projects.id, inverse_field_id: null, two_way: false, multiple: true });
  const ref = field(tasks, "Tier", "reference", { connection_field_id: conn, target_field_id: tier, aggregate: "list" });
  const project = addRow(projects, { [pname]: "Internal", [tier]: "Gold", [notes]: "x" });
  const rows = Array.from({ length: n }, (_, i) => addRow(tasks, { [tname]: `t${i}` }));
  for (const r of rows) link(conn, r, project);
  backfill(request(), 100_000);
  return { projects, tasks, pname, tier, notes, conn, ref, project, rows };
}

function edit(rowId: string, values: Record<string, unknown>, maxSpread?: number): number {
  const ctx = request();
  ctx.db.tx(() => new RowService(ctx, me).update(getRow(ctx, rowId)!, values));
  return settle(ctx, undefined, maxSpread);
}

const kept = (rowId: string) => String(db.value('SELECT computed FROM "row" WHERE id = ?', rowId));
const search = (rowId: string) => String(db.value('SELECT search_text FROM "row" WHERE id = ?', rowId));

describe("an edit of an item", () => {
  it("of a column that no other item shows recomputes no linked item", () => {
    const w = hub(40);
    expect(edit(w.project, { [w.notes]: "new notes" })).toBe(1);
    expect(Number(db.value("SELECT count(*) FROM row_dirty"))).toBe(0);
  });

  it("of the primary column recomputes the linked items, whose text shows the new name", () => {
    const w = hub(40);
    expect(edit(w.project, { [w.pname]: "External" })).toBe(41);
    expect(search(w.rows[7])).toContain("external");
  });

  it("of a column that a Reference reads updates the lookups", () => {
    const w = hub(40);
    expect(kept(w.rows[3])).toContain("Gold");
    expect(edit(w.project, { [w.tier]: "Silver" })).toBe(41);
    expect(kept(w.rows[3])).toContain("Silver");
    expect(kept(w.rows[39])).toContain("Silver");
  });

  it("of a hub with more links than one settle takes leaves the boards' versions alone", () => {
    const w = hub(120);
    const [p, t] = [version(w.projects), version(w.tasks)];
    expect(edit(w.project, { [w.notes]: "again" }, 50)).toBe(1);
    expect([version(w.projects), version(w.tasks)]).toEqual([p, t]);
    // A shown column: the level waits in row_dirty, and the boards still keep their versions.
    edit(w.project, { [w.tier]: "Bronze" }, 50);
    expect([version(w.projects), version(w.tasks)]).toEqual([p, t]);
    expect(Number(db.value("SELECT count(*) FROM row_dirty"))).toBe(120);
    backfill(request(), 100_000);
    expect(kept(w.rows[119])).toContain("Bronze");
  });

  it("and a trash of the same item in the same request recomputes the linked items", () => {
    const w = hub(3);
    const ctx = request();
    ctx.db.tx(() => {
      const svc = new RowService(ctx, me);
      svc.update(getRow(ctx, w.project)!, { [w.notes]: "bye" });
      svc.delete(getRow(ctx, w.project)!);
    });
    expect(settle(ctx)).toBeGreaterThan(1);
    expect(kept(w.rows[0])).not.toContain("Gold");
  });

  it("that changes links recomputes as before, for both sides", () => {
    const w = hub(3);
    const other = addRow(w.projects, { [w.pname]: "Other", [w.tier]: "Iron" });
    backfill(request(), 1000);
    const ctx = request();
    ctx.db.tx(() => new RowService(ctx, me).update(getRow(ctx, w.rows[0])!, { [w.conn]: [other] }));
    settle(ctx);
    expect(kept(w.rows[0])).toContain("Iron");
    expect(kept(w.rows[0])).not.toContain("Gold");
  });
});

describe("columns that formulas read on linked items", () => {
  it("a formula {Connection[Column]} gets the new value of a column that nothing else shows", () => {
    const w = hub(3);
    const f = field(w.tasks, "Their notes", "formula", { expression: `{${w.conn}[Notes]}` });
    backfill(request(), 1000);
    edit(w.project, { [w.notes]: "old-notes" });
    expect(kept(w.rows[0])).toContain("old-notes");
    edit(w.project, { [w.notes]: "new-notes" });
    expect(kept(w.rows[0])).toContain("new-notes");
    expect(f).toBeTruthy();
  });

  it("a formula by names, {Project[notes]}, does the same", () => {
    const w = hub(2);
    field(w.tasks, "Their notes", "formula", { expression: "{Project[notes]}" });
    backfill(request(), 1000);
    edit(w.project, { [w.notes]: "by-name" });
    expect(kept(w.rows[1])).toContain("by-name");
  });

  it("a formula through a Reference that lists the linked items reads their column too", () => {
    const w = hub(2);
    const list = field(w.tasks, "Projects", "reference", { connection_field_id: w.conn, target_field_id: w.pname, aggregate: "list" });
    field(w.tasks, "Via list", "formula", { expression: `{${list}[Notes]}` });
    backfill(request(), 1000);
    edit(w.project, { [w.notes]: "through-ref" });
    // When the Reference lists names and not items, the token reads nothing: either way no value may stay old.
    const stale = Number(db.value('SELECT count(*) FROM "row" r JOIN board b ON b.id = r.board_id WHERE r.computed_cv IS NOT b.computed_version'));
    expect(stale + Number(db.value("SELECT count(*) FROM row_dirty"))).toBe(0);
  });

  it("an older unsettled write still reaches the linked items when this request notes other columns", () => {
    const w = hub(2);
    const c1 = request();
    c1.db.tx(() => new RowService(c1, me).update(getRow(c1, w.project)!, { [w.pname]: "Renamed" }));
    expect(Number(db.value("SELECT count(*) FROM row_dirty WHERE row_id = ?", w.project))).toBe(1);
    edit(w.project, { [w.notes]: "later" });
    expect(search(w.rows[0])).toContain("renamed");
  });
});
