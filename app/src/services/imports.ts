/** Spreadsheet imports (services/imports.py): reading CSV and XLSX files into sheets for the preview, guessing a type for
 *  each column, and writing the mapped rows into a new or existing board (through FieldService, BoardService and
 *  `RowService.createMany`).
 *
 *  The preview is stateless: the client gets every row back (up to a board's limit) and sends the ones to import with the
 *  mapping, so nothing is stored between the two requests.
 *
 *  Differences from the original: XLSX is read by a small reader of our own (unzip + the workbook's XML; there is no
 *  openpyxl here), the CSV delimiter is found by a simpler rule than Python's csv.Sniffer, and the old binary XLS format
 *  is refused with a message asking for XLSX or CSV. */
import type { Ctx } from "../ctx";
import { type FieldType, fieldType, registeredTypes } from "../fields";
import { parseWrittenDate } from "../fields/basic";
import { PALETTE } from "../fields/select";
import type { Board, Field, Group } from "../models";
import type { Actor } from "./actor";
import { BoardService } from "./boards";
import { Invalid } from "./errors";
import { FieldService, boardFields } from "./fields";
import { MAX_BOARD_ROWS } from "./limits";
import { RowService } from "./rows";
import { EMAIL_RE, freeName } from "./validation";

export const MAX_IMPORT_BYTES = 25 * 1024 * 1024;
export const MAX_COLUMNS = 200;
/** Cells further right are ignored (a stray value far out mustn't make every row that wide). */
export const MAX_READ_COLUMNS = 1000;
/** Values left out that the response lists (it counts them all). */
export const MAX_PROBLEMS = 200;
export const EXTENSIONS = [".csv", ".tsv", ".txt", ".xlsx", ".xlsm", ".xls"];
/** The most one part of an XLSX file may unpack to (a sheet's XML is held in memory while it is read). */
const MAX_PART_BYTES = 48 * 1024 * 1024;

export type Cell = string | number | boolean | null;

export class Sheet {
  /** `total`: data rows in the file (`rows` stops at MAX_BOARD_ROWS). */
  constructor(readonly name: string, readonly headers: string[], readonly rows: Cell[][], readonly total: number) {}

  describe(): Record<string, unknown> {
    const columns = this.headers.map((h, i) => ({ name: h, type: guessType(this.rows.filter((r) => i < r.length).map((r) => r[i])) }));
    return { name: this.name, columns, rows: this.rows, total: this.total };
  }
}

// ── reading ──
type Rows = Iterable<unknown[]>;

/** The file's sheets (one for CSV): the first non-empty row is the header, empty rows and columns are dropped. Rows are
 *  read as they stream: past a board's limit they're only counted. */
export async function readSheets(filename: string, data: Uint8Array): Promise<Sheet[]> {
  const name = (filename || "").toLowerCase();
  if (data.length > MAX_IMPORT_BYTES) throw new Invalid(`Files to import can be up to ${Math.floor(MAX_IMPORT_BYTES / (1024 * 1024))} MB`);
  let sheets: Sheet[];
  try {
    if (name.endsWith(".xlsx") || name.endsWith(".xlsm")) sheets = await readXlsx(data);
    else if (name.endsWith(".xls")) throw new Invalid("XLS files can't be read here: save the file as XLSX or CSV and import that");
    else if (EXTENSIONS.some((e) => name.endsWith(e))) sheets = [readCsv(data, name.endsWith(".tsv"))].filter((s): s is Sheet => s !== null);
    else throw new Invalid("Choose a CSV, XLSX or XLS file");
  } catch (e) {
    if (e instanceof Invalid) throw e;
    // A damaged or mislabeled file.
    throw new Invalid(`Couldn't read ${filename || "the file"}: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (!sheets.length) throw new Invalid("The file has no rows to import");
  return sheets;
}

function decodeText(data: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(data); // a byte order mark is dropped
  } catch {
    return new TextDecoder("windows-1252").decode(data);
  }
}

/** The delimiter most lines of the sample agree on (counted outside quotes), a comma when none stands out. */
export function sniffDelimiter(sample: string): string {
  const lines: string[] = [];
  let quoted = false;
  let start = 0;
  for (let i = 0; i < sample.length && lines.length < 50; i++) {
    const c = sample[i];
    if (c === '"') quoted = !quoted;
    else if ((c === "\n" || c === "\r") && !quoted) {
      if (i > start) lines.push(sample.slice(start, i));
      start = i + 1;
    }
  }
  if (lines.length < 50 && start < sample.length) lines.push(sample.slice(start));
  let best = ",";
  let bestScore = 0;
  for (const d of [",", ";", "\t", "|"]) {
    const counts = new Map<number, number>();
    for (const line of lines) {
      let n = 0;
      let q = false;
      for (const c of line) {
        if (c === '"') q = !q;
        else if (c === d && !q) n++;
      }
      if (n) counts.set(n, (counts.get(n) ?? 0) + 1);
    }
    const score = Math.max(0, ...counts.values());
    if (score > bestScore) {
      best = d;
      bestScore = score;
    }
  }
  return best;
}

/** Records as Python's csv.reader gives them: quoted fields may hold delimiters, line breaks and doubled quotes. */
export function* parseCsv(text: string, delimiter: string): Generator<string[]> {
  let row: string[] = [];
  let field = "";
  let quoted = false; // inside a quoted field
  let started = false; // the current field has content or was quoted
  const n = text.length;
  for (let i = 0; i < n; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += c;
    } else if (c === '"' && !started) {
      quoted = true;
      started = true;
    } else if (c === delimiter) {
      row.push(field);
      field = "";
      started = false;
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      if (started || field || row.length) row.push(field);
      yield row;
      row = [];
      field = "";
      started = false;
    } else {
      field += c;
      started = true;
    }
  }
  if (started || field || row.length) {
    row.push(field);
    yield row;
  }
}

function readCsv(data: Uint8Array, tab: boolean): Sheet | null {
  const text = decodeText(data);
  const delimiter = tab ? "\t" : sniffDelimiter(text.slice(0, 16384));
  return sheet("Sheet 1", parseCsv(text, delimiter));
}

// ── XLSX ──
interface ZipEntry {
  method: number;
  start: number;
  size: number;
  unpacked: number;
}

function zipEntries(data: Uint8Array): Map<string, ZipEntry> {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let end = -1;
  for (let i = data.length - 22; i >= Math.max(0, data.length - 22 - 65535); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      end = i;
      break;
    }
  }
  if (end < 0) throw new Error("it isn't a spreadsheet (not a zip file)");
  const count = view.getUint16(end + 10, true);
  let at = view.getUint32(end + 16, true);
  const out = new Map<string, ZipEntry>();
  const dec = new TextDecoder();
  for (let i = 0; i < count && at + 46 <= data.length; i++) {
    if (view.getUint32(at, true) !== 0x02014b50) break;
    const method = view.getUint16(at + 10, true);
    const size = view.getUint32(at + 20, true);
    const unpacked = view.getUint32(at + 24, true);
    const nameLen = view.getUint16(at + 28, true);
    const extraLen = view.getUint16(at + 30, true);
    const commentLen = view.getUint16(at + 32, true);
    const local = view.getUint32(at + 42, true);
    const name = dec.decode(data.subarray(at + 46, at + 46 + nameLen));
    if (local + 30 <= data.length) {
      const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
      out.set(name.replace(/^\/+/, ""), { method, start, size, unpacked });
    }
    at += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

async function unzipText(data: Uint8Array, entries: Map<string, ZipEntry>, path: string): Promise<string | null> {
  const e = entries.get(path) ?? [...entries].find(([k]) => k.toLowerCase() === path.toLowerCase())?.[1];
  if (!e) return null;
  if (e.unpacked > MAX_PART_BYTES) throw new Invalid("The spreadsheet is too large to read here; split it or save a sheet as CSV");
  const packed = data.subarray(e.start, e.start + e.size);
  if (e.method === 0) return new TextDecoder().decode(packed);
  if (e.method !== 8) throw new Error("it is packed in a way that can't be read");
  const reader = new Blob([packed]).stream().pipeThrough(new DecompressionStream("deflate-raw")).getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > MAX_PART_BYTES) {
      await reader.cancel();
      throw new Invalid("The spreadsheet is too large to read here; split it or save a sheet as CSV");
    }
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.length;
  }
  return new TextDecoder().decode(all);
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function unescapeXml(s: string): string {
  if (s.includes("&")) {
    s = s.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-z]+);/g, (m, e: string) => {
      if (e[0] === "#") {
        const n = e[1] === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return Number.isFinite(n) && n <= 0x10ffff ? String.fromCodePoint(n) : m;
      }
      return ENTITIES[e] ?? m;
    });
  }
  // Characters a workbook writes as _xHHHH_ (line breaks in old files).
  return s.includes("_x") ? s.replace(/_x([0-9A-Fa-f]{4})_/g, (_, h: string) => String.fromCharCode(parseInt(h, 16))) : s;
}

const attr = (tag: string, name: string): string | null => {
  const m = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(tag);
  return m ? unescapeXml(m[1] ?? m[2]) : null;
};

/** The text of a string item (`<si>` or `<is>`): its runs joined, phonetic guides left out. */
function richText(inner: string): string {
  const plain = inner.includes("<rPh") ? inner.replace(/<rPh\b[\s\S]*?<\/rPh>/g, "") : inner;
  let out = "";
  for (const m of plain.matchAll(/<t\b[^>]*?(?:\/>|>([\s\S]*?)<\/t>)/g)) out += unescapeXml(m[1] ?? "");
  return out;
}

const BUILTIN_DATE_FORMATS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 45, 46, 47, 50, 51, 52, 53, 54, 55, 56, 57, 58]);

function isDateFormat(code: string): boolean {
  const bare = code.replace(/"[^"]*"|\\.|\[[^\]]*\]/g, "");
  return /[dmyhs]/i.test(bare) && !/^general$/i.test(bare.trim());
}

const pad = (n: number, w = 2) => String(n).padStart(w, "0");

/** A date cell's number as the text `cell` gives for it: a day, a day and time to the minute, or a time of day. */
function serialText(serial: number, date1904: boolean): string | number {
  if (!Number.isFinite(serial)) return serial;
  const seconds = Math.round(serial * 86400);
  if (serial >= 0 && serial < 1) return `${pad(Math.floor(seconds / 3600) % 24)}:${pad(Math.floor(seconds / 60) % 60)}`;
  const epoch = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30) + (serial < 60 ? 86400000 : 0);
  const t = new Date(epoch + seconds * 1000);
  if (Number.isNaN(t.getTime())) return serial;
  const day = `${pad(t.getUTCFullYear(), 4)}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
  return seconds % 86400 === 0 ? day : `${day}T${pad(t.getUTCHours())}:${pad(t.getUTCMinutes())}`;
}

function columnIndex(ref: string): number {
  let n = 0;
  for (let i = 0; i < ref.length; i++) {
    const c = ref.charCodeAt(i) & ~32;
    if (c < 65 || c > 90) break;
    n = n * 26 + (c - 64);
  }
  return n - 1;
}

function* sheetRows(xml: string, strings: string[], dateStyles: boolean[], date1904: boolean): Generator<unknown[]> {
  for (const rowMatch of xml.matchAll(/<row\b[^>]*?(?:\/>|>([\s\S]*?)<\/row>)/g)) {
    const row: unknown[] = [];
    let next = 0;
    for (const c of (rowMatch[1] ?? "").matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const tag = c[1];
      const ref = attr(tag, "r");
      const col = ref ? columnIndex(ref) : next;
      next = col + 1;
      if (col < 0 || col >= MAX_READ_COLUMNS || c[2] === undefined) continue;
      const type = attr(tag, "t") ?? "n";
      const inner = c[2];
      let value: unknown = null;
      if (type === "inlineStr") value = richText(inner);
      else {
        const vm = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(inner);
        const raw = vm ? unescapeXml(vm[1]) : null;
        if (raw === null || raw === "") value = null;
        else if (type === "s") value = strings[Number(raw)] ?? null;
        else if (type === "b") value = raw === "1" || raw.toLowerCase() === "true";
        else if (type === "str" || type === "e") value = raw;
        else if (type === "d") {
          const m = /^(\d{4}-\d{2}-\d{2})(?:T(\d{2}:\d{2})(?::\d{2}(?:\.\d+)?)?)?/.exec(raw);
          value = m ? (m[2] && m[2] !== "00:00" ? `${m[1]}T${m[2]}` : m[1]) : raw;
        } else {
          const n = Number(raw);
          value = Number.isNaN(n) ? raw : dateStyles[Number(attr(tag, "s") ?? 0)] ? serialText(n, date1904) : n;
        }
      }
      while (row.length < col) row.push(null);
      row[col] = value;
    }
    yield row;
  }
}

async function readXlsx(data: Uint8Array): Promise<Sheet[]> {
  const entries = zipEntries(data);
  const workbook = await unzipText(data, entries, "xl/workbook.xml");
  if (workbook === null) throw new Error("it has no workbook");
  const rels = new Map<string, [string, string]>();
  for (const m of ((await unzipText(data, entries, "xl/_rels/workbook.xml.rels")) ?? "").matchAll(/<Relationship\b([^>]*?)\/?>/g)) {
    const id = attr(m[1], "Id");
    if (id) rels.set(id, [attr(m[1], "Target") ?? "", attr(m[1], "Type") ?? ""]);
  }
  const date1904 = /<workbookPr\b[^>]*\bdate1904\s*=\s*["'](1|true)["']/.test(workbook);
  const strings: string[] = [];
  const shared = await unzipText(data, entries, "xl/sharedStrings.xml");
  if (shared) for (const m of shared.matchAll(/<si\b[^>]*?(?:\/>|>([\s\S]*?)<\/si>)/g)) strings.push(richText(m[1] ?? ""));
  const dateStyles: boolean[] = [];
  const styles = await unzipText(data, entries, "xl/styles.xml");
  if (styles) {
    const custom = new Map<number, string>();
    for (const m of styles.matchAll(/<numFmt\b([^>]*?)\/?>/g)) custom.set(Number(attr(m[1], "numFmtId")), attr(m[1], "formatCode") ?? "");
    const xfs = /<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/.exec(styles);
    for (const m of (xfs?.[1] ?? "").matchAll(/<xf\b([^>]*?)\/?>/g)) {
      const id = Number(attr(m[1], "numFmtId") ?? 0);
      dateStyles.push(custom.has(id) ? isDateFormat(custom.get(id)!) : BUILTIN_DATE_FORMATS.has(id));
    }
  }
  const out: Sheet[] = [];
  let n = 0;
  for (const m of workbook.matchAll(/<sheet\b([^>]*?)\/?>/g)) {
    const title = attr(m[1], "name") ?? `Sheet ${++n}`;
    const rel = rels.get(attr(m[1], "r:id") ?? "");
    if (!rel || !rel[1].endsWith("/worksheet")) continue; // chart sheets hold no rows
    const path = rel[0].startsWith("/") ? rel[0].slice(1) : `xl/${rel[0]}`;
    const xml = await unzipText(data, entries, path);
    if (xml === null) continue;
    // One sheet's XML at a time: only its rows are kept.
    const s = sheet(title, sheetRows(xml, strings, dateStyles, date1904));
    if (s) out.push(s);
  }
  return out;
}

/** Python's `str()` of a cell (booleans are capitalized there). */
function pyStr(v: unknown): string {
  return typeof v === "boolean" ? (v ? "True" : "False") : String(v);
}

/** A cell as JSON: text (trimmed), a finite number, a bool, an ISO date, or null when blank. */
export function cell(v: unknown): Cell {
  if (v === null || v === undefined) return null;
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  const s = pyStr(v).replaceAll("\r\n", "\n").trim();
  return s || null;
}

function sheet(title: string, raw: Rows): Sheet | null {
  let header: Cell[] | null = null;
  const body: Cell[][] = [];
  let total = 0;
  for (const r of raw) {
    if (header !== null && body.length >= MAX_BOARD_ROWS) {
      // Past the limit: only counted.
      if (r.some((v) => cell(v) !== null)) total++;
      continue;
    }
    const cells = r.slice(0, MAX_READ_COLUMNS).map(cell);
    if (cells.every((v) => v === null)) continue;
    if (header === null) header = cells;
    else {
      body.push(cells);
      total++;
    }
  }
  if (header === null) return null;
  const head = header;
  const width = Math.max(head.length, ...body.map((r) => r.length));
  const used: number[] = [];
  for (let i = 0; i < width; i++) {
    if ((i < head.length && head[i] !== null) || body.some((r) => i < r.length && r[i] !== null)) used.push(i);
  }
  if (used.length > MAX_COLUMNS) throw new Invalid(`'${title}' has ${used.length} columns; up to ${MAX_COLUMNS} can be imported`);
  return new Sheet(String(title).slice(0, 100), headers(used.map((i) => (i < head.length ? head[i] : null))),
    body.map((r) => used.map((i) => (i < r.length ? r[i] : null))), total);
}

/** Usable, distinct column names (no braces, no leading $: FieldService's rules). */
function headers(raw: Cell[]): string[] {
  const taken = new Set<string>();
  return raw.map((h, i) => {
    const base = pyStr(h ?? "").replaceAll("{", "").replaceAll("}", "").replace(/\s+/g, " ").trim().replace(/^\$+/, "").trim().slice(0, 200);
    return freeName(base || `Column ${i + 1}`, taken);
  });
}

// ── guessing column types ──
const NUMBER = /^[-+]?[$€£¥]?\s?[-+]?(\d{1,3}(,\d{3})+|\d+)?(\.\d+)?\s?%?$/;
const URL_RE = /^(https?:\/\/|www\.)\S+$/i;
const PHONE = /^\+?[\d\s().\-]{7,20}$/;
const TRUE_FALSE = new Set(["true", "false", "yes", "no", "✓", "✔"]);
const ISO_DAY = /^\d{4}-\d{2}-\d{2}/;

function isNumber(v: Cell): boolean {
  return typeof v === "number" || (typeof v === "string" && /\d/.test(v) && NUMBER.test(v));
}

function isDate(v: Cell): boolean {
  return typeof v === "string" && (ISO_DAY.test(v) || parseWrittenDate(v) !== v);
}

/** The column type a new column for these cells starts as (the import dialog lets people change it). */
export function guessType(values: Cell[]): string {
  const vals = values.filter((v) => v !== null && v !== undefined);
  if (!vals.length) return "text";
  if (vals.every((v) => typeof v === "boolean" || (typeof v === "string" && TRUE_FALSE.has(v.toLowerCase())))) return "checkbox";
  if (vals.every(isNumber)) return "number";
  const texts = vals.map(pyStr);
  if (vals.every(isDate)) return "date";
  if (texts.every((t) => EMAIL_RE.test(t))) return "email";
  if (texts.every((t) => URL_RE.test(t))) return "url";
  if (texts.every((t) => PHONE.test(t) && (t.match(/\d/g) ?? []).length >= 7)) return "phone";
  if (texts.some((t) => t.length > 255 || t.includes("\n"))) return "long_text";
  const distinct = new Set(texts.map((t) => t.toLowerCase()));
  if (vals.length >= 4 && distinct.size <= Math.min(12, Math.max(2, Math.floor(vals.length / 3))) && texts.every((t) => t.length <= 40)) return "single_select";
  return "text";
}

// ── importing ──
/** Where one source column goes: an existing column, the primary column, a new column, the item's group, or nowhere. */
export interface Target {
  /** "skip" | "field" | "primary" | "new" | "group" */
  kind: string;
  fieldId?: string | null;
  name?: string | null;
  type?: string | null;
}

/** Create the columns `targets` ask for, then one item per row. `groupId`: where items without a group column go
 *  (default the first group). Values a column won't take are left out and listed. */
export function importRows(ctx: Ctx, actor: Actor, board: Board, targets: Target[], rows: unknown[][],
  opts: { newBoard: boolean; groupId?: string | null }): Record<string, unknown> {
  if (rows.length > MAX_BOARD_ROWS) throw new Invalid(`Up to ${MAX_BOARD_ROWS.toLocaleString("en-US")} items can be imported at once`);
  if (!targets.some((t) => t.kind !== "skip")) throw new Invalid("Choose at least one column to import");
  if (targets.filter((t) => t.kind === "group").length > 1) throw new Invalid("Only one column can set the group");
  const fields = new Map(boardFields(ctx, board.id).map((f) => [f.id, f]));
  const primary = [...fields.values()].find((f) => f.is_primary) ?? null;
  const fs = new FieldService(ctx, actor);
  const types = registeredTypes();
  if (opts.newBoard && primary) {
    // Renamed first, so new columns' names make way for it.
    const name = targets.find((t) => t.kind === "primary" && t.name && t.name.trim())?.name?.trim();
    if (name && name.toLowerCase() !== primary.name.toLowerCase()) fs.update(primary, { name });
  }
  // Per source column: the column it fills (null: skipped, or the group).
  const columns: (Field | null)[] = [];
  for (const t of targets) {
    if (t.kind === "field") {
      const f = t.fieldId ? fields.get(t.fieldId) : undefined;
      if (!f) throw new Invalid("A column to import into isn't on this board");
      if (!types.get(f.type)?.canImport()) throw new Invalid(`'${f.name}' can't be filled by an import`);
      columns.push(f);
    } else if (t.kind === "primary") {
      if (!primary) throw new Invalid("The board has no primary column");
      columns.push(primary);
    } else if (t.kind === "new") {
      const cls = types.get(t.type || "");
      if (!cls || !cls.canImport()) throw new Invalid(`'${t.type}' columns can't be filled by an import`);
      const name = freeName((t.name || "").trim() || "Column", new Set([...fields.values()].map((f) => f.name.toLowerCase())));
      const f = fs.create(board, name, t.type || "text", {});
      fields.set(f.id, f);
      columns.push(f);
    } else columns.push(null);
  }
  const filled = columns.filter((f): f is Field => f !== null).map((f) => f.id);
  if (new Set(filled).size !== filled.length) throw new Invalid("Each column can be filled from one source column only");
  const groupCol = targets.findIndex((t) => t.kind === "group");
  const groups = groupCol >= 0 ? groupsFor(ctx, actor, board, rows, groupCol, opts.newBoard) : new Map<string, string>();

  const ftypes: (FieldType | null)[] = columns.map((f) => (f ? fieldType(f) : null));
  const items: [Record<string, unknown>, string | null][] = [];
  for (const r of rows) {
    const values: Record<string, unknown> = {};
    ftypes.forEach((t, i) => {
      const v = t && i < r.length ? cell(r[i]) : null;
      if (t && v !== null) values[t.fid] = t.fromImport(v);
    });
    const gname = groupCol >= 0 && groupCol < r.length ? cell(r[groupCol]) : null;
    items.push([values, (gname !== null ? groups.get(groupName(gname).toLowerCase()) : undefined) || opts.groupId || null]);
  }
  const rs = new RowService(ctx, actor, { quiet: true });
  const [created, problems] = rs.createMany(board, items);
  rs.announceBulk();
  return {
    board_id: board.id,
    created: created.length,
    problem_count: problems.length,
    problems: problems.slice(0, MAX_PROBLEMS).map(([i, column, message]) => ({ row: i + 1, column, message })),
  };
}

/** Group ids by lowercased name for the names in column `col`, creating the missing groups in the order they first
 *  appear. A new board's own first group takes the first name, so it isn't left empty. */
function groupsFor(ctx: Ctx, actor: Actor, board: Board, rows: unknown[][], col: number, newBoard: boolean): Map<string, string> {
  const existing = ctx.db.all<Group>("board_group", "SELECT * FROM board_group WHERE board_id = ? ORDER BY position", board.id);
  const byName = new Map(existing.map((g) => [g.name.trim().toLowerCase(), g.id]));
  const svc = new BoardService(ctx, actor);
  let spare = newBoard && existing.length === 1 ? existing[0] : null;
  for (const r of rows) {
    const v = col < r.length ? cell(r[col]) : null;
    if (v === null) continue;
    const name = groupName(v);
    const key = name.toLowerCase();
    if (byName.has(key)) {
      if (spare && byName.get(key) === spare.id) spare = null; // the first name is the new board's own group's: it keeps it
      continue;
    }
    if (spare) {
      byName.delete(spare.name.trim().toLowerCase());
      svc.updateGroup(board, spare, { name });
      byName.set(key, spare.id);
      spare = null;
    } else byName.set(key, svc.createGroup(board, name, PALETTE[byName.size % PALETTE.length]).id);
  }
  return byName;
}

/** A group column's cell as the name of its group (groups are found by it, lowercased). */
function groupName(v: Cell): string {
  return pyStr(v).trim().slice(0, 200);
}
