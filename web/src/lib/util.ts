export const COLORS = ["teal", "blue", "violet", "pink", "red", "orange", "amber", "lime", "green", "cyan", "slate"] as const;
export type ColorName = (typeof COLORS)[number];

/** CSS custom property value for a named color, for use as `--c` / `--tile`. */
export function cvar(color: string | null | undefined): string {
  return `var(--c-${COLORS.includes((color ?? "") as ColorName) ? color : "teal"})`;
}

export function colorStyle(color: string | null | undefined, prop = "--c"): React.CSSProperties {
  return { [prop]: cvar(color) } as React.CSSProperties;
}

export function hashColor(seed: string): ColorName {
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) | 0;
  return COLORS[Math.abs(h) % (COLORS.length - 1)];
}

export function initials(name: string | null | undefined): string {
  const parts = (name || "?").trim().split(/\s+/);
  return ((parts[0]?.[0] ?? "") + (parts.length > 1 ? parts[parts.length - 1][0] : "")).toUpperCase() || "?";
}

export function timeAgo(iso: string): string {
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (s < 45) return "just now";
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  if (s < 86400 * 7) return `${Math.round(s / 86400)}d ago`;
  return new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

/** When a time to come is: "in 5m", "in 3h", "in 2d", then the date. */
export function timeUntil(iso: string): string {
  const s = (new Date(iso).getTime() - Date.now()) / 1000;
  if (s < 45) return "any moment";
  if (s < 3600) return `in ${Math.round(s / 60)}m`;
  if (s < 86400) return `in ${Math.round(s / 3600)}h`;
  if (s < 86400 * 7) return `in ${Math.round(s / 86400)}d`;
  return new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

// One formatter per shape of date or number, kept: toLocaleString makes a new one on every call, which costs more than
// the formatting itself, and a table formats thousands of cells.
let dayFormat: Intl.DateTimeFormat | undefined, dateTimeFormat: Intl.DateTimeFormat | undefined;
const numberFormats = new Map<string, Intl.NumberFormat>();
function numberFormat(decimals: number | null | undefined): Intl.NumberFormat {
  const key = String(decimals ?? "");
  let f = numberFormats.get(key);
  if (!f) {
    f = new Intl.NumberFormat(undefined, decimals === null || decimals === undefined ? { maximumFractionDigits: 10 } : { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
    numberFormats.set(key, f);
  }
  return f;
}

export function formatDate(v: string | null | undefined, withTime = false): string {
  if (!v) return "";
  const d = v.length <= 10 ? new Date(v + "T00:00:00") : new Date(v);
  if (isNaN(d.getTime())) return v;
  return withTime
    ? (dateTimeFormat ??= new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" })).format(d)
    : (dayFormat ??= new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" })).format(d);
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(1)} GB`;
}

/** The browser's timezone: row queries and exports read days in it (a filter on a day matches times on that day here). */
export const timeZone = (): string | undefined => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
  } catch {
    return undefined;
  }
};

export function formatNumber(v: number, cfg: Record<string, any> = {}): string {
  if (cfg.duration) return formatDuration(Math.round(v * 3600));  // hours (time tracking and its rollups)
  const body = numberFormat(cfg.decimals).format(v);
  const suffix = cfg.suffix || (cfg.format === "percent" ? "%" : "");
  return `${cfg.prefix || ""}${body}${suffix}`;
}

/** Whole minutes, `1h 30m`, `2h`, `45m`: a time tracking duration (backend `format_duration`). */
export function formatDuration(seconds: number): string {
  const minutes = Math.floor(Math.abs(seconds) / 60), h = Math.floor(minutes / 60), m = minutes % 60;
  return (seconds < 0 ? "-" : "") + (h && m ? `${h}h ${m}m` : h ? `${h}h` : `${m}m`);
}

/** `url` when it is a web page's address (http or https), else undefined: never a script, data or file address. */
export function webHref(url: unknown): string | undefined {
  if (typeof url !== "string") return undefined;
  // eslint-disable-next-line no-control-regex
  const bare = url.replace(/[\u0000- ]/g, "");
  return /^https?:\/\//i.test(bare) ? url.trim() : undefined;
}

/** Position between two neighbors for fractional ordering. */
export function between(before: number | undefined, after: number | undefined): number {
  if (before === undefined && after === undefined) return 1;
  if (before === undefined) return (after as number) - 1;
  if (after === undefined) return before + 1;
  return (before + after) / 2;
}

/** The position that moves the entry at `i` of `positions` (in order) one step up (`dir` -1) or down (1): past its
 *  neighbor, as a drag there would. null at an end. A menu's Move up and Move down use it. */
export function stepPosition(positions: number[], i: number, dir: -1 | 1): number | null {
  const j = i + dir;
  if (i < 0 || j < 0 || j >= positions.length) return null;
  return dir < 0 ? between(positions[j - 1], positions[j]) : between(positions[j], positions[j + 1]);
}

/** `n` positions in order between two neighbors, evenly spaced (one is `between`'s). */
export function spread(before: number | undefined, after: number | undefined, n: number): number[] {
  if (n === 1) return [between(before, after)];
  return Array.from({ length: n }, (_, i) => (before === undefined && after === undefined ? i + 1
    : before === undefined ? after! - n + i : after === undefined ? before + i + 1 : before + ((after - before) * (i + 1)) / (n + 1)));
}

/** True when `p` (from `between`) doesn't fit strictly between its neighbors: float precision ran out,
 *  or the neighbors share a position. The caller renumbers positions and tries again. */
export function crowded(p: number, before: number | undefined, after: number | undefined): boolean {
  return (before !== undefined && p - before < 1e-9) || (after !== undefined && after - p < 1e-9);
}

export function cx(...parts: (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(" ");
}

/** Copy to the clipboard. `navigator.clipboard` exists only in secure contexts (https, localhost); over plain http on a LAN
 *  the older select-and-copy path still works. */
export async function copy(text: string): Promise<void> {
  if (navigator.clipboard) return navigator.clipboard.writeText(text);
  // Plain HTTP (no clipboard API): copy a selected textarea's text. Inside an open dialog, whose focus trap would take
  // focus straight back from anything outside it (copying nothing), so the textarea goes in the dialog.
  const was = document.activeElement as HTMLElement | null;
  const area = Object.assign(document.createElement("textarea"), { value: text, readOnly: true });
  area.style.cssText = "position:fixed;top:0;left:0;opacity:0;pointer-events:none";
  (was?.closest("[role=dialog]") ?? document.body).append(area);
  area.focus();
  area.select();
  try {
    if (document.activeElement !== area || !document.execCommand("copy")) throw new Error("Copying isn't available here");
  } finally {
    area.remove();
    was?.focus();
  }
}

/** Whether an address from the server may be opened: only http or https (never `javascript:` or `data:`). */
export function openableUrl(url: string | null | undefined): url is string {
  return typeof url === "string" && /^https?:\/\//i.test(url);
}

/** The API's description (OpenAPI), served by the app Worker in both editions (`OPENAPI_PATH` in app/src/worker.ts). */
export const API_REFERENCE = "/api/openapi.json";

/** The fewest characters of a password (the server's rule: `MIN_PASSWORD` in app/src/services/authAdmin.ts). */
export const MIN_PASSWORD = 8;

/** True for an Enter keydown that is not part of an input method's composition. A Japanese, Chinese or Korean input
 *  method uses Enter to confirm a word: that Enter must not submit or create anything. Safari sends it as a plain
 *  `key: "Enter"`, with `isComposing` or with `keyCode` 229. */
export function isEnter(e: { key: string; keyCode?: number; nativeEvent?: { isComposing?: boolean }; isComposing?: boolean }): boolean {
  if (e.key !== "Enter") return false;
  return !(e.nativeEvent?.isComposing || e.isComposing || e.keyCode === 229);
}

/** The name of the key that goes with Enter for a shortcut: ⌘ on Apple devices, else Ctrl. Both work everywhere. */
export const MOD_KEY = typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent) ? "⌘" : "Ctrl";
/** A shortcut of the modifier key and `key` as this device names it: "⌘K" on Apple devices, else "Ctrl+K". */
export const modShortcut = (key: string) => (MOD_KEY === "⌘" ? `⌘${key}` : `Ctrl+${key}`);

/** For work that can start again before the earlier run ends (a file read, a search): `start()` gives the run a ticket,
 *  and `current(ticket)` answers whether no later run has started since. Only the latest run may set state. */
export function latestRun() {
  let last = 0;
  return { start: () => ++last, current: (ticket: number) => ticket === last };
}
