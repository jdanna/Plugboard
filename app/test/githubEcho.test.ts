/** A GitHub step's own write must not come back as news. The step keeps the record as GitHub answered (`remember`,
 *  `sync.written`); the webhook of the same change then reads the same record, and the sync finds nothing new: no
 *  `record.changed` event, no run of an automation on it. A change made in GitHub itself still is news. (The pattern of
 *  syncCache.test.ts, with the real provider and the fake GitHub.) */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import "../src/automations";
import { runAutomation } from "../src/automations/engine";
import "../src/integrations";
import type { GitHub } from "../src/integrations/github";
import * as crypto from "../src/integrations/crypto";
import { getProvider } from "../src/integrations/registry";
import * as sync from "../src/integrations/sync";
import type { IntegrationConnection } from "../src/models";
import { ROW_UPDATED, domainEvent } from "../src/services/events";
import { FakeGithub, appKeys } from "./fakeGithub";
import { WS, admin, automation, board, connection, ctx, db, fresh, recordColumn, row } from "./integrationBaselineWorld";

let gh: FakeGithub;
let keys: Awaited<ReturnType<typeof appKeys>>;
const github = () => getProvider("github") as GitHub;
const reload = (c: IntegrationConnection) => db.get<IntegrationConnection>("integration_connection", c.id)!;
/** The `record.changed` events the sync queued for the automations of the boards (`run_automations` jobs). */
const events = () => db.raw<{ payload: string }>("SELECT payload FROM job WHERE kind = 'run_automations'")
  .map((j) => JSON.parse(j.payload).event).filter((e) => e?.type === "record.changed");

beforeAll(async () => {
  keys = await appKeys();
});

beforeEach(() => {
  fresh();
  gh = new FakeGithub();
  gh.publicKey = keys.publicKey;
  vi.stubGlobal("fetch", gh.fetch);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function world() {
  const repo = gh.addRepo("acme/web");
  const inst = gh.addInstallation({ id: 500, login: "acme", type: "Organization" }, [repo.full_name]);
  const c = connection("github", "GitHub", { installation_id: String(inst.id), repos: [{ id: repo.id, node_id: repo.node_id, name: repo.full_name }],
    client_id: gh.app.client_id, app_id: String(gh.app.id) });
  const t = gh.mint(inst.id);
  db.run("UPDATE integration_connection SET credentials = ?, tokens = ?, cursor = ? WHERE id = ?",
    await crypto.seal(ctx(), { client_secret: gh.app.client_secret, private_key: keys.privatePem, webhook_secret: "whsec" }),
    await crypto.seal(ctx(), { access_token: t.token, expires_at: Math.floor(Date.parse(t.expires_at) / 1000) }),
    JSON.stringify({ start: new Date(Date.now() - 60_000).toISOString() }), c.id);
  const B = board("Tasks");
  const col = recordColumn(B, c, "Issue", "Issue").id;
  const issue = gh.addIssue(repo.full_name, { title: "Fix it", labels: ["bug"] });
  const item = row(B, { [B.name_id]: "Task", [col]: issue.node_id }, { group_id: B.group_id });
  // An automation on every change of the record: it must not run for the step's own write.
  const watcher = automation(B, "On change", { type: "github.record_changed", field_id: col, event: "any" }, [{ type: "set_field", field_id: B.name_id, value: "changed" }]);
  // The first round reads the linked record and its repository, as the webhook of its creation would.
  sync.addHints(ctx(), reload(c), { nodes: [issue.node_id, repo.node_id], events: ["issues.opened"] });
  await sync.sync(ctx(), reload(c), github());
  db.run("DELETE FROM job");
  const step = (actions: Record<string, unknown>[]) => runAutomation(ctx(), automation(B, "Step", { type: "row_updated" }, actions),
    domainEvent({ type: ROW_UPDATED, workspace_id: WS, board_id: B.id, row_id: item.id, actor: admin, data: { changes: [] } }));
  const hook = async (action: string) => {
    const h = await gh.webhook(issue, action, inst.id, "whsec");
    sync.addHints(ctx(), reload(c), github().webhookHints(h.headers, new TextEncoder().encode(h.body)));
    return sync.sync(ctx(), reload(c), github());
  };
  const runs = () => db.value<number>("SELECT COUNT(*) FROM automation_run WHERE automation_id = ?", watcher);
  return { c, col, issue, step, hook, runs };
}

describe("a step's write, then its webhook", () => {
  for (const [name, actions, action] of [
    ["github.labels", [{ type: "github.labels", action: "add", labels: "urgent" }], "labeled"],
    ["github.set_state", [{ type: "github.set_state", state: "close", reason: "completed" }], "closed"],
    ["github.comment", [{ type: "github.comment", body: "Done" }], "edited"],
    ["record_update", [{ type: "github.record_update", values: { title: "New title" } }], "edited"],
  ] as const) {
    it(`${name}: the webhook of the same change is no news`, async () => {
      const w = await world();
      const r = await w.step(actions.map((a) => ({ ...a, field_id: w.col })));
      expect(r.error).toBeNull();
      db.run("DELETE FROM job");
      // The issue is no news. Its repository can be (closing an issue changes its count of open issues): no row links it.
      expect((await w.hook(action)).filter((x) => x.entity === "Issue")).toEqual([]);
      expect(events()).toEqual([]);
      expect(w.runs()).toBe(0);
    });
  }

  it("a change made in GitHub itself is news", async () => {
    const w = await world();
    gh.edit(w.issue, { title: "Renamed in GitHub" });
    const changed = await w.hook("edited");
    expect(changed.filter((x) => x.entity === "Issue").map((x) => x.rec.display)).toEqual(["acme/web#1 Renamed in GitHub"]);
    expect(events()).toHaveLength(1);
  });
});
