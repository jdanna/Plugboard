/** References in Markdown bodies (notebooks, long text, comments): `{{row:<id>}}`, `{{file:<id>}}`, `{{user:<id>}}`, and
 *  images `/api/v1/files/<id>` (services/notebooks.py `tokens`, services/mentions.py). */
export const UUID_RE = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
export const MENTION_RE = /\{\{user:([A-Za-z0-9_-]{1,64})\}\}/g;
const TOKEN_RE = new RegExp(`\\{\\{(row|board|notebook|pane|file):(${UUID_RE})\\}\\}`, "g");
const IMAGE_RE = new RegExp(`/api/v1/files/(${UUID_RE})`, "g");

export type RefKind = "row" | "board" | "notebook" | "pane" | "file" | "user";

/** Referenced ids by kind, in order of first appearance. Images count as files. Users' ids keep their case. */
export function tokens(body: string | null | undefined): Record<RefKind, string[]> {
  const out: Record<RefKind, Set<string>> = {
    row: new Set(), board: new Set(), notebook: new Set(), pane: new Set(), file: new Set(), user: new Set(),
  };
  const text = body ?? "";
  for (const m of text.matchAll(MENTION_RE)) out.user.add(m[1]);
  for (const m of text.matchAll(TOKEN_RE)) out[m[1] as RefKind].add(m[2].toLowerCase());
  for (const m of text.matchAll(IMAGE_RE)) out.file.add(m[1].toLowerCase());
  return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, [...v]])) as Record<RefKind, string[]>;
}

/** Files a long text's Markdown shows or attaches. */
export function fileIds(text: unknown): string[] {
  return typeof text === "string" && (text.includes("/files/") || text.includes("{{file:")) ? tokens(text).file : [];
}

export function isUuid(v: unknown): v is string {
  return typeof v === "string" && new RegExp(`^${UUID_RE}$`).test(v);
}
