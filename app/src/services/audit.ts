/** The audit log: what people and the system did to accounts, workspaces, pages, integrations and settings, for the
 *  owners of the installation (api/routes/instance.ts `/instance/audit`). Item edits are not here: `row_activity` holds
 *  them, per item.
 *
 *  An event never holds a secret, a token, a password or a cell value. `detail` holds only what names the change (a
 *  role, a provider, a count).
 *
 *  Events are written on every plan. Only the page needs the feature `audit_log`, so the history is there after an
 *  upgrade. The retention kind `audit_events` trims the table (services/retention.ts). */
import type { Ctx } from "../ctx";
import { nowIso } from "../db/sql";
import type { Actor } from "./actor";
import { containsSql } from "./validation";

export interface AuditEvent {
  id: number;
  at: string;
  /** user, api (an API key), system (a job, an automation, the platform), support (Plugboard staff). */
  actor_type: string;
  actor_id: string | null;
  actor_label: string | null;
  workspace_id: string | null;
  action: string;
  target_kind: string | null;
  target_id: string | null;
  target_label: string | null;
  detail: Record<string, unknown>;
}

export interface AuditTarget {
  kind: string;
  id?: string | null;
  /** The target's name when the event was written: the target can be renamed or deleted later. */
  label?: string | null;
  workspace_id?: string | null;
}

/** Who did it, for people who are not an `Actor` of a request: a job, the platform, or Plugboard staff. */
export const SYSTEM_ACTOR = { type: "system", user_id: null, label: "System" } as const;
export const SUPPORT_ACTOR = { type: "support", user_id: null, label: "Plugboard support" } as const;

/** A signed-in person as the one who did it. */
export function byUser(u: { id: string; name?: string | null; email?: string | null }): Pick<Actor, "type" | "user_id" | "label"> {
  return { type: "user", user_id: u.id, label: u.name || u.email || "" };
}

/** A user as the target of an event, with the name and address the account has now. */
export function userTarget(ctx: Pick<Ctx, "db">, userId: string, workspaceId: string | null = null): AuditTarget {
  const u = ctx.db.raw<{ name: string | null; email: string | null }>('SELECT name, email FROM "user" WHERE id = ?', userId)[0];
  return { kind: "user", id: userId, label: u ? [u.name, u.email].filter(Boolean).join(" · ") : null, workspace_id: workspaceId };
}

/** The workspace of a board, for an event about something on that board. */
export function boardWorkspace(ctx: Pick<Ctx, "db">, boardId: string): string | null {
  return (ctx.db.value("SELECT workspace_id FROM board WHERE id = ?", boardId) as string | undefined) ?? null;
}

const TYPES: Record<string, string> = { user: "user", api: "api", support: "support" };
const MAX_LABEL = 200;
const cut = (s: string | null | undefined) => (s ? s.slice(0, MAX_LABEL) : null);

/** Write one event. Call it in the transaction of the change. It never fails the change: a write error is logged. */
export function record(ctx: Pick<Ctx, "db">, by: Pick<Actor, "type" | "user_id" | "label"> | null, action: string,
  target?: AuditTarget | null, detail: Record<string, unknown> = {}): void {
  try {
    const who = by ?? SYSTEM_ACTOR;
    ctx.db.run(
      `INSERT INTO audit_event (at, actor_type, actor_id, actor_label, workspace_id, action, target_kind, target_id, target_label, detail)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      nowIso(), TYPES[who.type] ?? "system", who.user_id ?? null, cut(who.label), target?.workspace_id ?? null, action,
      target?.kind ?? null, target?.id ?? null, cut(target?.label), JSON.stringify(detail),
    );
  } catch (e) {
    console.warn(`audit event ${action} was not written:`, e);
  }
}

export interface AuditQuery {
  workspace_id?: string | null;
  actor_id?: string | null;
  /** An action, or the part before its dot ("member" finds "member.added"). */
  action?: string | null;
  /** Text in the actor's name, the target's name or the action. */
  q?: string | null;
  /** Events older than this id. */
  before?: number | null;
  limit?: number;
}

export const AUDIT_PAGE = 100;

/** Events, newest first, with the name of each event's workspace while that workspace exists. */
export function list(ctx: Pick<Ctx, "db">, o: AuditQuery = {}): { items: (AuditEvent & { workspace_name: string | null })[]; next: number | null } {
  const where: string[] = [];
  const args: (string | number)[] = [];
  if (o.workspace_id) { where.push("e.workspace_id = ?"); args.push(o.workspace_id); }
  if (o.actor_id) { where.push("e.actor_id = ?"); args.push(o.actor_id); }
  // No LIKE with the person's text: a Durable Object refuses a LIKE pattern over 50 bytes. `instr(...) = 1`: starts with.
  if (o.action) { where.push("(e.action = ? OR instr(lower(e.action), lower(?)) = 1)"); args.push(o.action, `${o.action}.`); }
  if (o.q?.trim()) {
    const q = o.q.trim();
    const conds = ["e.actor_label", "e.target_label", "e.action"].map((col) => containsSql(col, q));
    where.push(`(${conds.map(([sql]) => sql).join(" OR ")})`);
    args.push(...conds.map(([, param]) => param));
  }
  if (o.before) { where.push("e.id < ?"); args.push(o.before); }
  const limit = Math.min(Math.max(1, o.limit ?? AUDIT_PAGE), 1000);
  const rows = ctx.db.all<AuditEvent & { workspace_name: string | null }>("audit_event",
    `SELECT e.*, w.name AS workspace_name FROM audit_event e LEFT JOIN workspace w ON w.id = e.workspace_id
     ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY e.id DESC LIMIT ?`, ...args, limit + 1);
  const more = rows.length > limit;
  const items = more ? rows.slice(0, limit) : rows;
  return { items, next: more ? items[items.length - 1].id : null };
}

/** The distinct actions in the log, for the page's filter. */
export function actions(ctx: Pick<Ctx, "db">): string[] {
  return ctx.db.raw<{ action: string }>("SELECT DISTINCT action FROM audit_event ORDER BY action").map((r) => r.action);
}

const CSV_HEAD = ["when", "who", "who_type", "action", "target_kind", "target", "workspace", "detail"];
/** A cell a spreadsheet does not run as a formula, quoted. */
function cell(v: unknown): string {
  let s = v === null || v === undefined ? "" : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
}

/** The newest events as CSV text, at most `max`. */
export function csv(ctx: Pick<Ctx, "db">, o: AuditQuery = {}, max = 20_000): string {
  const lines = [CSV_HEAD.join(",")];
  let before = o.before ?? null;
  while (lines.length <= max) {
    const page = list(ctx, { ...o, before, limit: 1000 });
    for (const e of page.items) {
      lines.push([e.at, e.actor_label, e.actor_type, e.action, e.target_kind, e.target_label ?? e.target_id, e.workspace_name ?? e.workspace_id,
        Object.keys(e.detail ?? {}).length ? JSON.stringify(e.detail) : ""].map(cell).join(","));
    }
    if (page.next === null) break;
    before = page.next;
  }
  return lines.join("\r\n") + "\r\n";
}

/** A page or a folder that is private now and was shared before, or the other way: `<kind>.visibility_changed`. Call it
 *  after the change, in its transaction. */
export function visibilityChanged(ctx: Pick<Ctx, "db">, by: Pick<Actor, "type" | "user_id" | "label"> | null, kind: "board" | "notebook" | "pane" | "folder",
  page: { id: string; name: string; workspace_id: string; visibility: string }, from: string): void {
  if (page.visibility === from) return;
  record(ctx, by, `${kind}.visibility_changed`, { kind, id: page.id, label: page.name, workspace_id: page.workspace_id }, { from, to: page.visibility });
}
