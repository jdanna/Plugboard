/** The world of the stage 3 GitHub tests (github-integration-plan.md): the stage 3 fake (fakeGithubStage3.ts) as
 *  `fetch`, two repositories, an organization's installation, and a connection that is signed in already. */
import { afterEach, beforeAll, beforeEach, vi } from "vitest";
import "../src/automations";
import { runAutomation } from "../src/automations/engine";
import { edition } from "../src/edition";
import "../src/integrations";
import { type GitHub, readOnlyPermissions } from "../src/integrations/github";
import * as connections from "../src/integrations/connections";
import * as crypto from "../src/integrations/crypto";
import { getProvider } from "../src/integrations/registry";
import type { AutomationRun, ExternalRecord, IntegrationConnection } from "../src/models";
import { ROW_UPDATED, domainEvent } from "../src/services/events";
import { type FakeInstallation, appKeys } from "./fakeGithub";
import { FakeGithubStage3 } from "./fakeGithubStage3";
import { WS, admin, automation, connection, ctx, db, fresh } from "./integrationBaselineWorld";

export const world = {} as { gh: FakeGithubStage3; org: FakeInstallation; web: string; api: string; keys: Awaited<ReturnType<typeof appKeys>> };

export const github = () => getProvider("github") as GitHub;
export const reload = (c: IntegrationConnection) => db.get<IntegrationConnection>("integration_connection", c.id)!;
export const cached = (c: IntegrationConnection, rid: string) => db.one<ExternalRecord>("external_record",
  "SELECT * FROM external_record WHERE connection_id = ? AND external_id = ?", c.id, rid);
export const calls = (re: RegExp) => world.gh.log.filter((l) => re.test(`${l.method} ${l.path}${l.op ? ` ${l.op}` : ""}`));
export const bytes = (s: string) => new TextEncoder().encode(s);
export const apiOf = async (c: IntegrationConnection) => connections.api(ctx(), reload(c));

/** Installs the hooks of the world: call once at the top of a test file. `stage3`: the installation has Actions and
 *  Contents (read and write) from the start. */
export function useWorld(opts: { stage3?: boolean } = {}): void {
  beforeAll(async () => {
    world.keys = await appKeys();
  });
  beforeEach(() => {
    fresh();
    const gh = new FakeGithubStage3();
    gh.publicKey = world.keys.publicKey;
    gh.addUser("ana-gh", [{ id: 500, role: "admin" }]);
    world.gh = gh;
    world.web = gh.addRepo("acme/web").full_name;
    world.api = gh.addRepo("acme/api").full_name;
    world.org = gh.addInstallation({ id: 500, login: "acme", type: "Organization" }, [world.web, world.api]);
    if (opts.stage3 ?? true) gh.grant(world.org.id);
    vi.stubGlobal("fetch", gh.fetch);
  });
  afterEach(() => {
    edition.oauthApps = undefined;
    vi.unstubAllGlobals();
  });
}

/** A connection that is signed in already (no install flow), with a token made by the fake. Its permissions are the
 *  installation's of now; `settings` can replace them. */
export async function ready(settings: Record<string, unknown> = {}): Promise<IntegrationConnection> {
  const { gh, org, web, api } = world;
  const permissions = { ...org.permissions };
  const writable = [...github().accessOf(permissions)].filter((k) => k in github().entities || k in github().writeTargets).sort();
  const c = connection("github", "GitHub", { installation_id: String(org.id), repos: [web, api].map((n) => {
    const r = gh.repos.get(n)!;
    return { id: r.id, node_id: r.node_id, name: r.full_name };
  }), repository_selection: "selected", permissions, writable, client_id: gh.app.client_id, app_id: String(gh.app.id),
  installation_url: `${gh.webBase}/organizations/acme/settings/installations/${org.id}`, ...settings });
  const t = gh.mint(org.id, settings.read_only ? readOnlyPermissions(org.permissions) : null);
  db.run("UPDATE integration_connection SET credentials = ?, tokens = ?, cursor = ? WHERE id = ?",
    await crypto.seal(ctx(), { client_secret: gh.app.client_secret, private_key: world.keys.privatePem, webhook_secret: "whsec" }),
    await crypto.seal(ctx(), { access_token: t.token, expires_at: Math.floor(Date.parse(t.expires_at) / 1000) }),
    JSON.stringify({ start: new Date(Date.now() - 60_000).toISOString() }), c.id);
  return reload(c);
}

/** Runs the automation's steps on the item, as a change of the item would. */
export function runSteps(B: { id: string }, itemId: string, actions: Record<string, unknown>[]): Promise<AutomationRun> {
  return runAutomation(ctx(), automation(B as never, "A", { type: "row_updated" }, actions),
    domainEvent({ type: ROW_UPDATED, workspace_id: WS, board_id: B.id, row_id: itemId, actor: admin, data: { changes: [] } })) as Promise<AutomationRun>;
}

/** The webhook's hints as the provider reads them. */
export function hintsOf(hook: { headers: Record<string, string>; body: string }) {
  return github().webhookHints(hook.headers, bytes(hook.body))!;
}
