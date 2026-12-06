/** @mentions (services/mentions.py): a comment's body, a notebook or a long text holds `{{user:<id>}}` (ids only, so a
 *  rename shows everywhere), written by the comment box from the `@Name` people pick and by the notebook editor's @ picker.
 *  `web/src/lib/mentions.ts` (comments) and `notebooks/markdown.ts` parse the same syntax; the shared cases are in
 *  shared-cases/mentions.json. */
import type { Ctx } from "../ctx";
import { ids } from "../db/sql";
import { MENTION_RE } from "./refs";

/** Notified per comment or save. */
export const MAX_MENTIONS = 50;

function all(body: string | null | undefined): string[] {
  return [...(body ?? "").matchAll(MENTION_RE)].map((m) => m[1]);
}

/** Distinct user ids in order of first mention. */
export function mentionedIds(body: string | null | undefined): string[] {
  return [...new Set(all(body))].slice(0, MAX_MENTIONS);
}

/** The body as text, mentions as `@Name` (`@someone` for an unknown id). */
export function render(body: string | null | undefined, names: Record<string, string>): string {
  return (body ?? "").replace(MENTION_RE, (_, id: string) => "@" + ((Object.hasOwn(names, id) && names[id]) || "someone"));
}

export function names(ctx: Ctx, userIds: Iterable<string>): Record<string, string> {
  const list = [...new Set(userIds)];
  if (!list.length) return {};
  return Object.fromEntries(ctx.db.raw<{ id: string; name: string }>(
    'SELECT id, name FROM "user" WHERE id IN (SELECT value FROM json_each(?))', ids(list)).map((u) => [u.id, u.name]));
}

export function asText(ctx: Ctx, body: string | null | undefined): string {
  return render(body, names(ctx, mentionedIds(body)));
}

export function linesMentioning(body: string | null | undefined, userId: string): string[] {
  const token = `{{user:${userId}}}`;
  const text = body ?? "";
  return text.includes(token) ? text.split(/\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/).filter((line) => line.includes(token)) : [];
}

/** Who `new` mentions more often than `old`, in a document that was edited: mentioning someone again tells them again,
 *  while editing around a mention tells nobody. */
export function newlyMentioned(old: string | null | undefined, nw: string | null | undefined): string[] {
  const before = new Map<string, number>();
  for (const u of all(old)) before.set(u, (before.get(u) ?? 0) + 1);
  const after = new Map<string, number>();
  for (const u of all(nw)) after.set(u, (after.get(u) ?? 0) + 1);
  return [...after].filter(([u, n]) => n > (before.get(u) ?? 0)).map(([u]) => u).slice(0, MAX_MENTIONS);
}

const LABELS: Record<string, string> = { row: "@item", board: "@board", notebook: "@notebook", pane: "@pane", file: "[file]" };
const REF_RE = /\{\{(row|board|notebook|pane|file):[0-9a-fA-F-]{36}\}\}/g;
const IMAGE_RE = /!\[([^\]]*)\]\([^)]*\)|<img\b[^>]*>/gi;
const LINK_RE = /\[([^\]]+)\]\([^)\s]*\)/g;
const MARKER_RE = /^[\s>#|]*(?:(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?)?/;

/** A line of Markdown as plain text for a notification: mentions as @Name, other references as short labels. */
export function excerpt(line: string, userNames: Record<string, string>): string {
  let text = line.replace(MARKER_RE, "");
  text = text.replace(IMAGE_RE, "[image]").replace(LINK_RE, "$1");
  text = text.replace(REF_RE, (_, kind: string) => LABELS[kind]);
  return render(text.replace(/\*\*|~~|`/g, ""), userNames).replace(/^[ |\u2003]+|[ |\u2003]+$/g, "");
}
