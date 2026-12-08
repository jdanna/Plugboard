/** Long text columns whose content is HTML (`config.html`): the plain text for table cells and cards, and the document
 *  that the sandboxed frame shows (fields/HtmlText.tsx). No editor imports, so cells stay light. */
import type { Field } from "../lib/types";

export const isHtmlColumn = (field: Pick<Field, "type" | "config">): boolean => field.type === "long_text" && (field.config as { html?: unknown } | null)?.html === true;

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
const codePoint = (n: number): string => (Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "");
const decode = (s: string): string => s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, name: string) => {
  if (name[0] !== "#") return ENTITIES[name.toLowerCase()] ?? all;
  return codePoint(/^#x/i.test(name) ? parseInt(name.slice(2), 16) : Number(name.slice(1)));
});

/** HTML as plain text: tags dropped, blocks as lines, list items with a marker, images as labels. Blank lines dropped. */
export function htmlPreview(html: string | null | undefined): string {
  if (!html) return "";
  const text = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|head|title|template)\b[\s\S]*?<\/\1\s*>/gi, "")
    .replace(/<img\b[^>]*>/gi, (tag) => { const alt = /\balt\s*=\s*"([^"]*)"/i.exec(tag)?.[1]; return alt ? `[${alt}]` : "[image]"; })
    .replace(/<li\b[^>]*>/gi, "\n• ")
    .replace(/<br\s*\/?>|<\/?(p|div|h[1-6]|li|ul|ol|tr|table|blockquote|pre|section|article|header|footer|hr)\b[^>]*>/gi, "\n")
    .replace(/<\/(td|th)\s*>/gi, "  ")
    .replace(/<\/?[a-z][^>]*>/gi, "");
  return decode(text).split("\n").map((l) => l.replace(/\s+/g, " ").trim()).filter((l) => l && l !== "•").join("\n");
}

/** The frame's own rules. Scripts never run there (the sandbox has no `allow-scripts`); this also stops forms, plugins and
 *  loads of anything but pictures, media and fonts. */
const FRAME_CSP = "default-src 'none'; img-src https: data:; media-src https:; font-src https: data:; style-src 'unsafe-inline'; form-action 'none'";
/** The colors of the frame's page: the app's scheme of the person who looks at it. */
export interface FrameTheme { dark: boolean; surface: string; text: string; link: string; border: string }
export const LIGHT_FRAME: FrameTheme = { dark: false, surface: "#ffffff", text: "#12131c", link: "#347969", border: "rgba(15,15,40,0.18)" };

/** A token's value, if it is a plain color (it goes into the frame's style sheet). */
const color = (v: string, fallback: string): string => (/^[#a-z0-9(),.%\s/-]+$/i.test(v.trim()) && v.trim() ? v.trim() : fallback);
const frameStyle = (t: FrameTheme): string => `html{color-scheme:${t.dark ? "dark" : "light"}}body{margin:0;padding:12px 14px;` +
  `background:${color(t.surface, LIGHT_FRAME.surface)};color:${color(t.text, LIGHT_FRAME.text)};` +
  "font:14px/1.55 system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;overflow-wrap:anywhere}" +
  `img,video,table,pre{max-width:100%}img,video{height:auto}pre{white-space:pre-wrap}a{color:${color(t.link, LIGHT_FRAME.link)}}` +
  `hr{border:0;border-top:1px solid ${color(t.border, LIGHT_FRAME.border)}}`;

/** The document a frame shows for this HTML: links open in a new tab, and the page has the colors of the app's scheme
 *  (light or dark) until the content sets its own. */
export function htmlDocument(html: string, theme: FrameTheme = LIGHT_FRAME): string {
  const body = html.replace(/<meta\b[^>]*http-equiv[^>]*>/gi, "");
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${FRAME_CSP}">` +
    `<base target="_blank"><style>${frameStyle(theme)}</style></head><body>${body}</body></html>`;
}
