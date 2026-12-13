/** Deactivating and deleting accounts (services/accounts.py; owners, Settings → Users).
 *
 *  Deactivating keeps memberships and People values, while its sessions end and sign-in, cookies and API keys are refused
 *  (`api/deps.ts`, Better Auth's session hook). What acts as the account (public links, forms, calendar feeds, inbound
 *  hooks, webhooks, automations, running imports) passes to an owner and keeps working (services/handOver.ts; the
 *  route calls it). Leaving a workspace does the same for what the account held there. Deleting removes the account; whatever it owned (`OWNED`) passes to the superadmin deleting it, who
 *  becomes admin of every workspace where something needs them to see or act (`deletionPlan`). The public links and forms
 *  of a member with restricted access do not pass on: they read as their creator, so the superadmin would show more
 *  through them than the member could see. They are deleted with the account. Authorship (rows,
 *  comments, history, files) isn't handed over: those columns fall to NULL with the account, and history keeps the name. */
import { checkSeat } from "./entitlements";
import type { Ctx } from "../ctx";
import { ids, nowIso } from "../db/sql";
import { type User, type Workspace, isPrivate } from "../models";
import { setAccess } from "./access";
import { actor as makeActor } from "./actor";
import { Invalid, NotFound } from "./errors";
import { BOARD_FOLDERS, domainEvent, publish } from "./events";
import { ensureUserSetting } from "./instance";
import { addMembership, forgetMemberships, getMembership } from "./memberships";
import { invalidateNames } from "./computed";

/** Tables owned through `created_by`: handed to the deleting superadmin. Links, forms and hooks act as it; private pages
 *  and folders are visible only to it; the rest is attribution (who may make a shared folder private, who set something up). */
export const OWNED = ["public_link", "inbound_hook", "webhook_subscription", "automation", "board_folder", "board", "board_view",
  "notebook", "pane", "workspace", "integration_connection"] as const;

function userExists(ctx: Ctx, userId: string): boolean {
  return ctx.db.value('SELECT 1 FROM "user" WHERE id = ?', userId) !== undefined;
}

/** Deactivate (signing the account out everywhere) or reactivate it. Returns when it was deactivated, or null. */
export function setDeactivated(ctx: Ctx, userId: string, on: boolean, opts: { by: string }): string | null {
  if (userId === opts.by) throw new Invalid("You can't deactivate your own account");
  if (!userExists(ctx, userId)) throw new NotFound("User not found");
  ensureUserSetting(ctx, userId);
  const at = ctx.db.value<string | null>("SELECT deactivated_at FROM user_setting WHERE user_id = ?", userId) ?? null;
  if (on && at === null) {
    ctx.db.run("UPDATE user_setting SET deactivated_at = ?, deactivated_by = ?, updated_at = ? WHERE user_id = ?", nowIso(), opts.by, nowIso(), userId);
    ctx.db.run("DELETE FROM session WHERE userId = ?", userId);
  } else if (!on) {
    // Coming back takes a seat again (if they are in a workspace): refuse when the plan's seats are full.
    if (at !== null && ctx.db.value("SELECT 1 FROM workspace_member WHERE user_id = ? LIMIT 1", userId)) checkSeat(ctx, userId);
    ctx.db.run("UPDATE user_setting SET deactivated_at = NULL, deactivated_by = NULL, updated_at = ? WHERE user_id = ?", nowIso(), userId);
  }
  return ctx.db.value<string | null>("SELECT deactivated_at FROM user_setting WHERE user_id = ?", userId) ?? null;
}

type Counts = Map<string, Record<string, number>>;

/** Workspaces where the account has restricted access (`access.isRestricted`: admins never have). */
function restrictedIn(ctx: Ctx, userId: string): Set<string> {
  return new Set(ctx.db.raw<{ workspace_id: string }>(
    "SELECT workspace_id FROM workspace_member WHERE user_id = ? AND restricted = 1 AND role != 'admin'", userId).map((m) => m.workspace_id));
}

/** Per workspace, how many of each kind of thing the account owns (trashed pages included: restoring needs an owner). */
function counts(ctx: Ctx, userId: string): Counts {
  const out: Counts = new Map();
  const add = (ws: string, key: string, n: number) => {
    const c = out.get(ws) ?? {};
    c[key] = (c[key] ?? 0) + Number(n);
    out.set(ws, c);
  };
  // The links of a restricted member are deleted, not handed over (`deleteUser`).
  const restricted = restrictedIn(ctx, userId);
  for (const r of ctx.db.raw<{ ws: string; kind: string; n: number }>(
    "SELECT workspace_id AS ws, kind, count(*) AS n FROM public_link WHERE created_by = ? GROUP BY workspace_id, kind", userId)) {
    if (!restricted.has(r.ws)) add(r.ws, r.kind === "form" ? "forms" : "links", r.n);
  }
  for (const [key, table] of [["hooks", "inbound_hook"], ["automations", "automation"]] as const) {
    for (const r of ctx.db.raw<{ ws: string; n: number }>(
      `SELECT b.workspace_id AS ws, count(*) AS n FROM ${table} t JOIN board b ON b.id = t.board_id WHERE t.created_by = ? GROUP BY b.workspace_id`, userId)) {
      add(r.ws, key, r.n);
    }
  }
  for (const r of ctx.db.raw<{ ws: string; n: number }>(
    "SELECT workspace_id AS ws, count(*) AS n FROM webhook_subscription WHERE created_by = ? GROUP BY workspace_id", userId)) add(r.ws, "webhooks", r.n);
  for (const table of ["board", "board_folder", "notebook", "pane"]) {
    // Subitems boards follow their parent.
    for (const r of ctx.db.raw<{ ws: string; visibility: string; n: number }>(
      `SELECT workspace_id AS ws, visibility, count(*) AS n FROM ${table} WHERE created_by = ?${table === "board" ? " AND kind = 'board'" : ""}
       GROUP BY workspace_id, visibility`, userId)) {
      add(r.ws, isPrivate(r.visibility) ? "private_pages" : "pages", r.n);
    }
  }
  return out;
}

const PLAN_KEYS = ["links", "forms", "hooks", "private_pages", "pages", "automations", "webhooks"] as const;

/** What deleting the account does, per workspace it's in or owns something in: what passes to `by`, whether they're made
 *  admin there (to act and see as the links, forms, hooks and private pages now theirs, or because the account was the
 *  only admin), sorted by workspace name. */
export function deletionPlan(ctx: Ctx, userId: string, opts: { by: string }): Record<string, any>[] {
  if (userId === opts.by) throw new Invalid("You can't delete your own account");
  if (!userExists(ctx, userId)) throw new NotFound("User not found");
  const owned = counts(ctx, userId);
  const rolesOf = (uid: string) => new Map(ctx.db.raw<{ workspace_id: string; role: string }>(
    "SELECT workspace_id, role FROM workspace_member WHERE user_id = ?", uid).map((m) => [m.workspace_id, m.role]));
  const roles = rolesOf(userId);
  const mine = rolesOf(opts.by);
  const admins = new Map(ctx.db.raw<{ workspace_id: string; n: number }>(
    `SELECT workspace_id, count(*) AS n FROM workspace_member WHERE role = 'admin' AND workspace_id IN (SELECT value FROM json_each(?))
     GROUP BY workspace_id`, ids(roles.keys())).map((r) => [r.workspace_id, Number(r.n)]));
  const wsIds = new Set([...roles.keys(), ...owned.keys()]);
  const names = new Map(ctx.db.raw<{ id: string; name: string }>(
    "SELECT id, name FROM workspace WHERE id IN (SELECT value FROM json_each(?))", ids(wsIds)).map((w) => [w.id, w.name]));
  const out: Record<string, any>[] = [];
  for (const ws of wsIds) {
    const c = owned.get(ws) ?? {};
    const onlyAdmin = roles.get(ws) === "admin" && (admins.get(ws) ?? 0) <= 1;
    const needs = onlyAdmin || ["links", "forms", "hooks", "private_pages"].some((k) => c[k]);
    out.push({
      id: ws, name: names.get(ws) ?? "", role: roles.get(ws) ?? null, only_admin: onlyAdmin,
      your_role: mine.get(ws) ?? null, made_admin: needs && mine.get(ws) !== "admin",
      ...Object.fromEntries(PLAN_KEYS.map((k) => [k, c[k] ?? 0])),
    });
  }
  const key = (w: Record<string, any>) => String(w.name).toLowerCase();
  return out.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** Delete the account, handing what it owned to `by` (see `deletionPlan`, which it returns). The caller then drops the
 *  account's profile picture. */
export function deleteUser(ctx: Ctx, userId: string, by: Pick<User, "id" | "name" | "email">): Record<string, any>[] {
  const plan = deletionPlan(ctx, userId, { by: by.id });
  for (const w of plan) if (w.made_admin) makeAdmin(ctx, w.id, by.id);
  // Names show in rows' derived values (People, Created by): recompute the boards they could appear on, while the
  // memberships that find them still exist.
  invalidateNames(ctx, `b.workspace_id IN (SELECT workspace_id FROM workspace_member WHERE user_id = ?)
    OR b.id IN (SELECT board_id FROM "row" WHERE created_by = ? OR updated_by = ?)`, userId, userId, userId);
  // Before the hand-over: a restricted member's links must not start to read as the superadmin.
  const restricted = restrictedIn(ctx, userId);
  if (restricted.size) {
    ctx.db.run("DELETE FROM public_link WHERE created_by = ? AND workspace_id IN (SELECT value FROM json_each(?))", userId, ids(restricted));
  }
  for (const table of OWNED) ctx.db.run(`UPDATE ${table} SET created_by = ? WHERE created_by = ?`, by.id, userId);
  ctx.db.run('DELETE FROM "user" WHERE id = ?', userId); // sessions, accounts, memberships, settings, keys… cascade
  ctx.info.clear(); // cached boards and memberships named the account
  // Private pages changed hands: refresh who sees what in each workspace.
  const act = makeActor({ type: "user", user_id: by.id, label: by.name || by.email });
  for (const w of plan) publish(ctx, domainEvent({ type: BOARD_FOLDERS, workspace_id: w.id, board_id: null, actor: act, visibility: true }));
  return plan;
}

/** Make `userId` admin of the workspace, with full access (a new member when it is none: `addMembership` checks the
 *  plan's seats and can refuse). */
export function makeAdmin(ctx: Ctx, workspaceId: string, userId: string): void {
  const m = getMembership(ctx, workspaceId, userId);
  if (!m) {
    addMembership(ctx, ctx.db.get<Workspace>("workspace", workspaceId)!, userId, "admin");
  } else {
    ctx.db.run("UPDATE workspace_member SET role = 'admin' WHERE id = ?", m.id);
    m.role = "admin";
    setAccess(ctx, m, null); // admins see everything
    forgetMemberships(ctx);
  }
}
