/** References in a plain textarea: `@Name` labels stand for the tokens (`{{user:<id>}}`, `{{row:<id>}}`…) while the text is
 *  edited, and become them again on the way out. Everything else in the text is left exactly as it is. */
import type { NotebookRefs } from "./types";

export type Labels = Map<string, string>;  // label → token

const UUID = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
const TOKEN = new RegExp(`\\{\\{(?:(row|board|notebook|pane):(${UUID})|user:([A-Za-z0-9_-]{1,64}))\\}\\}`, "g");
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** What a token shows as, or undefined when it isn't known (gone, hidden, not loaded): it stays as it is. */
function nameOf(refs: NotebookRefs, kind: string | undefined, id: string): string | undefined {
  if (!kind) return refs.users[id]?.name;
  const key = id.toLowerCase();
  if (kind === "row") return refs.rows[key]?.title;
  return refs[kind === "board" ? "boards" : kind === "notebook" ? "notebooks" : "panes"][key]?.name;
}

/** A label for `token` that nothing in `text` and no other token uses. */
export function addLabel(labels: Labels, token: string, name: string, text: string): string | null {
  const base = `@${name.replace(/\s+/g, " ").trim()}`;
  if (base === "@" || /[{}]/.test(base)) return null;
  for (const [label, t] of labels) if (t === token) return label;
  let label = base;
  for (let n = 2; labels.has(label) || text.includes(label); n++) label = `${base} (${n})`;
  labels.set(label, token);
  return label;
}

/** Longer labels first, so "@Sam Lee" wins over "@Sam"; not in the middle of a word (nor an address). */
export function encodeRefs(text: string, labels: Labels): string {
  if (!labels.size) return text;
  const all = [...labels.keys()].sort((a, b) => b.length - a.length).map(escape).join("|");
  return text.replace(new RegExp(`(?<![\\p{L}\\p{N}_.])(?:${all})(?![\\p{L}\\p{N}_])`, "gu"), (label) => labels.get(label) ?? label);
}

/** The text with its known tokens as labels; unchanged, with none, if it wouldn't come back exactly as it was. */
export function decodeRefs(text: string, refs: NotebookRefs): { text: string; labels: Labels } {
  const labels: Labels = new Map();
  const shown = text.replace(TOKEN, (token, kind: string | undefined, id: string | undefined, user: string | undefined) => {
    const name = nameOf(refs, kind, (id ?? user)!);
    return (name && addLabel(labels, token, name, text)) || token;
  });
  return encodeRefs(shown, labels) === text ? { text: shown, labels } : { text, labels: new Map() };
}
