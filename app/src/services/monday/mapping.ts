/** What each monday.com column becomes on a Plugboard board, and how its values convert (services/monday/mapping.py). Pure
 *  (no IO); the importer (importer.ts) does the writing.
 *
 *  monday types are looked up in tables keyed by monday's type names, never compared with Plugboard's type keys (some names
 *  are the same, but they're monday's here). */
import { FUNCTIONS, LAZY } from "../../formula/functions";
import { calledFunctions, parse } from "../../formula/parser";
import { MAX_OPTIONS, MAX_OPTION_LABEL } from "../../fields/select";

type Dict = Record<string, any>;

// What a column becomes besides a plain Plugboard type.
export const PRIMARY = "$primary"; // the item name: the board's primary column
export const LINK = "$link"; // board_relation / dependency: a connection, or text when its board isn't imported
export const MIRROR = "$mirror"; // a lookup through a connection: a reference column, or text
export const FORMULA = "$formula"; // a formula: translated, or its values
export const FILES = "$files"; // files: downloaded into Plugboard, or left out
export const SKIP = "$skip"; // nothing to bring over

// Plugboard's palette (web/src/styles/tokens.css) and monday's standard colors.
export const PALETTE: Record<string, [number, number, number]> = {
  teal: [60, 200, 168], blue: [96, 165, 250], violet: [167, 139, 250], pink: [244, 114, 182],
  red: [248, 113, 113], orange: [251, 146, 60], amber: [251, 191, 36], lime: [163, 230, 53],
  green: [74, 222, 128], cyan: [34, 211, 238], slate: [148, 163, 184],
};
export const MONDAY_COLORS: Record<string, string> = {
  "00C875": "green", "037F4C": "green", "9CD326": "lime", CAB641: "amber", FFCB00: "amber",
  FDAB3D: "orange", FF642E: "orange", "7F5347": "orange", E2445C: "red", DF2F4A: "red", BB3354: "red",
  FF158A: "pink", FF5AC4: "pink", A25DDC: "violet", "784BD1": "violet", "5559DF": "violet",
  "579BFC": "blue", "0086C0": "blue", "007EB5": "blue", "216EDF": "blue", "225091": "blue", "66CCFF": "cyan",
  C4C4C4: "slate", "808080": "slate", "9AADBD": "slate",
};
/** Words in monday's color names (`done_green`, `stuck_red`, `sky`…), for labels without a hex. */
export const COLOR_WORDS: [string, string][] = [
  ["green", "green"], ["grass", "lime"], ["lime", "lime"], ["saladish", "lime"], ["yellow", "amber"], ["egg", "amber"],
  ["orange", "orange"], ["peach", "orange"], ["brown", "orange"], ["red", "red"], ["lipstick", "pink"],
  ["pink", "pink"], ["bubble", "pink"], ["purple", "violet"], ["berry", "violet"], ["indigo", "violet"],
  ["navy", "blue"], ["blue", "blue"], ["sky", "cyan"], ["aquamarine", "cyan"], ["teal", "teal"],
  ["gray", "slate"], ["grey", "slate"], ["black", "slate"], ["blackish", "slate"],
];
export const GROUP_COLORS = ["teal", "blue", "violet", "amber", "green", "pink", "orange", "cyan", "red", "lime", "slate"];

function rgbToHsv(r: number, g: number, b: number): [number, number, number] {
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  const v = max;
  if (min === max) return [0, 0, v];
  const range = max - min;
  const s = range / max;
  const rc = (max - r) / range, gc = (max - g) / range, bc = (max - b) / range;
  let h = r === max ? bc - gc : g === max ? 2 + rc - bc : 4 + gc - rc;
  h = (((h / 6) % 1) + 1) % 1;
  return [h, s, v];
}

/** The palette color nearest a hex color (monday's own colors mapped by hand). */
export function nearestColor(hex6: string | null | undefined): string | null {
  const hex = (hex6 || "").trim().replace(/^#+/, "").toUpperCase();
  if (!/^[0-9A-F]{6}$/.test(hex)) return null;
  if (hex in MONDAY_COLORS) return MONDAY_COLORS[hex];
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const [h, s, v] = rgbToHsv(r, g, b);
  if (s < 0.18) return "slate";
  let best: string | null = null;
  let bestDist = Infinity;
  for (const [name, rgb] of Object.entries(PALETTE)) {
    if (name === "slate") continue;
    const [ph, , pv] = rgbToHsv(rgb[0] / 255, rgb[1] / 255, rgb[2] / 255);
    const dh = Math.min(Math.abs(h - ph), 1 - Math.abs(h - ph));
    const dist = dh * 4 + Math.abs(v - pv) * 0.5;
    if (dist < bestDist) {
      best = name;
      bestDist = dist;
    }
  }
  return best;
}

/** A label's or group's color: a hex, or a monday color name, or an object holding either. */
export function colorOf(spec: unknown): string | null {
  if (spec && typeof spec === "object" && !Array.isArray(spec)) {
    const d = spec as Dict;
    return colorOf(d.hex || d.color || d.var_name);
  }
  if (typeof spec !== "string" || !spec) return null;
  const hit = nearestColor(spec);
  if (hit) return hit;
  const name = spec.toLowerCase();
  return COLOR_WORDS.find(([word]) => name.includes(word))?.[1] ?? null;
}

const isDict = (v: unknown): v is Dict => v !== null && typeof v === "object" && !Array.isArray(v);

function parsed(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

export function settingsOf(col: Dict): Dict {
  let raw = col.settings;
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      raw = null;
    }
  }
  return isDict(raw) ? raw : {};
}

/** A column value's `value` (monday's JSON, as a string). */
export function rawValue(cv: Dict): unknown {
  return parsed(cv.value);
}

const trimmed = (v: unknown): string => String(v ?? "").trim();

/** Labels in display order with their colors: the typed settings (`labels: [{label, color, hex, index}]`), or the
 *  older shape (`labels: {index: label}`, `labels_colors: {index: {color}}`). Trimmed and without repeats as Plugboard sees
 *  them ("Done" and "done " are one option), since it refuses the column otherwise. */
export function statusOptions(settings: Dict): Dict[] {
  return fitOptions(statusLabels(settings)).options;
}

/** The options of a select column, as fields/select.ts takes them on a new save: at most MAX_OPTIONS, each label at most
 *  MAX_OPTION_LABEL characters, no two the same. `dropped` and `shortened` count what changed. A value that names a
 *  dropped option is a problem of its item (it is no option of the column). */
export function fitOptions(list: Dict[]): { options: Dict[]; dropped: number; shortened: number } {
  const options: Dict[] = [];
  const seen = new Set<string>();
  let dropped = 0, shortened = 0;
  for (const o of list) {
    const label = optionLabel(o.label);
    if (label !== String(o.label)) shortened++;
    if (seen.has(label.toLowerCase())) continue;
    if (options.length >= MAX_OPTIONS) {
      dropped++;
      continue;
    }
    seen.add(label.toLowerCase());
    options.push({ ...o, label });
  }
  return { options, dropped, shortened };
}

/** What `fitOptions` changed in the options of a status or dropdown column, as a note of the import; null for nothing. */
export function optionsNote(source: string, title: string, settings: Dict): string | null {
  const list = source === "status" ? statusLabels(settings) : source === "dropdown" ? dropdownLabels(settings) : null;
  if (!list) return null;
  const { dropped, shortened } = fitOptions(list);
  const parts: string[] = [];
  if (dropped) parts.push(`only its first ${MAX_OPTIONS.toLocaleString("en-US")} labels came in (a column has at most ${MAX_OPTIONS.toLocaleString("en-US")} options)`);
  if (shortened) parts.push(`${shortened.toLocaleString("en-US")} labels were cut to ${MAX_OPTION_LABEL} characters`);
  return parts.length ? `'${title}' changed: ${parts.join("; ")}` : null;
}

function statusLabels(settings: Dict): Dict[] {
  const labels = settings.labels;
  const out: [number, { label: string; color: string | null }][] = [];
  if (Array.isArray(labels)) {
    labels.forEach((lab, i) => {
      if (isDict(lab) && trimmed(lab.label || "") && !lab.is_deactivated) {
        out.push([typeof lab.index === "number" ? lab.index : lab.index === undefined ? i : Number(lab.index) || 0, { label: trimmed(lab.label), color: colorOf(lab) }]);
      }
    });
  } else if (isDict(labels)) {
    const colors = isDict(settings.labels_colors) ? settings.labels_colors : {};
    for (const [key, label] of Object.entries(labels)) {
      if (trimmed(label || "")) out.push([/^-*\d+$/.test(key) ? Number(key.replace(/^-+/, "-")) || 0 : 0, { label: trimmed(label), color: colorOf(colors[key]) }]);
    }
  }
  out.sort((a, b) => a[0] - b[0]);
  const seen = new Set<string>();
  const result: Dict[] = [];
  for (const [, o] of out) {
    const key = o.label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(o.color ? { label: o.label, color: o.color } : { label: o.label });
  }
  return result;
}

/** Labels as Plugboard keeps them (trimmed; Plugboard refuses two that differ only in case or spaces). */
export function dropdownOptions(settings: Dict): Dict[] {
  return fitOptions(dropdownLabels(settings)).options;
}

function dropdownLabels(settings: Dict): Dict[] {
  const labels = settings.labels || [];
  const items: unknown[] = isDict(labels) ? Object.values(labels) : Array.isArray(labels) ? labels : [];
  const out: Dict[] = [];
  const seen = new Set<string>();
  for (const lab of items) {
    const name = trimmed((isDict(lab) ? lab.label || lab.name : lab) || "");
    if (name && !(isDict(lab) && lab.is_deactivated) && !seen.has(name.toLowerCase())) {
      seen.add(name.toLowerCase());
      out.push({ label: name });
    }
  }
  return out;
}

export function numberConfig(settings: Dict): Dict {
  const unit: Dict = isDict(settings.unit) ? settings.unit : {};
  let symbol = trimmed(unit.symbol || unit.custom_unit || "");
  symbol = ({ dollar: "$", euro: "€", pound: "£", percent: "%" } as Record<string, string>)[symbol.toLowerCase()] ?? symbol;
  symbol = symbol.slice(0, 10);
  if (!symbol) return {};
  if (symbol === "%" || String(unit.direction || "").toLowerCase() === "right") return { suffix: symbol === "%" ? symbol : ` ${symbol}` };
  return { prefix: symbol };
}

// ── values ──
type Reader = (cv: Dict) => unknown;

function text(cv: Dict): unknown {
  const t = cv.text;
  return typeof t === "string" && t.trim() ? t : null;
}

/** Python's `float(str)`, or null when it isn't a number. */
function pyFloat(s: string): number | null {
  const t = s.trim();
  if (/^[+-]?(\d+(_\d+)*\.?(\d+(_\d+)*)?|\.\d+(_\d+)*)([eE][+-]?\d+)?$/.test(t)) return Number(t.replaceAll("_", ""));
  if (/^[+-]?(inf|infinity)$/i.test(t)) return t[0] === "-" ? -Infinity : Infinity;
  if (/^[+-]?nan$/i.test(t)) return NaN;
  return null;
}

const blank = (v: unknown): boolean => v === null || v === undefined || v === "";

function number(cv: Dict): unknown {
  for (const v of [rawValue(cv), cv.text]) {
    if (blank(v)) return null;
    const n = typeof v === "number" ? v : typeof v === "string" ? pyFloat(v.replaceAll(",", "")) : null;
    if (n !== null) return n;
  }
  return null;
}

/** A label as a select column keeps it: trimmed, and cut to MAX_OPTION_LABEL characters. The options (`fitOptions`) and
 *  the values go through it, so a value finds its cut option. */
export function optionLabel(v: unknown): string {
  return String(v ?? "").trim().slice(0, MAX_OPTION_LABEL).trim();
}

function status(cv: Dict): unknown {
  const v = cv.label || text(cv);
  return typeof v === "string" ? optionLabel(v) : v;
}

function labels(cv: Dict): unknown {
  const values = cv.values;
  if (Array.isArray(values)) {
    const out = values.filter((v) => isDict(v) && v.label).map((v) => optionLabel(v.label));
    return out.length ? out : null;
  }
  const t = text(cv);
  return typeof t === "string" ? t.split(",").map((x) => optionLabel(x)).filter(Boolean) : null;
}

function date(cv: Dict): unknown {
  const v = rawValue(cv);
  if (isDict(v) && v.date) return v.time ? `${v.date}T${v.time}+00:00` : v.date;
  return dateText(cv.text);
}

function dateText(t: unknown): string | null {
  const m = /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2})(?::\d{2})?)?/.exec(trimmed(t || ""));
  if (!m) return null;
  return m[2] ? `${m[1]}T${m[2]}+00:00` : m[1];
}

function timeline(cv: Dict): unknown {
  const v = rawValue(cv);
  if (isDict(v) && (v.from || v.to)) {
    const start = String(v.from || v.to).slice(0, 10), end = String(v.to || v.from).slice(0, 10);
    return start === end ? start : `${start}/${end}`;
  }
  const m = /^(\d{4}-\d{2}-\d{2})\s*-\s*(\d{4}-\d{2}-\d{2})/.exec(String(cv.text || ""));
  return m ? (m[1] === m[2] ? m[1] : `${m[1]}/${m[2]}`) : null;
}

function part(key: string): Reader {
  return (cv) => {
    const v = rawValue(cv);
    return isDict(v) ? v[key] || null : text(cv);
  };
}

function checkbox(cv: Dict): unknown {
  const v = rawValue(cv);
  return isDict(v) && String(v.checked).toLowerCase() === "true" ? true : null;
}

function rating(cv: Dict): unknown {
  const v = rawValue(cv);
  const n = isDict(v) ? v.rating : null;
  return typeof n === "number" && n > 0 ? Math.trunc(n) : null;
}

/** The time recorded, and a running timer's start (`startDate`, Unix seconds). */
function timeTracking(cv: Dict): unknown {
  const v = rawValue(cv);
  if (!isDict(v) || typeof v.duration !== "number") return null;
  const out: Dict = { seconds: Math.max(0, Math.trunc(v.duration)) };
  if (String(v.running).toLowerCase() === "true" && typeof v.startDate === "number") {
    out.started_at = new Date(v.startDate * 1000).toISOString().replace(/(\.000)?Z$/, "+00:00");
  }
  return out;
}

function longText(cv: Dict): unknown {
  const v = rawValue(cv);
  return isDict(v) ? v.text || null : text(cv);
}

/** monday user ids (the importer turns them into workspace members); teams are left out. */
function people(cv: Dict): unknown {
  const out = ((cv.persons_and_teams as unknown[]) || []).filter((p): p is Dict => isDict(p) && (p.kind ?? "person") === "person").map((p) => String(p.id));
  return out.length ? out : null;
}

function created(cv: Dict): unknown {
  return dateText(String(cv.created_at || "").replaceAll("Z", "")) || dateText(cv.text);
}

function updated(cv: Dict): unknown {
  return dateText(cv.text);
}

function linked(cv: Dict): unknown {
  const out = ((cv.linked_item_ids as unknown[]) || []).map(String);
  return out.length ? out : null;
}

function mirror(cv: Dict): unknown {
  const v = cv.display_value;
  return typeof v === "string" && v.trim() ? v : text(cv);
}

/** [asset id, name] for files uploaded to monday (links to Drive, Dropbox or docs can't be copied). */
export function fileAssets(cv: Dict): [string, string][] | null {
  const v = rawValue(cv);
  const files: unknown[] = isDict(v) && Array.isArray(v.files) ? v.files : [];
  const out = files.filter((f): f is Dict => isDict(f) && f.assetId).map((f) => [String(f.assetId), String(f.name || "file")] as [string, string]);
  return out.length ? out : null;
}

/** A monday column type: what it becomes (a Plugboard type, or one of the markers above) and how a value converts. */
export interface Kind {
  becomes: string;
  value: Reader;
  /** The column's config. `seen`: what the import found in the column's values. */
  config: (settings: Dict, seen: Seen) => Dict;
  /** The config reads `seen.time`: the import must look at the values before it makes the column. */
  timed?: boolean;
}

/** What the import found in the values of one column. The import reads the items a page at a time and does not hold
 *  them, so a config can ask only for these facts. */
export interface Seen {
  /** A value holds a time of day. */
  time: boolean;
}

/** Whether a converted value holds a time of day (`Seen.time`). */
export const hasTime = (v: unknown): boolean => typeof v === "string" && v.includes("T");

function kind(becomes: string, value: Reader = text, config: Kind["config"] = () => ({}), timed = false): Kind {
  return timed ? { becomes, value, config, timed } : { becomes, value, config };
}

const dateConfig: Kind["config"] = (_s, seen) => ({ include_time: seen.time });

function ratingMax(s: Dict): number {
  const n = Math.trunc(Number(s.limit || 5));
  return Math.max(1, Math.min(10, Number.isFinite(n) ? n : 5));
}

export const KINDS: Record<string, Kind> = {
  name: kind(PRIMARY),
  text: kind("text"),
  long_text: kind("long_text", longText),
  numbers: kind("number", number, (s) => numberConfig(s)),
  status: kind("single_select", status, (s) => ({ options: statusOptions(s), auto_create: true })),
  dropdown: kind("multi_select", labels, (s) => ({ options: dropdownOptions(s), auto_create: true })),
  tags: kind("multi_select", labels, () => ({ options: [], auto_create: true })),
  date: kind("date", date, dateConfig, true),
  timeline: kind("date", timeline),
  people: kind("people", people, () => ({ multiple: true })),
  email: kind("email", part("email")),
  phone: kind("phone", part("phone")),
  link: kind("url", part("url")),
  checkbox: kind("checkbox", checkbox),
  time_tracking: kind("time_tracking", timeTracking),
  rating: kind("rating", rating, (s) => ({ max: ratingMax(s) })),
  creation_log: kind("date", created, () => ({ include_time: true })),
  last_updated: kind("date", updated, () => ({ include_time: true })),
  auto_number: kind("number", number),
  board_relation: kind(LINK, linked),
  dependency: kind(LINK, linked),
  mirror: kind(MIRROR, mirror),
  lookup: kind(MIRROR, mirror),
  formula: kind(FORMULA),
  file: kind(FILES, fileAssets),
  ...Object.fromEntries(["button", "doc", "direct_doc", "integration", "item_id", "subtasks", "subitems", "person", "team", "item_assignees",
    "group", "progress"].map((t) => [t, kind(SKIP)])),
};
/** Everything else (color picker, country, hour, location, week, world clock, vote…). */
export const TEXT = kind("text");

export function kindOf(mondayType: string): Kind {
  return Object.hasOwn(KINDS, mondayType) ? KINDS[mondayType] : TEXT;
}

// ── formulas ──
const REF = /\{([^{}]+)\}/g;

/** monday's formula as a Plugboard formula: `{column_id}` references become `{Column name}` (`names`: monday column id →
 *  the Plugboard column's name). null when a reference isn't there or a function isn't one of Plugboard's, or it doesn't
 *  parse; the column then comes in as values. */
export function translateFormula(expression: string, names: Map<string, string>): string | null {
  const expr = (expression || "").trim();
  if (!expr) return null;
  let missing = false;
  const out = expr.replace(REF, (m, id: string) => {
    const name = names.get(id.trim());
    if (name === undefined) {
      missing = true;
      return m;
    }
    return `{${name}}`;
  });
  if (missing) return null;
  let called: Set<string>;
  try {
    called = calledFunctions(parse(out));
  } catch {
    return null; // it doesn't parse (or nests too deep)
  }
  for (const fn of called) if (!Object.hasOwn(FUNCTIONS, fn) && !LAZY.has(fn)) return null;
  return out;
}

export function formulaRefs(expression: string): Set<string> {
  return new Set([...(expression || "").matchAll(REF)].map((m) => m[1].trim()));
}

/** The column a formula's values come in as: numbers if every one is a number, else text. */
export function staticKind(values: unknown[]): string {
  const present = values.filter((v) => !blank(v));
  return present.length && present.every((v) => toNumber(v) !== null) ? "number" : "text";
}

export function toNumber(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  if (typeof v === "number") return v;
  return pyFloat(String(v).replaceAll(",", ""));
}

// ── connections ──
/** A (board, column) pair as a map key; it sorts as the pair does. */
export const linkKey = (board: string, column: string): string => `${board}\u0000${column}`;

/** monday makes a two-way connection as a column on each board. `links`: (board, column) → [target board, {item: [linked
 *  items]}]. Returns {(board, column): (target board, column)} for each pair whose links are each other's mirror image,
 *  once per pair (the first column, in key order, keeps it; the other becomes its inverse). Columns without links aren't
 *  paired: nothing shows they belong together, so they stay two connections. */
export function pairTwoWay(links: Map<string, [string, Record<string, string[]>]>): Map<string, string> {
  const edges = (src: string): Set<string> => {
    const out = new Set<string>();
    for (const [a, bs] of Object.entries(links.get(src)![1])) for (const b of bs) out.add(`${a}\u0000${b}`);
    return out;
  };
  const out = new Map<string, string>();
  const used = new Set<string>();
  const keys = [...links.keys()].sort();
  for (const key of keys) {
    const board = key.split("\u0000")[0];
    const target = links.get(key)![0];
    if (used.has(key) || target === board) continue;
    const mine = edges(key);
    if (!mine.size) continue;
    for (const other of keys) {
      if (used.has(other) || other === key || other.split("\u0000")[0] !== target || links.get(other)![0] !== board) continue;
      const theirs = new Set([...edges(other)].map((e) => e.split("\u0000").reverse().join("\u0000")));
      if (theirs.size === mine.size && [...theirs].every((e) => mine.has(e))) {
        out.set(key, other);
        used.add(key).add(other);
        break;
      }
    }
  }
  return out;
}
