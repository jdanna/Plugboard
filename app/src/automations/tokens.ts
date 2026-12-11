/** Token resolution for automation templates (automations/tokens.py). */
import { renderTemplate, splitOffset, templateTokens } from "../formula/template";
import { DateTime, Day, FormulaError, isBlank, toText } from "../formula/values";
import type { Ctx } from "../ctx";
import type { Field, Row, User } from "../models";
import { type DomainEvent, RECORD_CHANGED, RECORD_NAMED } from "../services/events";
import type { DataGraph } from "../services/graph";

export const EXTRA_TOKENS: Record<string, string> = {
  "$row.id": "Row id",
  "$row.number": "Row number",
  "$row.title": "Row title (primary column)",
  "$row.url": "Link to the row",
  "$row.parent_id": "Parent row id (subitems)",
  "$board.id": "Board id",
  "$board.name": "Board name",
  "$user.name": "Name of who triggered it",
  "$user.email": "Email of who triggered it",
  "$event": "Event type",
  "$change.field": "Changed column name",
  "$change.old": "Previous value (text)",
  "$change.new": "New value (text)",
  "$now": "Current date-time (UTC)",
  "$today": "Current date",
  "$newline": "A line break",
  "$row.json": "Full row as JSON",
};
/** With a subitem trigger: the subitem that started the run (`{$subitem[Column]}` reads its columns). */
export const SUBITEM_TOKENS: Record<string, string> = {
  "$subitem.id": "The subitem's id",
  "$subitem.number": "The subitem's number",
  "$subitem.title": "The subitem's name",
  "$subitem.url": "Link to the subitem",
};
export const SUBITEM_COLUMN = /^\$subitem\[(.+)\]$/is;
/** With a record event (F10): the record of a service that started the run (`record.changed`, `record.named`). A
 *  record column accepts the id, so `create_subitem` and `set_field` can link the record. Empty in any other run. */
export const RECORD_TOKENS: Record<string, string> = {
  "$record.id": "The record's id (a record column takes it)",
  "$record.name": "The record's name",
  "$record.url": "Link to the record in its service",
};
/** The events that carry a record (`data.external_id`, `entity`, `connection_id`, `name`). */
export const RECORD_EVENTS: readonly string[] = [RECORD_CHANGED, RECORD_NAMED];
/** What `{$record.url}` reads: integrations/automations.ts fills it (this module does not import the integrations). */
export const recordHooks: { url: (ctx: Ctx, data: Record<string, any>) => string | null } = { url: () => null };

/** The record of a record event (F10), or null for any other event. */
export function eventRecord(event: DomainEvent | null | undefined): Record<string, any> | null {
  if (!event || !RECORD_EVENTS.includes(event.type)) return null;
  const data = event.data ?? {};
  return data.external_id === null || data.external_id === undefined || data.external_id === "" ? null : data;
}
/** `{@…}` mentions people: a People column's (`{@Owner}`), who triggered the run (`{@$user}`) or a member
 *  (`{@user:<id>}`, shown and typed by name: automations/columns). In a comment they're @mentions, which notify; in other
 *  text, @Names. */
export const MENTION_USER = "$user";
export const MEMBER_PREFIX = "user:";

/** A member's name as `{@Name}` matches it: any case, either apostrophe. The token picker decides by the same key whether
 *  a name is one member's (web lib/mentions.ts `personKey`; cases in shared-cases/mentions.json). */
export function personKey(name: string | null | undefined): string {
  return (name ?? "").replaceAll("’", "'").trim().toLowerCase();
}

/** The ids of the board's workspace's members `{@Name}` names, once loaded (`g.workspaceUsers`): active accounts only, as
 *  the picker offers (a deactivated one by id still). */
export function membersNamed(g: DataGraph, boardId: string, name: string | null | undefined): string[] {
  const key = personKey(name);
  const board = g.boards.get(boardId);
  const members = board ? g.loadedMembers(board.workspace_id, true) : new Map<string, User>();
  return [...members].filter(([, u]) => key && personKey(u.name) === key).map(([uid]) => uid);
}

export interface RenderOptions {
  jsonEscape?: boolean;
  /** The text is a comment's, so `{@…}` writes @mentions (which notify) rather than @Names. */
  mentions?: boolean;
  /** Applied to what tokens put in, not to the template's own text (a Slack message's markup). */
  escape?: (s: string) => string;
}

export class TokenContext {
  /** Rendering a comment: `{@…}` gives mention tokens. */
  mentions = false;
  /** What earlier steps set (`Action.outputs`), by lowercase token. */
  readonly outputs: Record<string, unknown>;

  constructor(readonly g: DataGraph, readonly row: Row, readonly event: DomainEvent | null, readonly user: User | null,
    readonly subitem: Row | null = null, outputs?: Record<string, unknown>) {
    this.outputs = outputs ?? {};
  }

  /** Load what `{Column[sub]}` tokens in these settings (strings, lists, objects of them) read, before rendering. */
  prepare(...settings: unknown[]): void {
    const tokens = new Set<string>();
    const stack = [...settings];
    while (stack.length) {
      const x = stack.pop();
      if (typeof x === "string") {
        for (const t of templateTokens(x)) {
          tokens.add(t);
          const o = splitOffset(t);
          if (o) tokens.add(o[0]);
        }
      } else if (Array.isArray(x)) stack.push(...x);
      else if (x && typeof x === "object") stack.push(...Object.values(x));
    }
    const all = [...tokens];
    if (all.some((t) => t.includes("["))) this.g.loadTokens(this.row, all);
    const board = this.g.board(this.row.board_id);
    if (board && all.some((t) => t.startsWith("@"))) this.g.workspaceUsers(board.workspace_id);
  }

  /** The accounts a `{@…}` token names, in order, or null when the token isn't one. */
  mentioned(token: string): string[] | null {
    if (!token.startsWith("@") || this.g.tokenField(this.row.board_id, token)) return null; // a column named "@handle"
    const ref = token.slice(1).trim();
    if (ref.toLowerCase() === MENTION_USER) return this.user ? [this.user.id] : [];
    if (ref.toLowerCase().startsWith(MEMBER_PREFIX)) return [ref.slice(MEMBER_PREFIX.length).trim()];
    const f = this.g.tokenField(this.row.board_id, ref);
    if (f) {
      const t = this.g.ftype(f);
      if (!t.namesUsers) throw new FormulaError(`“${f.name}” isn't a People column: {@Column} mentions the people a People column names`);
      const v = this.g.value(this.row, f);
      const ids = t.userIds(v);
      return Array.isArray(v) ? v.map(String).filter((u) => ids.has(u)) : [...ids].sort();
    }
    const named = membersNamed(this.g, this.row.board_id, ref);
    if (named.length === 1) return named;
    throw new FormulaError(named.length ? `Several members are named “${ref}”` : `Unknown person or People column {@${ref}}`);
  }

  private mentionText(ids: string[]): string {
    const unique = [...new Set(ids)];
    if (this.mentions) return unique.map((uid) => `{{user:${uid}}}`).join(" ");
    return unique.map((uid) => "@" + (this.g.userName(uid) || "someone")).join(", ");
  }

  private change(): Record<string, any> {
    const changes = (this.event?.data.changes as Record<string, any>[] | undefined) ?? [];
    return changes[0] ?? {};
  }

  /** `{$subitem[Column]}`: the subitem's column, or null (not a subitem column token). */
  private subitemField(token: string): Field | null {
    const m = SUBITEM_COLUMN.exec(token.trim());
    if (!m) return null;
    if (!this.subitem) throw new FormulaError("No subitem: {$subitem[…]} reads the subitem that starts the automation");
    const f = this.g.tokenField(this.subitem.board_id, m[1]);
    if (!f) throw new FormulaError(`Unknown subitem column {${this.g.named(m[1])}}`);
    return f;
  }

  /** `{$record.id}`, `{$record.name}`, `{$record.url}`: the record that started the run; empty without one. */
  private record(t: string): string {
    const data = eventRecord(this.event);
    if (!data) return "";
    if (t === "$record.id") return String(data.external_id);
    if (t === "$record.name") return String(data.name ?? "");
    return recordHooks.url(this.g.ctx, data) ?? "";
  }

  special(token: string): unknown {
    const t = token.toLowerCase();
    if (Object.hasOwn(this.outputs, t)) return this.outputs[t];
    if (t in RECORD_TOKENS) return this.record(t);
    if (t.startsWith("$subitem")) {
      const f = this.subitemField(token);
      if (f) return this.g.formulaValue(this.subitem!, f);
      if (t in SUBITEM_TOKENS) return this.subitem ? this.g.specialToken(this.subitem, "$row" + t.slice("$subitem".length)) : null;
    }
    switch (t) {
      case "$user.name":
        return this.user?.name || (this.event ? this.event.actor.label : "");
      case "$user.email":
        return this.user ? this.user.email : "";
      case "$event":
        return this.event ? this.event.type : "";
      case "$change.field":
        return this.change().field_name ?? "";
      case "$change.old":
        return this.change().old_text ?? "";
      case "$change.new":
        return this.change().new_text ?? "";
      case "$now":
        return new DateTime(Math.floor(Date.now() / 1000) * 1000, 0);
      case "$today":
        return Day.fromUtcMs(Date.now());
      case "$newline":
        return "\n";
      case "$row.json":
        return JSON.stringify(this.g.rowDict(this.row, { named: true }));
    }
    return this.g.specialToken(this.row, token);
  }

  /** `{Due date+30}`, `{$today-7}`: the base token and days, unless the whole token names a column ("Phase+1"). */
  private offset(token: string): [string, number] | null {
    const o = splitOffset(token);
    if (!o || (!token.startsWith("$") && this.g.tokenField(this.row.board_id, token))) return null;
    return o;
  }

  private shifted(base: string, days: number): unknown {
    const shift = (v: unknown): unknown => {
      if (isBlank(v)) return null;
      if (v instanceof Day) return v.addDays(days);
      if (v instanceof DateTime) return v.addMs(days * 86400000);
      if (Array.isArray(v)) return v.map(shift); // a date range ([start, end]) or a lookup's dates
      const name = this.g.named(base);
      throw new FormulaError(`“${name}” isn't a date: {${name}+${Math.abs(days)}} adds days to dates`);
    };
    return shift(this.resolve(base));
  }

  resolve = (token: string): unknown => {
    const ids = this.mentioned(token);
    if (ids !== null) return this.mentionText(ids);
    const o = this.offset(token);
    if (o) return this.shifted(o[0], o[1]);
    if (token.startsWith("$")) return this.special(token);
    return this.g.tokenValue(this.row, token);
  };

  text = (token: string): string => {
    const ids = this.mentioned(token);
    if (ids !== null) return this.mentionText(ids);
    const o = this.offset(token);
    if (o) return toText(this.shifted(o[0], o[1]));
    if (token.toLowerCase().startsWith("$subitem[")) {
      const f = this.subitemField(token);
      if (f) return this.g.text(this.subitem!, f);
    }
    if (token.startsWith("$")) return toText(this.special(token));
    return this.g.tokenText(this.row, token);
  };

  /** A setting with its tokens filled in; anything but text comes back as it is. */
  render<T>(template: T, opts: RenderOptions = {}): T | string {
    if (typeof template !== "string") return template;
    const esc = opts.jsonEscape ? (s: string) => JSON.stringify(s).slice(1, -1) : opts.escape;
    this.mentions = Boolean(opts.mentions);
    try {
      return renderTemplate(template, this.resolve, { text: this.text, escape: esc });
    } catch (e) {
      if (e instanceof FormulaError) return `#ERROR(${e.message})`;
      throw e;
    } finally {
      this.mentions = false;
    }
  }
}
