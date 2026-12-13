/** Email invitations for people who don't have an account yet (api/routes/invites.py).
 *
 *  An admin invites an address; the email links to /invite#<token>, where the person picks a name and password. Accepting
 *  creates the account through Better Auth's internals (public sign-ups don't exist)
 *  and adds the workspace membership. */
import { checkSeat } from "../../services/entitlements";
import { Hono, type Context } from "hono";
import { z } from "zod";
import type { Ctx } from "../../ctx";
import { nowIso, uuid } from "../../db/sql";
import type { Invite, User, Workspace } from "../../models";
import { requireWorkspace } from "../../services/access";
import * as audit from "../../services/audit";
import * as authAdmin from "../../services/authAdmin";
import { Invalid, NotFound } from "../../services/errors";
import { INVITE_RATE_PER_MINUTE, INVITE_TTL_DAYS, MAX_DISPLAY_NAME, MAX_PENDING_INVITES, MAX_WORKSPACE_NAME, cleanDisplayName, isSuperadmin } from "../../services/instance";
import * as mail from "../../services/mail";
import { addMembership, getMembership } from "../../services/memberships";
import * as ratelimit from "../../services/ratelimit";
import { EMAIL_RE, sha256Hex, tokenUrlsafe } from "../../services/validation";
import type { HonoEnv } from "../app";
import { type Auth, currentUser } from "../deps";
import { body, uuidParam } from "../validate";

export const router = new Hono<HonoEnv>();

const AcceptIn = z.object({ name: z.string().max(1000), password: z.string().max(1000) });
const InviteTokenIn = z.object({ token: z.string().max(500) });
const AcceptTokenIn = AcceptIn.extend({ token: z.string().max(500) });
/** The accept request comes without a session: a small body is enough. */
const PUBLIC_BODY_BYTES = 16 * 1024;
/** The longest email address (RFC 5321). */
const MAX_EMAIL = 254;

/** Refuse a new invite when the workspace has MAX_PENDING_INVITES that wait for an answer. An address that has an
 *  invite already only gets a new link, so it always passes. */
function roomForInvite(ctx: Ctx, workspaceId: string, email: string): void {
  if (ctx.db.value("SELECT 1 FROM invite WHERE workspace_id = ? AND lower(email) = ? AND accepted_at IS NULL", workspaceId, email) !== undefined) return;
  const pending = Number(ctx.db.value("SELECT count(*) FROM invite WHERE workspace_id = ? AND accepted_at IS NULL", workspaceId) ?? 0);
  if (pending >= MAX_PENDING_INVITES) {
    throw new Invalid(`This workspace has ${MAX_PENDING_INVITES} invites that wait for an answer. Revoke some before you send more.`);
  }
}

const short = (text: string, max: number) => [...text].slice(0, max).join("");

export function inviteOut(i: Invite): Record<string, unknown> {
  return {
    id: i.id, email: i.email, role: i.role, no_access: Boolean(i.no_access), created_at: i.created_at ?? null,
    expires_at: i.expires_at, expired: i.expires_at < nowIso(),
  };
}

/** Create (or refresh) the pending invite for this address and queue the email with the link. It awaits once (hashing
 *  the token) before its writes, which are one transaction.
 *
 *  An invite sends email to an address that did not ask for it, so each send (a new invite, a resend) is limited:
 *  per invited address, per inviter and per customer (`ratelimit.INVITE_SEND`, kept in `_meta`), and a workspace holds
 *  at most MAX_PENDING_INVITES pending invites. The names in the email are cut to their maximum length. */
export async function sendInvite(ctx: Ctx, workspace: Workspace, email: string, role: string, inviter: Pick<User, "id" | "name" | "email">,
  opts: { noAccess?: boolean } = {}): Promise<Invite> {
  if (!mail.configured(ctx)) {
    throw new Invalid("Email isn't set up for this installation, so invites can't be sent. Create the account with a password instead.");
  }
  email = email.trim().toLowerCase();
  if (email.length > MAX_EMAIL || !EMAIL_RE.test(email)) throw new Invalid("Enter a valid email address");
  roomForInvite(ctx, workspace.id, email);
  ratelimit.checkKept(ctx, `invite-send:to:${email}`, ...ratelimit.INVITE_SEND.address);
  ratelimit.checkKept(ctx, `invite-send:by:${inviter.id}`, ...ratelimit.INVITE_SEND.inviter);
  ratelimit.checkKept(ctx, "invite-send:all", ...ratelimit.INVITE_SEND.tenant);
  const token = tokenUrlsafe(32);
  const tokenHash = await sha256Hex(token);
  return ctx.db.tx(() => {
    const now = nowIso();
    const expires = new Date(Date.now() + INVITE_TTL_DAYS * 86_400_000).toISOString();
    const noAccess = Boolean(opts.noAccess) && role !== "admin";
    let invite = ctx.db.one<Invite>("invite", "SELECT * FROM invite WHERE workspace_id = ? AND lower(email) = ? AND accepted_at IS NULL", workspace.id, email);
    if (!invite) {
      roomForInvite(ctx, workspace.id, email); // again: the hash was awaited
      invite = {
        id: uuid(), workspace_id: workspace.id, email, role, no_access: noAccess, token_hash: tokenHash, invited_by: inviter.id,
        expires_at: expires, accepted_at: null, created_at: now, updated_at: now,
      };
      ctx.db.insert("invite", invite);
    } else {
      Object.assign(invite, { role, token_hash: tokenHash, invited_by: inviter.id, expires_at: expires, no_access: noAccess, updated_at: now });
      ctx.db.update("invite", { role, token_hash: tokenHash, invited_by: inviter.id, expires_at: expires, no_access: noAccess, updated_at: now }, "id = ?", invite.id);
    }
    // The token goes after `#`: a browser never sends it, so no access log holds it.
    const url = `${ctx.tenant.origin.replace(/\/+$/, "")}/invite#${token}`;
    const heading = `${short(inviter.name || inviter.email, MAX_DISPLAY_NAME)} invited you to “${short(workspace.name, MAX_WORKSPACE_NAME)}”`;
    const [text, page] = mail.render(ctx, {
      heading,
      lines: ["You've been invited to collaborate on Plugboard. Choose a name and password to activate your account.",
        `This link works once and expires in ${INVITE_TTL_DAYS} days.`],
      button: ["Activate your account", url],
      footer: "If you weren't expecting this, you can ignore this email.",
      eyebrow: "Invitation",
    });
    mail.queue(ctx, email, heading, text, page);
    audit.record(ctx, audit.byUser(inviter), "invite.sent", { kind: "invite", id: invite.id, label: email, workspace_id: workspace.id }, { role });
    return invite;
  });
}

router.get("/workspaces/:workspace_id/invites", (c) => {
  const ctx = c.get("ctx");
  const wsId = uuidParam(c, "workspace_id");
  requireWorkspace(ctx, wsId, currentUser(c).actor, "admin");
  return c.json(ctx.db.all<Invite>("invite", "SELECT * FROM invite WHERE workspace_id = ? AND accepted_at IS NULL ORDER BY created_at DESC", wsId).map(inviteOut));
});

function adminInvite(ctx: Ctx, inviteId: string, auth: Auth): Invite {
  const invite = ctx.db.get<Invite>("invite", inviteId);
  if (!invite || invite.accepted_at !== null) throw new NotFound("Invite not found");
  if (!auth.actor.workspace_scope && isSuperadmin(ctx, auth.user.id)) return invite; // superadmins manage invites for every workspace
  requireWorkspace(ctx, invite.workspace_id, auth.actor, "admin");
  return invite;
}

router.post("/invites/:invite_id/resend", async (c) => {
  const ctx = c.get("ctx");
  const auth = currentUser(c);
  const invite = adminInvite(ctx, uuidParam(c, "invite_id"), auth);
  const ws = ctx.db.get<Workspace>("workspace", invite.workspace_id)!;
  return c.json(inviteOut(await sendInvite(ctx, ws, invite.email, invite.role, auth.user, { noAccess: invite.no_access })));
});

router.delete("/invites/:invite_id", (c) => {
  const ctx = c.get("ctx");
  const auth = currentUser(c);
  const invite = adminInvite(ctx, uuidParam(c, "invite_id"), auth);
  ctx.db.tx(() => {
    ctx.db.run("DELETE FROM invite WHERE id = ?", invite.id);
    audit.record(ctx, auth.actor, "invite.revoked", { kind: "invite", id: invite.id, label: invite.email, workspace_id: invite.workspace_id });
  });
  return c.json({ ok: true });
});

// ── public: opened from the email, no session ──
const INVALID = "This invite link is invalid or has already been used";

/** The rate limit of the invite links, per client address. Kept in `_meta`: it survives when the TenantDO leaves memory. */
function limited(c: Context<HonoEnv>): void {
  ratelimit.checkKept(c.get("ctx"), `invite:${ratelimit.clientIp(c.req.raw)}`, INVITE_RATE_PER_MINUTE);
}

/** The invite of the link. Call `limited` first. `token`: from the body; else the path (the older routes). */
async function byToken(c: Context<HonoEnv>, token?: string): Promise<Invite> {
  const ctx = c.get("ctx");
  const invite = ctx.db.one<Invite>("invite", "SELECT * FROM invite WHERE token_hash = ?", await sha256Hex(token ?? c.req.param("token") ?? ""));
  if (!invite || invite.accepted_at !== null) throw new NotFound(INVALID);
  if (invite.expires_at < nowIso()) throw new Invalid("This invite has expired. Ask for a new one.");
  return invite;
}

function userByEmail(ctx: Ctx, email: string): User | undefined {
  return ctx.db.one<User>("user", 'SELECT * FROM "user" WHERE lower(email) = ?', email.toLowerCase());
}

function inviteInfo(ctx: Ctx, invite: Invite): Record<string, unknown> {
  const ws = ctx.db.get<Workspace>("workspace", invite.workspace_id);
  const inviter = invite.invited_by ? ctx.db.one<User>("user", 'SELECT * FROM "user" WHERE id = ?', invite.invited_by) : undefined;
  return { email: invite.email, workspace: ws ? ws.name : "", invited_by: inviter ? inviter.name : null, account_exists: Boolean(userByEmail(ctx, invite.email)) };
}

/** The invite of a token in the body (the page has it after `#`). The token is never in a URL, so no access log holds it.
 *  Registered before the routes with the token in the path, which would match `check` as a token. */
router.post("/invites/accept/check", async (c) => {
  limited(c);
  const b = await body(c, InviteTokenIn, { maxBytes: PUBLIC_BODY_BYTES });
  return c.json(inviteInfo(c.get("ctx"), await byToken(c, b.token)));
});

/** Accept the invite of a token in the body. */
router.post("/invites/accept", async (c) => {
  limited(c); // before the body is read
  const b = await body(c, AcceptTokenIn, { maxBytes: PUBLIC_BODY_BYTES });
  return c.json(await accept(c, await byToken(c, b.token), b));
});

/** The older routes, with the token in the path. Kept for one release, for the links of the emails sent before. */
router.get("/invites/accept/:token", async (c) => {
  limited(c);
  return c.json(inviteInfo(c.get("ctx"), await byToken(c)));
});

router.post("/invites/accept/:token", async (c) => {
  limited(c); // before the body is read
  const b = await body(c, AcceptIn, { maxBytes: PUBLIC_BODY_BYTES });
  return c.json(await accept(c, await byToken(c), b));
});

async function accept(c: Context<HonoEnv>, invite: Invite, b: { name: string; password: string }): Promise<Record<string, unknown>> {
  const ctx = c.get("ctx");
  const user = userByEmail(ctx, invite.email);
  const existing = Boolean(user);
  let userId: string;
  if (!user) {
    const name = cleanDisplayName(b.name);
    if (!name) throw new Invalid("Your name is required");
    checkSeat(ctx, "\u0000new"); // before the account exists, so a full plan leaves none behind
    userId = (await authAdmin.createUser(ctx, name, invite.email, b.password)).id;
  } else userId = user.id;
  ctx.db.tx(() => {
    // The account was made across an await: the invite may have been used or revoked meanwhile.
    const fresh = ctx.db.get<Invite>("invite", invite.id);
    if (!fresh || fresh.accepted_at !== null) throw new NotFound(INVALID);
    const ws = ctx.db.get<Workspace>("workspace", invite.workspace_id);
    if (ws && !getMembership(ctx, ws.id, userId)) addMembership(ctx, ws, userId, invite.role, invite.no_access);
    ctx.db.update("invite", { accepted_at: nowIso(), updated_at: nowIso() }, "id = ?", invite.id);
    audit.record(ctx, { type: "user", user_id: userId, label: invite.email }, "invite.accepted",
      { kind: "invite", id: invite.id, label: invite.email, workspace_id: invite.workspace_id }, { new_account: !existing });
  });
  return { ok: true, email: invite.email, existing_account: existing, workspace_id: invite.workspace_id };
}
