/** Notifications (services/notifications.py): in the app (the bell, `notification` rows) and by email.
 *
 *  Each type has a switch per channel it supports (Profile → Notifications): email is off until the user turns it on,
 *  in-app is on until they turn it off. Recipients never include the person who made the change, and only people who can
 *  see the row hear about it. One event gives each person at most one in-app item and one email: the first kind in
 *  `PRIORITY` they qualify for and have switched on for that channel. */
import type { Ctx } from "../ctx";
import { ids, nowIso, uuid } from "../db/sql";
import { type FieldTypeClass, registeredTypes } from "../fields/base";
import { registerJob } from "../jobs";
import type { Board, Comment, Notebook, Row, User, UserSetting, Workspace, WorkspaceMember } from "../models";
import { boardGrant, boardScope, canSee, canSeeNotebook, nestingOk, presentIds, rootBoardId, rowGate } from "./access";
import { actor as makeActor } from "./actor";
import { COMMENT_CREATED, COMMENT_UPDATED, type DomainEvent, JOB_REFS, NOTEBOOK_EDITED, ROW_CREATED, ROW_UPDATED, enqueue, eventFromDict, hooks, notifyUser } from "./events";
import { DataGraph, rowUrl } from "./graph";
import * as mail from "./mail";
import { membersOf } from "./memberships";
import * as mentions from "./mentions";
import { lineKey } from "./notebooks";

export const EMAIL = "email", INAPP = "inapp";
type Channel = typeof EMAIL | typeof INAPP;
const BOTH: Channel[] = [EMAIL, INAPP];
export const TYPES: { key: string; label: string; hint: string; channels: Channel[] }[] = [
  { key: "mention", label: "Someone mentions me", hint: "Someone @mentions you in a comment, a notebook or a long text.", channels: BOTH },
  { key: "assigned", label: "I'm assigned to an item", hint: "Someone adds you to a People column.", channels: BOTH },
  { key: "comment_reply", label: "Replies to my comments", hint: "Someone replies to a comment you wrote.", channels: BOTH },
  { key: "item_comment", label: "Comments on my items", hint: "New comments on items you created or are assigned to.", channels: BOTH },
  { key: "assigned_update", label: "Items I'm assigned to change", hint: "Any column changes on an item you're assigned to.", channels: [EMAIL] },
  { key: "workspace_added", label: "I'm added to a workspace", hint: "Someone gives you access to a workspace.", channels: [EMAIL] },
];
export const KEYS: Record<Channel, Set<string>> = {
  email: new Set(TYPES.filter((t) => t.channels.includes(EMAIL)).map((t) => t.key)),
  inapp: new Set(TYPES.filter((t) => t.channels.includes(INAPP)).map((t) => t.key)),
};
export const DEFAULT: Record<Channel, boolean> = { email: false, inapp: true };

/** Add a type that an edition sends (the hosted service's "Plugboard updates": src/saas/changelog.ts). It shows on
 *  Profile → Notifications and takes a switch like the shared types. Call it when the module loads. */
export function registerType(type: (typeof TYPES)[number]): void {
  if (TYPES.some((t) => t.key === type.key)) return;
  TYPES.push(type);
  for (const ch of type.channels) KEYS[ch].add(type.key);
}
/** Which kind an event is about for someone who qualifies for several (mentioned on their own item: a mention). */
export const PRIORITY = ["mention", "comment_reply", "assigned", "item_comment"] as const;

type Prefs = Record<Channel, Record<string, boolean>>;

function saved(row: UserSetting | undefined, channel: Channel): Record<string, unknown> {
  return ((row ? (channel === EMAIL ? row.email_notifications : row.inapp_notifications) : null) ?? {}) as Record<string, unknown>;
}

function isOn(row: UserSetting | undefined, channel: Channel, key: string): boolean {
  const s = saved(row, channel);
  return Boolean(key in s ? s[key] : DEFAULT[channel]);
}

export function getPrefs(ctx: Ctx, userId: string): Prefs {
  const row = ctx.db.one<UserSetting>("user_setting", "SELECT * FROM user_setting WHERE user_id = ?", userId);
  const out = {} as Prefs;
  for (const ch of BOTH) out[ch] = Object.fromEntries([...KEYS[ch]].sort().map((k) => [k, isOn(row, ch, k)]));
  return out;
}

/** `prefs`: {channel: {type: on}}; unknown channels and types (or a type the channel lacks) are ignored. */
export function setPrefs(ctx: Ctx, userId: string, prefs: Record<string, Record<string, unknown> | null | undefined>): Prefs {
  ctx.db.run(
    `INSERT INTO user_setting (user_id, email_notifications, inapp_notifications, appearance, superadmin, onboarded, updated_at)
     VALUES (?, '{}', '{}', '{}', 0, 0, ?) ON CONFLICT(user_id) DO NOTHING`, userId, nowIso());
  const row = ctx.db.one<UserSetting>("user_setting", "SELECT * FROM user_setting WHERE user_id = ?", userId)!;
  const patch: Record<string, unknown> = { updated_at: nowIso() };
  for (const ch of BOTH) {
    const current: Record<string, unknown> = { ...saved(row, ch) };
    for (const [k, v] of Object.entries(prefs[ch] ?? {})) if (KEYS[ch].has(k)) current[k] = Boolean(v);
    patch[ch === EMAIL ? "email_notifications" : "inapp_notifications"] = current;
  }
  ctx.db.update("user_setting", patch, "user_id = ?", userId);
  return getPrefs(ctx, userId);
}

/** Active users among `userIds` → the types they have on for the channel (people with no settings yet: the defaults). */
function enabled(ctx: Ctx, userIds: Iterable<string>, channel: Channel): Map<string, Set<string>> {
  const list = [...new Set(userIds)];
  const out = new Map<string, Set<string>>();
  if (!list.length) return out;
  const rows = new Map(ctx.db.whereIn<UserSetting>("user_setting", "user_id", list).map((r) => [r.user_id, r]));
  for (const u of list) {
    const r = rows.get(u);
    if (r && r.deactivated_at !== null) continue;
    const on = new Set([...KEYS[channel]].filter((k) => isOn(r, channel, k)));
    if (on.size) out.set(u, on);
  }
  return out;
}

function users(ctx: Ctx, userIds: Iterable<string>): User[] {
  const list = [...new Set(userIds)];
  return list.length ? ctx.db.all<User>("user", 'SELECT * FROM "user" WHERE id IN (SELECT value FROM json_each(?))', ids(list)) : [];
}

/** Active users among `userIds` who have `key` on in the bell. */
export function inAppOn(ctx: Ctx, userIds: Iterable<string>, key: string): string[] {
  return [...enabled(ctx, userIds, INAPP)].filter(([, on]) => on.has(key)).map(([u]) => u);
}

/** Users to email about `key`. */
function optedIn(ctx: Ctx, userIds: Iterable<string>, key: string): User[] {
  return users(ctx, [...enabled(ctx, userIds, EMAIL)].filter(([, on]) => on.has(key)).map(([u]) => u));
}

/** Recipients who could open the row themselves: visibility, board grants and view-based row gates. Membership and scope
 *  are read once per event, and each distinct set of granted views is checked once. */
class Audience {
  private members?: Map<string, WorkspaceMember>;
  private scope: string | null = null;
  private nestingOk = true;
  private byViews = new Map<string, boolean>();

  constructor(private readonly ctx: Ctx, private readonly board: Board, private readonly row: Row) {}

  filter(userIds: Iterable<string | null | undefined>): Set<string> {
    const wanted = [...new Set(userIds)].filter((u): u is string => !!u);
    const out = new Set<string>();
    if (!wanted.length) return out;
    if (!this.members) {
      this.members = new Map(membersOf(this.ctx, this.board.workspace_id).map((m) => [m.user_id, m]));
      this.scope = boardScope(this.ctx, this.board);
      this.nestingOk = nestingOk(this.ctx, this.board);
    }
    const present = presentIds(this.ctx, this.board.workspace_id);
    for (const u of wanted) {
      const m = this.members.get(u);
      const grant = m && this.nestingOk ? boardGrant(m, rootBoardId(this.board)) : null;
      if (!m || grant === null || !canSee(this.scope, u, m.role, present)) continue;
      if (grant.views === null) {
        out.add(u);
        continue;
      }
      const key = [...grant.views].sort().join(",");
      if (!this.byViews.has(key)) {
        const gate = rowGate(this.ctx, this.board, makeActor({ type: "user", user_id: u }));
        this.byViews.set(key, gate === null || gate.allows(this.ctx, [this.row]).has(this.row.id));
      }
      if (this.byViews.get(key)) out.add(u);
    }
    return out;
  }
}

function footer(ctx: Ctx): string {
  return `You chose to get these emails. Change that in your profile: ${ctx.tenant.origin.replace(/\/+$/, "")}/profile`;
}

/** The board, item title, board name, item URL and assignee ids. */
function rowContext(ctx: Ctx, row: Row): { board: Board; title: string; boardName: string; url: string; assignees: Set<string> } {
  const board = ctx.db.get<Board>("board", row.board_id)!;
  const g = new DataGraph(ctx);
  g.load([row]);
  let name = board.name;
  if (board.kind === "subitems" && board.parent_board_id) name = ctx.db.get<Board>("board", board.parent_board_id)?.name ?? name;
  const assignees = new Set<string>();
  for (const f of g.boardFields(board.id)) {
    const t = g.ftype(f);
    if (t.namesUsers) for (const u of t.userIds((row.data ?? {})[f.id])) assignees.add(u);
  }
  return { board, title: g.title(row), boardName: name, url: rowUrl(ctx, row), assignees };
}

// ── the hourly limits of notification emails ──
/** The most notification emails to one person in a UTC clock hour. Above it the email is held back, and the next
 *  email that goes out to the person names how many were held back (a digest line). */
export const MAIL_PER_RECIPIENT_HOUR = 30;
/** The most notification emails of the whole customer (this database) in a UTC clock hour. */
export const MAIL_PER_CUSTOMER_HOUR = 1000;
/** The `_meta` key of the counts: `MailCounts`. */
export const MAIL_COUNTS_META = "notify_mail";
/** The most people whose held-back count is kept. A count over it is lost (the in-app items stay). */
const MAIL_HELD_MAX = 1000;

interface MailCounts {
  /** The UTC hour of the counts, `YYYY-MM-DDTHH`. */
  hour: string;
  total: number;
  /** Person → emails sent in the hour. */
  sent: Record<string, number>;
  /** Person → emails held back since their last email (kept across hours). */
  held: Record<string, number>;
  /** The customer limit was logged in this hour. */
  warned?: boolean;
  /** The hour for which a `notify_digest` job is queued (it runs at the start of the next hour). */
  digest?: string;
}

/** The job that emails the held-back counts that no later email carried (`sendDigests`). */
export const DIGEST_JOB = "notify_digest";

/** The counts of the current hour: a new hour starts with empty sent counts and keeps the held ones. */
function countsNow(ctx: Ctx, now: number): MailCounts {
  const hour = new Date(now).toISOString().slice(0, 13);
  const kept = ctx.db.meta<MailCounts>(MAIL_COUNTS_META);
  return kept && kept.hour === hour
    ? { ...kept, sent: { ...kept.sent }, held: { ...(kept.held ?? {}) } }
    : { hour, total: 0, sent: {}, held: { ...(kept?.held ?? {}) }, ...(kept?.digest ? { digest: kept.digest } : {}) };
}

/** Whether one more email to `userId` fits in the hour (logs the customer limit once an hour). */
function fits(c: MailCounts, userId: string): boolean {
  if ((c.sent[userId] ?? 0) >= MAIL_PER_RECIPIENT_HOUR) return false;
  if (c.total < MAIL_PER_CUSTOMER_HOUR) return true;
  if (!c.warned) {
    console.warn(`notification emails: the customer limit of ${MAIL_PER_CUSTOMER_HOUR} an hour is reached; later emails of this hour are held back`);
    c.warned = true;
  }
  return false;
}

/** Queue the digest job for the start of the next hour, once for each hour with held-back emails. */
function queueDigest(ctx: Ctx, c: MailCounts, now: number): void {
  if (c.digest === c.hour) return;
  c.digest = c.hour;
  const next = Date.parse(`${c.hour}:00:00.000Z`) + 3_600_000;
  enqueue(ctx, DIGEST_JOB, {}, { delay: Math.max(1, Math.ceil((next - now) / 1000) + 5) });
}

/** Whether one notification email to `userId` may go out now. On yes it counts the email and gives the number of emails
 *  that were held back before (for the digest line), and clears that number. On no it counts one more held-back email.
 *  One `_meta` write for each call. */
export function takeMail(ctx: Ctx, userId: string, now = Date.now()): { ok: boolean; held: number } {
  const c = countsNow(ctx, now);
  const ok = fits(c, userId);
  let held = 0;
  if (ok) {
    c.sent[userId] = (c.sent[userId] ?? 0) + 1;
    c.total += 1;
    held = c.held[userId] ?? 0;
    delete c.held[userId];
  } else {
    if (userId in c.held || Object.keys(c.held).length < MAIL_HELD_MAX) c.held[userId] = (c.held[userId] ?? 0) + 1;
    // No later email may come to carry the count: the digest job sends it at the start of the next hour.
    queueDigest(ctx, c, now);
  }
  ctx.db.setMeta(MAIL_COUNTS_META, c);
  return { ok, held };
}

/** The digest job: one email to each person with held-back emails, as far as the hour's limits allow. A person who
 *  cannot sign in any more, or who has no email address, loses the count. Counts that do not fit wait for the next
 *  hour's job. Returns the number of emails queued. */
export function sendDigests(ctx: Ctx, now = Date.now()): number {
  const c = countsNow(ctx, now);
  const people = Object.keys(c.held);
  if (!people.length || !mail.configured(ctx)) {
    if (!mail.configured(ctx)) c.held = {};
    ctx.db.setMeta(MAIL_COUNTS_META, c);
    return 0;
  }
  const users = new Map(ctx.db.all<User>("user", `SELECT u.* FROM "user" u LEFT JOIN user_setting s ON s.user_id = u.id
    WHERE u.id IN (SELECT value FROM json_each(?)) AND s.deactivated_at IS NULL`, ids(people)).map((u) => [u.id, u]));
  const url = ctx.tenant.origin.replace(/\/+$/, "") + "/";
  let sent = 0;
  for (const id of people) {
    const u = users.get(id);
    if (!u?.email) {
      delete c.held[id];
      continue;
    }
    if (!fits(c, id)) continue;
    const message: mail.Message = { heading: "Notifications that we did not email", lines: [heldLine(c.held[id])], button: ["Open Plugboard", url],
      footer: footer(ctx), eyebrow: "Notifications" };
    const [text, page] = mail.render(ctx, message);
    if (mail.queue(ctx, u.email, "Notifications that we did not email", text, page)) sent++;
    c.sent[id] = (c.sent[id] ?? 0) + 1;
    c.total += 1;
    delete c.held[id];
  }
  if (Object.keys(c.held).length) queueDigest(ctx, c, now);
  ctx.db.setMeta(MAIL_COUNTS_META, c);
  return sent;
}

/** The digest line for `n` held-back emails. */
export function heldLine(n: number): string {
  return `You also have ${n} more notification${n === 1 ? "" : "s"} that we did not email, because of the hourly email limit. See them in Plugboard.`;
}

/** Queue one notification email to `user` within the hourly limits. A digest line goes after `message.lines`. */
function queueLimited(ctx: Ctx, user: Pick<User, "id" | "email">, subject: string, message: mail.Message, rendered: [string, string]): boolean {
  if (!mail.configured(ctx) || !user.email) return false;
  const { ok, held } = takeMail(ctx, user.id);
  if (!ok) return false;
  const [text, page] = held ? mail.render(ctx, { ...message, lines: [...message.lines, heldLine(held)] }) : rendered;
  return mail.queue(ctx, user.email, subject, text, page);
}

function send(ctx: Ctx, to: User[], subject: string, heading: string, lines: string[], url: string,
  opts: { quote?: string | null; eyebrow?: string | null; button?: string } = {}): number {
  if (!to.length) return 0;
  const message: mail.Message = { heading, lines, button: [opts.button ?? "Open item", url], quote: opts.quote, footer: footer(ctx), eyebrow: opts.eyebrow };
  const rendered = mail.render(ctx, message);
  let n = 0;
  for (const u of to) n += queueLimited(ctx, u, subject, message, rendered) ? 1 : 0;
  return n;
}

function typeOf(change: Record<string, any>): FieldTypeClass | undefined {
  return registeredTypes().get(String(change.field_type ?? ""));
}

/** A registered type's `userIds` for a value (it reads nothing of the column). */
function userIdsOf(t: FieldTypeClass, value: unknown): Set<string> {
  return t.prototype.userIds.call(t.prototype, value);
}

/** [field type, change] for each change to a People-like column. */
function assignmentChanges(event: DomainEvent): [FieldTypeClass, Record<string, any>][] {
  const out: [FieldTypeClass, Record<string, any>][] = [];
  for (const ch of (event.data.changes ?? []) as Record<string, any>[]) {
    const t = typeOf(ch);
    if (t?.namesUsers) out.push([t, ch]);
  }
  return out;
}

/** Who a row event's long texts newly mention → the line doing so. Copies and what visitors send through a form tell
 *  nobody. */
function textMentions(event: DomainEvent): Map<string, string> {
  const out = new Map<string, string>();
  if (event.data.copied || event.actor.type === "form") return out;
  for (const ch of (event.data.changes ?? []) as Record<string, any>[]) {
    const t = typeOf(ch);
    const nw = ch.new;
    if (!t?.markdown || typeof nw !== "string") continue;
    const old = typeof ch.old === "string" ? ch.old : "";
    for (const u of mentions.newlyMentioned(old, nw)) {
      if (out.has(u)) continue;
      const lines = mentions.linesMentioning(nw, u);
      const had = new Set(mentions.linesMentioning(old, u));
      out.set(u, lines.find((line) => !had.has(line)) ?? lines[0]);
    }
  }
  return out;
}

/** Whether `notifyEvent` could notify anyone about the event (decides whether a `notify` job is queued). */
export function wantsEvent(event: DomainEvent, ctx?: Ctx): boolean {
  if (event.data.indirect || event.data.imported) return false;
  if (event.type === NOTEBOOK_EDITED) return Boolean(event.data.mentions_added?.length);
  if (event.row_id === null) return false;
  if ((event.type === ROW_CREATED || event.type === ROW_UPDATED) && textMentions(event).size) return true;
  if (event.type === COMMENT_CREATED) return true;
  if (event.type === COMMENT_UPDATED) return Boolean(event.data.mentions_added?.length);
  if (event.type !== ROW_UPDATED) return false;
  if (assignmentChanges(event).length > 0) return true;
  // What's left is the "was updated" email to the row's assignees: none to send when the row has no assignee but the
  // editor. Checked here (the original queued the job anyway) so a plain edit queues no job and sets no alarm.
  if (!mail.configured(ctx)) return false;
  return ctx ? hasWatcher(ctx, event) : true;
}

/** Whether the event's row names, in a people column, a user other than the event's actor who asked for the "was
 *  updated" email (`assigned_update`, off unless a person turns it on). Without one the job would send nothing, and a
 *  job costs billed row writes and an alarm. */
function hasWatcher(ctx: Ctx, event: DomainEvent): boolean {
  const row = event.row_id ? ctx.db.get<Row>("row", event.row_id) : undefined;
  if (!row || row.deleted_at !== null) return false;
  const g = new DataGraph(ctx);
  const others = new Set<string>();
  for (const f of g.boardFields(row.board_id)) {
    const t = g.ftype(f);
    if (!t.namesUsers) continue;
    for (const u of t.userIds((row.data ?? {})[f.id])) if (u !== event.actor.user_id) others.add(u);
  }
  return others.size > 0 && optedIn(ctx, others, "assigned_update").length > 0;
}

hooks.wantsEvent = wantsEvent;

// ── the "was updated" email waits and merges ──
/** The job of an update that only the "was updated" email is about. Its `ref` is the row and the person who edits. */
export const UPDATE_JOB = "notify_update";
/** How long that job waits. Edits of the same row by the same person in this time go into the one job, so a person who
 *  changes five columns causes one email with five lines, not five emails. */
export const UPDATE_DELAY_SECONDS = 120;
JOB_REFS[UPDATE_JOB] = (p) => `${p.event.row_id}:${p.event.actor?.user_id}`;

/** An update with no mention and no new assignee: nobody waits for its news at once. */
function plainUpdate(event: DomainEvent): boolean {
  return event.type === ROW_UPDATED && Boolean(event.row_id && event.actor.user_id) && !textMentions(event).size && assignmentChanges(event).length === 0;
}

/** The changes of two events of one row as one list: a column changed twice keeps its first old value and its last new
 *  value. */
export function mergeChanges(first: Record<string, any>[], later: Record<string, any>[]): Record<string, any>[] {
  const out = first.map((c) => ({ ...c }));
  for (const c of later) {
    const at = c.field_id ? out.findIndex((o) => o.field_id === c.field_id) : -1;
    if (at < 0) out.push({ ...c });
    else out[at] = { ...c, ...("old" in out[at] ? { old: out[at].old } : {}), ...("old_text" in out[at] ? { old_text: out[at].old_text } : {}) };
  }
  return out;
}

/** Whether a change (merged or not) ends where it started: a column set to B and back to A in the wait. Such a change
 *  is no news, so the "was updated" email leaves it out. */
export function undoneChange(ch: Record<string, any>): boolean {
  return (ch.old_text ?? "") === (ch.new_text ?? "") && JSON.stringify(ch.old ?? null) === JSON.stringify(ch.new ?? null);
}

hooks.queueNotify = (ctx, event, payload) => {
  if (!plainUpdate(event)) {
    enqueue(ctx, "notify", payload);
    return;
  }
  const ref = JOB_REFS[UPDATE_JOB](payload);
  const waiting = ctx.db.one<{ id: number; payload: Record<string, any> }>("job",
    "SELECT id, payload FROM job WHERE kind = ? AND ref = ? AND status = 'pending' LIMIT 1", UPDATE_JOB, String(ref));
  if (!waiting?.payload?.event) {
    enqueue(ctx, UPDATE_JOB, payload, { delay: UPDATE_DELAY_SECONDS });
    return;
  }
  // One row write, where a job of its own costs about ten and an alarm.
  const e = waiting.payload.event as Record<string, any>;
  const changes = mergeChanges((e.data?.changes ?? []) as Record<string, any>[], ((payload.event as Record<string, any>).data?.changes ?? []) as Record<string, any>[]);
  ctx.db.update("job", { payload: { ...waiting.payload, event: { ...e, data: { ...(e.data ?? {}), changes } } } }, "id = ?", waiting.id);
};

/** Recipient → the one kind to send: the first in `PRIORITY` they qualify for and have on. */
function pick(kinds: Map<string, Set<string>>, on: Map<string, Set<string>>): Map<string, string> {
  const out = new Map<string, string>();
  for (const [u, qualifies] of kinds) {
    const kind = PRIORITY.find((k) => qualifies.has(k) && on.get(u)?.has(k));
    if (kind) out.set(u, kind);
  }
  return out;
}

function addNotification(ctx: Ctx, n: { user_id: string; workspace_id: string; row_id?: string | null; notebook_id?: string | null;
  comment_id?: string | null; kind: string; actor_id: string | null; actor_label: string | null; excerpt: string | null }): void {
  ctx.db.insert("notification", { id: uuid(), row_id: null, notebook_id: null, comment_id: null, ...n, created_at: nowIso(), read_at: null });
  notifyUser(ctx, n.user_id);
}

/** Notify people about a row, comment or notebook event: in-app items and queued emails. Returns how many of both. */
export function notifyEvent(ctx: Ctx, event: DomainEvent): number {
  if (!wantsEvent(event, ctx)) return 0;
  if (event.type === NOTEBOOK_EDITED) return notifyNotebook(ctx, event);
  const row = ctx.db.get<Row>("row", event.row_id);
  if (!row || row.deleted_at !== null) return 0;
  const { board, title, boardName, url, assignees } = rowContext(ctx, row);
  const audience = new Audience(ctx, board, row);
  const actorId = event.actor.user_id ?? null;
  const who = event.actor.label || "Someone";
  /** Recipient → the kinds they qualify for. */
  const kinds = new Map<string, Set<string>>();
  const qualify = (us: Iterable<string>, kind: string) => {
    for (const u of us) {
      if (!kinds.has(u)) kinds.set(u, new Set());
      kinds.get(u)!.add(kind);
    }
  };
  const without = (us: Iterable<string | null | undefined>) => [...us].filter((u) => u && u !== actorId);

  let commentId: string | null = null;
  let text = "";
  /** Who a long text mentions → the line. */
  const quotes = new Map<string, string>();
  if (event.type === ROW_CREATED || event.type === ROW_UPDATED) {
    const lines = textMentions(event);
    if (lines.size) {
      const names = mentions.names(ctx, [...lines.values()].flatMap((line) => mentions.mentionedIds(line)));
      for (const [u, line] of lines) quotes.set(u, mentions.excerpt(line, names));
      qualify(audience.filter(without(lines.keys())), "mention");
    }
    const added = new Set<string>();
    if (event.type === ROW_UPDATED) {
      for (const [t, ch] of assignmentChanges(event)) {
        const old = userIdsOf(t, ch.old);
        for (const u of userIdsOf(t, ch.new)) if (!old.has(u)) added.add(u);
      }
    }
    qualify(audience.filter(without(added)), "assigned");
  } else {
    commentId = event.data.comment_id ? String(event.data.comment_id) : null;
    const body = String(event.data.body ?? "");
    text = mentions.asText(ctx, body);
    const mentioned: string[] = event.type === COMMENT_UPDATED ? event.data.mentions_added ?? [] : mentions.mentionedIds(body);
    qualify(audience.filter(without(mentioned)), "mention");
    if (event.type === COMMENT_CREATED) {
      if (event.data.parent_id) {
        const parent = ctx.db.get<Comment>("row_comment", String(event.data.parent_id));
        if (parent?.author_id) qualify(audience.filter(without([parent.author_id])), "comment_reply");
      }
      qualify(audience.filter(without([...assignees, row.created_by])), "item_comment");
    }
  }

  let sent = 0;
  for (const [u, kind] of pick(kinds, enabled(ctx, kinds.keys(), INAPP))) {
    addNotification(ctx, {
      user_id: u, workspace_id: board.workspace_id, row_id: row.id, comment_id: commentId, kind, actor_id: actorId, actor_label: event.actor.label ?? null,
      excerpt: (kind === "mention" ? quotes.get(u) ?? text : text).slice(0, 280) || null,
    });
    sent += 1;
  }
  if (!mail.configured(ctx)) return sent;

  const byKind = new Map<string, Set<string>>();
  for (const [u, kind] of pick(kinds, enabled(ctx, kinds.keys(), EMAIL))) {
    if (!byKind.has(kind)) byKind.set(kind, new Set());
    byKind.get(kind)!.add(u);
  }
  // A long text's mentions: each quotes its own line.
  const told = quotes.size ? byKind.get("mention") ?? new Set<string>() : new Set<string>();
  if (quotes.size) byKind.delete("mention");
  for (const u of told) {
    sent += send(ctx, users(ctx, [u]), `${who} mentioned you on “${title}”`, `${who} mentioned you`, [`On “${title}”.`], url,
      { quote: (quotes.get(u) ?? "").slice(0, 1500), eyebrow: boardName });
  }
  const quote = text.slice(0, 1500);
  const emails: Record<string, [string, string, string[], string | null]> = {
    mention: [`${who} mentioned you on “${title}”`, `${who} mentioned you`, [`On “${title}”.`], quote],
    comment_reply: [`${who} replied to your comment on “${title}”`, `${who} replied to your comment`, [`On “${title}”.`], quote],
    assigned: [`${who} assigned you to “${title}”`, `${who} assigned you to “${title}”`, ["You're now assigned to this item."], null],
    item_comment: [`${who} commented on “${title}”`, `${who} commented on “${title}”`, [], quote],
  };
  for (const [kind, us] of byKind) {
    const [subject, heading, lines, q] = emails[kind];
    sent += send(ctx, users(ctx, us), subject, heading, lines, url, { quote: q, eyebrow: boardName });
  }

  if (event.type === ROW_UPDATED) {
    // Someone a long text mentions, who gets no email of that, still hears of the change they follow.
    const heard = new Set([...kinds].filter(([, k]) => !(k.size === 1 && k.has("mention"))).map(([u]) => u));
    const watchers = audience.filter([...assignees].filter((u) => !told.has(u) && !heard.has(u) && u !== actorId));
    const changed = ((event.data.changes ?? []) as Record<string, any>[]).filter((ch) => ch.field_name && !undoneChange(ch));
    if (changed.length) {
      const lines = [`${who} changed:`, ...changed.map((ch) => `${ch.field_name}: ${ch.old_text || "—"} → ${ch.new_text || "—"}`).slice(0, 12)];
      sent += send(ctx, optedIn(ctx, watchers, "assigned_update"), `“${title}” was updated`, `“${title}” was updated`, lines, url, { eyebrow: boardName });
    }
  }
  return sent;
}

/** People a notebook's save newly mentioned (`NotebookService.tellMentioned`), as the notebook reads now: nobody if the
 *  mention is gone by now, or if a line they heard about was only moved (cut and pasted, undone and redone). */
function notifyNotebook(ctx: Ctx, event: DomainEvent): number {
  const nb = ctx.db.get<Notebook>("notebook", event.board_id);
  if (!nb || nb.deleted_at !== null) return 0;
  const seen = new Set<string>(event.data.seen ?? []);
  const lines = new Map<string, string[]>();
  for (const u of (event.data.mentions_added ?? []) as string[]) {
    if (u !== event.actor.user_id) lines.set(u, mentions.linesMentioning(nb.body, u).filter((line) => !seen.has(lineKey(line))));
  }
  const found = new Set([...lines].filter(([, l]) => l.length).map(([u]) => u));
  const members = new Map(membersOf(ctx, nb.workspace_id).filter((m) => found.has(m.user_id)).map((m) => [m.user_id, m]));
  const names = mentions.names(ctx, [...lines.values()].flat().flatMap((line) => mentions.mentionedIds(line)));
  const told = new Map<string, Set<string | null>>();
  if (members.size) {
    for (const n of ctx.db.raw<{ user_id: string; excerpt: string | null }>(
      "SELECT user_id, excerpt FROM notification WHERE notebook_id = ? AND user_id IN (SELECT value FROM json_each(?))", nb.id, ids(members.keys()))) {
      if (!told.has(n.user_id)) told.set(n.user_id, new Set());
      told.get(n.user_id)!.add(n.excerpt);
    }
  }
  const quotes = new Map<string, string>();
  for (const [u, m] of members) {
    const fresh = lines.get(u)!.map((line) => mentions.excerpt(line, names)).filter((t) => t && !told.get(u)?.has(t.slice(0, 280)));
    if (fresh.length && canSeeNotebook(ctx, nb, m)) quotes.set(u, fresh[0]);
  }

  let sent = 0;
  const who = event.actor.label || "Someone";
  const kinds = new Map([...quotes.keys()].map((u) => [u, new Set(["mention"])]));
  for (const u of pick(kinds, enabled(ctx, quotes.keys(), INAPP)).keys()) {
    addNotification(ctx, { user_id: u, workspace_id: nb.workspace_id, notebook_id: nb.id, kind: "mention", actor_id: event.actor.user_id ?? null,
      actor_label: event.actor.label ?? null, excerpt: quotes.get(u)!.slice(0, 280) });
    sent += 1;
  }
  if (mail.configured(ctx)) {
    const url = `${ctx.tenant.origin.replace(/\/+$/, "")}/notebooks/${nb.id}`;
    for (const user of users(ctx, pick(kinds, enabled(ctx, quotes.keys(), EMAIL)).keys())) {
      sent += send(ctx, [user], `${who} mentioned you in “${nb.name}”`, `${who} mentioned you`, [`In the notebook “${nb.name}”.`], url,
        { quote: quotes.get(user.id)!.slice(0, 1500), eyebrow: "Notebook", button: "Open notebook" });
    }
  }
  return sent;
}

export function notifyAddedToWorkspace(ctx: Ctx, userId: string, ws: Pick<Workspace, "name">, by: string | null): void {
  const to = optedIn(ctx, [userId], "workspace_added");
  if (!to.length) return;
  const url = ctx.tenant.origin.replace(/\/+$/, "") + "/";
  const heading = `You now have access to “${ws.name}”`;
  const message: mail.Message = { heading, lines: [`${by || "Someone"} added you to the workspace.`], button: ["Open Plugboard", url],
    footer: footer(ctx), eyebrow: "Workspace access" };
  queueLimited(ctx, to[0], heading, message, mail.render(ctx, message));
}

registerJob(DIGEST_JOB, (ctx) => {
  const n = ctx.db.tx(() => sendDigests(ctx));
  if (n) console.log(`queued ${n} notification digests`);
});

for (const kind of ["notify", UPDATE_JOB]) {
  registerJob(kind, (ctx, payload) => {
    const event = eventFromDict(payload.event);
    const n = ctx.db.tx(() => notifyEvent(ctx, event));
    if (n) console.log(`queued ${n} notifications for ${event.type}`);
  });
}
