/** Small color helpers for the theme engine: hex ↔ rgb, mixing, WCAG contrast and an OKLCH round-trip. */

export type RGB = [number, number, number];

export const isHex = (s: string) => /^#[0-9a-f]{6}$/i.test(s);

export function hexToRgb(hex: string): RGB {
  const n = parseInt(hex.slice(1, 7), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

export function rgbToHex([r, g, b]: RGB): string {
  const c = (v: number) => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, "0");
  return `#${c(r)}${c(g)}${c(b)}`;
}

/** `a` moved `pct`% of the way towards `b` (in sRGB, like CSS `color-mix(in srgb, …)`). */
export function mix(a: string, b: string, pct: number): string {
  const x = hexToRgb(a), y = hexToRgb(b), t = pct / 100;
  return rgbToHex([x[0] + (y[0] - x[0]) * t, x[1] + (y[1] - x[1]) * t, x[2] + (y[2] - x[2]) * t]);
}

/** "r, g, b" for `rgba(var(--x), alpha)`. */
export const triplet = (hex: string) => hexToRgb(hex).join(", ");
export const rgba = (hex: string, alpha: number) => `rgba(${triplet(hex)}, ${alpha})`;

const lin = (v: number) => {
  const c = v / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
};
const unlin = (c: number) => 255 * (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);

export function luminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex).map(lin);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG 2 contrast ratio, 1–21. */
export function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}

/** `ink`, moved toward `toward` in steps of 5 % until it has at least `min` contrast on every one of `grounds` (WCAG AA
 *  for small text is 4.5). null when no step reaches it. */
export function readable(ink: string, toward: string, grounds: string[], min = 4.5): string | null {
  for (let pct = 0; pct <= 100; pct += 5) {
    const c = pct ? mix(ink, toward, pct) : ink;
    if (grounds.every((g) => contrast(c, g) >= min)) return c;
  }
  return null;
}

/** Whichever of `inks` reads best on `bg`. */
export const bestInk = (bg: string, inks: string[]) => inks.reduce((best, c) => (contrast(c, bg) > contrast(best, bg) ? c : best));

export type LCH = [number, number, number];

export function toOklch(hex: string): LCH {
  const [r, g, b] = hexToRgb(hex).map(lin);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  return [L, Math.hypot(A, B), ((Math.atan2(B, A) * 180) / Math.PI + 360) % 360];
}

function oklchToRgb([L, C, H]: LCH): RGB {
  const A = C * Math.cos((H * Math.PI) / 180), B = C * Math.sin((H * Math.PI) / 180);
  const l = (L + 0.3963377774 * A + 0.2158037573 * B) ** 3;
  const m = (L - 0.1055613458 * A - 0.0638541728 * B) ** 3;
  const s = (L - 0.0894841775 * A - 1.291485548 * B) ** 3;
  return [
    unlin(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    unlin(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    unlin(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
  ];
}

const inGamut = (rgb: RGB) => rgb.every((v) => v >= -0.5 && v <= 255.5);

/** OKLCH → hex, lowering chroma until the color fits in sRGB. */
export function fromOklch([L, C, H]: LCH): string {
  let c = C;
  while (c > 0 && !inGamut(oklchToRgb([L, c, H]))) c -= 0.002;
  return rgbToHex(oklchToRgb([L, Math.max(0, c), H]));
}

/** Label colors are solid fills under dark ink (`--on-fill`) and tinted text on the surface, so keep them in the
 *  muted pastel band Plugboard's own labels use: light enough for the ink, not so saturated they glare. */
export function clampPastel(hex: string, mode: "light" | "dark"): string {
  const [L, C, H] = toOklch(hex);
  const [lo, hi] = mode === "dark" ? [0.67, 0.78] : [0.66, 0.76];
  return fromOklch([Math.min(hi, Math.max(lo, L)), Math.min(0.11, C), H]);
}
