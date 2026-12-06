/** Workspaces (services/workspaces.py): first-run placement of new accounts, creating workspaces, adding members. */
import type { Ctx } from "../ctx";
import { nowIso, uuid } from "../db/sql";
import type { User, Workspace, WorkspaceMember } from "../models";
import { actor } from "./actor";
import { BoardService } from "./boards";
import { Conflict, Invalid, NotFound } from "./errors";
import { enqueue } from "./events";
import { ROLES, ensureUserSetting, setSuperadmin, superadminIds } from "./instance";
import { addMembership, getMembership } from "./memberships";

/** The job that builds the "Startup Templates" workspace for the first account (app/starter.py). */
export const STARTER_JOB = "starter_templates";

/** Runs once per account: the first user gets a fresh workspace and runs the installation. "First" means that the
 *  installation has no workspace and no superadmin: when the last workspace was deleted, an ordinary account does not
 *  become a superadmin. Later accounts come from
 *  administrators with their memberships (invites, Settings → Users), so nothing changes for them; one made without a
 *  workspace stays out until an admin adds it. Afterwards it does nothing, so people who leave every workspace stay out. True when it changed something. The TenantDO runs one
 *  request at a time, so two first requests can't both create a workspace. */
export function ensureMembership(ctx: Ctx, user: Pick<User, "id" | "name">, opts: { workspaceName?: string } = {}): boolean {
  const onboarded = ctx.db.value<number>("SELECT onboarded FROM user_setting WHERE user_id = ?", user.id);
  if (onboarded) return false;
  placeNewUser(ctx, user, opts.workspaceName);
  ensureUserSetting(ctx, user.id, { onboarded: true });
  return true;
}

function placeNewUser(ctx: Ctx, user: Pick<User, "id" | "name">, workspaceName?: string): void {
  if (Number(ctx.db.value("SELECT count(*) FROM workspace_member WHERE user_id = ?", user.id))) return;
  const oldest = ctx.db.one<Workspace>("workspace", "SELECT * FROM workspace ORDER BY created_at LIMIT 1");
  // A superadmin exists (deactivated ones count too): the installation has an owner, who makes the next workspace.
  if (!oldest && superadminIds(ctx).size === 0) {
    const ws = insertWorkspace(ctx, workspaceName?.trim() || "Plugboard", user.id);
    addMembership(ctx, ws, user.id, "admin");
    setSuperadmin(ctx, user.id, true); // the first account runs the installation
    new BoardService(ctx, actor({ type: "user", user_id: user.id, label: user.name })).create(ws.id, "My first board", { template: "project" });
    // Built by the job runner once this request is done; once only, since a retry would build on half of it.
    enqueue(ctx, STARTER_JOB, { user_id: user.id }, { maxAttempts: 1 });
  }
}

function insertWorkspace(ctx: Ctx, name: string, userId: string): Workspace {
  const now = nowIso();
  const ws = { id: uuid(), name, created_by: userId, created_at: now, updated_at: now } as unknown as Workspace;
  ctx.db.insert("workspace", ws);
  return ctx.db.get<Workspace>("workspace", ws.id)!;
}

export function createWorkspace(ctx: Ctx, userId: string, name: string): Workspace {
  if (!(name || "").trim()) throw new Invalid("Workspace name is required");
  const ws = insertWorkspace(ctx, name.trim(), userId);
  addMembership(ctx, ws, userId, "admin");
  return ws;
}

export function addMember(ctx: Ctx, ws: Workspace, email: string, role: string,
  opts: { noAccess?: boolean; notifyBy?: { name: string } | null } = {}): WorkspaceMember {
  if (!(ROLES as readonly string[]).includes(role)) throw new Invalid("Invalid role");
  const user = ctx.db.one<User>("user", 'SELECT * FROM "user" WHERE lower(email) = ?', email.trim().toLowerCase());
  if (!user) throw new NotFound("No user with that email has signed up yet");
  if (getMembership(ctx, ws.id, user.id)) throw new Conflict("Already a member");
  return addMembership(ctx, ws, user.id, role, Boolean(opts.noAccess), { notifyBy: opts.notifyBy ?? undefined });
}
