/** Color schemes: the core colors a scheme defines, the presets, and the user's saved appearance. */
import { COLORS, type ColorName } from "../lib/util";
import { clampPastel, mix } from "./color";

export type Mode = "light" | "dark";
export const CORE_COLORS = ["bg", "surface", "text", "muted", "accent", "danger", "warning", "success"] as const;
export type CoreColor = (typeof CORE_COLORS)[number];
/** Hex colors; `border` is optional (derived from the text color when absent). */
export type SchemeColors = Record<CoreColor, string> & { border?: string };
export type Token = `--${string}`;

export interface Scheme {
  id: string;
  name: string;
  mode: Mode;
  colors: SchemeColors;
  labels: Record<ColorName, string>;
  /** Exact token values that win over the derived ones (Plugboard's own schemes use them to match tokens.css). */
  overrides?: Partial<Record<Token, string>>;
  custom?: boolean;
}

/** As stored on the server (api/schemas.AppearanceIn). */
export interface StoredScheme { id: string; name: string; mode: Mode; colors: SchemeColors; labels: Partial<Record<ColorName, string>> }
/** `snap`: table and Kanban scrolling comes to rest on a row's top or a column's left edge (lib/snap.ts). */
export interface StoredAppearance { mode: "system" | Mode; light: string; dark: string; custom: StoredScheme[]; snap?: boolean }
export interface Appearance { mode: "system" | Mode; light: string; dark: string; custom: Scheme[]; snap: boolean }

export const DEFAULT_SCHEME: Record<Mode, string> = { light: "plugboard-light", dark: "plugboard-dark" };

interface Ansi { red: string; green: string; yellow: string; blue: string; magenta: string; cyan: string }

/** Label colors from a terminal palette: six direct, the rest blended, all clamped to the pastel band. */
export function labelsFrom(a: Ansi, muted: string, mode: Mode): Record<ColorName, string> {
  const raw: Record<ColorName, string> = {
    teal: mix(a.green, a.cyan, 50), blue: a.blue, violet: mix(a.blue, a.magenta, 50), pink: a.magenta, red: a.red,
    orange: mix(a.red, a.yellow, 50), amber: a.yellow, lime: mix(a.green, a.yellow, 50), green: a.green, cyan: a.cyan, slate: muted,
  };
  return Object.fromEntries(COLORS.map((c) => [c, clampPastel(raw[c], mode)])) as Record<ColorName, string>;
}

/** Plugboard's own label pastels (tokens.css). */
const PLUGBOARD_LABELS: Record<ColorName, string> = {
  teal: "#6cb7a5", blue: "#799ecd", violet: "#9f8ecc", pink: "#ce8dad", red: "#d17a75", orange: "#d2946a",
  amber: "#d0ad62", lime: "#99b569", green: "#6db086", cyan: "#62adbc", slate: "#8b95a7",
};

/** Labels for a custom scheme from its own colors: danger, success and warning set red, green and amber. */
export function labelsFromScheme(c: SchemeColors, mode: Mode): Record<ColorName, string> {
  return labelsFrom({ red: c.danger, green: c.success, yellow: c.warning, blue: PLUGBOARD_LABELS.blue, magenta: PLUGBOARD_LABELS.pink, cyan: PLUGBOARD_LABELS.cyan },
    c.muted, mode);
}

type Row = [id: string, name: string, mode: Mode, colors: string, ansi: string];

/** id, name, mode, "bg surface text muted accent danger warning success", "red green yellow blue magenta cyan".
 *  Core colors are adjusted from the source themes where needed for contrast (scripts check it; see SETTINGS_PLAN.md). */
const PRESET_ROWS: Row[] = [
  ["gotham", "Gotham", "dark", "#0c1014 #11151c #99d1ce #599cab #2aa889 #e0574c #edb443 #2aa889", "#c23127 #2aa889 #edb443 #195466 #888ca6 #33859e"],
  ["github-dark", "GitHub Dark", "dark", "#010409 #0d1117 #e6edf3 #8d96a0 #58a6ff #ff7b72 #d29922 #3fb950", "#ff7b72 #3fb950 #d29922 #58a6ff #bc8cff #39c5cf"],
  ["github-dimmed", "GitHub Dimmed", "dark", "#1c2128 #22272e #adbac7 #8b949e #539bf5 #f47067 #c69026 #57ab5a", "#f47067 #57ab5a #c69026 #539bf5 #b083f0 #39c5cf"],
  ["github-light", "GitHub Light", "light", "#f6f8fa #ffffff #1f2328 #59636e #0969da #cf222e #9a6700 #1a7f37", "#cf222e #116329 #9a6700 #0969da #8250df #1b7c83"],
  ["cobalt2", "Cobalt2", "dark", "#122738 #193549 #ffffff #9fb3c8 #ffc600 #ff628c #ff9d00 #3ad900", "#ff0000 #38de21 #ffe50a #1460d2 #ff005d #00bbbb"],
  ["noctis", "Noctis", "dark", "#03191b #052529 #b2cacd #87a7ab #49d6e9 #e66533 #e4b781 #49e9a6", "#e66533 #49e9a6 #e4b781 #49ace9 #df769b #49d6e9"],
  ["noctis-lux", "Noctis Lux", "light", "#f6edda #fef8ec #005661 #5e7b80 #0087a0 #e34e1c #c4720f #00a35e", "#e34e1c #00b368 #f49725 #0094f0 #ff5792 #00bdd6"],
  ["solarized-dark", "Solarized Dark", "dark", "#002b36 #073642 #93a1a1 #839496 #268bd2 #dc322f #b58900 #859900", "#dc322f #859900 #b58900 #268bd2 #d33682 #2aa198"],
  ["solarized-light", "Solarized Light", "light", "#eee8d5 #fdf6e3 #073642 #657b83 #268bd2 #dc322f #b58900 #859900", "#dc322f #859900 #b58900 #268bd2 #d33682 #2aa198"],
  ["nord", "Nord", "dark", "#2e3440 #3b4252 #eceff4 #a3abbd #88c0d0 #bf616a #ebcb8b #a3be8c", "#bf616a #a3be8c #ebcb8b #81a1c1 #b48ead #88c0d0"],
  ["nord-light", "Nord Light", "light", "#e5e9f0 #eceff4 #2e3440 #4c566a #5e81ac #bf616a #d08770 #6f8f55", "#bf616a #a3be8c #ebcb8b #81a1c1 #b48ead #88c0d0"],
  ["shades-of-purple", "Shades of Purple", "dark", "#1e1e3f #2d2b55 #ffffff #a599e9 #fad000 #ec3a37 #ff9d00 #3ad900", "#ec3a37 #3ad900 #fad000 #6943ff #ff2c70 #80fcff"],
  ["tokyo-night", "Tokyo Night", "dark", "#16161e #1a1b26 #c0caf5 #9aa5ce #7aa2f7 #f7768e #e0af68 #9ece6a", "#f7768e #9ece6a #e0af68 #7aa2f7 #bb9af7 #7dcfff"],
  ["tokyo-night-storm", "Tokyo Night Storm", "dark", "#1f2335 #24283b #c0caf5 #9aa5ce #7aa2f7 #f7768e #e0af68 #9ece6a", "#f7768e #9ece6a #e0af68 #7aa2f7 #bb9af7 #7dcfff"],
  ["tokyo-night-day", "Tokyo Night Day", "light", "#d0d5e3 #e1e2e7 #3760bf #6172b0 #2e7de9 #f52a65 #8c6c3e #587539", "#f52a65 #587539 #8c6c3e #2e7de9 #9854f1 #007197"],
];

function preset([id, name, mode, colors, ansi]: Row): Scheme {
  const c = Object.fromEntries(colors.split(" ").map((v, i) => [CORE_COLORS[i], v])) as SchemeColors;
  const [red, green, yellow, blue, magenta, cyan] = ansi.split(" ");
  return { id, name, mode, colors: c, labels: labelsFrom({ red, green, yellow, blue, magenta, cyan }, c.muted, mode) };
}

const PLUGBOARD_DARK: Scheme = {
  id: "plugboard-dark", name: "Plugboard Dark", mode: "dark", labels: PLUGBOARD_LABELS,
  colors: { bg: "#080810", surface: "#0f0f1a", text: "#e2e8f0", muted: "#94a3b8", accent: "#65b3a1", danger: "#d17a75", warning: "#d0ad62", success: "#6db086" },
  overrides: {
    "--surface-2": "#14141f", "--surface-3": "#1b1b2a", "--surface-raised": "#171724",
    "--border": "rgba(255, 255, 255, 0.07)", "--border-strong": "rgba(255, 255, 255, 0.14)", "--subtle": "#5b6577",
    "--accent-dim": "#519e8c", "--accent-ink": "#0b1d18", "--on-danger": "#1a0505", "--overlay": "rgba(4, 4, 10, 0.6)", "--shadow-rgb": "0, 0, 0",
  },
};

const PLUGBOARD_LIGHT: Scheme = {
  id: "plugboard-light", name: "Plugboard Light", mode: "light", labels: PLUGBOARD_LABELS,
  colors: { bg: "#f6f6f9", surface: "#ffffff", text: "#12131c", muted: "#535a6b", accent: "#347969", danger: "#b4554f", warning: "#a8843a", success: "#3f8a5c" },
  overrides: {
    "--surface-2": "#f1f1f6", "--surface-3": "#e8e8f0", "--surface-raised": "#ffffff",
    "--border": "rgba(15, 15, 40, 0.09)", "--border-strong": "rgba(15, 15, 40, 0.18)", "--subtle": "#8a91a1",
    "--accent-dim": "#2b695b", "--accent-ink": "#ffffff", "--on-danger": "#ffffff", "--overlay": "rgba(20, 20, 40, 0.25)", "--shadow-rgb": "20, 20, 50",
  },
};

/** PDF exports (pdf/PdfMaker.tsx): black on white with gray rules, whatever the reader's scheme; labels and charts keep
 *  Plugboard's pastels. */
export const PRINT_SCHEME: Scheme = {
  id: "print", name: "Print", mode: "light", labels: PLUGBOARD_LABELS,
  colors: { bg: "#ffffff", surface: "#ffffff", text: "#111111", muted: "#4a4a4a", accent: "#333333", danger: "#a23b35", warning: "#8a6a24", success: "#2f6f47", border: "#d0d0d0" },
  overrides: { "--surface-2": "#f4f4f4", "--surface-3": "#e9e9e9", "--subtle": "#6b6b6b", "--accent-ink": "#ffffff" },
};

/** Quiet's roles as published, no contrast adjustments needed: Field, Surface, Ink, Muted, then Mineral, Rust, Ochre and Moss
 *  as accent, danger, warning and success; Line is the border, the labels come from its ANSI mapping, and Subtle is Muted at
 *  55% over Field. */
function quiet(row: Row, line: string): Scheme {
  const s = preset(row);
  return { ...s, colors: { ...s.colors, border: line }, overrides: { "--subtle": mix(s.colors.muted, s.colors.bg, 45) } };
}

const QUIET_DAY = quiet(["quiet-day", "Quiet Day", "light", "#eeeadf #e6e9e2 #1b1f1c #616b65 #4a6e7a #8f5a42 #85602e #586e5c",
  "#8f5a42 #586e5c #85602e #4a6e7a #755e82 #4c706b"], "#cdd1ca");
const QUIET_NIGHT = quiet(["quiet-night", "Quiet Night", "dark", "#1c1e1c #242925 #e2e0d7 #9aa29c #789aa3 #c47d6b #b49a67 #879a83",
  "#c47d6b #879a83 #b49a67 #789aa3 #9c89b4 #7a9c93"], "#343b38");

export const PRESETS: Scheme[] = [PLUGBOARD_DARK, PLUGBOARD_LIGHT, ...PRESET_ROWS.map(preset), QUIET_DAY, QUIET_NIGHT];

/** The server's copy (or nothing yet) → a complete Appearance. With nothing saved, a browser that had picked the old
 *  light theme keeps it. */
export function resolveAppearance(saved: StoredAppearance | null | undefined, legacyLight = false): Appearance {
  return {
    mode: saved?.mode ?? (legacyLight ? "light" : "dark"),
    light: saved?.light ?? DEFAULT_SCHEME.light,
    dark: saved?.dark ?? DEFAULT_SCHEME.dark,
    custom: (saved?.custom ?? []).map((s) => ({ ...s, custom: true, labels: { ...labelsFromScheme(s.colors, s.mode), ...s.labels } })),
    snap: saved?.snap ?? false,
  };
}

export const toStored = (a: Appearance): StoredAppearance => ({
  mode: a.mode, light: a.light, dark: a.dark,
  custom: a.custom.map(({ id, name, mode, colors, labels }) => ({ id, name, mode, colors, labels })),
  snap: a.snap,
});

/** The scheme chosen for `mode`; an unknown id (or one for the other mode) falls back to Plugboard's. */
export function schemeFor(a: Appearance, mode: Mode): Scheme {
  const id = a[mode];
  const found = a.custom.find((s) => s.id === id) ?? PRESETS.find((s) => s.id === id);
  return found && found.mode === mode ? found : PRESETS.find((s) => s.id === DEFAULT_SCHEME[mode])!;
}

/** A fresh id for a copy of `name`, unique among `taken`. */
export function newSchemeId(name: string, taken: Set<string>): string {
  const base = (name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "scheme").slice(0, 50);
  let id = `${base}-custom`;
  for (let i = 2; taken.has(id); i++) id = `${base}-custom-${i}`;
  return id;
}
