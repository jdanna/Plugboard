/** What kind of file something is, by its name's extension, then its content type: what a files view's type chooser picks
 *  by (services/file_kinds.py). Mirrored by `web/src/lib/fileKinds.ts`; both are checked against
 *  `shared-cases/file_kinds.json`. */

/** kind → its extensions, and content types (a prefix of them) for names without one that's known. The longest prefix
 *  wins, so `text/csv` is a spreadsheet though `text/` is a document. Google Docs, Sheets, Slides and Drawings (Google
 *  Drive's own types, without an extension) are what they are, though Plugboard serves them as PDFs. */
export const KINDS: Record<string, [readonly string[], readonly string[]]> = {
  image: [["png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "svg", "heic", "heif", "tif", "tiff", "ico", "psd", "ai", "eps"],
    ["image/", "application/vnd.google-apps.drawing"]],
  document: [["pdf", "doc", "docx", "odt", "rtf", "txt", "md", "markdown", "pages", "html", "htm", "epub", "json", "xml", "yaml", "yml", "log"],
    ["application/pdf", "application/msword", "application/vnd.openxmlformats-officedocument.wordprocessingml",
      "application/vnd.oasis.opendocument.text", "application/rtf", "application/json", "text/", "application/vnd.google-apps.document"]],
  spreadsheet: [["xls", "xlsx", "xlsm", "ods", "csv", "tsv", "numbers"],
    ["application/vnd.ms-excel", "application/vnd.openxmlformats-officedocument.spreadsheetml",
      "application/vnd.oasis.opendocument.spreadsheet", "text/csv", "text/tab-separated-values",
      "application/vnd.google-apps.spreadsheet"]],
  presentation: [["ppt", "pptx", "odp", "key"],
    ["application/vnd.ms-powerpoint", "application/vnd.openxmlformats-officedocument.presentationml",
      "application/vnd.oasis.opendocument.presentation", "application/vnd.google-apps.presentation"]],
  video: [["mp4", "mov", "webm", "m4v", "avi", "mkv", "ogv", "mpg", "mpeg"], ["video/"]],
  audio: [["mp3", "wav", "m4a", "aac", "ogg", "oga", "flac", "opus"], ["audio/"]],
  archive: [["zip", "rar", "7z", "tar", "gz", "tgz", "bz2", "xz"],
    ["application/zip", "application/x-tar", "application/gzip", "application/x-7z-compressed", "application/vnd.rar"]],
  other: [[], []],
};

const BY_EXT = new Map<string, string>();
for (const [k, [exts]] of Object.entries(KINDS)) for (const e of exts) BY_EXT.set(e, k);
// Longest prefix first (a stable sort, as the original's).
const BY_TYPE: [string, string][] = Object.entries(KINDS).flatMap(([k, [, types]]) => types.map((t) => [t, k] as [string, string]))
  .sort((a, b) => b[0].length - a[0].length);
const EXT = /^[^.].*\.([A-Za-z0-9]{1,10})$/;

/** The name's extension, lower case ("" when it has none). */
export function extension(name: string | null | undefined): string {
  const m = EXT.exec(name ?? "");
  return m ? m[1].toLowerCase() : "";
}

export function fileKind(name: string | null | undefined, contentType: string | null | undefined): string {
  const k = BY_EXT.get(extension(name));
  if (k !== undefined) return k;
  const ctype = (contentType ?? "").toLowerCase();
  return BY_TYPE.find(([prefix]) => ctype.startsWith(prefix))?.[1] ?? "other";
}

/** Whether a file is one of `types`: kinds ("image") and extensions ("ext:pdf"); none chosen is every file. */
export function matchesTypes(types: unknown[] | null | undefined, name: string | null | undefined, contentType: string | null | undefined): boolean {
  return !types || !types.length || types.includes(fileKind(name, contentType)) || types.includes(`ext:${extension(name)}`);
}

/** A content type guessed from the name (Python's `mimetypes.guess_type`, for the types uploads usually have). */
const MIME: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", avif: "image/avif", bmp: "image/bmp",
  svg: "image/svg+xml", heic: "image/heic", heif: "image/heif", tif: "image/tiff", tiff: "image/tiff", ico: "image/vnd.microsoft.icon",
  pdf: "application/pdf", doc: "application/msword", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint", pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  odt: "application/vnd.oasis.opendocument.text", ods: "application/vnd.oasis.opendocument.spreadsheet",
  odp: "application/vnd.oasis.opendocument.presentation", rtf: "application/rtf", txt: "text/plain", md: "text/markdown",
  html: "text/html", htm: "text/html", csv: "text/csv", tsv: "text/tab-separated-values", json: "application/json", xml: "text/xml",
  mp4: "video/mp4", mov: "video/quicktime", webm: "video/webm", m4v: "video/x-m4v", avi: "video/x-msvideo", mkv: "video/x-matroska",
  mpg: "video/mpeg", mpeg: "video/mpeg", mp3: "audio/mpeg", wav: "audio/x-wav", m4a: "audio/mp4", aac: "audio/aac", ogg: "audio/ogg",
  flac: "audio/flac", opus: "audio/opus", zip: "application/zip", tar: "application/x-tar", gz: "application/gzip",
  "7z": "application/x-7z-compressed", epub: "application/epub+zip",
};

export function guessType(name: string): string | null {
  return MIME[extension(name)] ?? null;
}

/** A content type that a client sent, as it is stored: `type/subtype` in lower case, and a `charset` parameter when it
 *  has one. Every other parameter goes. Null for text that is no content type (the caller then uses `guessType`). */
export function cleanType(raw: string | null | undefined): string | null {
  const text = (raw ?? "").trim().toLowerCase();
  const base = /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*/.exec(text)?.[0];
  if (!base || !/^\s*(;|$)/.test(text.slice(base.length))) return null;
  const charset = /;\s*charset="?([a-z0-9._-]{1,40})"?\s*(;|$)/.exec(text)?.[1];
  return charset ? `${base}; charset=${charset}` : base;
}

/** The media type of a content type, without parameters, in lower case (`image/svg+xml; x=1` → `image/svg+xml`). */
export function baseType(contentType: string): string {
  return contentType.split(";")[0].trim().toLowerCase();
}
