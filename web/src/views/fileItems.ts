/** A files view's files: gathered from rows, narrowed to the types chosen, grouped, ordered and laid out in lines. Pure. */
import type { FileSource } from "../fields/files";
import { fileExt, fileKind, FILE_KINDS, matchesTypes, type FileKind } from "../lib/fileKinds";
import type { Field, FileRef, FilesOrder, RecordValue, Row } from "../lib/types";

/** A file where it is: on `row` (an item, or one of its subitems), in `field`. */
export interface FileEntry {
  key: string;
  file: FileRef;
  row: Row;
  /** The item it's under: `row`, or its parent. */
  item: Row;
  field: Field;
  source: FileSource;
}
export interface FileItem { row: Row; files: FileEntry[] }
export interface FileSection { id: string; name: string; color: string | null; items: FileItem[] }

const UUID = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
const IN_TEXT = new RegExp(`/api/v1/files/(${UUID})|\\{\\{file:(${UUID})\\}\\}`, "g");

/** Ids of the files a long text's Markdown shows or attaches, in order (the backend's `notebooks.tokens`). */
export function textFileIds(md: unknown): string[] {
  if (typeof md !== "string" || !(md.includes("/files/") || md.includes("{{file:"))) return [];
  return [...new Set([...md.matchAll(IN_TEXT)].map((m) => (m[1] ?? m[2]).toLowerCase()))];
}

/** A file's parts as values hold them (a Reference's "first" value is one, not a list). */
const refs = (v: unknown): FileRef[] => (Array.isArray(v) ? v : v && typeof v === "object" ? [v] : []).filter((x): x is FileRef => !!x && typeof x === "object" && "id" in x && "name" in x);

/** `service`: for a record column of files, the service keeping them (`remoteFiles`). */
export interface FileField { field: Field; source: FileSource; service?: string }

/** A record cell's file, read through its row and column (not on public links: the server leaves `file` out there). */
function recordFile(v: unknown, row: Row, field: Field, service: string): FileRef[] {
  const r = v as RecordValue | null | undefined;
  if (!r || typeof r !== "object" || r.missing || !r.file) return [];
  const { version, ...file } = r.file;
  return [{ ...file, remote: { row: row.id, field: field.id, version, url: r.url, service } }];
}

/** A row's files, column by column; a file two of its columns hold shows once. `texts`: what files in text are, by id. */
export function rowFiles(row: Row, item: Row, fields: FileField[], texts: Map<string, FileRef>): FileEntry[] {
  const out = new Map<string, FileEntry>();
  for (const { field, source, service } of fields) {
    const v = row.values[field.id];
    const files = source === "text" ? textFileIds(v).flatMap((id) => texts.get(id) ?? [])
      : source === "record" ? recordFile(v, row, field, service ?? "") : refs(v);
    for (const file of files) if (!out.has(file.id)) out.set(file.id, { key: `${row.id}:${file.id}`, file, row, item, field, source });
  }
  return [...out.values()];
}

/** Every item with its files: its own, then its subitems' (in their order). */
export function collect(rows: Row[], fields: FileField[], subitems: Row[], subFields: FileField[], texts: Map<string, FileRef>): FileItem[] {
  const byParent = new Map<string, Row[]>();
  for (const s of subitems) if (s.parent_row_id) byParent.set(s.parent_row_id, [...(byParent.get(s.parent_row_id) ?? []), s]);
  return rows.map((row) => ({
    row, files: [...rowFiles(row, row, fields, texts), ...(byParent.get(row.id) ?? []).flatMap((s) => rowFiles(s, row, subFields, texts))],
  }));
}

/** Items with only the files of `types`; those left with none go, unless `empty` ones show. */
export function narrow(items: FileItem[], types: string[] | undefined, empty: boolean): FileItem[] {
  const out = types?.length ? items.map((i) => ({ ...i, files: i.files.filter((e) => matchesTypes(types, e.file)) })) : items;
  return empty ? out : out.filter((i) => i.files.length);
}

const compare: Record<Exclude<FilesOrder, "item">, (a: FileEntry, b: FileEntry) => number> = {
  name: (a, b) => a.file.name.localeCompare(b.file.name, undefined, { numeric: true, sensitivity: "base" }),
  newest: (a, b) => (b.file.created_at ?? "").localeCompare(a.file.created_at ?? ""),
  size: (a, b) => b.file.size - a.file.size,
  type: (a, b) => KIND_ORDER.get(fileKind(a.file))! - KIND_ORDER.get(fileKind(b.file))! || fileExt(a.file.name).localeCompare(fileExt(b.file.name)) || compare.name(a, b),
};
const KIND_ORDER = new Map<FileKind, number>(FILE_KINDS.map((k, i) => [k.key, i]));

/** Files in the order asked for; "item" keeps their items' (a stable sort keeps it among equals too). */
export const ordered = (files: FileEntry[], order: FilesOrder): FileEntry[] => (order === "item" ? files : [...files].sort(compare[order]));

/** How many files there are of each kind and extension (a file on several items counts once). */
export function countTypes(items: FileItem[]): { total: number; kinds: { key: FileKind; count: number; exts: { ext: string; count: number }[] }[] } {
  const seen = new Set<string>();
  const kinds = new Map<FileKind, Map<string, number>>();
  for (const { files } of items) {
    for (const { file } of files) {
      if (seen.has(file.id)) continue;
      seen.add(file.id);
      const exts = kinds.get(fileKind(file)) ?? new Map<string, number>();
      exts.set(fileExt(file.name), (exts.get(fileExt(file.name)) ?? 0) + 1);
      kinds.set(fileKind(file), exts);
    }
  }
  return {
    total: seen.size,
    kinds: FILE_KINDS.filter((k) => kinds.has(k.key)).map((k) => {
      const exts = [...kinds.get(k.key)!].map(([ext, count]) => ({ ext, count })).sort((a, b) => b.count - a.count || a.ext.localeCompare(b.ext));
      return { key: k.key, count: exts.reduce((n, e) => n + e.count, 0), exts };
    }),
  };
}

export const toggleType = (types: string[] | undefined, type: string, on: boolean): string[] =>
  on ? [...new Set([...(types ?? []), type])] : (types ?? []).filter((t) => t !== type);

/** What a list draws, line by line. */
export type Line =
  | { type: "head"; key: string; section: FileSection; count: number; open: boolean }
  | { type: "cards"; key: string; items: FileItem[] }
  | { type: "tiles"; key: string; files: FileEntry[] }
  | { type: "row"; key: string; file: FileEntry };

const chunks = <T,>(list: T[], n: number): T[][] => Array.from({ length: Math.ceil(list.length / n) }, (_, i) => list.slice(i * n, (i + 1) * n));

/** The sections as lines of `columns` cards or tiles (or a file each). One section alone has no heading. */
export function lines(sections: FileSection[], layout: "items" | "gallery" | "list", columns: number, order: FilesOrder, collapsed: string[], headings: boolean): Line[] {
  return sections.flatMap((s): Line[] => {
    const files = s.items.flatMap((i) => i.files);
    const open = !headings || !collapsed.includes(s.id);
    const head: Line[] = headings ? [{ type: "head", key: `h:${s.id}`, section: s, count: files.length, open }] : [];
    if (!open) return head;
    if (layout === "items") return [...head, ...chunks(s.items, columns).map((items): Line => ({ type: "cards", key: `c:${s.id}:${items[0].row.id}`, items }))];
    const list = ordered(files, order);
    if (layout === "gallery") return [...head, ...chunks(list, columns).map((f): Line => ({ type: "tiles", key: `t:${s.id}:${f[0].key}`, files: f }))];
    return [...head, ...list.map((file): Line => ({ type: "row", key: `r:${s.id}:${file.key}`, file }))];
  });
}

/** The files a section's lines show, in order: what the viewer goes through. */
export const shownFiles = (sections: FileSection[], layout: "items" | "gallery" | "list", order: FilesOrder): FileEntry[] => {
  const seen = new Set<string>();
  return sections.flatMap((s) => (layout === "items" ? s.items.flatMap((i) => ordered(i.files, order)) : ordered(s.items.flatMap((i) => i.files), order)))
    .filter((e) => !seen.has(e.key) && seen.add(e.key));
};
