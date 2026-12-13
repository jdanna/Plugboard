/** api/routes/workspaces.py, mounted at /api/v1: the signed-in account (/me, profile, avatar, preferences), workspaces,
 *  their members and per-member access, and the workspace search. */
import { Hono, type Context } from "hono";
import { z } from "zod";
import { PASSWORD_REQUIRED, hasPassword } from "../../auth/auth";
import { giveGrant } from "../../auth/passkeyGrant";
import { r2Key } from "../../storage";
import { edition } from "../../edition";
import type { Ctx } from "../../ctx";
import { ids, nowIso } from "../../db/sql";
import { type Board, type Folder, type User, type View, type Workspace, type WorkspaceMember, isPrivate } from "../../models";
import * as appearance from "../../services/appearance";
import * as audit from "../../services/audit";
import { Visibility, memberAccess, normalizeAccess, requireWorkspace, scopeOf, setAccess } from "../../services/access";
import type { Actor } from "../../services/actor";
import * as authAdmin from "../../services/authAdmin";
import { Conflict, Forbidden, Invalid, NotFound } from "../../services/errors";
import { checkWorkspaces } from "../../services/entitlements";
import { DataGraph } from "../../services/graph";
import { MAX_WORKSPACE_NAME, ROLES, cleanDisplayName, isSuperadmin } from "../../services/instance";
import * as mail from "../../services/mail";
import { forgetMemberships, requireMember } from "../../services/memberships";
import * as nav from "../../services/nav";
import * as notifications from "../../services/notifications";
import * as ratelimit from "../../services/ratelimit";
import { searchTitles } from "../../services/search";
import * as startPages from "../../services/startPages";
import { containsSql } from "../../services/validation";
import { addMember, createWorkspace, ensureMembership } from "../../services/workspaces";
import type { HonoEnv } from "../app";
import { accountUser, actorOf, currentUser, largeBodyTurn, parseCookies, sessionFromCookie } from "../deps";
import { boardSummary, members, userDict, workspaceOut } from "../serializers";
import { body, query, uuidParam } from "../validate";
import { sendInvite } from "./invites";
import { closeLocal } from "../../services/sockets";
import { handOver, holderFor } from "../../services/handOver";
import { invalidateNames } from "../../services/computed";

export const router = new Hono<HonoEnv>();
type C = Context<HonoEnv>;

router.get("/me", (c) => {
  const ctx = c.get("ctx");
  const { user, actor } = currentUser(c);
  ctx.db.tx(() => ensureMembership(ctx, user));
  const scope = actor.workspace_scope;
  const rows = ctx.db.raw<Workspace & { role: string }>(
    `SELECT w.*, m.role FROM workspace w JOIN workspace_member m ON m.workspace_id = w.id
     WHERE m.user_id = ? ${scope ? "AND w.id = ?" : ""} ORDER BY w.created_at`, ...(scope ? [user.id, scope] : [user.id]));
  const members = new Map(ctx.db.all<WorkspaceMember>("workspace_member", "SELECT * FROM workspace_member WHERE user_id = ?", user.id).map((m) => [m.workspace_id, m]));
  return c.json({
    user: userDict(user),
    auth: actor.type,
    superadmin: isSuperadmin(ctx, user.id),
    // What the web app offers: a self-hosted server has its own backups; the hosted service has billing.
    edition: ctx.env.MODE === "selfhost" ? "selfhost" : "hosted",
    appearance: appearance.get(ctx, user.id),
    // Two-step verification with an authenticator app (TOTP) is on for this person (Settings → Account → Security).
    two_factor: !!user.twoFactorEnabled,
    workspaces: rows.map((w) => ({ ...workspaceOut(w), role: w.role, start_page: startPages.get(ctx, members.get(w.id)!, actor) })),
    // The edition's fields (src/edition.ts): the hosted subscription state.
    ...edition.meExtras?.(ctx, user.id),
  });
});

const StartPageIn = z.object({ kind: z.enum(["board", "notebook", "pane"]).nullable(), id: z.string().uuid().nullable().optional() });

/** Open on this page instead of Home (just for you, in this workspace); `{"kind": null}` goes back to Home. */
router.put("/workspaces/:workspace_id/start-page", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const wsId = uuidParam(c, "workspace_id");
  const b = await body(c, StartPageIn);
  const m = requireWorkspace(ctx, wsId, act);
  if (!m) throw new Invalid("Only members have a start page");
  return c.json(startPages.put(ctx, m, act, b.kind, b.id ?? null));
});

// ── profile ──
export const AVATAR_TYPES: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" };
const AVATAR_MAGIC: Record<string, number[][]> = {
  png: [[0x89, 0x50, 0x4e, 0x47]],
  jpg: [[0xff, 0xd8, 0xff]],
  webp: [[0x52, 0x49, 0x46, 0x46]],
  gif: [[0x47, 0x49, 0x46, 0x38, 0x37, 0x61], [0x47, 0x49, 0x46, 0x38, 0x39, 0x61]],
};
const AVATAR_MAX_BYTES = 5 * 1024 * 1024;
const AVATAR_NAME = /^[0-9a-f]{32}\.(png|jpg|webp|gif)$/;

/** The multipart field `file` of the request (FastAPI's `UploadFile = File(...)`): a 422 without one. */
async function uploaded(c: C): Promise<File> {
  // One large body in memory at a time. The route checked who asks before it called this.
  await largeBodyTurn(c);
  let form: Record<string, unknown> = {};
  try {
    form = await c.req.parseBody();
  } catch {
    // not multipart: no file
  }
  const file = form.file;
  if (!(file instanceof File)) throw new Invalid("A file is required (multipart field 'file')");
  return file;
}

/** Validate an uploaded picture (type, size, magic bytes); returns [data, extension]. */
async function readImage(file: File, what: string): Promise<[Uint8Array, string]> {
  const ext = AVATAR_TYPES[(file.type || "").toLowerCase()];
  if (!ext) throw new Invalid(`${what} must be PNG, JPEG, WebP or GIF`);
  if (file.size > AVATAR_MAX_BYTES) throw new Invalid(`${what} must be 5 MB or smaller`);
  const data = new Uint8Array(await file.arrayBuffer());
  if (!AVATAR_MAGIC[ext].some((magic) => magic.every((b, i) => data[i] === b))) throw new Invalid("That file doesn't look like an image");
  return [data, ext];
}

/** Best effort: a stale object is harmless. */
export async function dropObject(ctx: Ctx, key: string | null): Promise<void> {
  if (!key) return;
  try {
    await ctx.env.FILES.delete(r2Key(ctx, key));
  } catch {
    // a stale object is harmless
  }
}

async function streamImage(ctx: Ctx, key: string, missing: string): Promise<Response> {
  const ext = key.slice(key.lastIndexOf(".") + 1);
  const ctype = Object.entries(AVATAR_TYPES).find(([, e]) => e === ext)?.[0] ?? "application/octet-stream";
  const obj = await ctx.env.FILES.get(r2Key(ctx, key));
  if (!obj) throw new NotFound(missing);
  return new Response(obj.body, {
    headers: {
      "Content-Type": ctype,
      "Content-Length": String(obj.size),
      "Cache-Control": "private, max-age=31536000, immutable",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "sandbox; default-src 'none'",
    },
  });
}

type Owner = { id: string; image: string | null };

/** A picture uploaded here, stored in R2 at `<folder>/<name>` and referenced by `owner.image` as `<url>?v=<name>`
 *  (`{id}` in both is the owner's id). */
export class Picture {
  constructor(
    readonly url: string,
    readonly folder: string,
    /** "Profile pictures" (upload errors). */
    readonly what: string,
    /** "No profile picture" (404). */
    readonly missing: string,
  ) {}

  /** Storage key of the owner's picture, or null when it's external (an OAuth picture) or unset. */
  key(owner: Owner): string | null {
    const prefix = this.url.replace("{id}", owner.id) + "?v=";
    // `image` can also be set through Better Auth, so never trust it as a storage path.
    if (owner.image && owner.image.startsWith(prefix) && AVATAR_NAME.test(owner.image.slice(prefix.length))) {
      return `${this.folder.replace("{id}", owner.id)}/${owner.image.slice(prefix.length)}`;
    }
    return null;
  }

  /** Upload `file` as the owner's picture, or clear it (null). Returns the new `image` value; the caller saves it and
   *  then drops the old object (`key(owner)` taken before). */
  async store(ctx: Ctx, owner: Owner, file: File | null): Promise<string | null> {
    if (!file) return null;
    const [data, ext] = await readImage(file, this.what);
    const name = `${crypto.randomUUID().replaceAll("-", "")}.${ext}`;
    await ctx.env.FILES.put(r2Key(ctx, `${this.folder.replace("{id}", owner.id)}/${name}`), data, { httpMetadata: { contentType: file.type || "application/octet-stream" } });
    return `${this.url.replace("{id}", owner.id)}?v=${name}`;
  }

  async serve(ctx: Ctx, owner: Owner | undefined): Promise<Response> {
    const key = owner ? this.key(owner) : null;
    if (!key) throw new NotFound(this.missing);
    return streamImage(ctx, key, this.missing);
  }
}

export const AVATAR = new Picture("/api/v1/users/{id}/avatar", "avatars/{id}", "Profile pictures", "No profile picture");
export const WORKSPACE_ICON = new Picture("/api/v1/workspaces/{id}/icon", "workspace-icons/{id}", "Workspace icons", "No workspace icon");

function getUser(ctx: Ctx, id: string): User | undefined {
  return ctx.db.one<User>("user", 'SELECT * FROM "user" WHERE id = ?', id);
}

const ProfilePatch = z.object({ name: z.string().max(1000) });

router.patch("/me", async (c) => {
  const ctx = c.get("ctx");
  const { user: me } = accountUser(c);
  const b = await body(c, ProfilePatch);
  const next = cleanDisplayName(b.name);
  if (!next) throw new Invalid("Display name is required");
  const user = getUser(ctx, me.id)!;
  ctx.db.tx(() => {
    if (user.name !== next) {
      // Names show in rows' derived values (computed.invalidate_user): only boards with a column that shows a name.
      invalidateNames(ctx, "b.workspace_id IN (SELECT workspace_id FROM workspace_member WHERE user_id = ?)", user.id);
    }
    ctx.db.run('UPDATE "user" SET name = ?, updatedAt = ? WHERE id = ?', next, nowIso(), user.id);
  });
  return c.json(userDict(getUser(ctx, user.id)!));
});

const PasskeyGrantIn = z.object({ password: z.string().max(1000).optional() });
/** Tries of the passkey grant per person: 5 an hour (a wrong password counts too). */
const GRANT_TRIES: [number, number] = [5, 3600];

/** A grant to add a passkey (auth/passkeyGrant.ts), for this browser session, valid for 5 minutes. The proof is the
 *  password. A person without a password (sign-in links, a social account) sets one first: 409 `password_required`. */
router.post("/me/passkey-grant", async (c) => {
  const ctx = c.get("ctx");
  const { user, actor } = accountUser(c);
  const session = actor.type === "user" ? sessionFromCookie(ctx, parseCookies(c.req.header("cookie"))) : undefined;
  if (!session || session.user.id !== user.id) throw new Forbidden("Only a browser session can add a passkey.");
  const b = await body(c, PasskeyGrantIn);
  if (!hasPassword(ctx.db, user.id)) {
    throw new Conflict("Set a password first (Settings → Account → Security). Then you can add a passkey.", { code: PASSWORD_REQUIRED });
  }
  ratelimit.checkKept(ctx, `passkey_grant:${user.id}`, ...GRANT_TRIES);
  if ((await authAdmin.verifyPassword(ctx, user.id, b.password ?? "")) !== true) {
    throw new Invalid("The password is not correct.", { details: { fields: { password: "The password is not correct." } }, code: "INVALID_PASSWORD" });
  }
  const end = ctx.db.tx(() => giveGrant(ctx.db, session.sessionId));
  return c.json({ expires_at: new Date(end).toISOString() });
});

/** Notification choices per channel: email is off until the user opts in, in-app on until they opt out. */
router.get("/me/notifications", (c) => {
  const ctx = c.get("ctx");
  const { user } = currentUser(c);
  return c.json({ email_configured: mail.configured(ctx), types: notifications.TYPES, ...notifications.getPrefs(ctx, user.id) });
});

const NotificationPrefsIn = z.object({ email: z.record(z.string(), z.boolean()).default({}), inapp: z.record(z.string(), z.boolean()).default({}) });

router.put("/me/notifications", async (c) => {
  const ctx = c.get("ctx");
  const { user } = accountUser(c);
  const b = await body(c, NotificationPrefsIn);
  const prefs = ctx.db.tx(() => notifications.setPrefs(ctx, user.id, b));
  return c.json({ email_configured: mail.configured(ctx), types: notifications.TYPES, ...prefs });
});

const SCHEME_COLORS = ["bg", "surface", "text", "muted", "accent", "danger", "warning", "success", "border"];
/** fields/select.py PALETTE: the label colors a scheme may restyle. */
const PALETTE = ["slate", "red", "orange", "amber", "yellow", "lime", "green", "teal", "cyan", "blue", "indigo", "violet", "purple", "pink", "rose", "brown"];
const Hex = z.string().regex(/^#[0-9a-f]{6}$/);

/** A custom color scheme; the frontend derives every other token from these (web/src/theme/engine.ts). */
const SchemeIn = z.strictObject({
  id: z.string().regex(/^[a-z0-9-]{1,64}$/),
  name: z.string().min(1).max(60),
  mode: z.enum(["light", "dark"]),
  colors: z.record(z.string(), Hex).superRefine((v, ctx) => {
    const unknown = Object.keys(v).filter((k) => !SCHEME_COLORS.includes(k)).sort();
    if (unknown.length) ctx.addIssue({ code: "custom", message: `Unknown colors: ${unknown.join(", ")}` });
    const missing = SCHEME_COLORS.slice(0, -1).filter((k) => !(k in v));
    if (missing.length) ctx.addIssue({ code: "custom", message: `Missing colors: ${missing.sort().join(", ")}` });
  }),
  labels: z.record(z.string(), Hex).default({}).superRefine((v, ctx) => {
    const unknown = Object.keys(v).filter((k) => !PALETTE.includes(k)).sort();
    if (unknown.length) ctx.addIssue({ code: "custom", message: `Unknown label colors: ${unknown.join(", ")}` });
  }),
});

const AppearanceIn = z.strictObject({
  mode: z.enum(["system", "light", "dark"]).default("dark"),
  light: z.string().max(64).default("plugboard-light"),
  dark: z.string().max(64).default("plugboard-dark"),
  custom: z.array(SchemeIn).max(50).default([]).refine((v) => new Set(v.map((s) => s.id)).size === v.length, "Scheme ids must be unique"),
  snap: z.boolean().default(false),
});

/** Color mode and schemes, replaced as a whole (the client sends what it shows). */
router.put("/me/appearance", async (c) => {
  const ctx = c.get("ctx");
  const { user } = accountUser(c);
  const b = await body(c, AppearanceIn);
  return c.json(ctx.db.tx(() => appearance.put(ctx, user.id, b)));
});

async function setAvatar(c: C, file: File | null): Promise<Response> {
  const ctx = c.get("ctx");
  const user = getUser(ctx, accountUser(c).user.id)!;
  const old = AVATAR.key(user);
  const image = await AVATAR.store(ctx, user, file);
  ctx.db.run('UPDATE "user" SET image = ?, updatedAt = ? WHERE id = ?', image, nowIso(), user.id);
  await dropObject(ctx, old);
  return c.json(userDict(getUser(ctx, user.id)!));
}

router.post("/me/avatar", async (c) => {
  accountUser(c);
  return setAvatar(c, await uploaded(c));
});

router.delete("/me/avatar", (c) => setAvatar(c, null));

router.get("/users/:user_id/avatar", (c) => {
  currentUser(c);
  const ctx = c.get("ctx");
  return AVATAR.serve(ctx, getUser(ctx, c.req.param("user_id")));
});

// ── workspace icon ──
async function setWorkspaceIcon(c: C, file: File | null): Promise<Response> {
  const ctx = c.get("ctx");
  const wsId = uuidParam(c, "workspace_id");
  requireWorkspace(ctx, wsId, actorOf(c), "admin");
  const ws = ctx.db.get<Workspace>("workspace", wsId)!;
  const old = WORKSPACE_ICON.key(ws);
  ws.image = await WORKSPACE_ICON.store(ctx, ws, file);
  ctx.db.update("workspace", { image: ws.image, updated_at: nowIso() }, "id = ?", ws.id);
  await dropObject(ctx, old);
  return c.json(workspaceOut(ws));
}

router.post("/workspaces/:workspace_id/icon", async (c) => {
  requireWorkspace(c.get("ctx"), uuidParam(c, "workspace_id"), actorOf(c), "admin");
  return setWorkspaceIcon(c, await uploaded(c));
});

router.delete("/workspaces/:workspace_id/icon", (c) => setWorkspaceIcon(c, null));

router.get("/workspaces/:workspace_id/icon", (c) => {
  const ctx = c.get("ctx");
  const wsId = uuidParam(c, "workspace_id");
  requireWorkspace(ctx, wsId, actorOf(c));
  return WORKSPACE_ICON.serve(ctx, ctx.db.get<Workspace>("workspace", wsId));
});

/** The name is at most MAX_WORKSPACE_NAME characters: it goes into invite emails and every member's sidebar. */
const WorkspaceIn = z.object({ name: z.string().max(MAX_WORKSPACE_NAME).nullable().optional(), link_previews: z.boolean().nullable().optional() });

router.post("/workspaces", async (c) => {
  const ctx = c.get("ctx");
  const { user } = accountUser(c);
  const b = await body(c, WorkspaceIn);
  if (!isSuperadmin(ctx, user.id)) throw new Forbidden("Only superadmins can create workspaces");
  checkWorkspaces(ctx);
  const ws = ctx.db.tx(() => {
    const made = createWorkspace(ctx, user.id, b.name ?? "");
    audit.record(ctx, audit.byUser(user), "workspace.created", { kind: "workspace", id: made.id, label: made.name, workspace_id: made.id });
    return made;
  });
  return c.json({ id: ws.id, name: ws.name, role: "admin" }, 201);
});

/** Name and link previews; fields left out stay as they are. */
router.patch("/workspaces/:workspace_id", async (c) => {
  const ctx = c.get("ctx");
  const wsId = uuidParam(c, "workspace_id");
  const act = actorOf(c);
  const b = await body(c, WorkspaceIn);
  requireWorkspace(ctx, wsId, act, "admin");
  const ws = ctx.db.get<Workspace>("workspace", wsId)!;
  const was = ws.name;
  if (b.name !== null && b.name !== undefined) {
    if (!b.name.trim()) throw new Invalid("Name is required");
    ws.name = b.name.trim();
  }
  if (b.link_previews !== null && b.link_previews !== undefined) ws.link_previews = b.link_previews;
  ctx.db.tx(() => {
    ctx.db.update("workspace", { name: ws.name, link_previews: ws.link_previews, updated_at: nowIso() }, "id = ?", ws.id);
    if (ws.name !== was) audit.record(ctx, act, "workspace.renamed", { kind: "workspace", id: ws.id, label: ws.name, workspace_id: ws.id }, { from: was });
  });
  return c.json(workspaceOut(ws));
});

router.get("/workspaces/:workspace_id/boards", (c) => {
  const ctx = c.get("ctx");
  const wsId = uuidParam(c, "workspace_id");
  const act = actorOf(c);
  const m = requireWorkspace(ctx, wsId, act);
  const vis = Visibility.load(ctx, wsId, m);
  const boards = [...vis.boards.values()].filter((b) => b.kind === "board" && b.deleted_at === null && vis.seesBoard(b))
    .sort((a, b) => a.position - b.position || (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0));
  return c.json(nav.ordered(boards.map(boardSummary), nav.mine(ctx, wsId, act)));
});

router.get("/workspaces/:workspace_id/members", (c) => {
  const ctx = c.get("ctx");
  const wsId = uuidParam(c, "workspace_id");
  requireWorkspace(ctx, wsId, actorOf(c));
  return c.json(members(ctx, wsId));
});

const MemberIn = z.object({ email: z.string().max(320), role: z.string().default("member"), no_access: z.boolean().default(false) });

function checkRole(role: string): void {
  if (!(ROLES as readonly string[]).includes(role)) throw new Invalid("Role must be admin, member or viewer");
}

/** Add an existing account, or email an invite to an address that has no account yet. */
router.post("/workspaces/:workspace_id/members", async (c) => {
  const ctx = c.get("ctx");
  const wsId = uuidParam(c, "workspace_id");
  const { user: me, actor: act } = currentUser(c);
  const b = await body(c, MemberIn);
  requireWorkspace(ctx, wsId, act, "admin");
  checkRole(b.role);
  const ws = ctx.db.get<Workspace>("workspace", wsId)!;
  const exists = ctx.db.value('SELECT id FROM "user" WHERE lower(email) = ?', b.email.trim().toLowerCase());
  if (exists === undefined) {
    const invite = await sendInvite(ctx, ws, b.email, b.role, me, { noAccess: b.no_access });
    return c.json({ invited: true, email: invite.email, role: invite.role }, 201);
  }
  const m = ctx.db.tx(() => {
    const added = addMember(ctx, ws, b.email, b.role, { noAccess: b.no_access, notifyBy: me });
    audit.record(ctx, act, "member.added", audit.userTarget(ctx, added.user_id, ws.id), { role: added.role });
    return added;
  });
  return c.json(userDict(getUser(ctx, m.user_id)!, m.role), 201);
});

/** Accounts not in this workspace yet, for the Add people box. Superadmins get every account; other admins only people
 *  they already share a workspace with, so the installation's user list stays private (as /instance/users does). */
router.get("/workspaces/:workspace_id/member-suggestions", (c) => {
  const ctx = c.get("ctx");
  const wsId = uuidParam(c, "workspace_id");
  const { user: me, actor: act } = currentUser(c);
  const { q } = query(c, z.object({ q: z.string().max(500).default("") }));
  requireWorkspace(ctx, wsId, act, "admin");
  if (act.workspace_scope) return c.json([]);
  const conds = ["u.id NOT IN (SELECT user_id FROM workspace_member WHERE workspace_id = ?)"];
  const params: string[] = [wsId];
  if (!isSuperadmin(ctx, me.id)) {
    conds.push("u.id IN (SELECT user_id FROM workspace_member WHERE workspace_id IN (SELECT workspace_id FROM workspace_member WHERE user_id = ?))");
    params.push(me.id);
  }
  if (q.trim()) {
    const [byName, text] = containsSql("u.name", q.trim());
    conds.push(`(${byName} OR ${containsSql("u.email", q.trim())[0]})`);
    params.push(text, text);
  }
  const users = ctx.db.all<User>("user", `SELECT u.* FROM "user" u WHERE ${conds.join(" AND ")} ORDER BY lower(u.name) LIMIT 8`, ...params);
  return c.json(users.map((u) => userDict(u)));
});

const PasswordIn = z.object({ password: z.string() });

/** Set a member's password (superadmins only: an account can belong to several workspaces, so a workspace admin
 *  resetting it would take over the person's access everywhere). */
router.post("/workspaces/:workspace_id/members/:user_id/password", async (c) => {
  const ctx = c.get("ctx");
  const wsId = uuidParam(c, "workspace_id");
  const userId = c.req.param("user_id");
  const { user: me, actor: act } = currentUser(c);
  const b = await body(c, PasswordIn);
  if (act.type !== "user" || !isSuperadmin(ctx, me.id)) throw new Forbidden("Only superadmins can set someone's password");
  requireMember(ctx, wsId, userId);
  await authAdmin.setUserPassword(ctx, userId, b.password, { by: me.id });
  audit.record(ctx, act, "user.password_set", audit.userTarget(ctx, userId, wsId));
  return c.json({ ok: true });
});

const MemberPatch = z.object({ role: z.string() });

router.patch("/workspaces/:workspace_id/members/:user_id", async (c) => {
  const ctx = c.get("ctx");
  const wsId = uuidParam(c, "workspace_id");
  const { user: me, actor: act } = currentUser(c);
  const b = await body(c, MemberPatch);
  requireWorkspace(ctx, wsId, act, "admin");
  const m = requireMember(ctx, wsId, c.req.param("user_id"));
  checkRole(b.role);
  if (b.role !== "admin") keepAnAdmin(ctx, m, me.id);
  ctx.db.tx(() => {
    ctx.db.run("UPDATE workspace_member SET role = ? WHERE id = ?", b.role, m.id);
    if (m.role !== b.role) audit.record(ctx, act, "member.role_changed", audit.userTarget(ctx, m.user_id, wsId), { from: m.role, to: b.role });
  });
  forgetMemberships(ctx);
  // An open socket keeps the rights it was opened with: close it, so that the page connects again with the new role.
  if (m.role !== b.role) closeLocal(ctx, [m.user_id], "Role changed");
  return c.json({ ok: true });
});

/** A workspace must keep an admin; only a superadmin may leave it without one. */
function keepAnAdmin(ctx: Ctx, m: WorkspaceMember, by: string): void {
  if (m.role !== "admin" || isSuperadmin(ctx, by)) return;
  const admins = Number(ctx.db.value("SELECT count(*) FROM workspace_member WHERE workspace_id = ? AND role = 'admin'", m.workspace_id) ?? 0);
  if (admins <= 1) throw new Invalid("A workspace needs at least one admin. Make someone else an admin first.");
}

// ── per-member board/view access ──
/** Folders, shared top-level boards and their views that admins can grant (private boards belong to their owner). */
function grantable(ctx: Ctx, workspaceId: string): { folders: Folder[]; boards: Board[]; views: Map<string, View[]> } {
  const vis = Visibility.load(ctx, workspaceId, null);
  const order = <T extends { position: number; created_at: string }>(a: T, b: T) =>
    a.position - b.position || (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0);
  const folders = [...vis.folders.values()].filter((f) => !isPrivate(f)).sort(order);
  const boards = [...vis.boards.values()].filter((b) => b.kind === "board" && b.deleted_at === null && vis.boardScope(b) === null).sort(order);
  const views = new Map<string, View[]>(boards.map((b) => [b.id, []]));
  if (boards.length) {
    for (const v of ctx.db.all<View>("board_view", "SELECT * FROM board_view WHERE board_id IN (SELECT value FROM json_each(?)) ORDER BY position", ids(views.keys()))) {
      views.get(v.board_id)!.push(v);
    }
  }
  return { folders, boards, views };
}

type GrantablePage = { id: string; name: string; color: string | null; folder_id: string | null; visibility: string; own_visibility: boolean; created_by: string | null };

/** Shared notebooks or panes admins can grant to restricted members. */
function grantablePages(ctx: Ctx, workspaceId: string, table: "notebook" | "pane"): GrantablePage[] {
  const folders = new Map(ctx.db.all<Folder>("board_folder", "SELECT * FROM board_folder WHERE workspace_id = ?", workspaceId).map((f) => [f.id, f]));
  // Not `SELECT *`: a notebook's body can be large.
  return ctx.db.all<GrantablePage>(table,
    `SELECT id, name, color, folder_id, visibility, own_visibility, created_by FROM ${table}
     WHERE workspace_id = ? AND deleted_at IS NULL ORDER BY position, created_at`, workspaceId)
    .filter((n) => scopeOf(n, n.folder_id ? folders.get(n.folder_id) : null) === null);
}

/** Everything an admin can grant, for the access checkbox tree. */
router.get("/workspaces/:workspace_id/access-tree", (c) => {
  const ctx = c.get("ctx");
  const wsId = uuidParam(c, "workspace_id");
  requireWorkspace(ctx, wsId, actorOf(c), "admin");
  const { folders, boards, views } = grantable(ctx, wsId);
  const page = (n: GrantablePage) => ({ id: n.id, name: n.name, color: n.color, folder_id: n.folder_id ?? null });
  return c.json({
    folders: folders.map((f) => ({ id: f.id, name: f.name, color: f.color })),
    boards: boards.map((b) => ({
      id: b.id, name: b.name, color: b.color, folder_id: b.folder_id ?? null,
      views: views.get(b.id)!.map((v) => ({ id: v.id, name: v.name, type: v.type })),
    })),
    notebooks: grantablePages(ctx, wsId, "notebook").map(page),
    panes: grantablePages(ctx, wsId, "pane").map(page),
  });
});

router.get("/workspaces/:workspace_id/members/:user_id/access", (c) => {
  const ctx = c.get("ctx");
  const wsId = uuidParam(c, "workspace_id");
  requireWorkspace(ctx, wsId, actorOf(c), "admin");
  const m = requireMember(ctx, wsId, c.req.param("user_id"));
  return c.json({ role: m.role, access: m.role === "admin" ? null : memberAccess(m) });
});

/** null = every board; otherwise {"boards": {board_id: {"views": null | [view_id, ...]}}}. */
const MemberAccessIn = z.object({ access: z.record(z.string(), z.any()).nullable() });

router.put("/workspaces/:workspace_id/members/:user_id/access", async (c) => {
  const ctx = c.get("ctx");
  const wsId = uuidParam(c, "workspace_id");
  const act = actorOf(c);
  const b = await body(c, MemberAccessIn);
  requireWorkspace(ctx, wsId, act, "admin");
  const m = requireMember(ctx, wsId, c.req.param("user_id"));
  if (m.role === "admin") throw new Invalid("Admins always have access to everything");
  const { boards, views } = grantable(ctx, wsId);
  const access = normalizeAccess(b.access,
    new Map(boards.map((bd) => [bd.id, new Set(views.get(bd.id)!.map((v) => v.id))])),
    new Set(grantablePages(ctx, wsId, "notebook").map((n) => n.id)),
    new Set(grantablePages(ctx, wsId, "pane").map((p) => p.id)));
  ctx.db.tx(() => {
    setAccess(ctx, m, access);
    audit.record(ctx, act, "member.access_changed", audit.userTarget(ctx, m.user_id, wsId));
  });
  // The new grants count at once: the sockets open again and are checked with them.
  closeLocal(ctx, [m.user_id], "Access changed");
  return c.json({ role: m.role, access: memberAccess(m) });
});

router.delete("/workspaces/:workspace_id/members/:user_id", (c) => {
  const ctx = c.get("ctx");
  const wsId = uuidParam(c, "workspace_id");
  const userId = c.req.param("user_id");
  const { user: me, actor: act } = currentUser(c);
  requireWorkspace(ctx, wsId, act, userId === me.id ? "viewer" : "admin");
  const m = requireMember(ctx, wsId, userId);
  keepAnAdmin(ctx, m, me.id);
  ctx.db.tx(() => {
    // What acts as the person in this workspace passes to an owner first: the one who removes them, else the first
    // active owner (services/handOver.ts).
    const to = holderFor(ctx, userId, me.id);
    if (to) handOver(ctx, userId, to, { workspaceId: wsId, by: act, reason: "removed" });
    ctx.db.run("DELETE FROM workspace_member WHERE id = ?", m.id);
    audit.record(ctx, act, userId === me.id ? "member.left" : "member.removed", audit.userTarget(ctx, userId, wsId));
  });
  forgetMemberships(ctx);
  // The person hears nothing more of this workspace: their sockets in this object close now.
  closeLocal(ctx, [userId], "Removed from a workspace");
  return c.json({ ok: true });
});

/** Find rows across all boards by title. */
router.get("/workspaces/:workspace_id/search", (c) => {
  const ctx = c.get("ctx");
  const wsId = uuidParam(c, "workspace_id");
  const act: Actor = actorOf(c);
  const { q, limit } = query(c, z.object({ q: z.string().max(500), limit: z.coerce.number().int().min(1).max(100).default(20) }));
  const m = requireWorkspace(ctx, wsId, act);
  const vis = Visibility.load(ctx, wsId, m);
  const boards = new Map([...vis.boards.values()].filter((b) => b.deleted_at === null && vis.seesBoard(b)).map((b) => [b.id, b]));
  if (!boards.size || !q.trim()) return c.json([]);
  const g = new DataGraph(ctx);
  g.loadBoards(boards.keys());
  const found = searchTitles(ctx, g, boards, q.trim(), act, Math.min(limit, 100));
  return c.json(found.map((r) => {
    const b = boards.get(r.board_id)!;
    const parent = b.parent_board_id ? boards.get(b.parent_board_id) : undefined;
    return { id: r.id, title: g.title(r), board_id: b.id, board_name: parent ? parent.name : b.name, parent_row_id: r.parent_row_id ?? null };
  }));
});
