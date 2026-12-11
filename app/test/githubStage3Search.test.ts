/** The picker's search of repositories, workflow runs and releases (`Provider.searchLight`, stage3.ts `searchStage3`):
 *  repositories come from the connection's own list without a request; runs and releases are the newest of a few
 *  repositories, matched here; nothing is stored, and the pick reads the record. */
import { describe, expect, it } from "vitest";
import * as picker from "../src/integrations/picker";
import { ctx, db } from "./integrationBaselineWorld";
import { apiOf, calls, github, ready, reload, useWorld, world } from "./githubStage3World";

useWorld();

const stored = () => db.value<number>("SELECT count(*) FROM external_record");

describe("repositories", () => {
  it("come from the connection's list, without a request", async () => {
    const { gh, web, api } = world;
    const c = await ready();
    gh.log.length = 0;
    const all = await github().searchLight(await apiOf(c), "Repository", "", 20);
    expect(all!.map((h) => [h.name, h.url])).toEqual([[web, `${gh.webBase}/${web}`], [api, `${gh.webBase}/${api}`]]);
    expect((await github().searchLight(await apiOf(c), "Repository", "API", 20))!.map((h) => h.id)).toEqual([gh.repos.get(api)!.node_id]);
    expect(gh.log).toEqual([]);
    expect(stored()).toBe(0);
  });
});

describe("workflow runs", () => {
  it("finds the newest runs of the repositories, newest first, and the pick reads one whole", async () => {
    const { gh, web, api } = world;
    const c = await ready();
    gh.addWorkflow(web, "deploy.yml", "Deploy");
    const a = gh.addRun(web, { created_at: "2026-06-01T00:00:00Z", updated_at: "2026-06-01T00:05:00Z" });
    const b = gh.addRun(api, { status: "completed", conclusion: "failure", created_at: "2026-06-02T00:00:00Z", updated_at: "2026-06-02T00:05:00Z" });
    const d = gh.addRun(web, { file: "deploy.yml", branch: "release", created_at: "2026-06-03T00:00:00Z", updated_at: "2026-06-03T00:05:00Z" });
    gh.log.length = 0;
    const hits = (await github().searchLight(await apiOf(c), "WorkflowRun", "", 20))!;
    expect(hits.map((h) => h.id)).toEqual([d.node_id, b.node_id, a.node_id]);
    expect(hits.map((h) => h.status)).toEqual(["Succeeded", "Failed", "Succeeded"]);
    expect(hits[0].name).toBe(`${web} Deploy #1`);
    // One list for each repository, and no record read.
    expect(calls(/actions\/runs/)).toHaveLength(2);
    expect(calls(/Nodes$/)).toEqual([]);
    expect(stored()).toBe(0);
    const [rec] = await picker.pick(ctx(), reload(c), "WorkflowRun", [d.node_id]);
    expect(rec).toMatchObject({ external_id: d.node_id, display: hits[0].name });
  });

  it("matches words against the workflow, the branch and the status, and a repository's name chooses it", async () => {
    const { gh, web, api } = world;
    const c = await ready();
    gh.addWorkflow(web, "deploy.yml", "Deploy");
    gh.addRun(web);
    const dep = gh.addRun(web, { file: "deploy.yml", branch: "release" });
    const failed = gh.addRun(api, { conclusion: "failure" });
    const p = github();
    expect((await p.searchLight(await apiOf(c), "WorkflowRun", "deploy", 20))!.map((h) => h.id)).toEqual([dep.node_id]);
    expect((await p.searchLight(await apiOf(c), "WorkflowRun", "release", 20))!.map((h) => h.id)).toEqual([dep.node_id]);
    expect((await p.searchLight(await apiOf(c), "WorkflowRun", "failed", 20))!.map((h) => h.id)).toEqual([failed.node_id]);
    gh.log.length = 0;
    expect((await p.searchLight(await apiOf(c), "WorkflowRun", `${api} failed`, 20))!.map((h) => h.id)).toEqual([failed.node_id]);
    expect(calls(/actions\/runs/)).toHaveLength(1); // only the named repository
    expect((await p.searchLight(await apiOf(c), "WorkflowRun", "api", 20))!.map((h) => h.id)).toEqual([failed.node_id]);
  });

  it("without the Actions permission, says what to do", async () => {
    const c = await ready({ permissions: { issues: "write", metadata: "read" } });
    await expect(github().searchLight(await apiOf(c), "WorkflowRun", "", 20)).rejects.toThrow(/Actions/);
  });
});

describe("releases", () => {
  it("finds releases by name and tag", async () => {
    const { gh, web, api } = world;
    const c = await ready();
    const one = gh.addRelease(web, { name: "Spring", tag: "v1.0.0" });
    const two = gh.addRelease(api, { name: "Summer", tag: "v2.0.0", draft: true });
    const p = github();
    expect((await p.searchLight(await apiOf(c), "Release", "", 20))!.map((h) => h.id).sort()).toEqual([one.node_id, two.node_id].sort());
    expect((await p.searchLight(await apiOf(c), "Release", "v2", 20))!.map((h) => [h.id, h.status])).toEqual([[two.node_id, "Draft"]]);
    expect((await p.searchLight(await apiOf(c), "Release", "spring", 20))!.map((h) => h.name)).toEqual([`${web} Spring`]);
    expect(stored()).toBe(0);
  });
});
