/** A provider's webhook at the connection's own address (integrations/hooks.ts `receiveHook`, INTG-9): the order of
 *  checks (token, body size, signature, plan, hints), and the timestamp window of the Paddle and Scope signatures. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../src/integrations";
import * as crypto from "../src/integrations/crypto";
import { MAX_HOOK_BYTES, receiveHook } from "../src/integrations/hooks";
import { getProvider } from "../src/integrations/registry";
import type { IntegrationConnection } from "../src/models";
import { FakeGithub } from "./fakeGithub";
import { connection, ctx, db, fresh } from "./integrationBaselineWorld";

let gh: FakeGithub;
let conn: IntegrationConnection;
let token: string;
let inst: number;

const jobs = () => db.value<number>("SELECT COUNT(*) FROM job WHERE kind = 'integration_sync'");
const hintsOf = () => (db.get<IntegrationConnection>("integration_connection", conn.id)!.cursor as Record<string, unknown>).hints;
const request = (hook: { headers: Record<string, string>; body: string }, extra: Record<string, string> = {}) =>
  new Request(`https://t.example/api/integrations/hooks/${token}`, { method: "POST", headers: { ...hook.headers, ...extra }, body: hook.body });

beforeEach(async () => {
  fresh();
  gh = new FakeGithub();
  const r = gh.addRepo("acme/web");
  const org = gh.addInstallation({ id: 500, login: "acme", type: "Organization" }, ["acme/web"]);
  inst = org.id;
  vi.stubGlobal("fetch", gh.fetch);
  conn = connection("github", "GitHub", { installation_id: String(org.id), repos: [{ id: r.id, node_id: r.node_id, name: r.full_name }],
    repository_selection: "selected", permissions: org.permissions, client_id: gh.app.client_id, app_id: String(gh.app.id) });
  db.run("UPDATE integration_connection SET credentials = ? WHERE id = ?", await crypto.seal(ctx(), { webhook_secret: "whsec" }), conn.id);
  token = conn.webhook_token!;
});

afterEach(() => vi.unstubAllGlobals());

/** A webhook of an issue that the cache holds, so `hintsWanted` keeps it. */
async function cachedIssueHook() {
  const issue = gh.addIssue("acme/web", { title: "Bug" });
  db.insert("external_record", { connection_id: conn.id, entity: "Issue", external_id: issue.node_id, display: "Bug", fields: {}, fetched_at: "2026-01-01T00:00:00.000Z" });
  return { issue, hook: await gh.webhook(issue, "edited", inst, "whsec") };
}

describe("receiveHook (INTG-9)", () => {
  it("a signed webhook of a cached record keeps its hints and queues one sync", async () => {
    const { issue, hook } = await cachedIssueHook();
    expect(await receiveHook(ctx(), token, request(hook))).toEqual({ ok: true, queued: true });
    expect(hintsOf()).toMatchObject({ nodes: expect.arrayContaining([issue.node_id]), events: ["issues.edited"] });
    expect(jobs()).toBe(1);
    // PERF2-3: the sync waits a few seconds, so the webhooks of a burst share it.
    const runAt = Date.parse(db.value<string>("SELECT run_at FROM job WHERE kind = 'integration_sync'")!);
    expect(runAt - Date.now()).toBeGreaterThan(3_000);
    // A second webhook while the sync waits merges its hints and queues no second job.
    expect(await receiveHook(ctx(), token, request(await gh.webhook(issue, "labeled", inst, "whsec")))).toEqual({ ok: true, queued: false });
    expect(jobs()).toBe(1);
  });

  it("an unknown token is 404, and the body is not read", async () => {
    const { hook } = await cachedIssueHook();
    token = "ih_unknown";
    const req = request(hook);
    await expect(receiveHook(ctx(), token, req)).rejects.toMatchObject({ status: 404 });
    expect(req.bodyUsed).toBe(false);
    expect(jobs()).toBe(0);
  });

  it("a body over the limit is refused before the signature", async () => {
    const { hook } = await cachedIssueHook();
    const big = { headers: hook.headers, body: "x".repeat(MAX_HOOK_BYTES + 1) };
    await expect(receiveHook(ctx(), token, request(big))).rejects.toThrow(/Payload larger/);
    expect(jobs()).toBe(0);
  });

  it("a wrong signature is 403 and writes nothing", async () => {
    const { hook } = await cachedIssueHook();
    await expect(receiveHook(ctx(), token, request(hook, { "x-hub-signature-256": "sha256=" + "0".repeat(64) }))).rejects.toMatchObject({ status: 403 });
    expect(hintsOf()).toBeUndefined();
    expect(jobs()).toBe(0);
  });

  it("a connection that the plan paused keeps no hint and queues no sync", async () => {
    const { hook } = await cachedIssueHook();
    db.setMeta("entitlements", { plan: "standard", features: { integrations: true, integration_github: false } });
    expect(await receiveHook(ctx(), token, request(hook))).toEqual({ ok: true, queued: false });
    expect(hintsOf()).toBeUndefined();
    expect(jobs()).toBe(0);
  });

  it("a hint that hintsWanted drops writes no row and queues no job", async () => {
    const issue = gh.addIssue("acme/web", { title: "Nobody links it" });
    const before = db.writes;
    expect(await receiveHook(ctx(), token, request(await gh.webhook(issue, "edited", inst, "whsec")))).toEqual({ ok: true, queued: false });
    expect(db.writes).toBe(before);
    expect(hintsOf()).toBeUndefined();
    expect(jobs()).toBe(0);
  });

  it("a connection that is not connected queues nothing", async () => {
    const { hook } = await cachedIssueHook();
    db.run("UPDATE integration_connection SET status = 'needs_reauth' WHERE id = ?", conn.id);
    expect(await receiveHook(ctx(), token, request(hook))).toEqual({ ok: true, queued: false });
    expect(jobs()).toBe(0);
  });
});

async function hmacHex(secret: string, text: string): Promise<string> {
  return crypto.hex(await crypto.hmacSha256(secret, new TextEncoder().encode(text)));
}

describe("the timestamp window of the Paddle and Scope signatures (INTG-9)", () => {
  const body = '{"event_type":"transaction.paid"}';
  const bytes = new TextEncoder().encode(body);
  const now = () => Math.floor(Date.now() / 1000);

  it("Paddle: a fresh signature passes; one of an hour ago, a wrong one and a missing one fail", async () => {
    const p = getProvider("paddle");
    const header = async (ts: number) => ({ "paddle-signature": `ts=${ts};h1=${await hmacHex("pdl", `${ts}:${body}`)}` });
    expect(await p.verifyWebhook({ webhook_secret: "pdl" }, await header(now()), bytes)).toBe(true);
    expect(await p.verifyWebhook({ webhook_secret: "pdl" }, await header(now() - 3600), bytes)).toBe(false);
    expect(await p.verifyWebhook({ webhook_secret: "other" }, await header(now()), bytes)).toBe(false);
    expect(await p.verifyWebhook({ webhook_secret: "pdl" }, {}, bytes)).toBe(false);
  });

  it("Scope: a fresh signature passes; one of an hour ago and a wrong one fail", async () => {
    const p = getProvider("scope");
    const header = async (ts: number) => ({ "x-scope-signature": `t=${ts},v1=${await hmacHex("scp", `${ts}.${body}`)}` });
    const creds = { webhook: { secret: "scp" } };
    expect(await p.verifyWebhook(creds, await header(now()), bytes)).toBe(true);
    expect(await p.verifyWebhook(creds, await header(now() - 3600), bytes)).toBe(false);
    expect(await p.verifyWebhook({ webhook: { secret: "other" } }, await header(now()), bytes)).toBe(false);
  });
});
