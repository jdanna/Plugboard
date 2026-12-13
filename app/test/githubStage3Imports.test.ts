/** GitHub stage 3 imports (github-integration-plan.md): workflow runs (repositories, workflow, branch, statuses, since),
 *  releases, issues with their sub-issues as subitems (one level, each record once), and the registry's rule for
 *  subitems of the same kind (plan F5): every existing import checks as before, and only `sameKind` allows them. */
import { describe, expect, it } from "vitest";
import { EntitySpec, type ImportSpec, Provider, importSpec } from "../src/integrations/base";
import * as imports from "../src/integrations/imports";
import { PROVIDERS, register } from "../src/integrations/registry";
import type { Automation, Row } from "../src/models";
import { admin, ctx, db } from "./integrationBaselineWorld";
import { apiOf, github, ready, reload, useWorld, world } from "./githubStage3World";

useWorld();

/** The record column of a board that links records of `entity`. */
const colOf = (boardId: unknown, entity: string) => db.value<string>("SELECT id FROM field WHERE board_id = ? AND type = 'record' AND json_extract(config, '$.entity') = ?",
  String(boardId), entity)!;
const rowsOf = (boardId: string) => db.all<Row>("row", `SELECT * FROM "row" WHERE board_id = ? AND deleted_at IS NULL ORDER BY number`, boardId);

describe("the import of workflow runs", () => {
  it("offers the filters repositories, workflow, branch, statuses (Failed by default) and since", () => {
    const spec = github().importSpec("workflow_runs");
    expect(spec).toMatchObject({ entity: "WorkflowRun", filters: ["statuses", "since"], defaultStatuses: ["Failed"], newStatuses: true });
    expect(spec.extraFilters!.map((f) => [f.key, f.choices, f.multiple])).toEqual([["repositories", "repositories", true], ["workflow", "workflows", false], ["branch", "branches", false]]);
  });

  it("imports failed runs of the chosen repositories, and its add-new automation keeps the statuses and the filters", async () => {
    const { gh, web, api } = world;
    const c = await ready();
    gh.addWorkflow(web, "deploy.yml", "Deploy");
    const f1 = gh.addRun(web, { status: "completed", conclusion: "failure" });
    const f2 = gh.addRun(web, { status: "completed", conclusion: "timed_out", branch: "dev", file: "deploy.yml" });
    gh.addRun(web, { status: "completed", conclusion: "success" });
    gh.addRun(web, { status: "in_progress", conclusion: null });
    gh.addRun(api, { status: "completed", conclusion: "failure" });
    const res = await imports.run(ctx(), admin, reload(c), imports.choose(github(), "workflow_runs", { statuses: ["Failed"], addNew: true,
      extra: { repositories: [web] } }), { board: null, name: "Failed runs" });
    expect(res.items).toBe(2);
    const col = colOf(res.board_id, "WorkflowRun");
    expect(rowsOf(String(res.board_id)).map((r) => r.data[col]).sort()).toEqual([f1.node_id, f2.node_id].sort());
    const auto = db.one<Automation>("automation", "SELECT * FROM automation WHERE board_id = ?", String(res.board_id))!;
    expect(auto.trigger).toMatchObject({ type: "github.record_created", statuses: ["Failed"], filters: { repositories: [web] } });
    expect((res.notes as string[]).join(" ")).toMatch(/with the status Failed/);
  });

  it("narrows by workflow, branch and since", async () => {
    const { gh, web } = world;
    const c = await ready();
    gh.addWorkflow(web, "deploy.yml", "Deploy");
    gh.addRun(web, { status: "completed", conclusion: "failure", file: "ci.yml" });
    const wanted = gh.addRun(web, { status: "completed", conclusion: "failure", file: "deploy.yml", branch: "dev" });
    gh.addRun(web, { status: "completed", conclusion: "failure", file: "deploy.yml", branch: "main" });
    gh.addRun(web, { status: "completed", conclusion: "failure", file: "deploy.yml", branch: "dev", created_at: "2026-01-02T00:00:00Z" });
    const res = await imports.run(ctx(), admin, reload(c), imports.choose(github(), "workflow_runs", { statuses: ["Failed"], since: "2026-06-01",
      extra: { repositories: [web], workflow: "deploy.yml", branch: "dev" } }), { board: null, name: "Deploys" });
    expect(res.items).toBe(1);
    const col = colOf(res.board_id, "WorkflowRun");
    expect(rowsOf(String(res.board_id))[0].data[col]).toBe(wanted.node_id);
    // A new run of another workflow or branch does not pass the import's filters.
    const rec = { id: "x", display: "x", status: "Failed", version: null, deleted: false, fields: { workflow_file: "deploy.yml", workflow: "Deploy", branch: "dev", repo: web } };
    expect(github().matches("WorkflowRun", rec, { workflow: "deploy.yml", branch: "dev", statuses: ["Failed"] })).toBe(true);
    expect(github().matches("WorkflowRun", { ...rec, fields: { ...rec.fields, branch: "main" } }, { workflow: "deploy.yml", branch: "dev" })).toBe(false);
    expect(github().matches("WorkflowRun", { ...rec, fields: { ...rec.fields, workflow_file: "ci.yml", workflow: "CI" } }, { workflow: "deploy.yml" })).toBe(false);
  });

  it("lists the workflows (by file name) and the branches of a repository", async () => {
    const { gh, web } = world;
    const c = await ready();
    gh.addWorkflow(web, "ci.yml", "CI");
    gh.addWorkflow(web, "deploy.yml", "Deploy");
    gh.branches.set(web, ["main", "dev"]);
    const a = await apiOf(c);
    expect((await github().listChoices(a, "workflows", { repo: web })).map((x) => [x.value, x.label])).toEqual([["ci.yml", "CI"], ["deploy.yml", "Deploy"]]);
    expect((await github().listChoices(a, "branches", { repo: web })).map((x) => x.value)).toEqual(["main", "dev"]);
  });
});

describe("the import of releases", () => {
  it("imports the releases created since a day, newest first", async () => {
    const { gh, api } = world;
    const c = await ready();
    gh.addRelease(api, { tag: "v1.0.0", created_at: "2026-01-05T00:00:00Z" });
    const r2 = gh.addRelease(api, { tag: "v2.0.0" });
    const r3 = gh.addRelease(api, { tag: "v3.0.0-rc1", prerelease: true });
    const res = await imports.run(ctx(), admin, reload(c), imports.choose(github(), "releases", { since: "2026-06-01", extra: { repositories: [api] } }),
      { board: null, name: "Releases" });
    expect(res.items).toBe(2);
    const col = colOf(res.board_id, "Release");
    expect(rowsOf(String(res.board_id)).map((r) => r.data[col]).sort()).toEqual([r2.node_id, r3.node_id].sort());
  });
});

describe("the day of an import where the reader is", () => {
  it("starts at since_at: a release made before UTC midnight, but on the reader's day, comes in", async () => {
    const { gh, api } = world;
    const c = await ready();
    const late = gh.addRelease(api, { tag: "v1.1.0", created_at: "2026-05-31T23:00:00Z" });
    gh.addRelease(api, { tag: "v1.0.0", created_at: "2026-05-31T21:00:00Z" });
    const res = await imports.run(ctx(), admin, reload(c), imports.choose(github(), "releases",
      { since: "2026-06-01", sinceAt: "2026-06-01T00:00:00+02:00", extra: { repositories: [api] } }), { board: null, name: "Releases" });
    const col = colOf(res.board_id, "Release");
    expect(rowsOf(String(res.board_id)).map((r) => r.data[col])).toEqual([late.node_id]);
  });

  it("starts at UTC midnight without since_at, as before", async () => {
    const { gh, api } = world;
    const c = await ready();
    gh.addRelease(api, { tag: "v1.1.0", created_at: "2026-05-31T23:00:00Z" });
    await expect(imports.run(ctx(), admin, reload(c), imports.choose(github(), "releases", { since: "2026-06-01", extra: { repositories: [api] } }),
      { board: null, name: "Releases" })).rejects.toThrow(/No releases match/);
  });
});

describe("the import of issues with their sub-issues", () => {
  /** P has sub-issues K1 (open) and K2 (closed); K1 has the sub-issue G; I has none. */
  function tree() {
    const { gh, web } = world;
    const P = gh.addIssue(web, { title: "Epic" });
    const K1 = gh.addIssue(web, { title: "Part one" });
    const K2 = gh.addIssue(web, { title: "Part two", state: "closed", state_reason: "completed" });
    const G = gh.addIssue(web, { title: "Detail" });
    const I = gh.addIssue(web, { title: "Alone" });
    gh.setParent(K1, P);
    gh.setParent(K2, P);
    gh.setParent(G, K1);
    return { P, K1, K2, G, I };
  }

  async function importIssues(statuses: string[]) {
    const c = await ready();
    const res = await imports.run(ctx(), admin, reload(c), imports.choose(github(), "issues", { statuses, child: "sub_issues", extra: { repositories: [world.web] } }),
      { board: null, name: "Issues" });
    const col = colOf(res.board_id, "Issue");
    const sub = db.value<string>("SELECT id FROM board WHERE parent_board_id = ?", String(res.board_id))!;
    const subCol = colOf(sub, "Issue");
    const items = rowsOf(String(res.board_id));
    const kids = rowsOf(sub);
    const byId = new Map(items.map((r) => [r.id, r.data[col]]));
    return { res, items: items.map((r) => r.data[col]), kids: kids.map((k) => [byId.get(k.parent_row_id!), k.data[subCol]]) };
  }

  it("offers 'Their sub-issues' and adds them as subitems, one level: a sub-issue that is also found as an issue comes in once", async () => {
    const { P, K1, K2, G, I } = tree();
    const { res, items, kids } = await importIssues(["Open", "Done"]);
    // P and I stay items. K1 and K2 are P's subitems. G is K1's sub-issue: K1 became a subitem, so G stays an item.
    expect(items.sort()).toEqual([P.node_id, G.node_id, I.node_id].sort());
    expect(kids.sort()).toEqual([[P.node_id, K1.node_id], [P.node_id, K2.node_id]].sort());
    expect([res.items, res.subitems]).toEqual([3, 2]);
  });

  it("a sub-issue outside the chosen statuses still comes in as a subitem", async () => {
    const { P, K1, K2, G, I } = tree();
    const { items, kids } = await importIssues(["Open"]);
    expect(items.sort()).toEqual([P.node_id, G.node_id, I.node_id].sort());
    expect(kids.map(([, k]) => k).sort()).toEqual([K1.node_id, K2.node_id].sort());
  });

  it("oneLevel: the rule alone", () => {
    const rec = (id: string, parent: string | null = null) => ({ id, display: id, status: null, version: null, deleted: false, fields: { parent_id: parent } });
    const main = [rec("A"), rec("B", "A"), rec("C", "B"), rec("D")];
    const kids = new Map([["A", [rec("B", "A"), rec("X", "A")]], ["B", [rec("C", "B")]], ["D", [rec("A", "D")]]]);
    // A is D's sub-issue here too: D stays an item, A becomes D's subitem, so B is an item and C B's subitem.
    imports.oneLevel(main, kids);
    expect(main.map((r) => r.id)).toEqual(["B", "D"]);
    expect([...kids].map(([p, l]) => [p, l.map((k) => k.id)])).toEqual([["B", ["C"]], ["D", ["A"]]]);
    // An item that the board has already is not a subitem too.
    const again = new Map([["D", [rec("A", "D")]]]);
    imports.oneLevel([rec("D")], again, new Set(["A"]));
    expect(again.get("D")).toEqual([]);
  });
});

describe("the registry's rule for subitems of the same kind (F5)", () => {
  class Kinds extends Provider {
    key = "f5test";
    label = "F5";
    entities = { Thing: new EntitySpec("Thing", "Thing", { fields: [], statuses: { Open: "blue" } }), Other: new EntitySpec("Other", "Other", { fields: [] }) };
    constructor(imp: ImportSpec[]) {
      super();
      this.imports = imp;
    }
  }
  const child = (entity: string, sameKind?: boolean) => ({ key: "kids", label: "Kids", entity, parentField: "parent", fields: [], ...(sameKind === undefined ? {} : { sameKind }) });

  it("every registered import still checks", () => {
    for (const p of [...PROVIDERS.values()]) expect(() => register(p), p.key).not.toThrow();
  });

  it("refuses subitems of the same kind without the flag, takes them with it, and refuses the flag on another kind", () => {
    const spec = (c: ReturnType<typeof child>) => [importSpec("things", "Things", "", "Thing", { children: [c] })];
    try {
      expect(() => register(new Kinds(spec(child("Thing"))))).toThrow(/subitems of Thing need another entity/);
      expect(() => register(new Kinds(spec(child("Thing", false))))).toThrow(/need another entity/);
      expect(() => register(new Kinds(spec(child("Thing", true))))).not.toThrow();
      expect(() => register(new Kinds(spec(child("Other", true))))).toThrow(/sameKind is only for subitems of Thing/);
      expect(() => register(new Kinds(spec(child("Other"))))).not.toThrow();
    } finally {
      PROVIDERS.delete("f5test");
    }
  });
});
