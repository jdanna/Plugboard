/** "Create the GitHub App for me" (github-integration-plan.md, section 4.4, stage 2; facts item 22): GitHub's manifest
 *  flow makes an admin's own GitHub App with the right settings, in place of the steps of `setupHelp`.
 *
 *  1. `startManifest`: the browser posts a form with the field `manifest` (JSON) to
 *     `https://github.com/settings/apps/new?state=…` (a personal app) or `…/organizations/<org>/settings/apps/new?state=…`.
 *     The manifest names the app, this server's callback page (`redirect_url` and `callback_urls`, no `setup_url`:
 *     GitHub does not allow both with `request_oauth_on_install`), the hook address of the connection to come, the
 *     permissions of stages 1 and 2, and only the events that an app can subscribe to.
 *  2. GitHub creates the app and sends the browser to `redirect_url?code=…&state=…`. The callback page posts both here.
 *  3. `completeManifest`: `POST /app-manifests/{code}/conversions` (no authentication; within one hour) gives the app's
 *     id, slug, client id and secret, webhook secret and private key. The key is stored as PKCS#8. The connection is
 *     made with these keys, sealed as any own keys, and with the hook token that the manifest named. The browser then
 *     installs the app (the usual sign-in of the connection).
 *
 *  State: `<base64url JSON {k: "gh_manifest", w, u, n, e, s}>.<mac>`; the nonce, the name and the hook token are in `_meta`
 *  `gh_manifest:<nonce>`, spent once. `s` is the tag of the browser session that started the setup: only that session
 *  finishes it. The callback page posts the state to `POST /integrations/github/manifest/complete`; the route reads the
 *  workspace from the state after it checks the MAC (`verifiedManifestWorkspace`), and with cells the home finds the
 *  workspace's cell from the state (saas/cells/forward.ts `bodyTarget`). */
import type { Ctx } from "../../ctx";
import type { IntegrationConnection } from "../../models";
import type { Actor } from "../../services/actor";
import { Invalid } from "../../services/errors";
import { tokenUrlsafe } from "../../services/validation";
import { IntegrationError } from "../base";
import * as connections from "../connections";
import * as crypto from "../crypto";
import { GITHUB_HEADERS, githubBases } from "./index";
import { pemToPkcs8 } from "./jwt";

export const MANIFEST_KIND = "gh_manifest";
/** GitHub's limit for the whole flow. */
const MANIFEST_TTL = 3600;
const metaKey = (nonce: string) => `gh_manifest:${nonce}`;

/** What the app may do: the same permissions as the hosted app's setup checklist (platform/src/integrations/github.ts
 *  `GITHUB_PERMISSIONS`; test/saas/githubManifestChecklist.test.ts compares them). Stages 1 and 2: issues, pull requests
 *  and their reviews, milestones, checks, statuses. Stage 3: Actions (workflow runs, start a workflow) and Contents
 *  (draft releases). Never "Workflows" (`workflows`): Plugboard never changes workflow files. */
export const MANIFEST_PERMISSIONS: Record<string, string> = {
  issues: "write", pull_requests: "write", metadata: "read", checks: "read", statuses: "read", actions: "write", contents: "write",
};
/** The events it subscribes to: the same as the checklist's `GITHUB_EVENTS`. `installation`, `installation_repositories`
 *  and `github_app_authorization` come to every app and cannot be named here (facts item 15). */
export const MANIFEST_EVENTS = ["issues", "pull_request", "pull_request_review", "milestone", "check_suite", "status", "workflow_run", "release",
  "sub_issues"];

interface Pending {
  w: string;
  u: string | null;
  name: string;
  hook: string;
  org: string | null;
  usable_by?: string;
  read_only?: boolean;
  e: number;
  /** The name of the app in the manifest, for the message after a failed conversion. */
  app?: string;
  /** A conversion was tried and got no answer, or a server error: GitHub may hold the app already. */
  tried?: boolean;
}

/** Deletes the setups whose time is over (`e`): a person who closes GitHub's page leaves one. */
function dropExpired(ctx: Ctx, now = Math.floor(Date.now() / 1000)): void {
  ctx.db.run(`DELETE FROM _meta WHERE key >= 'gh_manifest:' AND key < 'gh_manifest;'
    AND COALESCE(CASE WHEN json_valid(value) THEN json_extract(value, '$.e') END, 0) < ?`, now);
}

const encode = (data: Record<string, unknown>) => crypto.b64url(new TextEncoder().encode(JSON.stringify(data)));
const ORG = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

/** The form that the browser posts to GitHub. */
export async function startManifest(ctx: Ctx, workspaceId: string, actor: Actor,
  opts: { app_name?: string | null; organization?: string | null; name?: string | null; usable_by?: string; read_only?: boolean }): Promise<{ action_url: string; manifest: string }> {
  connections.requirePlan(ctx, "github");
  const org = String(opts.organization ?? "").trim().replace(/^@/, "") || null;
  if (org && !ORG.test(org)) throw new Invalid("Organization: use the organization's name from its GitHub address");
  const origin = ctx.tenant.origin.replace(/\/+$/, "");
  if (!/^https?:\/\//.test(origin)) throw new Invalid("This server has no public address (PUBLIC_URL)");
  // GitHub App names are unique on GitHub and at most 34 characters.
  const appName = (String(opts.app_name ?? "").trim() || `Plugboard ${new URL(origin).hostname}`).slice(0, 34);
  const nonce = tokenUrlsafe(16);
  const hook = "ih_" + tokenUrlsafe(24);
  const e = Math.floor(Date.now() / 1000) + MANIFEST_TTL;
  // The browser session that starts the setup must finish it (connections.ts `checkStateSession`).
  const payload = encode({ k: MANIFEST_KIND, w: workspaceId, u: actor.user_id ?? null, n: nonce, e, ...connections.stateSession(actor, true) });
  const state = `${payload}.${await crypto.mac(ctx, payload)}`;
  const pending: Pending = { w: workspaceId, u: actor.user_id ?? null, name: String(opts.name ?? "").trim().slice(0, 200) || "GitHub", hook, org,
    ...(opts.usable_by ? { usable_by: opts.usable_by } : {}), ...(opts.read_only !== undefined ? { read_only: Boolean(opts.read_only) } : {}), e, app: appName };
  ctx.db.tx(() => {
    dropExpired(ctx);
    ctx.db.setMeta(metaKey(nonce), pending);
  });
  const callback = `${origin}/integrations/callback`;
  const manifest = {
    name: appName,
    url: origin,
    description: "Links this Plugboard organization to GitHub issues and pull requests.",
    public: false,
    hook_attributes: { url: `${origin}/api/integrations/hooks/${hook}`, active: true },
    redirect_url: callback,
    callback_urls: [callback],
    request_oauth_on_install: true,
    default_permissions: MANIFEST_PERMISSIONS,
    default_events: MANIFEST_EVENTS,
  };
  const { web } = githubBases(ctx.env);
  const where = org ? `${web}/organizations/${encodeURIComponent(org)}/settings/apps/new` : `${web}/settings/apps/new`;
  return { action_url: `${where}?${new URLSearchParams({ state })}`, manifest: JSON.stringify(manifest) };
}

/** The workspace of a manifest state whose MAC is right, or null. The route of the callback page reads the workspace
 *  only from here: never from the browser. */
export async function verifiedManifestWorkspace(ctx: Ctx, state: string): Promise<string | null> {
  const dot = String(state ?? "").indexOf(".");
  if (dot < 0) return null;
  const payload = state.slice(0, dot);
  if (!payload || !crypto.sameText(state.slice(dot + 1), await crypto.mac(ctx, payload))) return null;
  const w = manifestWorkspace(state);
  return w && UUID.test(w) ? w : null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The workspace that a manifest state names, or null (any other state). For the callback page. */
export function manifestWorkspace(state: string): string | null {
  try {
    const data = JSON.parse(new TextDecoder().decode(crypto.unb64url(String(state ?? "").split(".")[0] ?? "")));
    return data?.k === MANIFEST_KIND && typeof data.w === "string" ? data.w : null;
  } catch {
    return null;
  }
}

/** A key in PKCS#8 PEM. */
function pkcs8Pem(pem: string): string {
  const der = pemToPkcs8(pem);
  let s = "";
  for (let i = 0; i < der.length; i += 0x8000) s += String.fromCharCode(...der.subarray(i, i + 0x8000));
  const b64 = btoa(s).replace(/(.{64})/g, "$1\n").trim();
  return `-----BEGIN PRIVATE KEY-----\n${b64}\n-----END PRIVATE KEY-----`;
}

/** GitHub came back with the code: make the app's keys into a connection. Returns it and the address that installs the
 *  app. */
export async function completeManifest(ctx: Ctx, workspaceId: string, actor: Actor, state: string, code: string):
  Promise<{ connection: IntegrationConnection; authorize_url: string | null }> {
  const stale = () => new Invalid("This GitHub app setup has expired or was already used: start again");
  const dot = String(state ?? "").indexOf(".");
  if (dot < 0) throw stale();
  const payload = state.slice(0, dot);
  if (!crypto.sameText(state.slice(dot + 1), await crypto.mac(ctx, payload))) throw stale();
  let data: Record<string, any>;
  try {
    data = JSON.parse(new TextDecoder().decode(crypto.unb64url(payload)));
  } catch {
    throw stale();
  }
  if (data?.k !== MANIFEST_KIND || data.w !== workspaceId || (Math.trunc(Number(data.e)) || 0) < Date.now() / 1000) throw stale();
  if ((data.u ?? null) !== (actor.user_id ?? null)) throw new Invalid("This GitHub app setup was started by someone else");
  try {
    connections.checkStateSession(data, actor, true);
  } catch {
    throw new Invalid("This GitHub app setup was started in another browser session: start again");
  }
  const key = metaKey(String(data.n ?? ""));
  const pending = ctx.db.meta<Pending>(key);
  if (!pending || pending.w !== workspaceId) throw stale();
  ctx.db.run("DELETE FROM _meta WHERE key = ?", key); // spent: a second request with the same state finds nothing
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(String(code ?? ""))) throw new Invalid("GitHub did not send the code of the new app");

  const { api } = githubBases(ctx.env);
  const appName = pending.app ? `“${pending.app}”` : "the new app";
  /** No answer or a server error: GitHub may have made the app, or not. The setup stays for one more try of the same
   *  page within its time, and the message names the app that GitHub can hold (INTG-8). */
  const unsure = (why: string): IntegrationError => {
    if (pending.e > Date.now() / 1000) ctx.db.setMeta(key, { ...pending, tried: true });
    return new IntegrationError(`${why}. Try again. If it fails again, GitHub can hold ${appName} without a connection here: ` +
      "delete it in GitHub (Settings → Developer settings → GitHub Apps), then start again");
  };
  let r: Response;
  try {
    r = await fetch(`${api}/app-manifests/${encodeURIComponent(code)}/conversions`, { method: "POST", headers: GITHUB_HEADERS });
  } catch (e) {
    throw unsure(`Couldn't reach GitHub (${e instanceof Error ? e.name : "Error"})`);
  }
  let app: Record<string, any> = {};
  try {
    app = (await r.json()) as Record<string, any>;
  } catch {
    app = {};
  }
  if (r.status >= 500) throw unsure(`GitHub did not give the new app's keys (HTTP ${r.status})`);
  if (r.status !== 201 && r.status !== 200) {
    throw new IntegrationError(r.status === 404 || r.status === 422
      ? `GitHub refused the new app's code (it is used or older than an hour): start again${pending.tried
        ? `. An earlier try got no answer, so GitHub can hold ${appName} without a connection here: delete it in GitHub (Settings → Developer settings → GitHub Apps)` : ""}`
      : `GitHub did not give the new app's keys (HTTP ${r.status})`);
  }
  const creds = {
    app_id: String(app.id ?? ""), app_slug: String(app.slug ?? ""), client_id: String(app.client_id ?? ""),
    client_secret: String(app.client_secret ?? ""), webhook_secret: String(app.webhook_secret ?? ""),
    private_key: pkcs8Pem(String(app.pem ?? "")),
  };
  if (!/^\d+$/.test(creds.app_id) || !creds.app_slug || !creds.client_id || !creds.client_secret) {
    throw new IntegrationError("GitHub's answer did not hold the new app's keys");
  }
  const settings = { ...(pending.usable_by ? { usable_by: pending.usable_by } : {}), ...(pending.read_only !== undefined ? { read_only: pending.read_only } : {}) };
  const conn = await connections.create(ctx, workspaceId, "github", pending.name, creds, settings, actor);
  // The manifest named this hook address: GitHub sends the app's webhooks there.
  ctx.db.tx(() => ctx.db.run("UPDATE integration_connection SET webhook_token = ? WHERE id = ?", pending.hook, conn.id));
  conn.webhook_token = pending.hook;
  return { connection: conn, authorize_url: await connections.authorizeUrl(ctx, conn, actor) };
}
