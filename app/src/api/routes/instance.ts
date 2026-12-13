/** Administration of the whole installation, for superadmins (api/routes/instance.py). In SaaS an installation is one
 *  customer and its superadmins are the customer's owners; admins run a single workspace.
 *
 *  SaaS differences: email is sent by the platform (Cloudflare Email Service), so `/instance/email` reports only whether
 *  it works and the From address (the SMTP fields are null and can't be set); storage, the address and restarts belong to
 *  the platform and have no endpoints here. */
import { checkFeature, checkSeat } from "../../services/entitlements";
import { Hono, type Context } from "hono";
import { r2Key } from "../../storage";
import { z } from "zod";
import type { Ctx } from "../../ctx";
import { ids, nowIso } from "../../db/sql";
import type { Invite, User, Workspace, WorkspaceMember } from "../../models";
import * as notices from "../../auth/notices";
import * as accounts from "../../services/accounts";
import * as audit from "../../services/audit";
import * as authAdmin from "../../services/authAdmin";
import { Invalid, NotFound } from "../../services/errors";
import { ROLES, cleanDisplayName, getSettingsDict, requireSuperadmin, setSuperadmin, superadminIds, updateSettings } from "../../services/instance";
import * as mail from "../../services/mail";
import { addMembership, forgetMemberships, getMembership } from "../../services/memberships";
import * as passwordResets from "../../services/passwordResets";
import { EMAIL_RE } from "../../services/validation";
import type { HonoEnv } from "../app";
import { accountUser, browserUser } from "../deps";
import { body, query, uuidParam } from "../validate";
import { inviteOut, sendInvite } from "./invites";
import { AVATAR, WORKSPACE_ICON, dropObject } from "./workspaces";
import { closeLive, closeLocal } from "../../services/sockets";
import { handOver, holderFor } from "../../services/handOver";

export const router = new Hono<HonoEnv>();

const Role = z.enum(ROLES);
const Uuid = z.string().uuid().transform((s) => s.toLowerCase());

const InstanceSettingsPatch = z.object({
  /** Per kind: `days` and `count` (null = no limit); partial updates merge. */
  retention: z.record(z.string(), z.record(z.string(), z.union([z.number().int(), z.literal("plan")]).nullable())).nullable().optional(),
  /** Self-hosted only: webhooks and "Send a webhook" may reach private addresses. */
  webhooks_private: z.boolean().nullable().optional(),
});
const TestEmailIn = z.object({ to: z.string().nullable().optional() });
const InstanceInviteIn = z.object({ email: z.string().max(320), workspace_id: Uuid, role: Role.default("member"), no_access: z.boolean().default(false) });
const MembershipIn = z.object({ role: Role, no_access: z.boolean().default(false) });
const NewUserIn = z.object({
  name: z.string().max(1000), email: z.string().max(320), password: z.string().max(1000), workspace_id: Uuid.nullable().optional(),
  role: Role.default("member"), no_access: z.boolean().default(false),
});
const PasswordIn = z.object({ password: z.string() });

/** The signed-in superadmin (FastAPI's `superadmin` dependency). */
function superadmin(c: Context<HonoEnv>): User {
  const { user } = accountUser(c);
  requireSuperadmin(c.get("ctx"), user.id);
  return user;
}

/** The signed-in superadmin in a browser session: the routes that change a password, two-step verification, the owner
 *  role, a deactivation or an account's deletion refuse an API key (`browserUser`). */
function sessionSuperadmin(c: Context<HonoEnv>): User {
  const { user } = browserUser(c);
  requireSuperadmin(c.get("ctx"), user.id);
  return user;
}

function getUser(ctx: Ctx, id: string): User {
  const u = ctx.db.one<User>("user", 'SELECT * FROM "user" WHERE id = ?', id);
  if (!u) throw new NotFound("User not found");
  return u;
}

router.get("/instance/settings", (c) => {
  superadmin(c);
  return c.json(getSettingsDict(c.get("ctx")));
});

router.patch("/instance/settings", async (c) => {
  const ctx = c.get("ctx");
  const me = superadmin(c);
  const b = await body(c, InstanceSettingsPatch);
  // Null means "not given", except inside `retention`, where a null limit means "no limit" and "plan" takes a limit away.
  const changes = Object.fromEntries(Object.entries(b).filter(([, v]) => v !== null && v !== undefined));
  return c.json(ctx.db.tx(() => {
    const out = updateSettings(ctx, changes);
    audit.record(ctx, audit.byUser(me), "settings.changed", { kind: "settings", label: Object.keys(changes).join(", ") }, { changes });
    return out;
  }));
});

/** The original's SMTP settings. Here the platform sends email: only `configured` and `from` say anything. */
router.get("/instance/email", (c) => {
  const ctx = c.get("ctx");
  superadmin(c);
  return c.json({ configured: mail.configured(ctx), host: null, port: null, from: ctx.env.MAIL_FROM || null, security: null, username: null, password_set: false });
});

/** Send a test message right away (to `to`, or yourself) and report any error. */
router.post("/instance/email/test", async (c) => {
  const ctx = c.get("ctx");
  const me = superadmin(c);
  const b = await body(c, TestEmailIn);
  if (!mail.configured(ctx)) throw new Invalid("Email isn't set up for this installation");
  const to = (b.to || me.email).trim();
  if (!EMAIL_RE.test(to)) throw new Invalid("Enter a valid email address");
  const [text, page] = mail.render(ctx, {
    heading: "Plugboard email works", eyebrow: "Server settings",
    lines: [`This is a test message from your Plugboard server, sent by ${me.name || me.email}.`,
      "Invites and the notifications people opt into will look like this."],
  });
  try {
    await mail.sendNow(ctx, to, "Plugboard test email", text, page);
  } catch (e) {
    // The original explained SMTP errors (`mail.explain`); the email binding's own message is all there is here.
    throw new Invalid(`Sending failed. ${e instanceof Error ? e.message : String(e)}`);
  }
  return c.json({ ok: true, to });
});

const AuditQuery = z.object({
  workspace_id: Uuid.optional(), actor_id: z.string().max(100).optional(), action: z.string().max(100).optional(),
  q: z.string().max(200).optional(), before: z.coerce.number().int().positive().optional(),
});

/** The audit log of the whole installation, newest first, a page at a time (`next` is the `before` of the next page).
 *  Owners only. The plan must include it (`audit_log`); events are written on every plan. */
router.get("/instance/audit", (c) => {
  const ctx = c.get("ctx");
  superadmin(c);
  checkFeature(ctx, "audit_log", "The audit log");
  return c.json({ ...audit.list(ctx, query(c, AuditQuery)), actions: audit.actions(ctx) });
});

/** The same events as a CSV file (the filters apply, not the page). */
router.get("/instance/audit.csv", (c) => {
  const ctx = c.get("ctx");
  superadmin(c);
  checkFeature(ctx, "audit_log", "The audit log");
  const { before: _before, ...filters } = query(c, AuditQuery);
  return new Response(audit.csv(ctx, filters), {
    headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="audit-log-${nowIso().slice(0, 10)}.csv"`, "Cache-Control": "no-store" },
  });
});

/** Pending invites across every workspace. */
router.get("/instance/invites", (c) => {
  const ctx = c.get("ctx");
  superadmin(c);
  const names = new Map(ctx.db.raw<{ id: string; name: string }>("SELECT id, name FROM workspace").map((w) => [w.id, w.name]));
  const invites = ctx.db.all<Invite>("invite", "SELECT * FROM invite WHERE accepted_at IS NULL ORDER BY created_at DESC");
  return c.json(invites.map((i) => ({ ...inviteOut(i), workspace_id: i.workspace_id, workspace_name: names.get(i.workspace_id) ?? "" })));
});

/** Invite someone by email into a workspace. Existing accounts are simply added to it. */
router.post("/instance/invites", async (c) => {
  const ctx = c.get("ctx");
  const me = superadmin(c);
  const b = await body(c, InstanceInviteIn);
  const email = b.email.trim().toLowerCase();
  if (!EMAIL_RE.test(email)) throw new Invalid("Enter a valid email address");
  const ws = ctx.db.get<Workspace>("workspace", b.workspace_id);
  if (!ws) throw new NotFound("Workspace not found");
  const user = ctx.db.one<User>("user", 'SELECT * FROM "user" WHERE lower(email) = ?', email);
  if (user) {
    if (getMembership(ctx, ws.id, user.id)) throw new Invalid(`${user.name || email} is already in “${ws.name}”`);
    ctx.db.tx(() => {
      addMembership(ctx, ws, user.id, b.role, b.no_access, { notifyBy: me });
      audit.record(ctx, audit.byUser(me), "member.added", audit.userTarget(ctx, user.id, ws.id), { role: b.role });
    });
    return c.json({ added: true, email }, 201);
  }
  await sendInvite(ctx, ws, email, b.role, me, { noAccess: b.no_access });
  return c.json({ invited: true, email }, 201);
});

/** Create an account with a password, optionally adding it to a workspace. */
router.post("/instance/users", async (c) => {
  const ctx = c.get("ctx");
  const me = superadmin(c);
  const b = await body(c, NewUserIn);
  const ws = b.workspace_id ? ctx.db.get<Workspace>("workspace", b.workspace_id) : undefined;
  if (b.workspace_id && !ws) throw new NotFound("Workspace not found");
  if (ws) checkSeat(ctx, "\u0000new"); // before the account exists, so a full plan leaves none behind
  const created = await authAdmin.createUser(ctx, cleanDisplayName(b.name), b.email, b.password);
  ctx.db.tx(() => {
    audit.record(ctx, audit.byUser(me), "user.created", audit.userTarget(ctx, created.id));
    if (!ws) return;
    addMembership(ctx, ws, created.id, b.role, b.no_access);
    audit.record(ctx, audit.byUser(me), "member.added", audit.userTarget(ctx, created.id, ws.id), { role: b.role });
  });
  return c.json({ id: created.id, email: created.email, name: created.name }, 201);
});

router.post("/instance/users/:user_id/password", async (c) => {
  const ctx = c.get("ctx");
  const me = sessionSuperadmin(c);
  const userId = c.req.param("user_id");
  const b = await body(c, PasswordIn);
  getUser(ctx, userId);
  await authAdmin.setUserPassword(ctx, userId, b.password, { by: me.id });
  passwordResets.forget(ctx, userId);
  audit.record(ctx, audit.byUser(me), "user.password_set", audit.userTarget(ctx, userId));
  return c.json({ ok: true });
});

/** Email the account a link to choose a new password (Settings → Users), as if they'd asked for it. */
router.post("/instance/users/:user_id/reset-link", async (c) => {
  const ctx = c.get("ctx");
  const me = superadmin(c);
  const userId = c.req.param("user_id");
  const user = getUser(ctx, userId);
  if (passwordResets.deactivated(ctx, userId)) throw new Invalid(`${user.name || user.email} is deactivated. Reactivate the account first.`);
  if (!passwordResets.signInMethods(ctx, userId)[0]) {
    throw new Invalid(`${user.name || user.email} signs in with GitHub or Google and has no password. Use Set password… to give them one.`);
  }
  await passwordResets.sendLink(ctx, user);
  audit.record(ctx, audit.byUser(me), "user.reset_link_sent", audit.userTarget(ctx, userId));
  return c.json({ ok: true, email: user.email });
});

/** Turn off another person's two-step verification and remove their passkeys (a lost phone and lost backup codes, or a
 *  take-over that someone suspects). It signs them out everywhere. Where the organization requires two-step
 *  verification, they set it up again at the next sign-in. */
router.delete("/instance/users/:user_id/two-factor", async (c) => {
  const ctx = c.get("ctx");
  const me = sessionSuperadmin(c);
  const userId = c.req.param("user_id");
  const user = getUser(ctx, userId);
  if (userId === me.id) throw new Invalid("Turn off your own two-step verification in Settings → Account → Security.");
  const passkeys = Number(ctx.db.value("SELECT count(*) FROM passkey WHERE userId = ?", userId) ?? 0);
  if (!user.twoFactorEnabled && !passkeys) throw new Invalid(`${user.name || user.email} has no two-step verification or passkey to remove.`);
  ctx.db.tx(() => {
    ctx.db.run("DELETE FROM twoFactor WHERE userId = ?", userId);
    ctx.db.run("DELETE FROM passkey WHERE userId = ?", userId);
    ctx.db.run('UPDATE "user" SET twoFactorEnabled = 0, updatedAt = ? WHERE id = ?', nowIso(), userId);
    ctx.db.run("DELETE FROM session WHERE userId = ?", userId);
    audit.record(ctx, audit.byUser(me), "user.totp_reset", audit.userTarget(ctx, userId), { passkeys_removed: passkeys });
    notices.notify(ctx, user, "totp_reset", { passkeys });
  });
  await closeLive(ctx, [userId]);
  return c.json({ ok: true, passkeys_removed: passkeys });
});

/** Where a stored file's previews live in the bucket (storage/keys.py). */
function previewKeys(storageKey: string): string[] {
  const [workspace, fileId] = storageKey.split("/");
  return ["tile", "large"].map((size) => `previews/${workspace}/${fileId}/${size}.webp`);
}

/** Permanently delete a workspace with all its boards, rows, files and members. */
router.delete("/instance/workspaces/:workspace_id", async (c) => {
  const ctx = c.get("ctx");
  const me = superadmin(c);
  const ws = ctx.db.get<Workspace>("workspace", uuidParam(c, "workspace_id"));
  if (!ws) throw new NotFound("Workspace not found");
  const keys = ctx.db.raw<{ storage_key: string }>("SELECT storage_key FROM stored_file WHERE workspace_id = ?", ws.id).map((r) => r.storage_key);
  keys.push(...keys.flatMap(previewKeys));
  const icon = WORKSPACE_ICON.key(ws);
  if (icon) keys.push(icon);
  // The copies of its boards (src/boardCache/): full R2 keys already. The board rows go by cascade, and with them the
  // rows that name the copies.
  const copies = ctx.db.raw<{ k: string }>(`SELECT c.object_key AS k FROM board_cache c JOIN board b ON b.id = c.board_id
    WHERE b.workspace_id = ? AND c.object_key IS NOT NULL`, ws.id).map((r) => r.k);
  ctx.db.tx(() => {
    ctx.db.run("DELETE FROM board_change WHERE board_id IN (SELECT id FROM board WHERE workspace_id = ?)", ws.id);
    ctx.db.run("DELETE FROM nav_position WHERE workspace_id = ?", ws.id);
    ctx.db.run("DELETE FROM workspace WHERE id = ?", ws.id); // boards, rows, pages, members… cascade
    audit.record(ctx, audit.byUser(me), "workspace.deleted", { kind: "workspace", id: ws.id, label: ws.name, workspace_id: ws.id }, { files: keys.length });
  });
  ctx.info.clear();
  // Best effort; the rows are already gone.
  const objects = [...keys.map((k) => r2Key(ctx, k)), ...copies];
  for (let i = 0; i < objects.length; i += 1000) {
    try {
      await ctx.env.FILES.delete(objects.slice(i, i + 1000));
    } catch {
      // a stale object is harmless
    }
  }
  return c.json({ ok: true });
});

router.get("/instance/workspaces", (c) => {
  const ctx = c.get("ctx");
  superadmin(c);
  const count = (sql: string) => new Map(ctx.db.raw<{ id: string; n: number }>(sql).map((r) => [r.id, Number(r.n)]));
  const memberCounts = count("SELECT workspace_id AS id, count(*) AS n FROM workspace_member GROUP BY workspace_id");
  const boardCounts = count("SELECT workspace_id AS id, count(*) AS n FROM board WHERE kind = 'board' AND deleted_at IS NULL GROUP BY workspace_id");
  return c.json(ctx.db.all<Workspace>("workspace", "SELECT * FROM workspace ORDER BY created_at").map((w) => ({
    id: w.id, name: w.name, image: w.image, created_at: w.created_at ?? null,
    member_count: memberCounts.get(w.id) ?? 0, board_count: boardCounts.get(w.id) ?? 0,
  })));
});

/** Every account of the installation with the workspaces it belongs to. */
router.get("/instance/users", (c) => {
  const ctx = c.get("ctx");
  superadmin(c);
  const byUser = new Map<string, Record<string, unknown>[]>();
  for (const m of ctx.db.raw<{ user_id: string; workspace_id: string; role: string; name: string }>(
    "SELECT m.user_id, m.workspace_id, m.role, w.name FROM workspace_member m JOIN workspace w ON w.id = m.workspace_id ORDER BY w.created_at")) {
    byUser.set(m.user_id, [...(byUser.get(m.user_id) ?? []), { workspace_id: m.workspace_id, workspace_name: m.name, role: m.role }]);
  }
  const supers = superadminIds(ctx);
  const off = new Map(ctx.db.raw<{ user_id: string; deactivated_at: string }>(
    "SELECT user_id, deactivated_at FROM user_setting WHERE deactivated_at IS NOT NULL").map((r) => [r.user_id, r.deactivated_at]));
  const passkeys = new Map(ctx.db.raw<{ userId: string; n: number }>("SELECT userId, count(*) AS n FROM passkey GROUP BY userId").map((r) => [r.userId, Number(r.n)]));
  return c.json(ctx.db.all<User>("user", 'SELECT * FROM "user" ORDER BY createdAt').map((u) => ({
    id: u.id, name: u.name, email: u.email, image: u.image, superadmin: supers.has(u.id), created_at: u.createdAt ?? null,
    deactivated_at: off.get(u.id) ?? null, workspaces: byUser.get(u.id) ?? [],
    // Two-step verification with an authenticator app is on (owners see who has none).
    two_factor: !!u.twoFactorEnabled,
    // The number of passkeys.
    passkeys: passkeys.get(u.id) ?? 0,
  })));
});

/** Deactivate an account (signed out everywhere, sign-in and API keys refused; everything it made stays and keeps
 *  working) or reactivate it. */
router.put("/instance/users/:user_id/deactivated", async (c) => {
  const ctx = c.get("ctx");
  const me = sessionSuperadmin(c);
  const userId = c.req.param("user_id");
  const b = await body(c, z.object({ deactivated: z.boolean() }));
  const at = ctx.db.tx(() => {
    const done = accounts.setDeactivated(ctx, userId, b.deactivated, { by: me.id });
    audit.record(ctx, audit.byUser(me), b.deactivated ? "user.deactivated" : "user.reactivated", audit.userTarget(ctx, userId));
    // What acts as the person passes to you (services/handOver.ts). A hosted cell does its part when the account data
    // arrives there.
    const to = done ? holderFor(ctx, userId, me.id) : null;
    if (to) handOver(ctx, userId, to, { by: audit.byUser(me), reason: "deactivated" });
    return done;
  });
  if (b.deactivated) await closeLive(ctx, [userId], "Account deactivated");
  return c.json({ ok: true, deactivated_at: at });
});

/** What deleting the account would do, per workspace: what passes to you (`links`, `forms`, `hooks`, `private_pages`,
 *  `pages`, `automations`, `webhooks`), whether you'd be made admin there (`made_admin`), and whether it's the only admin. */
router.get("/instance/users/:user_id/deletion", (c) => {
  const me = superadmin(c);
  return c.json({ workspaces: accounts.deletionPlan(c.get("ctx"), c.req.param("user_id"), { by: me.id }) });
});

/** Delete an account for good. What it owned (public links, forms, hooks, webhooks, automations, pages and folders)
 *  becomes yours; its rows, comments and history stay, without an author. */
router.delete("/instance/users/:user_id", async (c) => {
  const ctx = c.get("ctx");
  const me = sessionSuperadmin(c);
  const userId = c.req.param("user_id");
  const avatar = AVATAR.key(getUser(ctx, userId));
  const plan = ctx.db.tx(() => {
    const gone = audit.userTarget(ctx, userId);
    const done = accounts.deleteUser(ctx, userId, me);
    audit.record(ctx, audit.byUser(me), "user.deleted", gone);
    return done;
  });
  await closeLive(ctx, [userId], "Account deleted");
  await dropObject(ctx, avatar);
  return c.json({ ok: true, workspaces: plan });
});

function membership(ctx: Ctx, userId: string, workspaceId: string): [Workspace, WorkspaceMember | undefined] {
  const ws = ctx.db.get<Workspace>("workspace", workspaceId);
  if (ctx.db.value('SELECT 1 FROM "user" WHERE id = ?', userId) === undefined || !ws) throw new NotFound("User or workspace not found");
  return [ws, getMembership(ctx, workspaceId, userId)];
}

/** Add a user to a workspace or change their role there. */
router.put("/instance/users/:user_id/workspaces/:workspace_id", async (c) => {
  const ctx = c.get("ctx");
  const me = superadmin(c);
  const userId = c.req.param("user_id");
  const wsId = uuidParam(c, "workspace_id");
  const b = await body(c, MembershipIn);
  const changed = ctx.db.tx(() => {
    const [ws, m] = membership(ctx, userId, wsId);
    if (!m) {
      addMembership(ctx, ws, userId, b.role, b.no_access, { notifyBy: me });
      audit.record(ctx, audit.byUser(me), "member.added", audit.userTarget(ctx, userId, ws.id), { role: b.role });
      return false;
    }
    ctx.db.run("UPDATE workspace_member SET role = ? WHERE id = ?", b.role, m.id);
    forgetMemberships(ctx);
    if (m.role === b.role) return false;
    audit.record(ctx, audit.byUser(me), "member.role_changed", audit.userTarget(ctx, userId, ws.id), { from: m.role, to: b.role });
    return true;
  });
  // An open socket keeps the rights it was opened with: close it, so that the page connects again with the new role.
  if (changed) closeLocal(ctx, [userId], "Role changed");
  return c.json({ ok: true });
});

/** Grant or revoke superadmin. The installation always keeps at least one. */
router.put("/instance/users/:user_id/superadmin", async (c) => {
  const ctx = c.get("ctx");
  const me = sessionSuperadmin(c);
  const userId = c.req.param("user_id");
  const b = await body(c, z.object({ superadmin: z.boolean() }));
  getUser(ctx, userId);
  ctx.db.tx(() => {
    setSuperadmin(ctx, userId, b.superadmin);
    audit.record(ctx, audit.byUser(me), b.superadmin ? "user.owner_granted" : "user.owner_removed", audit.userTarget(ctx, userId));
  });
  return c.json({ ok: true, superadmin: b.superadmin });
});

router.delete("/instance/users/:user_id/workspaces/:workspace_id", (c) => {
  const ctx = c.get("ctx");
  const me = superadmin(c);
  const [ws, m] = membership(ctx, c.req.param("user_id"), uuidParam(c, "workspace_id"));
  if (!m) throw new NotFound("Not a member");
  ctx.db.tx(() => {
    // What acts as the person in this workspace passes to you first (services/handOver.ts).
    const to = holderFor(ctx, m.user_id, me.id);
    if (to) handOver(ctx, m.user_id, to, { workspaceId: ws.id, by: audit.byUser(me), reason: "removed" });
    ctx.db.run("DELETE FROM workspace_member WHERE id = ?", m.id);
    audit.record(ctx, audit.byUser(me), "member.removed", audit.userTarget(ctx, m.user_id, ws.id));
  });
  forgetMemberships(ctx);
  // The person hears nothing more of this workspace: their sockets in this object close now.
  closeLocal(ctx, [m.user_id], "Removed from a workspace");
  return c.json({ ok: true });
});
