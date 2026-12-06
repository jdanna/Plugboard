/** A long text's Markdown as plain text, for places that show it on a line or two (table cells, cards): formatting marks
 *  dropped, links as their text, images and references as short labels (their titles need the server, which only the
 *  rendered view asks), people by name (`names`, by id). Lines are kept, blank ones
 *  dropped. No editor imports, so cells stay out of the TipTap chunk. */
import { splitMentions } from "../lib/mentions";
import type { User } from "../lib/types";

type Names = Record<string, string>;
const namesByList = new WeakMap<User[], Names>();
/** Members' names by id, made once per list (every long text cell asks). */
export function memberNames(members: User[] | undefined): Names {
  if (!members) return {};
  let names = namesByList.get(members);
  if (!names) namesByList.set(members, names = Object.fromEntries(members.map((m) => [m.id, m.name])));
  return names;
}

const REF_LABEL: Record<string, string> = { row: "@item", board: "@board", notebook: "@notebook", pane: "@pane", file: "[file]" };
const UUID = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
const TOKEN = new RegExp(`\\{\\{(row|board|notebook|pane|file):${UUID}\\}\\}`, "g");

function inline(s: string, names: Names): string {
  // People stand as one (private use) character each until the end, so nothing in a name or an id reads as formatting.
  const people: string[] = [];
  return (s.includes("{{user:") ? splitMentions(s) : [{ text: s }]).map((p) => ("text" in p ? p.text : String.fromCharCode(0xe000 + people.push(`@${names[p.userId] || "someone"}`) - 1))).join("")
    .replace(TOKEN, (_, kind: string) => REF_LABEL[kind])
    .replace(/<img\b[^>]*>/gi, (tag: string) => { const alt = /\balt="([^"]*)"/i.exec(tag)?.[1]; return alt ? `[${alt}]` : "[image]"; })
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, (_, alt: string) => (alt ? `[${alt}]` : "[image]"))
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/(\*\*|__)(?=\S)(.+?)(?<=\S)\1/g, "$2")
    .replace(/(^|[^\w*])([*_])(?=\S)(.+?)(?<=\S)\2(?![\w*])/g, "$1$3")
    .replace(/~~(.+?)~~/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\\([\\`*_{}[\]()#+\-.!|~>])/g, "$1")
    .replace(/[\ue000-\uf8ff]/g, (c) => people[c.charCodeAt(0) - 0xe000] ?? c);
}

export function markdownPreview(md: string | null | undefined, names: Names = {}): string {
  if (!md) return "";
  const out: string[] = [];
  for (const raw of md.replace(/\r\n/g, "\n").split("\n")) {
    let line = raw.trimEnd();
    if (/^\s*(```|~~~)/.test(line)) continue;  // fences (the code inside stays)
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) continue;  // dividers
    if (/^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line)) continue;  // a table's header separator
    line = line
      .replace(/^\s*#{1,6}\s+/, "")
      .replace(/^(\s*>\s?)+/, "")
      .replace(/^\s*(?:[-*+]|\d+[.)])\s+(\[[ xX]\]\s+)?/, (_, task?: string) => (task ? (/x/i.test(task) ? "☑ " : "☐ ") : "• "));
    if (/^\s*\|.*\|\s*$/.test(line)) line = line.trim().slice(1, -1).split("|").map((c) => c.trim()).join("  ");
    line = inline(line, names).trim();
    if (line) out.push(line);
  }
  return out.join("\n");
}
