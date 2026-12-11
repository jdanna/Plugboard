/** GitHub stage 3 steps (github-integration-plan.md): start a workflow (the run's address in the run log, the run linked
 *  to the item, never started twice), create a draft release (never published; the "Workflows" case refused with a
 *  clear message), add a sub-issue (by the issue's database id), and the refusals while a permission is missing. */
import { describe, expect, it } from "vitest";
import { RunWorkflow } from "../src/integrations/github/actions3";
import type { Row } from "../src/models";
import { board, ctx, db, recordColumn, row } from "./integrationBaselineWorld";
import { apiOf, cached, calls, github, ready, runSteps, useWorld, world } from "./githubStage3World";

const item = (B: ReturnType<typeof board>, data: Record<string, unknown> = {}) => row(B, { [B.name_id]: "Ship @ana-gh #7", ...data }, { group_id: B.group_id });
const dispatches = () => calls(/^POST \/repos\/.*\/dispatches$/);
/** What the step wrote in the run log (after the entry of the conditions). */
const stepResult = (run: { log: Record<string, any>[] }) => run.log.find((l) => typeof l.action === "string")?.result;

describe("with the stage 3 permissions", () => {
  useWorld();

  describe("github.run_workflow", () => {
    it("starts the workflow with its inputs, puts the run's address in the run log and links the run", async () => {
      const { gh, web } = world;
      const c = await ready();
      gh.addWorkflow(web, "deploy.yml", "Deploy");
      const B = board("Releases");
      const runs = recordColumn(B, c, "WorkflowRun", "Run").id;
      const it1 = item(B);
      const run = await runSteps(B, it1.id, [{ type: "github.run_workflow", connection_id: c.id, repo: web, workflow: "deploy.yml", ref: "",
        inputs: "environment = staging\n# a note\nitem = {Name}", field_id: runs }]);
      expect(run.error).toBeNull();
      expect(gh.writes.filter((w) => /dispatches$/.test(w.path)).map((w) => w.body)).toEqual([{ ref: "main", inputs: { environment: "staging", item: "Ship @ana-gh #7" } }]);
      const started = gh.runs.at(-1)!;
      expect(stepResult(run)).toMatchObject({ repo: web, workflow: "deploy.yml", ref: "main", workflow_run_id: started.id,
        html_url: `${gh.webBase}/${web}/actions/runs/${started.id}`, run_url: `${gh.apiBase}/repos/${web}/actions/runs/${started.id}` });
      expect(db.get<Row>("row", it1.id)!.data[runs]).toBe(started.node_id);
      expect(cached(c, started.node_id)).toMatchObject({ status: "Queued" });
      expect(dispatches()).toHaveLength(1);
    });

    it("never sends the dispatch twice: not after a 502, not after a lost answer", async () => {
      const { gh, web } = world;
      const c = await ready();
      gh.addWorkflow(web, "ci.yml");
      const B = board("B");
      const it1 = item(B);
      const step = { type: "github.run_workflow", connection_id: c.id, repo: web, workflow: "ci.yml", ref: "main" };
      gh.faults.push([/dispatches$/, () => new Response(JSON.stringify({ message: "Server Error" }), { status: 502 })]);
      const r1 = await runSteps(B, it1.id, [step]);
      expect(r1.error).toMatch(/GitHub/);
      expect(dispatches()).toHaveLength(1);
      gh.faults.push([/dispatches$/, () => {
        throw new TypeError("fetch failed");
      }]);
      const r2 = await runSteps(B, it1.id, [step]);
      expect(r2.error).toMatch(/may or may not have been made/);
      expect(dispatches()).toHaveLength(2);
      expect(gh.runs).toHaveLength(0);
    });

    it("refuses more than 25 inputs when the step is saved, and explains a workflow without a workflow_dispatch trigger", async () => {
      const lines = Array.from({ length: 26 }, (_, n) => `k${n} = v`).join("\n");
      expect(() => RunWorkflow.validate({ connection_id: "x", repo: "a/b", workflow: "ci.yml", inputs: lines })).toThrow(/at most 25 inputs/);
      expect(() => RunWorkflow.validate({ connection_id: "x", repo: "a/b", workflow: "ci.yml", inputs: "not a line" })).toThrow(/not 'name = value'/);
      const { gh, web } = world;
      const c = await ready();
      gh.addWorkflow(web, "nightly.yml", "Nightly", false);
      const B = board("B");
      const r = await runSteps(B, item(B).id, [{ type: "github.run_workflow", connection_id: c.id, repo: web, workflow: "nightly.yml" }]);
      expect(r.error).toMatch(/workflow_dispatch trigger/);
    });
  });

  describe("github.create_release", () => {
    it("creates a draft only, with escaped values in the notes, and links it", async () => {
      const { gh, api } = world;
      const c = await ready();
      const B = board("B");
      const rels = recordColumn(B, c, "Release", "Release").id;
      const it1 = item(B);
      const r = await runSteps(B, it1.id, [{ type: "github.create_release", connection_id: c.id, repo: api, tag: "v4.2.0", target: "main", name: "Release {Name}",
        notes: "**Shipped:** {Name}", field_id: rels }]);
      expect(r.error).toBeNull();
      const sent = gh.writes.find((w) => /\/releases$/.test(w.path))!.body;
      expect(sent).toMatchObject({ tag_name: "v4.2.0", target_commitish: "main", draft: true, body: "**Shipped:** Ship @​ana-gh #​7" });
      const rel = gh.releases.at(-1)!;
      expect(rel.draft).toBe(true);
      expect(db.get<Row>("row", it1.id)!.data[rels]).toBe(rel.node_id);
      expect(cached(c, rel.node_id)?.status).toBe("Draft");
      expect(stepResult(r)).toMatchObject({ draft: true, tag: "v4.2.0" });
    });

    it("the generic step that creates a release record makes a draft too", async () => {
      const { gh, api } = world;
      const c = await ready();
      const p = github();
      const made = await p.create(await apiOf(c), "Release", { repo: api, tag: "v5.0.0", name: "Five", draft: false }, []);
      expect(made.status).toBe("Draft");
      expect(gh.writes.at(-1)!.body).toMatchObject({ tag_name: "v5.0.0", draft: true });
    });

    it("a target that changes workflow files: GitHub asks for the Workflows permission, and the step says so", async () => {
      const { gh, api } = world;
      const c = await ready();
      gh.workflowTargets.add("ci-change");
      const B = board("B");
      const r = await runSteps(B, item(B).id, [{ type: "github.create_release", connection_id: c.id, repo: api, tag: "v6.0.0", target: "ci-change" }]);
      expect(r.error).toMatch(/“Workflows” permission.*Plugboard does not ask for that permission/);
      expect(gh.releases).toHaveLength(0);
    });
  });

  describe("github.add_sub_issue", () => {
    it("makes the item's issue a sub-issue of another, by the issue's database id, and reads both again", async () => {
      const { gh, web } = world;
      const c = await ready();
      const parent = gh.addIssue(web, { title: "Epic" });
      const child = gh.addIssue(web, { title: "Part" });
      const B = board("B");
      const col = recordColumn(B, c, "Issue", "Issue").id;
      const it1 = item(B, { [col]: child.node_id });
      const r = await runSteps(B, it1.id, [{ type: "github.add_sub_issue", field_id: col, role: "child", other: `#${parent.number}` }]);
      expect(r.error).toBeNull();
      expect(gh.writes.at(-1)).toMatchObject({ path: `/repos/${web}/issues/${parent.number}/sub_issues`, body: { sub_issue_id: child.id } });
      expect(child.id).not.toBe(child.number);
      expect(cached(c, child.node_id)?.fields).toMatchObject({ parent_id: parent.node_id });
      expect(cached(c, parent.node_id)?.fields).toMatchObject({ sub_issues_total: 1 });
      expect(stepResult(r)).toEqual({ parent: `${web}#${parent.number}`, sub_issue: `${web}#${child.number}` });
    });

    it("the item's issue as the parent; an issue cannot be its own sub-issue", async () => {
      const { gh, web, api } = world;
      const c = await ready();
      const parent = gh.addIssue(web, { title: "Epic" });
      const other = gh.addIssue(api, { title: "In api" });
      const B = board("B");
      const col = recordColumn(B, c, "Issue", "Issue").id;
      const it1 = item(B, { [col]: parent.node_id });
      expect((await runSteps(B, it1.id, [{ type: "github.add_sub_issue", field_id: col, role: "parent", other: `${api}#${other.number}` }])).error).toBeNull();
      expect(gh.parents.get(other.node_id)).toBe(parent.node_id);
      const self = await runSteps(B, it1.id, [{ type: "github.add_sub_issue", field_id: col, other: `#${parent.number}` }]);
      expect(self.error).toMatch(/cannot be its own sub-issue/);
    });
  });
});

describe("without the stage 3 permissions", () => {
  useWorld({ stage3: false });

  it("starting a workflow and creating a release are refused with the approval message, before any request", async () => {
    const { gh, web } = world;
    const c = await ready();
    gh.addWorkflow(web, "ci.yml");
    const B = board("B");
    const before = gh.log.length;
    const r1 = await runSteps(B, item(B).id, [{ type: "github.run_workflow", connection_id: c.id, repo: web, workflow: "ci.yml" }]);
    expect(r1.error).toMatch(/may not start workflows\. An owner of the GitHub account must approve the new permissions \(Actions: read and write\)/);
    const r2 = await runSteps(B, item(B).id, [{ type: "github.create_release", connection_id: c.id, repo: web, tag: "v1" }]);
    expect(r2.error).toMatch(/may not create releases.*\(Contents: read and write\)/);
    expect(gh.log.slice(before).filter((l) => l.method !== "GET" && l.path !== "/graphql")).toEqual([]);
    expect(gh.runs).toHaveLength(0);
  });

  it("adding a sub-issue without Issues write is refused with the approval message", async () => {
    const { gh, web, org } = world;
    org.permissions.issues = "read";
    const c = await ready({ writable: ["Issue"] }); // as kept before the installation lost the permission
    const a = gh.addIssue(web), b = gh.addIssue(web);
    const B = board("B");
    const col = recordColumn(B, c, "Issue", "Issue").id;
    const r = await runSteps(B, item(B, { [col]: a.node_id }).id, [{ type: "github.add_sub_issue", field_id: col, other: `#${b.number}` }]);
    expect(r.error).toMatch(/may not change issues.*\(Issues: read and write\)/);
    expect(gh.parents.size).toBe(0);
    void ctx;
  });
});
