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
/** The most one sheet of an XLSX file may unpack to. A sheet is read while it unpacks and only its rows are kept, so this
 *  limit bounds the time, not the memory. 10,000 rows of 200 cells need about 30 MB. */
export const MAX_PART_BYTES = 32 * 1024 * 1024;
/** The most the shared strings of an XLSX file may unpack to. The strings stay in memory until the file is read. */
export const MAX_STRINGS_BYTES = 16 * 1024 * 1024;
/** The most a small part (the workbook, its relations, the styles) may unpack to. A small part is held as one text. */
const MAX_SMALL_PART_BYTES = 8 * 1024 * 1024;
/** The most all parts of one XLSX file may unpack to. */
export const MAX_WORKBOOK_BYTES = 64 * 1024 * 1024;
/** The most cells kept from one file, in all its sheets (10,000 rows of 200 columns). */
export const MAX_CELLS = 2_000_000;
/** The longest element (a row, a string) the XLSX reader holds while its end has not come. */
const MAX_ELEMENT_CHARS = 8 * 1024 * 1024;
/** Unpacked text goes to the reader in pieces of about this size. */
const PIECE_CHARS = 256 * 1024;
const TOO_LARGE = "The spreadsheet is too large to read here; split it or save a sheet as CSV";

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
  const b = new SheetBuilder("Sheet 1", { cells: 0 });
  for (const r of parseCsv(text, delimiter)) b.add(r);
  return b.finish();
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

function findEntry(entries: Map<string, ZipEntry>, path: string): ZipEntry | null {
  return entries.get(path) ?? [...entries].find(([k]) => k.toLowerCase() === path.toLowerCase())?.[1] ?? null;
}

/** The bytes all parts of one file may still unpack to. */
interface Budget {
  bytes: number;
}

/** The text of a zip part in pieces, decoded while the part unpacks. No copy of the whole part is made: each chunk of
 *  bytes is dropped when it is decoded. The size the zip declares is not reliable, so the unpacked bytes are counted. */
async function* partText(data: Uint8Array, e: ZipEntry, max: number, budget: Budget): AsyncGenerator<string> {
  if (e.unpacked > max) throw new Invalid(TOO_LARGE);
  if (e.method !== 0 && e.method !== 8) throw new Error("it is packed in a way that can't be read");
  const packed = data.subarray(e.start, e.start + e.size);
  const source = e.method === 0 ? new Blob([packed]).stream() : new Blob([packed]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  const reader = (source as ReadableStream<Uint8Array>).getReader();
  const dec = new TextDecoder();
  let total = 0;
  let pieces: string[] = [];
  let held = 0;
  let ended = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      budget.bytes -= value.length;
      if (total > max || budget.bytes < 0) throw new Invalid(TOO_LARGE);
      const text = dec.decode(value, { stream: true });
      pieces.push(text);
      held += text.length;
      if (held >= PIECE_CHARS) {
        yield pieces.join("");
        pieces = [];
        held = 0;
      }
    }
    ended = true;
  } finally {
    // The reader stopped early (a limit, or an error of the caller): stop the unpacking too.
    if (!ended) await reader.cancel().catch(() => undefined);
  }
  pieces.push(dec.decode());
  yield pieces.join("");
}

/** A small part as one text; null when the file has no such part. */
async function smallPart(data: Uint8Array, entries: Map<string, ZipEntry>, path: string, budget: Budget): Promise<string | null> {
  const e = findEntry(entries, path);
  if (!e) return null;
  const pieces: string[] = [];
  for await (const piece of partText(data, e, MAX_SMALL_PART_BYTES, budget)) pieces.push(piece);
  return pieces.join("");
}

/** Call `each` for every `<name>` element of a part, while the part unpacks. False when the file has no such part. */
async function eachElement(data: Uint8Array, entries: Map<string, ZipEntry>, path: string, max: number, budget: Budget, name: string,
  each: (attrs: string, inner: string | null) => void): Promise<boolean> {
  const e = findEntry(entries, path);
  if (!e) return false;
  const scanner = new ElementScanner(name, each);
  for await (const piece of partText(data, e, max, budget)) scanner.feed(piece);
  scanner.finish();
  return true;
}

// The XML scans below go forward only, with `indexOf`. The time is linear in the length of the text for every input.
// (A lazy regular expression such as /<row\b[^>]*?(?:\/>|>([\s\S]*?)<\/row>)/g reads to the end of the text again
// for each tag that has no end: 80,000 such tags took 12 seconds.)

/** The position of the next start tag `<name`, from `pos`. -1: there is none. -2: the text ends inside a possible one. */
function findTag(xml: string, name: string, pos: number): number {
  for (;;) {
    const i = xml.indexOf("<" + name, pos);
    if (i < 0) return -1;
    const after = i + 1 + name.length;
    if (after >= xml.length) return -2;
    const c = xml.charCodeAt(after);
    // The name ends here: `>`, `/` or white space follows. (`<c` must not match `<col`.)
    if (c === 62 || c === 47 || c === 32 || c === 9 || c === 10 || c === 13) return i;
    pos = after;
  }
}

/** The attribute text of every start tag `<name …>` or `<name …/>`, in order. */
function* tags(xml: string, name: string): Generator<string> {
  let pos = 0;
  for (;;) {
    const i = findTag(xml, name, pos);
    if (i < 0) return;
    const gt = xml.indexOf(">", i);
    if (gt < 0) return;
    yield xml.slice(i + 1 + name.length, xml.charCodeAt(gt - 1) === 47 ? gt - 1 : gt);
    pos = gt + 1;
  }
}

/** Every element `<name …>…</name>` (its inner text) and `<name …/>` (null) of a whole text, in order. */
function elements(xml: string, name: string): [attrs: string, inner: string | null][] {
  const out: [string, string | null][] = [];
  const scanner = new ElementScanner(name, (attrs, inner) => out.push([attrs, inner]));
  scanner.feed(xml);
  scanner.finish();
  return out;
}

/** Finds the elements of one name in a text that comes in pieces. It keeps only the element that has not ended yet. */
class ElementScanner {
  private buf = "";
  /** 0: looks for a start tag. 1: looks for the `>` of the start tag at `open`. 2: looks for the end tag. */
  private stage = 0;
  private open = 0;
  private gt = 0;
  /** Where the search continues. The text before it is not read again. */
  private scan = 0;
  /** The text has no more end tags: only `<name/>` can still be found. */
  private noClose = false;
  private readonly close: string;

  constructor(private readonly name: string, private readonly each: (attrs: string, inner: string | null) => void) {
    this.close = `</${name}>`;
  }

  feed(piece: string): void {
    this.buf += piece;
    this.run();
    // Drop the text that is done.
    const from = this.stage === 0 ? this.scan : this.open;
    if (from > 0) {
      this.buf = this.buf.slice(from);
      this.open -= from;
      this.gt -= from;
      this.scan -= from;
    }
    if (this.buf.length > MAX_ELEMENT_CHARS) throw new Invalid(TOO_LARGE);
  }

  /** The text is complete. An element without an end tag is not an element: the tags after its start are read. */
  finish(): void {
    if (this.stage === 2) {
      this.noClose = true;
      this.stage = 0;
      this.scan = this.gt + 1;
      this.run();
    }
    this.buf = "";
  }

  private run(): void {
    const { name, close } = this;
    for (;;) {
      const buf = this.buf;
      if (this.stage === 0) {
        const i = findTag(buf, name, this.scan);
        if (i < 0) {
          // A start tag can begin in the last characters.
          this.scan = Math.max(this.scan, buf.length - name.length - 1);
          return;
        }
        this.open = i;
        this.scan = i + 1 + name.length;
        this.stage = 1;
      } else if (this.stage === 1) {
        const g = buf.indexOf(">", this.scan);
        if (g < 0) {
          this.scan = buf.length;
          return;
        }
        this.gt = g;
        this.scan = g + 1;
        if (buf.charCodeAt(g - 1) === 47) {
          this.each(buf.slice(this.open + 1 + name.length, g - 1), null);
          this.stage = 0;
        } else this.stage = this.noClose ? 0 : 2;
      } else {
        const c = buf.indexOf(close, this.scan);
        if (c < 0) {
          this.scan = Math.max(this.scan, buf.length - close.length + 1);
          return;
        }
        this.each(buf.slice(this.open + 1 + name.length, this.gt), buf.slice(this.gt + 1, c));
        this.scan = c + close.length;
        this.stage = 0;
      }
    }
  }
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

const ATTR = new Map<string, RegExp>();
const attr = (tag: string, name: string): string | null => {
  let re = ATTR.get(name);
  if (!re) ATTR.set(name, (re = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`)));
  const m = re.exec(tag);
  return m ? unescapeXml(m[1] ?? m[2]) : null;
};

/** The text of a string item (`<si>` or `<is>`): its runs joined, phonetic guides left out. */
function richText(inner: string): string {
  const plain = inner.includes("<rPh") ? without(inner, "rPh") : inner;
  let out = "";
  for (const [, text] of elements(plain, "t")) out += unescapeXml(text ?? "");
  return out;
}

/** `xml` without its `<name>…</name>` elements. */
function without(xml: string, name: string): string {
  const close = `</${name}>`;
  let out = "";
  let pos = 0;
  for (;;) {
    const i = findTag(xml, name, pos);
    const c = i < 0 ? -1 : xml.indexOf(close, i);
    if (c < 0) return out + xml.slice(pos);
    out += xml.slice(pos, i);
    pos = c + close.length;
  }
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

/** The cells of one `<row>` element (`inner`: its content). */
function rowCells(inner: string, strings: string[], dateStyles: boolean[], date1904: boolean): unknown[] {
  const row: unknown[] = [];
  let next = 0;
  for (const [tag, content] of elements(inner, "c")) {
    const ref = attr(tag, "r");
    const col = ref ? columnIndex(ref) : next;
    next = col + 1;
    if (col < 0 || col >= MAX_READ_COLUMNS || content === null) continue;
    const type = attr(tag, "t") ?? "n";
    let value: unknown = null;
    if (type === "inlineStr") value = richText(content);
    else {
      const v = elements(content, "v").find(([, text]) => text !== null);
      const raw = v ? unescapeXml(v[1]!) : null;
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
  return row;
}

async function readXlsx(data: Uint8Array): Promise<Sheet[]> {
  const entries = zipEntries(data);
  const budget: Budget = { bytes: MAX_WORKBOOK_BYTES };
  const workbook = await smallPart(data, entries, "xl/workbook.xml", budget);
  if (workbook === null) throw new Error("it has no workbook");
  const rels = new Map<string, [string, string]>();
  for (const tag of tags((await smallPart(data, entries, "xl/_rels/workbook.xml.rels", budget)) ?? "", "Relationship")) {
    const id = attr(tag, "Id");
    if (id) rels.set(id, [attr(tag, "Target") ?? "", attr(tag, "Type") ?? ""]);
  }
  let date1904 = false;
  for (const tag of tags(workbook, "workbookPr")) date1904 = date1904 || ["1", "true"].includes(attr(tag, "date1904") ?? "");
  const strings: string[] = [];
  await eachElement(data, entries, "xl/sharedStrings.xml", MAX_STRINGS_BYTES, budget, "si", (_, inner) => strings.push(richText(inner ?? "")));
  const dateStyles: boolean[] = [];
  const styles = await smallPart(data, entries, "xl/styles.xml", budget);
  if (styles) {
    const custom = new Map<number, string>();
    for (const tag of tags(styles, "numFmt")) custom.set(Number(attr(tag, "numFmtId")), attr(tag, "formatCode") ?? "");
    const xfs = elements(styles, "cellXfs").find(([, inner]) => inner !== null);
    for (const tag of tags(xfs?.[1] ?? "", "xf")) {
      const id = Number(attr(tag, "numFmtId") ?? 0);
      dateStyles.push(custom.has(id) ? isDateFormat(custom.get(id)!) : BUILTIN_DATE_FORMATS.has(id));
    }
  }
  const out: Sheet[] = [];
  const kept = { cells: 0 };
  let n = 0;
  for (const tag of tags(workbook, "sheet")) {
    const title = attr(tag, "name") ?? `Sheet ${++n}`;
    const rel = rels.get(attr(tag, "r:id") ?? "");
    if (!rel || !rel[1].endsWith("/worksheet")) continue; // chart sheets hold no rows
    const path = rel[0].startsWith("/") ? rel[0].slice(1) : `xl/${rel[0]}`;
    // One sheet at a time, read while it unpacks: only its rows are kept.
    const b = new SheetBuilder(title, kept);
    const found = await eachElement(data, entries, path, MAX_PART_BYTES, budget, "row", (_, inner) => b.add(rowCells(inner ?? "", strings, dateStyles, date1904)));
    if (!found) continue;
    const s = b.finish();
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

/** Makes a sheet from rows as they come. `kept`: the cells kept from the file so far, in all its sheets. */
class SheetBuilder {
  private header: Cell[] | null = null;
  private body: Cell[][] = [];
  private total = 0;

  constructor(private readonly title: string, private readonly kept: { cells: number }) {}

  add(r: unknown[]): void {
    if (this.header !== null && this.body.length >= MAX_BOARD_ROWS) {
      // Past the limit: only counted.
      if (r.some((v) => cell(v) !== null)) this.total++;
      return;
    }
    const cells = r.slice(0, MAX_READ_COLUMNS).map(cell);
    if (cells.every((v) => v === null)) return;
    this.kept.cells += cells.length;
    if (this.kept.cells > MAX_CELLS) throw new Invalid(`The file has more than ${MAX_CELLS.toLocaleString("en-US")} cells; split it and import the parts`);
    if (this.header === null) this.header = cells;
    else {
      this.body.push(cells);
      this.total++;
    }
  }

  finish(): Sheet | null {
    if (this.header === null) return null;
    const head = this.header, body = this.body, title = this.title;
    let width = head.length;
    for (const r of body) width = Math.max(width, r.length);
    const used: number[] = [];
    for (let i = 0; i < width; i++) {
      if ((i < head.length && head[i] !== null) || body.some((r) => i < r.length && r[i] !== null)) used.push(i);
    }
    if (used.length > MAX_COLUMNS) throw new Invalid(`'${title}' has ${used.length} columns; up to ${MAX_COLUMNS} can be imported`);
    return new Sheet(String(title).slice(0, 100), headers(used.map((i) => (i < head.length ? head[i] : null))),
      body.map((r) => used.map((i) => (i < r.length ? r[i] : null))), this.total);
  }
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

/** The most different values that a group column may hold. A board works with a few groups, not one for each item. */
export const MAX_IMPORT_GROUPS = 200;

/** Group ids by lowercased name for the names in column `col`, creating the missing groups in the order they first
 *  appear. A new board's own first group takes the first name, so it isn't left empty. A column with more than
 *  MAX_IMPORT_GROUPS different values is refused before any group is made. */
function groupsFor(ctx: Ctx, actor: Actor, board: Board, rows: unknown[][], col: number, newBoard: boolean): Map<string, string> {
  const names = new Set<string>();
  for (const r of rows) {
    const v = col < r.length ? cell(r[col]) : null;
    if (v !== null) names.add(groupName(v).toLowerCase());
  }
  if (names.size > MAX_IMPORT_GROUPS) {
    throw new Invalid(`The group column has ${names.size.toLocaleString("en-US")} different values; a board works with up to ${MAX_IMPORT_GROUPS} groups. Import that column as a column instead`);
  }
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
