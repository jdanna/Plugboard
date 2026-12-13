/** The hand-over of what acts as a person, when the person is deactivated or leaves a workspace (decision of
 *  2026-12-12): their public links (views, panes, notebooks, forms, calendar feeds), inbound hooks, outgoing webhooks,
 *  automations and running imports pass to an owner and keep working. Nothing acts as a deactivated person.
 *
 *  - The new holder is the owner who does the action, else the first active owner of the organization (`holderFor`).
 *  - A member with restricted access: a link that shows the same as the member saw passes too (`keepsScope`): a view or
 *    a feed of a view that the member's grant holds, and a form of a board that the grant holds whole. The link's rows
 *    are then the view's rows for the owner as for the member, because the link route applies the creator's row gate
 *    on top of the view (routes/publicLinks.ts). The member's pane and notebook links, and a link outside the grant, are
 *    deleted: a pane or a notebook reads pages with its reader's visibility (`readerVisibility`, `visibleWidgets`), so
 *    as the owner it would show more than the member could see. Rule: a public link never shows more than its
 *    creator could see when they made it.
 *  - The holder becomes admin of each workspace where a link, a form, a hook, a webhook or an import passes to them, so
 *    that these keep the access they act with.
 *  - The audit log gets `user.handed_over` with the counts.
 *  - Pages, folders, views and connections do not pass: a private page stays private to its maker. An account's deletion
 *    still hands those over.
 *  - Safety net: a token or a job that a deactivated person still holds (made before this rule) is handed over at its
 *    first use (`takeOver`), and the hourly retention pass hands over what is left (`handOverLeft`). A hosted cell does
 *    the same when the home's account data arrives, because the deactivation happens in the home.
 *  - A reactivated person gets nothing back. */
import type { Ctx } from "../ctx";
import { ids, nowIso } from "../db/sql";
import type { Board, PublicLink, WorkspaceMember } from "../models";
import { boardGrant, isRestricted, rootBoardId } from "./access";
import { makeAdmin } from "./accounts";
import { actor as makeActor, type Actor } from "./actor";
import * as audit from "./audit";
import { BOARD_FOLDERS, domainEvent, enqueue, publish } from "./events";
import { ROLE_RANK } from "./instance";
import { forgetMemberships, getMembership } from "./memberships";

/** The `_meta` keys of the running imports (services/monday/runs.ts and services/workspaceImport/runs.ts `RUN`, `WORK`).
 *  Kept here as text: those modules import the board services, and this module is imported by modules that they import. */
export const IMPORT_KEYS = { monday: "monday_import:", workspace: "ws_import:", workspaceWork: "ws_import_work:", workspaceUndo: "workspace_import_undo" } as const;

export type HandOverReason = "deactivated" | "removed" | "first_use" | "left_over";
export const KINDS = ["links", "forms", "feeds", "hooks", "webhooks", "automations", "imports"] as const;
export type Kind = (typeof KINDS)[number];
export type HandOverCounts = Record<Kind | "links_deleted", number>;
/** The counts of a hand-over: what passed (`KINDS`), the links deleted, the workspace imports stopped, and what stayed
 *  because the holder could not become admin of its workspace. */
export type HandOverResult = HandOverCounts & { imports_stopped: number; admin_failed: number };

interface RunRow { key: string; value: string }
interface Run { workspace: string; user: string | null; label: string; status: string }

/** Whether the account is deactivated. Each database has the account settings (a hosted cell holds a copy). */
export function deactivated(ctx: Pick<Ctx, "db">, userId: string | null | undefined): boolean {
  if (!userId) return false;
  return ctx.db.value("SELECT 1 FROM user_setting WHERE user_id = ? AND deactivated_at IS NOT NULL", userId) !== undefined;
}

/** The owner who takes over from `from`: `prefer` when it is an active owner and not `from`, else the active owner with
 *  the oldest account. Null when the organization has no other active owner. */
export function holderFor(ctx: Pick<Ctx, "db">, from: string, prefer?: string | null): string | null {
  const active = (id: string) => id !== from && ctx.db.value(
    "SELECT 1 FROM user_setting s JOIN \"user\" u ON u.id = s.user_id WHERE s.user_id = ? AND s.superadmin = 1 AND s.deactivated_at IS NULL", id) !== undefined;
  if (prefer && active(prefer)) return prefer;
  return ctx.db.value<string>(
    `SELECT s.user_id FROM user_setting s JOIN "user" u ON u.id = s.user_id
     WHERE s.superadmin = 1 AND s.deactivated_at IS NULL AND s.user_id != ? ORDER BY u.createdAt, u.id LIMIT 1`, from) ?? null;
}

function runs(ctx: Pick<Ctx, "db">, prefix: string): { key: string; run: Run }[] {
  return ctx.db.raw<RunRow>("SELECT key, value FROM _meta WHERE key >= ? AND key < ?", prefix, prefix.slice(0, -1) + ";")
    .map((r) => ({ key: r.key, run: JSON.parse(r.value) as Run }));
}

/** The running imports of `from` (in `workspaceId` only, when given). */
function runningImports(ctx: Pick<Ctx, "db">, from: string, workspaceId?: string): { key: string; run: Run; kind: "monday" | "workspace" }[] {
  const out: { key: string; run: Run; kind: "monday" | "workspace" }[] = [];
  for (const kind of ["monday", "workspace"] as const) {
    for (const r of runs(ctx, IMPORT_KEYS[kind])) {
      if (r.run.status === "running" && r.run.user === from && (!workspaceId || r.run.workspace === workspaceId)) out.push({ ...r, kind });
    }
  }
  return out;
}

/** Whether a restricted member's link shows the same to everyone who holds it: a view or a calendar feed of a view
 *  that the member's grant holds (or of a board that it holds whole), or a form of a board that the grant holds whole
 *  (only then could the member make it: routes/publicLinks.ts `target`). Pane and notebook links never: they read pages
 *  with their holder's visibility. */
export function keepsScope(ctx: Pick<Ctx, "db">, link: PublicLink, member: WorkspaceMember | undefined): boolean {
  if (!member || !link.board_id || !["view", "calendar", "form"].includes(link.kind)) return false;
  const board = ctx.db.get<Board>("board", link.board_id);
  if (!board || board.workspace_id !== link.workspace_id) return false;
  const grant = boardGrant(member, rootBoardId(board));
  if (grant === null) return false;
  if (grant.views === null) return true;
  return link.kind !== "form" && link.view_id !== null && grant.views.has(link.view_id);
}

/** Why a workspace import of a person stops instead of passing: the owner would read the source with more access. */
export const IMPORT_STOPPED = "The import stopped: the account that started it no longer has access, and its access to the source workspace was "
  + "limited, so nobody else can finish it.";

/** Hand what `from` holds to the owner `to`: everything, or what is in `workspaceId`. `kinds`: only these (all when
 *  not given). Runs in one transaction (the caller's, when it has one). Returns the counts; writes the audit event when
 *  anything passed, was deleted or could not pass.
 *
 *  Order: first the holder becomes admin where something needs it. In a workspace where that fails (a full plan), the
 *  links, forms, feeds, hooks, webhooks and imports stay with `from` and are counted in `admin_failed`, not as handed
 *  over: they would not work for the holder. A workspace import passes only when `from` had full access to the source
 *  workspace: the holder reads the source with their own access, so a copy could hold more than `from` could see. Such
 *  an import fails instead, and its undo removes what it made (`imports_stopped`). */
export function handOver(ctx: Ctx, from: string, to: string, opts: { workspaceId?: string; by: Pick<Actor, "type" | "user_id" | "label"> | null;
  reason: HandOverReason; kinds?: readonly Kind[] }): HandOverResult {
  const want = new Set<Kind>(opts.kinds ?? KINDS);
  const ws = opts.workspaceId ?? null;
  const counts = Object.fromEntries([...KINDS, "links_deleted", "imports_stopped", "admin_failed"].map((k) => [k, 0])) as HandOverResult;
  return ctx.db.tx(() => {
    const inScope = ws ? " AND workspace_id = ?" : "";
    const scopeArgs = ws ? [ws] : [];
    const linkKinds = [want.has("links") && "link", want.has("forms") && "form", want.has("feeds") && "calendar"].filter(Boolean) as string[];
    const kindOf = "CASE kind WHEN 'form' THEN 'form' WHEN 'calendar' THEN 'calendar' ELSE 'link' END";

    // 1. A restricted member's links that would show more as the owner are deleted (see `keepsScope`).
    if (linkKinds.length) {
      const restricted = ctx.db.raw<{ workspace_id: string }>(
        `SELECT workspace_id FROM workspace_member WHERE user_id = ? AND restricted = 1 AND role != 'admin'${inScope}`, from, ...scopeArgs)
        .map((m) => m.workspace_id);
      if (restricted.length) {
        const drop = ctx.db.raw<PublicLink>("SELECT * FROM public_link WHERE created_by = ? AND workspace_id IN (SELECT value FROM json_each(?))",
          from, ids(restricted)).filter((l) => !keepsScope(ctx, l, getMembership(ctx, l.workspace_id, from))).map((l) => l.id);
        counts.links_deleted = drop.length;
        if (drop.length) ctx.db.run("DELETE FROM public_link WHERE id IN (SELECT value FROM json_each(?))", ids(drop));
      }
    }

    // 2. What needs the holder as admin, per workspace.
    const links = linkKinds.length ? ctx.db.raw<{ workspace_id: string; k: string; n: number }>(
      `SELECT workspace_id, ${kindOf} AS k, count(*) AS n FROM public_link WHERE created_by = ?${inScope}
       AND ${kindOf} IN (SELECT value FROM json_each(?)) GROUP BY workspace_id, k`, from, ...scopeArgs, ids(linkKinds)) : [];
    const onBoards = (table: string) => ctx.db.raw<{ workspace_id: string; n: number }>(
      `SELECT b.workspace_id, count(*) AS n FROM ${table} t JOIN board b ON b.id = t.board_id WHERE t.created_by = ?${ws ? " AND b.workspace_id = ?" : ""}
       GROUP BY b.workspace_id`, from, ...scopeArgs);
    const hooks = want.has("hooks") ? onBoards("inbound_hook") : [];
    const automations = want.has("automations") ? onBoards("automation") : [];
    const webhooks = want.has("webhooks") ? ctx.db.raw<{ workspace_id: string; n: number }>(
      `SELECT workspace_id, count(*) AS n FROM webhook_subscription WHERE created_by = ?${inScope} GROUP BY workspace_id`, from, ...scopeArgs) : [];
    const imports = want.has("imports") ? runningImports(ctx, from, ws ?? undefined) : [];
    const stopped = new Set<string>();
    for (const r of imports) {
      if (r.kind !== "workspace") continue;
      const source = String((r.run as Run & { source?: { id?: string } }).source?.id ?? "");
      // Only a membership with full access in this database proves it. A hosted cell has no member rows of another
      // workspace, so there the import stops.
      const m = source ? getMembership(ctx, source, from) : undefined;
      if (!m || isRestricted(m)) stopped.add(r.key);
    }
    const needs = new Set<string>([...links, ...hooks, ...webhooks].map((r) => r.workspace_id));
    for (const r of imports) if (!stopped.has(r.key)) needs.add(r.run.workspace);
    const made: string[] = [];
    const failed = new Set<string>();
    for (const w of needs) {
      const m = getMembership(ctx, w, to);
      if (m && m.role === "admin") continue;
      if (!ctx.db.value("SELECT 1 FROM workspace WHERE id = ?", w)) {
        failed.add(w);
        continue;
      }
      try {
        makeAdmin(ctx, w, to);
        made.push(w);
      } catch (e) {
        // A full plan refuses a new member before it writes anything.
        console.error(`the owner who takes over did not become admin of workspace ${w}:`, e);
        failed.add(w);
      }
    }
    forgetMemberships(ctx);
    const passes = (w: string) => !failed.has(w);
    const notFailed = failed.size ? " AND workspace_id NOT IN (SELECT value FROM json_each(?))" : "";
    const failedArgs = failed.size ? [ids(failed)] : [];

    // 3. The hand-over itself, outside the workspaces where the holder could not become admin.
    for (const r of links) {
      if (passes(r.workspace_id)) counts[r.k === "form" ? "forms" : r.k === "calendar" ? "feeds" : "links"] += Number(r.n);
      else counts.admin_failed += Number(r.n);
    }
    if (links.length) {
      ctx.db.run(`UPDATE public_link SET created_by = ? WHERE created_by = ?${inScope}${notFailed} AND ${kindOf} IN (SELECT value FROM json_each(?))`,
        to, from, ...scopeArgs, ...failedArgs, ids(linkKinds));
    }
    for (const r of hooks) {
      if (passes(r.workspace_id)) counts.hooks += Number(r.n);
      else counts.admin_failed += Number(r.n);
    }
    if (hooks.length) {
      ctx.db.run(`UPDATE inbound_hook SET created_by = ? WHERE created_by = ? AND board_id IN (SELECT id FROM board WHERE true${inScope}${notFailed})`,
        to, from, ...scopeArgs, ...failedArgs);
    }
    // An automation runs as itself: it needs no membership of the holder.
    for (const r of automations) counts.automations += Number(r.n);
    if (automations.length) {
      ctx.db.run(`UPDATE automation SET created_by = ? WHERE created_by = ? AND board_id IN (SELECT id FROM board WHERE true${inScope})`,
        to, from, ...scopeArgs);
    }
    for (const r of webhooks) {
      if (passes(r.workspace_id)) counts.webhooks += Number(r.n);
      else counts.admin_failed += Number(r.n);
    }
    if (webhooks.length) {
      ctx.db.run(`UPDATE webhook_subscription SET created_by = ? WHERE created_by = ?${inScope}${notFailed}`, to, from, ...scopeArgs, ...failedArgs);
    }
    if (imports.length) {
      const holder = ctx.db.raw<{ name: string | null; email: string | null }>('SELECT name, email FROM "user" WHERE id = ?', to)[0];
      const label = holder?.name || holder?.email || "";
      for (const r of imports) {
        const id = r.key.slice(IMPORT_KEYS[r.kind].length);
        if (stopped.has(r.key)) {
          // As services/workspaceImport/runs.ts `failRun`: the run fails, and its undo removes what it made.
          ctx.db.setMeta(r.key, { ...r.run, status: "failed", error: IMPORT_STOPPED, undone: false, message: null, done: null, total: null,
            finished_at: nowIso() });
          enqueue(ctx, IMPORT_KEYS.workspaceUndo, { run: id });
          counts.imports_stopped++;
          continue;
        }
        if (!passes(r.run.workspace)) {
          counts.admin_failed++;
          continue;
        }
        ctx.db.setMeta(r.key, { ...r.run, user: to, label });
        if (r.kind === "workspace") {
          // The import reads the source as `who`: from now on as the holder, a person and not a key.
          const workKey = `${IMPORT_KEYS.workspaceWork}${id}:main`;
          const work = ctx.db.meta<Record<string, unknown>>(workKey);
          if (work) ctx.db.setMeta(workKey, { ...work, who: { type: "user", user_id: to, label, workspace_scope: null } });
        }
        counts.imports++;
      }
    }

    const total = KINDS.reduce((n, k) => n + counts[k], 0) + counts.links_deleted + counts.imports_stopped;
    // A failure to make the holder admin is told once, when a person acts: the safety nets try again later.
    const tell = total > 0 || (counts.admin_failed > 0 && (opts.reason === "deactivated" || opts.reason === "removed"));
    if (tell) {
      audit.record(ctx, opts.by, "user.handed_over", audit.userTarget(ctx, from, ws), {
        to: audit.userTarget(ctx, to).label, reason: opts.reason, made_admin: made.length, ...counts,
      });
    }
    // The holder sees more in the workspaces where it became admin: refresh who sees what.
    const act = makeActor({ type: "system", user_id: to, label: "Hand-over" });
    for (const w of made) publish(ctx, domainEvent({ type: BOARD_FOLDERS, workspace_id: w, board_id: null, actor: act, visibility: true }));
    return counts;
  });
}

/** The safety net at the first use of a token or a job: when its holder `userId` is deactivated, hand what they hold to
 *  an owner and return that owner. Returns `userId` when nothing needs to change, and null when nobody can take over
 *  (the caller then refuses: nothing acts as a deactivated person). */
export function takeOver(ctx: Ctx, userId: string | null | undefined): string | null | undefined {
  if (!userId || !deactivated(ctx, userId)) return userId;
  const by = ctx.db.value<string | null>("SELECT deactivated_by FROM user_setting WHERE user_id = ?", userId) ?? null;
  const to = holderFor(ctx, userId, by);
  if (!to) return null;
  handOver(ctx, userId, to, { by: null, reason: "first_use" });
  return to;
}

/** An automation whose maker left its workspace before the hand-over rule: it passes to an owner at its next run. */
export function automationHolder(ctx: Ctx, automation: { created_by: string | null }, workspaceId: string): void {
  const from = automation.created_by;
  if (!from) return;
  if (deactivated(ctx, from)) {
    const to = takeOver(ctx, from);
    if (to) automation.created_by = to;
    return;
  }
  const m = getMembership(ctx, workspaceId, from);
  if (m && (ROLE_RANK[m.role] ?? 0) >= ROLE_RANK.viewer) return;
  if (ctx.db.value("SELECT 1 FROM user_setting WHERE user_id = ? AND superadmin = 1", from) !== undefined) return;
  if (ctx.db.value('SELECT 1 FROM "user" WHERE id = ?', from) === undefined) return;
  const to = holderFor(ctx, from);
  if (!to) return;
  handOver(ctx, from, to, { workspaceId, by: null, reason: "first_use", kinds: ["automations"] });
  automation.created_by = to;
}

/** Hand over what deactivated people still hold (the hourly retention pass, and a hosted cell after the home's account
 *  data arrives). Returns the number of people handed over. */
export function handOverLeft(ctx: Ctx): number {
  const held = new Set(ctx.db.raw<{ id: string }>(
    `SELECT s.user_id AS id FROM user_setting s WHERE s.deactivated_at IS NOT NULL AND (
       EXISTS (SELECT 1 FROM public_link t WHERE t.created_by = s.user_id) OR EXISTS (SELECT 1 FROM inbound_hook t WHERE t.created_by = s.user_id)
       OR EXISTS (SELECT 1 FROM webhook_subscription t WHERE t.created_by = s.user_id) OR EXISTS (SELECT 1 FROM automation t WHERE t.created_by = s.user_id))`)
    .map((r) => r.id));
  for (const prefix of [IMPORT_KEYS.monday, IMPORT_KEYS.workspace]) {
    for (const r of runs(ctx, prefix)) if (r.run.status === "running" && r.run.user && deactivated(ctx, r.run.user)) held.add(r.run.user);
  }
  let n = 0;
  for (const userId of held) {
    const by = ctx.db.value<string | null>("SELECT deactivated_by FROM user_setting WHERE user_id = ?", userId) ?? null;
    const to = holderFor(ctx, userId, by);
    if (!to) continue;
    handOver(ctx, userId, to, { by: null, reason: "left_over" });
    n++;
  }
  return n;
}
