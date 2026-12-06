/** What kind of file something is, by its name's extension, then its content type: what a files view's type chooser picks
 *  by. Mirrors `app/src/services/fileKinds.ts`; both are checked against `shared-cases/file_kinds.json`. */

export type FileKind = "image" | "document" | "spreadsheet" | "presentation" | "video" | "audio" | "archive" | "other";

interface KindDef { key: FileKind; label: string; icon: string; extensions: string[]; types: string[] }

/** `types`: content types (prefixes of them) for names without a known extension; the longest prefix wins. */
export const FILE_KINDS: KindDef[] = [
  { key: "image", label: "Images", icon: "image-outline", extensions: ["png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "svg", "heic", "heif", "tif", "tiff", "ico", "psd", "ai", "eps"], types: ["image/", "application/vnd.google-apps.drawing"] },
  { key: "document", label: "Documents", icon: "file-document-outline", extensions: ["pdf", "doc", "docx", "odt", "rtf", "txt", "md", "markdown", "pages", "html", "htm", "epub", "json", "xml", "yaml", "yml", "log"],
    types: ["application/pdf", "application/msword", "application/vnd.openxmlformats-officedocument.wordprocessingml", "application/vnd.oasis.opendocument.text", "application/rtf", "application/json", "text/", "application/vnd.google-apps.document"] },
  { key: "spreadsheet", label: "Spreadsheets", icon: "file-table-outline", extensions: ["xls", "xlsx", "xlsm", "ods", "csv", "tsv", "numbers"],
    types: ["application/vnd.ms-excel", "application/vnd.openxmlformats-officedocument.spreadsheetml", "application/vnd.oasis.opendocument.spreadsheet", "text/csv", "text/tab-separated-values", "application/vnd.google-apps.spreadsheet"] },
  { key: "presentation", label: "Presentations", icon: "file-presentation-box", extensions: ["ppt", "pptx", "odp", "key"],
    types: ["application/vnd.ms-powerpoint", "application/vnd.openxmlformats-officedocument.presentationml", "application/vnd.oasis.opendocument.presentation", "application/vnd.google-apps.presentation"] },
  { key: "video", label: "Videos", icon: "file-video-outline", extensions: ["mp4", "mov", "webm", "m4v", "avi", "mkv", "ogv", "mpg", "mpeg"], types: ["video/"] },
  { key: "audio", label: "Audio", icon: "file-music-outline", extensions: ["mp3", "wav", "m4a", "aac", "ogg", "oga", "flac", "opus"], types: ["audio/"] },
  { key: "archive", label: "Archives", icon: "zip-box-outline", extensions: ["zip", "rar", "7z", "tar", "gz", "tgz", "bz2", "xz"],
    types: ["application/zip", "application/x-tar", "application/gzip", "application/x-7z-compressed", "application/vnd.rar"] },
  { key: "other", label: "Other files", icon: "file-outline", extensions: [], types: [] },
];
const byExt = new Map(FILE_KINDS.flatMap((k) => k.extensions.map((e) => [e, k.key] as const)));
const byType = FILE_KINDS.flatMap((k) => k.types.map((t) => [t, k.key] as const)).sort((a, b) => b[0].length - a[0].length);
const EXT = /^[^.].*\.([A-Za-z0-9]{1,10})$/;

export interface NamedFile { name: string; content_type: string }

/** The name's extension, lower case ("" when it has none). */
export const fileExt = (name: string): string => EXT.exec(name)?.[1].toLowerCase() ?? "";

export function fileKind(f: NamedFile): FileKind {
  const known = byExt.get(fileExt(f.name));
  if (known) return known;
  const type = (f.content_type ?? "").toLowerCase();
  return byType.find(([prefix]) => type.startsWith(prefix))?.[1] ?? "other";
}

export const kindDef = (key: FileKind) => FILE_KINDS.find((k) => k.key === key)!;

/** Whether a file is one of `types`: kinds ("image") and extensions ("ext:pdf"); none chosen is every file. */
export const matchesTypes = (types: string[] | undefined, f: NamedFile): boolean =>
  !types?.length || types.includes(fileKind(f)) || types.includes(`ext:${fileExt(f.name)}`);

const BROWSER_IMAGES = ["png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "ico"];
const TEXT = ["txt", "md", "markdown", "csv", "tsv", "json", "xml", "yaml", "yml", "log", "html", "htm"];
const PREVIEWED = ["pdf", "docx", "xlsx", "xlsm", "pptx", "odt", "ods", "odp", "pages", "numbers", "key"];
const isSvg = (f: NamedFile) => fileExt(f.name) === "svg" || f.content_type === "image/svg+xml";
export const isPdf = (f: NamedFile) => fileExt(f.name) === "pdf" || f.content_type === "application/pdf";
/** Google Drive's own documents (Docs, Sheets, Slides…), which Plugboard reads as PDFs (`files.export`). */
const isExported = (f: NamedFile) => f.content_type?.startsWith("application/vnd.google-apps.");

/** How the viewer shows a file. "image": as it is; "large": its large preview (browsers don't show the file itself);
 *  "picture": only a small preview, if it has one. SVG runs no script in an `<img>`, so it shows as one there only. */
export function viewAs(f: NamedFile): "image" | "large" | "pdf" | "text" | "video" | "audio" | "picture" | "none" {
  const ext = fileExt(f.name), kind = fileKind(f);
  if (isPdf(f) || isExported(f)) return "pdf";
  if (kind === "image") return isSvg(f) || BROWSER_IMAGES.includes(ext) || (!byExt.has(ext) && /^image\/(png|jpeg|gif|webp|avif|bmp)$/.test(f.content_type)) ? "image" : "large";
  if (kind === "video" || kind === "audio") return kind;
  if (TEXT.includes(ext) || (!byExt.has(ext) && f.content_type?.startsWith("text/"))) return "text";
  return PREVIEWED.includes(ext) ? "picture" : "none";
}

/** Whether the server draws previews of such files (app/previews `drawable`); SVG is its own preview. */
export const hasPreview = (f: NamedFile): boolean => fileKind(f) === "image" || isPdf(f) || isExported(f) || PREVIEWED.includes(fileExt(f.name));
export const isVector = isSvg;
