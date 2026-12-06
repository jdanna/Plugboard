/** @mentions in comments. Bodies hold `{{user:<id>}}` (ids only, so renames show everywhere); the comment box shows `@Name`
 *  while typing and encodes the people picked on send. `app/src/services/mentions.ts` parses the same syntax; the
 *  shared cases are in `shared-cases/mentions.json`. */

const MENTION = /\{\{user:([A-Za-z0-9_-]{1,64})\}\}/g;
const MAX_MENTIONS = 50;

export interface Mentionable { id: string; name: string }

/** A member's name as an automation's `{@Name}` matches it: any case, either apostrophe (backend automations/tokens.py
 *  `person_key`; shared cases in mentions.json). */
export const personKey = (name: string | null | undefined): string => (name ?? "").replace(/\u2019/g, "'").trim().toLowerCase();
export type BodyPart = { text: string } | { userId: string };

/** Distinct user ids in order of first mention. */
export const mentionedIds = (body: string): string[] =>
  [...new Set([...body.matchAll(MENTION)].map((m) => m[1]))].slice(0, MAX_MENTIONS);

/** The body as text, mentions as `@Name` (`@someone` for an unknown id). */
export const renderMentions = (body: string, names: Record<string, string>): string =>
  body.replace(MENTION, (_, id: string) => `@${names[id] || "someone"}`);

/** Text and mentions in order, for rendering. */
export function splitMentions(body: string): BodyPart[] {
  const parts: BodyPart[] = [];
  let at = 0;
  for (const m of body.matchAll(MENTION)) {
    if (m.index > at) parts.push({ text: body.slice(at, m.index) });
    parts.push({ userId: m[1] });
    at = m.index + m[0].length;
  }
  if (at < body.length) parts.push({ text: body.slice(at) });
  return parts;
}

/** The `@query` being typed just before `caret` (at the start or after whitespace; may hold spaces, as names do), or null. */
export function mentionQuery(text: string, caret: number): { start: number; query: string } | null {
  const m = /(^|\s)@((?:[^\s@][^\n@]{0,29})?)$/.exec(text.slice(0, caret));
  return m ? { start: m.index + m[1].length, query: m[2] } : null;
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Turn the `@Name` of each person picked into their token (longer names first, so "@Sam Lee" wins over "@Sam"). */
export function encodeMentions(text: string, picked: Mentionable[]): string {
  const byLength = [...new Map(picked.map((p) => [p.id, p])).values()].sort((a, b) => b.name.length - a.name.length);
  for (const p of byLength) {
    if (!p.name) continue;
    text = text.replace(new RegExp(`@${escape(p.name)}(?![\\p{L}\\p{N}_])`, "gu"), `{{user:${p.id}}}`);
  }
  return text;
}
