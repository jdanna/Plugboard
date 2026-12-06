/** Workspace memberships: looking them up and adding people. A member is always loaded with its grants (`grant_rows`). */
import type { Ctx } from "../ctx";
import { checkSeat } from "./entitlements";
import { nowIso, uuid } from "../db/sql";
import type { MemberAccess, Workspace, WorkspaceMember } from "../models";
import { NotFound } from "./errors";
import { notifyAddedToWorkspace } from "./notifications";

type MemberRow = Omit<WorkspaceMember, "grant_rows">;

export function withGrants(ctx: Ctx, members: MemberRow[]): WorkspaceMember[] {
  if (!members.length) return [];
  const grants = ctx.db.whereIn<MemberAccess>("member_access", "member_id", members.map((m) => m.id), "ORDER BY page_type, page_id");
  const by = new Map<string, MemberAccess[]>();
  for (const g of grants) {
    const list = by.get(g.member_id) ?? [];
    list.push(g);
    by.set(g.member_id, list);
  }
  return members.map((m) => ({ ...m, grant_rows: by.get(m.id) ?? [] }));
}

export function getMembership(ctx: Ctx, workspaceId: string, userId: string | null | undefined): WorkspaceMember | undefined {
  if (!userId) return undefined;
  const key = `member:${workspaceId}:${userId}`;
  if (ctx.info.has(key)) return ctx.info.get(key) as WorkspaceMember | undefined;
  const m = ctx.db.one<MemberRow>("workspace_member", "SELECT * FROM workspace_member WHERE workspace_id = ? AND user_id = ?", workspaceId, userId);
  const out = m ? withGrants(ctx, [m])[0] : undefined;
  ctx.info.set(key, out);
  return out;
}

/** Forget cached memberships (after changing members or grants). */
export function forgetMemberships(ctx: Ctx): void {
  for (const k of [...ctx.info.keys()]) if (k.startsWith("member:") || k.startsWith("vis:")) ctx.info.delete(k);
}

export function requireMember(ctx: Ctx, workspaceId: string, userId: string): WorkspaceMember {
  const m = getMembership(ctx, workspaceId, userId);
  if (!m) throw new NotFound("Member not found");
  return m;
}

export function membersOf(ctx: Ctx, workspaceId: string): WorkspaceMember[] {
  return withGrants(ctx, ctx.db.all<MemberRow>("workspace_member", "SELECT * FROM workspace_member WHERE workspace_id = ? ORDER BY created_at", workspaceId));
}

export function membershipsOf(ctx: Ctx, userId: string): WorkspaceMember[] {
  return withGrants(ctx, ctx.db.all<MemberRow>("workspace_member", "SELECT * FROM workspace_member WHERE user_id = ? ORDER BY created_at", userId));
}

/** Add someone to a workspace (callers check they aren't in it yet). `notifyBy` emails them that this person added them. */
export function addMembership(ctx: Ctx, ws: Workspace, userId: string, role: string, noAccess = false,
  opts: { notifyBy?: { name: string } } = {}): WorkspaceMember {
  checkSeat(ctx, userId);
  const m: MemberRow = {
    id: uuid(), workspace_id: ws.id, user_id: userId, role, restricted: noAccess && role !== "admin",
    created_at: nowIso(), start_page_kind: null, start_page_id: null,
  };
  ctx.db.insert("workspace_member", m);
  forgetMemberships(ctx);
  if (opts.notifyBy) notifyAddedToWorkspace(ctx, userId, ws, opts.notifyBy.name);
  return { ...m, grant_rows: [] };
}
