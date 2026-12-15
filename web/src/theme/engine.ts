/** Turns a scheme into CSS custom properties and applies the user's appearance to the page. tokens.css holds the same
 *  defaults (Plugboard Dark/Light) for the moment before this runs; public/theme-init.js replays the cached result before
 *  first paint. */
import { COLORS } from "../lib/util";
import { readLocal, writeLocalJSON } from "../lib/storage";
import { bestInk, mix, readable, rgba, triplet } from "./color";
import { DEFAULT_SCHEME, schemeFor, type Appearance, type Mode, type Scheme, type Token } from "./schemes";

export type Vars = Record<Token, string>;

/** Every themeable token, derived from the scheme's core colors, then its overrides. */
export function schemeVars(s: Scheme): Vars {
  const { bg, surface, text, muted, accent, danger, warning, success, border } = s.colors;
  const dark = s.mode === "dark";
  const [s2, s3, raised] = dark ? [3, 6, 4] : [5, 9, 0];
  const shadowRgb = dark ? "0, 0, 0" : triplet(text);
  const vars: Vars = {
    "--bg": bg, "--surface": surface, "--text": text, "--muted": muted,
    "--surface-2": mix(surface, text, s2), "--surface-3": mix(surface, text, s3), "--surface-raised": mix(surface, text, raised),
    "--border": border ?? rgba(text, dark ? 0.08 : 0.1),
    "--border-strong": border ? mix(border, text, 25) : rgba(text, dark ? 0.15 : 0.18),
    "--subtle": mix(muted, bg, 35),
    "--accent": accent, "--accent-dim": mix(accent, bg, 12), "--accent-rgb": triplet(accent),
    "--accent-ink": bestInk(accent, [mix(accent, "#000000", 85), "#ffffff"]),
    "--danger": danger, "--on-danger": bestInk(danger, [mix(danger, "#000000", 88), "#ffffff"]),
    "--warning": warning, "--success": success,
    "--on-fill": "#0b0b14", "--switch-thumb": "#ffffff",
    "--overlay": dark ? rgba(mix(bg, "#000000", 50), 0.6) : rgba(text, 0.25),
    "--shadow-rgb": shadowRgb,
  };
  for (const c of COLORS) vars[`--c-${c}`] = triplet(s.labels[c]);
  Object.assign(vars, s.overrides);
  // Text that carries information in a smaller size (`.hint`, placeholders): the scheme's muted color, made darker or
  // lighter until it reads at 4.5:1 on every surface it stands on. `--subtle` is only for decoration and disabled text.
  // A scheme whose own text color is too faint for that goes on toward black or white.
  const grounds = [vars["--bg"], vars["--surface"], vars["--surface-2"], vars["--surface-raised"]];
  vars["--hint"] = readable(vars["--muted"], vars["--text"], grounds)
    ?? readable(vars["--text"], dark ? "#ffffff" : "#000000", grounds) ?? (dark ? "#ffffff" : "#000000");
  // Shadows read --shadow-rgb, so they follow an override of it.
  vars["--shadow-pop"] = dark
    ? `0 18px 60px rgba(${vars["--shadow-rgb"]}, 0.55), 0 0 0 1px var(--border-strong)`
    : `0 18px 50px rgba(${vars["--shadow-rgb"]}, 0.16), 0 0 0 1px var(--border-strong)`;
  vars["--shadow-card"] = dark ? `0 20px 60px rgba(${vars["--shadow-rgb"]}, 0.35)` : `0 14px 40px rgba(${vars["--shadow-rgb"]}, 0.08)`;
  return vars;
}

/** What theme-init.js reads: the mode and both resolved token maps. */
export interface AppearanceCache { mode: Appearance["mode"]; light: { bg: string; vars: Vars }; dark: { bg: string; vars: Vars } }
export const CACHE_KEY = "plugboard:appearance";

const darkQuery = () => (typeof matchMedia === "function" ? matchMedia("(prefers-color-scheme: dark)") : null);
export const resolveMode = (mode: Appearance["mode"]): Mode => (mode === "system" ? (darkQuery()?.matches === false ? "light" : "dark") : mode);

let applied: string[] = [];

/** Put a scheme on the page: data-theme (for the few light-only CSS rules), the tokens as inline properties on <html>
 *  (inline beats tokens.css), and the browser chrome color. */
function paint(s: Scheme) {
  const root = document.documentElement;
  const vars = schemeVars(s);
  for (const k of applied) if (!(k in vars)) root.style.removeProperty(k);
  for (const [k, v] of Object.entries(vars)) root.style.setProperty(k, v);
  applied = Object.keys(vars);
  root.dataset.theme = s.mode;
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", s.colors.bg);
}

/** The tokens on the page now (the saved scheme, or one that the scheme editor shows), for a file that keeps the
 *  reader's colors (board/htmlExport.ts). Before the first paint: Plugboard's own scheme of the page's mode. */
export function currentVars(): Vars {
  const style = document.documentElement.style;
  if (applied.length) return Object.fromEntries(applied.map((k) => [k, style.getPropertyValue(k)])) as Vars;
  return schemeVars(schemeFor({ mode: "system", light: DEFAULT_SCHEME.light, dark: DEFAULT_SCHEME.dark, custom: [], snap: false }, currentMode()));
}

let current: Appearance | null = null;
let preview: Scheme | null = null;
let listening = false;

function repaint() {
  if (preview) return paint(preview);
  if (current) paint(schemeFor(current, resolveMode(current.mode)));
}

/** Apply the user's appearance, follow the OS while the mode is "system", and cache it for the next page load. */
export function applyAppearance(a: Appearance) {
  current = a;
  if (!listening) {
    darkQuery()?.addEventListener("change", () => current?.mode === "system" && repaint());
    listening = true;
  }
  repaint();
  const both = (m: Mode) => {
    const s = schemeFor(a, m);
    return { bg: s.colors.bg, vars: schemeVars(s) };
  };
  writeLocalJSON(CACHE_KEY, { mode: a.mode, light: both("light"), dark: both("dark") } satisfies AppearanceCache);
}

/** Show `s` on the whole page while editing it; null goes back to the saved appearance. */
export function previewScheme(s: Scheme | null) {
  preview = s;
  repaint();
}

/** The theme picked with the old light/dark toggle (before appearances were saved on the server). */
export const legacyLight = () => readLocal("plugboard:theme") === "light";
export const currentMode = () => (current ? resolveMode(current.mode) : (document.documentElement.dataset.theme as Mode) || "dark");
