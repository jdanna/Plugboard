/** "Link GitHub" (github-integration-plan.md, section 4.12): a person proves that a GitHub account is theirs with the
 *  GitHub App's user authorization (PKCE and `state`; only `GET /user`, which needs no permission). No token is kept:
 *  the link holds the account's id and login (services/identities.ts).
 *
 *  Two ways, as for connections:
 *  - The server's app (hosted: `Entitlements.apps.github`). The server makes the authorization address and keeps the
 *    PKCE verifier (`edition.oauthApps.identityStart`). Its callback spends the code, reads `GET /user`, revokes the
 *    token, and sends the browser back with a one-time `grant`. The person's session then claims the account with it
 *    (`identityClaim`). Only the browser that came back has the grant, and only the person who started has the state.
 *  - Own app keys: a connected GitHub connection of this object with its own app. The browser comes back to this
 *    server's callback page with `code`. The server spends it with the verifier it kept, reads `GET /user` and revokes
 *    the token.
 *
 *  The state is `[<slug>~]<base64url JSON {k: "gh_link", u, n, e, s}>.<mac>`: it never names a connection, so a customer
 *  with cells finishes the link in its home (`/me/…` routes). The nonce and the way are in `_meta` `gh_link:<user>`.
 *  `s` is the tag of the browser session that started the link (api/deps.ts `sessionTag`): only that session finishes it.
 *
 *  `github_app_authorization` `revoked` (the person took the app's authorization back in GitHub) does not remove the
 *  link: that webhook names only the GitHub user, and neither the server nor a connection's webhook address knows
 *  which customer holds the link. The link stays until the person unlinks. */
import type { Ctx } from "../../ctx";
import { type RemoteLinkApp, edition } from "../../edition";
import type { IntegrationConnection, User } from "../../models";
import type { Actor } from "../../services/actor";
import { Invalid, NotFound } from "../../services/errors";
import * as identities from "../../services/identities";
import { tokenUrlsafe } from "../../services/validation";
import { IntegrationError, usesPlatformApp } from "../base";
import { checkStateSession, redirectUri, stateSession } from "../connections";
import * as crypto from "../crypto";
import { Api } from "../http";
import { getProvider } from "../registry";
import { GITHUB_HEADERS, githubBases } from "./index";

export const LINK_KIND = "gh_link";
const LINK_TTL = 600;
const metaKey = (userId: string) => `gh_link:${userId}`;

interface Pending {
  n: string;
  /** "platform", or the id of the connection whose app is used. */
  way: string;
  /** Own keys of a connection in another database (`edition.linkApps`): that object's name. */
  o?: string;
  /** Own keys: the PKCE verifier. */
  v?: string;
  e: number;
}

const encode = (data: Record<string, unknown>) => crypto.b64url(new TextEncoder().encode(JSON.stringify(data)));

async function challenge(verifier: string): Promise<string> {
  const subtle = (globalThis as unknown as { crypto: Crypto }).crypto.subtle;
  return crypto.b64url(new Uint8Array(await subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
}

/** A connected GitHub connection of this object with its own app keys, for the link of a person who belongs to its
 *  workspace (any one when `userId` is null). */
function ownConnection(ctx: Ctx, userId: string | null): IntegrationConnection | null {
  const list = ctx.db.all<IntegrationConnection>("integration_connection",
    `SELECT c.* FROM integration_connection c WHERE c.provider = 'github' AND c.status = 'connected'
       ${userId ? "AND c.workspace_id IN (SELECT workspace_id FROM workspace_member WHERE user_id = ?)" : ""} ORDER BY c.created_at, c.id`,
    ...(userId ? [userId] : []));
  return list.find((c) => !usesPlatformApp(c)) ?? null;
}

/** How this person can link GitHub here: "platform" (the server's app), "own" (a connection's own app), or null. */
export function linkWay(ctx: Ctx, userId: string): "platform" | "own" | null {
  if (edition.oauthApps?.identityStart && edition.oauthApps.app(ctx, "github")) return "platform";
  return ownConnection(ctx, userId) ? "own" : null;
}

/** The GitHub address where the person authorizes the app. A new start makes an earlier one stale. */
export async function startLink(ctx: Ctx, user: Pick<User, "id">, actor?: Pick<Actor, "session">): Promise<string> {
  let way: "platform" | "own" | "remote" | null = linkWay(ctx, user.id);
  const remote = way ? null : await remoteLinkApp(ctx, user.id);
  if (remote) way = "remote";
  if (!way) throw new Invalid("No GitHub app is set up here: an admin connects GitHub with the app's keys first");
  if (way === "platform" && !(await connected(ctx, user.id))) throw new Invalid("None of your workspaces is connected to GitHub: an admin connects GitHub first");
  // The browser session that starts the link must finish it (connections.ts `checkStateSession`).
  const session = linkSession(actor);
  const nonce = tokenUrlsafe(16);
  const e = Math.floor(Date.now() / 1000) + LINK_TTL;
  const payload = encode({ k: LINK_KIND, u: user.id, n: nonce, e, ...session });
  const signed = `${payload}.${await crypto.mac(ctx, payload)}`;
  let url: string;
  let pending: Pending;
  if (way === "platform") {
    const state = `${ctx.tenant.slug}~${signed}`;
    const answer = await askPlatform(ctx, () => edition.oauthApps!.identityStart!(ctx, "github", state));
    url = String(answer.authorize_url ?? "");
    if (!/^https:\/\//.test(url)) throw new IntegrationError("Plugboard's GitHub app gave no sign-in address");
    pending = { n: nonce, way: "platform", e };
  } else if (way === "remote" && remote) {
    // The connection is in another database (a workspace's cell): its client id and callback address come from there.
    const verifier = tokenUrlsafe(48);
    url = ownAuthorizeUrl(ctx, remote.client_id, remote.redirect_uri, signed, await challenge(verifier));
    pending = { n: nonce, way: remote.connection_id, o: remote.object, v: verifier, e };
  } else {
    const conn = ownConnection(ctx, user.id)!;
    const provider = getProvider("github");
    const api = await Api.open(ctx, conn, provider, { detached: true });
    const clientId = String(api.creds.client_id ?? "");
    if (!clientId) throw new Invalid("GitHub: the connection has no client ID");
    const verifier = tokenUrlsafe(48);
    const { web } = githubBases(ctx.env);
    url = `${web}/login/oauth/authorize?${new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri(ctx, conn), state: signed,
      code_challenge: await challenge(verifier), code_challenge_method: "S256", allow_signup: "false" })}`;
    pending = { n: nonce, way: conn.id, v: verifier, e };
  }
  ctx.db.setMeta(metaKey(user.id), pending);
  return url;
}

/** Whether a state is one of a link (the web app's callback page sends it here, not to the connections). */
export function isLinkState(state: string): boolean {
  const signed = state.slice(state.indexOf("~") + 1);
  try {
    const data = JSON.parse(new TextDecoder().decode(crypto.unb64url(signed.split(".")[0] ?? "")));
    return data?.k === LINK_KIND;
  } catch {
    return false;
  }
}

/** The browser came back: check the state (MAC, time, person, nonce), learn the account, and link it. */
export async function completeLink(ctx: Ctx, user: Pick<User, "id">, actor: Actor, state: string, code: string,
  params: Record<string, string>): Promise<identities.Link> {
  const stale = () => new Invalid("This GitHub link has expired or was already used: start again");
  let signed = state || "";
  const tilde = signed.indexOf("~");
  if (tilde >= 0) {
    if (signed.slice(0, tilde) !== ctx.tenant.slug) throw stale();
    signed = signed.slice(tilde + 1);
  }
  const dot = signed.indexOf(".");
  const payload = dot < 0 ? signed : signed.slice(0, dot);
  if (!payload || !crypto.sameText(dot < 0 ? "" : signed.slice(dot + 1), await crypto.mac(ctx, payload))) throw stale();
  let data: Record<string, any>;
  try {
    data = JSON.parse(new TextDecoder().decode(crypto.unb64url(payload)));
  } catch {
    throw stale();
  }
  if (data?.k !== LINK_KIND || (Math.trunc(Number(data.e)) || 0) < Date.now() / 1000) throw stale();
  if (data.u !== user.id) throw new Invalid("This GitHub link was started by someone else");
  checkLinkSession(data, actor);
  const pending = ctx.db.meta<Pending>(metaKey(user.id));
  if (!pending || !crypto.sameText(String(pending.n ?? ""), String(data.n ?? ""))) throw stale();
  // Spent now: two requests with the same state cannot both use it.
  ctx.db.run("DELETE FROM _meta WHERE key = ?", metaKey(user.id));
  if (params.error) throw new Invalid(params.error === "access_denied" ? "The GitHub sign-in was canceled" : `GitHub refused the link (${String(params.error).slice(0, 60)})`);
  let account: { id: string; login: string | null };
  if (pending.way === "platform") {
    const grant = String(params.grant ?? "");
    if (!grant) throw stale();
    // The platform kept a hash of the state with the grant: the claim sends the state, so a grant works only with it.
    const answer = await askPlatform(ctx, () => edition.oauthApps?.identityClaim?.(ctx, "github", grant, state));
    account = { id: String(answer.id ?? ""), login: typeof answer.login === "string" ? answer.login : null };
  } else if (pending.o) {
    if (!code) throw new Invalid("The GitHub sign-in was canceled");
    const apps = edition.linkApps?.(ctx);
    if (!apps) throw new NotFound("The GitHub connection of this link was removed: start again");
    account = await apps.account({ object: pending.o, connection_id: pending.way }, code, String(pending.v ?? ""));
  } else {
    account = await ownAccount(ctx, pending, code);
  }
  if (!/^\d{1,20}$/.test(account.id)) throw new IntegrationError("GitHub did not name the account");
  return identities.link(ctx, actor, user.id, "github", account.id, account.login);
}

/** Whether this person can link GitHub here or through a connection in another database (`edition.linkApps`). With
 *  the server's app, only when a workspace of the person has a connected GitHub connection: a link without one has no
 *  use. */
export async function canLink(ctx: Ctx, userId: string): Promise<boolean> {
  if (linkWay(ctx, userId) === "platform") return connected(ctx, userId);
  return linkWay(ctx, userId) !== null || (await remoteLinkApp(ctx, userId)) !== null;
}

/** In this database: a workspace of the person has a connected GitHub connection. */
export function hasConnection(ctx: Ctx, userId: string): boolean {
  return ctx.db.value(
    `SELECT 1 FROM integration_connection c WHERE c.provider = 'github' AND c.status = 'connected'
       AND c.workspace_id IN (SELECT workspace_id FROM workspace_member WHERE user_id = ?) LIMIT 1`, userId) !== undefined;
}

/** `hasConnection` here, else in another database of the customer (`edition.linkApps`). */
async function connected(ctx: Ctx, userId: string): Promise<boolean> {
  return hasConnection(ctx, userId) || (await edition.linkApps?.(ctx)?.connected(userId)) === true;
}

/** An own-keys connection in another database of the customer, for this person. */
async function remoteLinkApp(ctx: Ctx, userId: string): Promise<RemoteLinkApp | null> {
  const apps = edition.linkApps?.(ctx);
  return apps ? apps.find(userId) : null;
}

function ownAuthorizeUrl(ctx: Ctx, clientId: string, redirect: string, state: string, codeChallenge: string): string {
  const { web } = githubBases(ctx.env);
  return `${web}/login/oauth/authorize?${new URLSearchParams({ client_id: clientId, redirect_uri: redirect, state,
    code_challenge: codeChallenge, code_challenge_method: "S256", allow_signup: "false" })}`;
}

/** In the database that holds the connection: the app of an own-keys GitHub connection for this person's link (its
 *  client id and callback address), or null. */
export async function ownLinkApp(ctx: Ctx, userId: string): Promise<Omit<RemoteLinkApp, "object"> | null> {
  const conn = ownConnection(ctx, userId);
  if (!conn) return null;
  const api = await Api.open(ctx, conn, getProvider("github"), { detached: true });
  const clientId = String(api.creds.client_id ?? "");
  return clientId ? { connection_id: conn.id, client_id: clientId, redirect_uri: redirectUri(ctx, conn) } : null;
}

/** In the database that holds the connection: spend a link's code (`ownAccount`). */
export async function ownLinkAccount(ctx: Ctx, connectionId: string, code: string, verifier: string): Promise<{ id: string; login: string | null }> {
  return ownAccount(ctx, { n: "", way: connectionId, v: verifier, e: 0 }, code);
}

/** The browser session of a link's state: required (`stateSession`). */
function linkSession(actor: Pick<Actor, "session"> | undefined): { s?: string } {
  return stateSession({ session: actor?.session ?? null } as Actor, true);
}

/** A link finishes only in the browser session that started it. */
function checkLinkSession(data: Record<string, unknown>, actor: Actor): void {
  try {
    checkStateSession(data, actor, true);
  } catch {
    throw new Invalid("This GitHub link was started in another browser session: start again");
  }
}

/** Own keys: spend the code with the verifier, read `GET /user`, revoke the token. */
async function ownAccount(ctx: Ctx, pending: Pending, code: string): Promise<{ id: string; login: string | null }> {
  if (!code) throw new Invalid("The GitHub sign-in was canceled");
  const conn = ctx.db.get<IntegrationConnection>("integration_connection", pending.way);
  if (!conn || conn.provider !== "github") throw new NotFound("The GitHub connection of this link was removed: start again");
  const api = await Api.open(ctx, conn, getProvider("github"), { detached: true });
  const clientId = String(api.creds.client_id ?? ""), secret = String(api.creds.client_secret ?? "");
  const { api: base, web } = githubBases(ctx.env);
  const r = await api.request("POST", `${web}/login/oauth/access_token`, { auth: false,
    data: { client_id: clientId, client_secret: secret, code, redirect_uri: redirectUri(ctx, conn), code_verifier: String(pending.v ?? "") },
    headers: { "User-Agent": GITHUB_HEADERS["User-Agent"], Accept: "application/json" } });
  const body = (r.jsonOr({}) ?? {}) as Record<string, any>;
  const token = typeof body.access_token === "string" ? body.access_token : "";
  if (r.status >= 400 || !token) throw new Invalid(`GitHub refused the sign-in: ${String(body.error_description || body.error || `HTTP ${r.status}`).slice(0, 200)}`);
  try {
    const me = await api.request("GET", `${base}/user`, { auth: false, headers: { ...GITHUB_HEADERS, Authorization: `Bearer ${token}` } });
    const u = (me.jsonOr({}) ?? {}) as Record<string, any>;
    if (me.status >= 400) throw new IntegrationError(`GitHub did not name the account (HTTP ${me.status})`);
    return { id: String(u.id ?? ""), login: typeof u.login === "string" ? u.login : null };
  } finally {
    try {
      await api.request("DELETE", `${base}/applications/${encodeURIComponent(clientId)}/token`, { auth: false, json: { access_token: token },
        headers: { ...GITHUB_HEADERS, Authorization: `Basic ${btoa(`${clientId}:${secret}`)}` } });
    } catch (e) {
      if (!(e instanceof IntegrationError)) throw e;
    }
  }
}

/** A call to the server's app: its JSON answer, or an error for people. */
async function askPlatform(ctx: Ctx, call: () => Promise<Response | null> | undefined): Promise<Record<string, any>> {
  let r: Response | null | undefined;
  let text = "";
  try {
    r = await call();
    text = r ? await r.text() : "";
  } catch (e) {
    throw new IntegrationError(`Couldn't reach Plugboard's GitHub app: ${e instanceof Error ? e.name : "Error"}`);
  }
  if (!r) throw new IntegrationError("Plugboard's GitHub app is not set up on this server");
  let body: Record<string, any> = {};
  try {
    body = (JSON.parse(text) ?? {}) as Record<string, any>;
  } catch {
    body = {};
  }
  if (r.ok) return body;
  if (body.error === "grant_unknown") throw new Invalid("This GitHub link has expired or was already used: start again");
  if (body.error === "app_unavailable") throw new Invalid("Plugboard's GitHub app is not available for this organization now");
  if (body.error === "rate_limited") throw new Invalid("Too many requests for GitHub: try again in a minute");
  throw new IntegrationError(`Plugboard couldn't link the GitHub account (HTTP ${r.status})`);
}
