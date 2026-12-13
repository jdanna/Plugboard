/** The notebook schema and its Markdown form. React-free, so the round trip can be checked outside the browser.
 *
 *  Besides standard Markdown (GFM tables and task lists included), notebooks use inline tokens, all ids and no titles:
 *  `{{row:<id>}}`, a page (`{{board:<id>}}`, `{{notebook:<id>}}`, `{{pane:<id>}}`), `{{file:<id>}}` (an attachment) and
 *  `{{user:<id>}}` (a person, as in comments: lib/mentions.ts). Images are ordinary Markdown images pointing at
 *  `/api/v1/files/<id>`. app/src/services/notebooks.ts reads the same tokens; change both together. */
import { Node, type AnyExtension, type NodeViewRenderer } from "@tiptap/core";
import Image from "@tiptap/extension-image";
import { TaskItem, TaskList } from "@tiptap/extension-list";
import { TableCell, TableHeader, TableKit } from "@tiptap/extension-table";
import { Placeholder } from "@tiptap/extensions";
import { Markdown } from "@tiptap/markdown";
import StarterKit from "@tiptap/starter-kit";

/** Page kinds are layout/pageTypes.tsx's; a new kind of page needs its token here and in the backend too. */
export const PAGE_REF_KINDS = ["board", "notebook", "pane"] as const;
export type PageRefKind = typeof PAGE_REF_KINDS[number];
export type RefKind = "row" | PageRefKind | "file" | "user";
const KINDS = ["row", ...PAGE_REF_KINDS, "file"];

const UUID = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
const USER = "[A-Za-z0-9_-]{1,64}";  // not a UUID, and its case counts
const TOKEN = new RegExp(`^\\{\\{(?:(${KINDS.join("|")}):(${UUID})|user:(${USER}))\\}\\}`);
/** Public links' notebooks name their files through the link. */
export const FILE_URL = new RegExp(`^/api/v1/(?:public/[\\w-]+/)?files/(${UUID})$`);

/** A last line with nothing in it: blank, an empty paragraph (written `&nbsp;`), or a list or task item without text. */
const EMPTY_LINE = /^\s*(?:&nbsp;|(?:[-*+]|\d{1,9}[.)])(?:\s+\[[ xX]\])?)?\s*$/;

/** The editor's Markdown without the empty lines at its end. The editor keeps an empty paragraph after a final picture,
 *  table or list, and a second one is written `&nbsp;`. An empty last list item does not survive a load: alone it comes
 *  back as the text "- ", an empty task as "[ ]", and under an item's text (once the end is trimmed) it turns that text
 *  into a heading. None of them holds anything, so they are not saved. */
export function tidyEnd(md: string): string {
  const lines = md.split("\n");
  while (lines.length && EMPTY_LINE.test(lines[lines.length - 1])) lines.pop();
  return lines.join("\n");
}

export const refToken = (kind: RefKind, id: string) => `{{${kind}:${id}}}`;
const attr = (v: unknown) => String(v ?? "").replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

/** `![alt](src "title")` that reads back as the same picture. A file name can hold `[` or `]`, which would end the alt
 *  text early: they get a backslash. The editor reads a backslash before other text as itself, so a backslash stays,
 *  but one before a bracket or at the end is left out (the alt text is only a label). An address with spaces,
 *  parentheses or angle brackets goes in `<…>`. */
export function imageMarkdown(src: unknown, alt: unknown, title?: unknown): string {
  const a = String(alt ?? "").replace(/\n/g, " ").replace(/\\+(?=[[\]]|$)/g, "").replace(/[[\]]/g, "\\$&");
  let s = String(src ?? "");
  if (/[\s()<>]/.test(s)) s = `<${s.replace(/</g, "%3C").replace(/>/g, "%3E").replace(/\n/g, "")}>`;
  const t = title ? ` "${String(title).replace(/["\\]/g, "\\$&")}"` : "";
  return `![${a}](${s}${t})`;
}

/** Images keep plain Markdown until resized; a width needs HTML (`<img … width="…">`, which GFM renders too). */
const SizedImage = Image.extend({
  renderMarkdown: (node) => {
    const { src, alt, title, width } = node.attrs ?? {};
    const px = Math.round(Number(width));
    if (px > 0) return `<img src="${attr(src)}" alt="${attr(alt)}" width="${px}">`;
    return imageMarkdown(src, alt, title);
  },
});
export const fileUrl = (id: string) => `/api/v1/files/${id}`;

/** Whether a paste holds text to insert. Office programs put a picture of the copied cells next to their HTML and
 *  text: that paste is text, not a file. A picture copied from a page comes with HTML that holds only the `<img>`, which
 *  is no text. Without HTML, the plain text decides, but a file copied in a file manager comes with its name, its path
 *  or its `file://` address as plain text: text that only names the pasted files (`fileNames`) is no text. */
export function pasteHasText(html: string, plain: string, fileNames: string[] = []): boolean {
  if (html.trim()) {
    const text = html
      .replace(/<(script|style|head)\b[\s\S]*?<\/\1>/gi, "")
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(/<[^>]*>/g, "")
      .replace(/&nbsp;|&#160;|&#xa0;/gi, " ");
    return text.trim().length > 0;
  }
  if (!plain.trim()) return false;
  return !(fileNames.length && namesOnlyFiles(plain, fileNames));
}

// The lines that GNOME's file manager adds before the addresses of copied files.
const FILE_MANAGER_LINES = new Set(["x-special/nautilus-clipboard", "copy", "cut"]);

/** Whether every line of `plain` is the name, the path or the `file://` address of one of the files. */
function namesOnlyFiles(plain: string, fileNames: string[]): boolean {
  const names = new Set(fileNames.map((n) => n.toLowerCase()));
  const lines = plain.split(/\r?\n/).map((l) => l.trim().replace(/^["']|["']$/g, "")).filter((l) => l && !FILE_MANAGER_LINES.has(l));
  if (!lines.length) return true;
  return lines.every((line) => {
    let path = line;
    if (/^file:\/\//i.test(path)) {
      try { path = decodeURIComponent(new URL(path).pathname); } catch { return true; }
    }
    const base = path.split(/[\\/]/).filter(Boolean).pop() ?? "";
    return names.has(base.toLowerCase());
  });
}

/** A pasted link to a row or page of this Plugboard (`/rows/<id>`, `/boards/<id>`, `/notebooks/<id>`, `/panes/<id>`, or any
 *  page with `?row=<id>`), which the editor turns into a reference like the @ picker does; anything else is null. */
export function pastedRef(text: string, origin: string): { kind: "row" | PageRefKind; id: string } | null {
  let url: URL;
  try {
    url = new URL(text.trim());
  } catch {
    return null;
  }
  if (url.origin !== origin) return null;
  const id = new RegExp(`^${UUID}$`);
  const row = url.searchParams.get("row");
  if (row && id.test(row)) return { kind: "row", id: row.toLowerCase() };
  const m = new RegExp(`^/(row|${PAGE_REF_KINDS.join("|")})s/(${UUID})/?$`).exec(url.pathname);
  return m ? { kind: m[1] as "row" | PageRefKind, id: m[2].toLowerCase() } : null;
}

/** An inline, atomic reference to a row, a page, a stored file or a person. */
export const Reference = Node.create({
  name: "reference",
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,
  draggable: true,
  addAttributes: () => ({ kind: { default: "row" }, id: { default: null } }),
  parseHTML: () => [{
    tag: "span[data-ref]",
    getAttrs: (el) => {
      const kind = el.getAttribute("data-ref"), id = el.getAttribute("data-id");
      return id && (kind === "user" ? new RegExp(`^${USER}$`) : kind && KINDS.includes(kind) ? new RegExp(`^${UUID}$`) : null)?.test(id) ? { kind, id } : false;
    },
  }],
  renderHTML: ({ node }) => ["span", { "data-ref": node.attrs.kind, "data-id": node.attrs.id }, refToken(node.attrs.kind, node.attrs.id)],
  renderText: ({ node }) => refToken(node.attrs.kind, node.attrs.id),
  markdownTokenName: "plugboardRef",
  markdownTokenizer: {
    name: "plugboardRef",
    level: "inline",
    start: (src: string) => src.indexOf("{{"),
    tokenize: (src: string) => {
      const m = TOKEN.exec(src);
      return m ? { type: "plugboardRef", raw: m[0], kind: m[1] ?? "user", id: m[3] ?? m[2].toLowerCase() } : undefined;
    },
  },
  parseMarkdown: (token, helpers) => helpers.createNode("reference", { kind: token.kind, id: token.id }),
  renderMarkdown: (node) => refToken(node.attrs?.kind, node.attrs?.id),
});

/** A GFM table cell is one line of inline text (line breaks are written `<br>`), so a cell holds a single paragraph:
 *  lists, headings, quotes and code blocks can't go in one, since saving would flatten them to text. Enter breaks the line. */
const Cell = TableCell.extend({
  content: "paragraph",
  addKeyboardShortcuts() {
    return { Enter: () => (this.editor.isActive("tableCell") || this.editor.isActive("tableHeader")) && this.editor.commands.setHardBreak() };
  },
});
const Header = TableHeader.extend({ content: "paragraph" });

/** Every extension a notebook uses. The editor passes its node views and adds its own plugins (the @ picker, uploads).
 *  `breaks`: a single newline is a line break (long text cells, whose plain text from before they took Markdown keeps its
 *  lines); notebooks read Markdown's way, where it joins the lines. */
export function notebookExtensions({ placeholder = "", links = false, breaks = false, refView, imageView }: {
  placeholder?: string; links?: boolean; breaks?: boolean; refView?: () => NodeViewRenderer; imageView?: () => NodeViewRenderer;
} = {}): AnyExtension[] {
  return [
    StarterKit.configure({
      heading: { levels: [1, 2, 3] },
      // Following links while editing would make them impossible to click into; read-only notebooks open them.
      link: { openOnClick: links, autolink: true, defaultProtocol: "https", HTMLAttributes: { rel: "noopener noreferrer nofollow", target: "_blank" } },
    }),
    TaskList,
    TaskItem.configure({ nested: true }),
    TableKit.configure({ table: { resizable: false }, tableCell: false, tableHeader: false }),
    Cell,
    Header,
    (imageView ? SizedImage.extend({ addNodeView: imageView }) : SizedImage).configure({ inline: false, allowBase64: false }),
    Placeholder.configure({ placeholder }),
    refView ? Reference.extend({ addNodeView: refView }) : Reference,
    Markdown.configure({ markedOptions: { gfm: true, breaks } }),
  ];
}
