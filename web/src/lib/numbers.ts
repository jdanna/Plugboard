/** Numbers as people type them. The table shows numbers in the browser's locale (`lib/util.ts` `formatNumber`), so a
 *  German user sees "1,5". The server reads a comma as a group separator and stores "1,5" as 15. This module reads the
 *  typed text in the active locale and gives the editor a JSON number to send. */

/** The decimal and group separators of a locale (`undefined`: the browser's). */
export interface Separators { decimal: string; group: string }

const separatorCache = new Map<string, Separators>();

export function separators(locale?: string): Separators {
  const key = locale ?? "";
  let s = separatorCache.get(key);
  if (!s) {
    const parts = new Intl.NumberFormat(locale).formatToParts(1234567.5);
    s = { decimal: parts.find((p) => p.type === "decimal")?.value ?? ".", group: parts.find((p) => p.type === "group")?.value ?? "," };
    separatorCache.set(key, s);
  }
  return s;
}

/** What a number column adds around its values: the same symbols the server removes (`NumberField.coerce`). */
export interface NumberSymbols { prefix?: string | null; suffix?: string | null }

export type ParsedNumber = { ok: true; value: number | null } | { ok: false; error: string };

const MINUS = /^[-−]/;
const APOSTROPHES = /['’]/g;

/** Read `text` as a number in `locale`. Empty text is `null` (the cell is cleared).
 *
 *  1. Remove the column's prefix and suffix, and "%", "$", "€", "£", as the server does.
 *  2. Remove spaces (also no-break and narrow no-break spaces) and the locale's group separator when it is not "." or ",".
 *  3. When the text holds both "." and ",", the last one is the decimal separator.
 *  4. When the text holds one of them more than once, it is a group separator.
 *  5. When the text holds one of them once, it is a group separator only if it is the locale's group separator and
 *     exactly three digits follow it (en-US "1,234" is 1234, de-DE "1.234" is 1234). Otherwise it is the decimal
 *     separator, so en-US "1,5" and de-DE "1.5" are both 1.5. */
export function parseNumber(text: string, symbols: NumberSymbols = {}, locale?: string): ParsedNumber {
  const bad: ParsedNumber = { ok: false, error: `“${text.trim()}” is not a number` };
  let s = text.trim();
  for (const sym of [symbols.prefix || "", symbols.suffix || "", "%", "$", "€", "£"]) if (sym) s = s.replaceAll(sym, "");
  const { group } = separators(locale);
  s = s.replace(/\s/g, "");
  if (group === "'" || group === "’") s = s.replace(APOSTROPHES, "");
  else if (group !== "." && group !== "," && group.trim()) s = s.replaceAll(group, "");
  if (s === "") return text.trim() === "" ? { ok: true, value: null } : bad;
  let sign = 1;
  if (MINUS.test(s)) {
    sign = -1;
    s = s.slice(1);
  } else if (s.startsWith("+")) s = s.slice(1);
  const dots = s.split(".").length - 1, commas = s.split(",").length - 1;
  let decimal: string | null = null, grouping: string | null = null;
  if (dots && commas) {
    decimal = s.lastIndexOf(".") > s.lastIndexOf(",") ? "." : ",";
    grouping = decimal === "." ? "," : ".";
    if ((decimal === "." ? dots : commas) > 1 || s.indexOf(grouping, s.indexOf(decimal)) !== -1) return bad;
  } else if (dots || commas) {
    const c = dots ? "." : ",";
    if (dots + commas > 1) grouping = c;
    else {
      const [before, after] = s.split(c);
      grouping = c === group && /^\d{1,3}$/.test(before) && /^\d{3}$/.test(after) ? c : null;
      if (!grouping) decimal = c;
    }
  }
  if (grouping) {
    // Every group after the first holds two or three digits (en-IN groups "12,34,567"), and none is empty.
    const head = decimal ? s.slice(0, s.indexOf(decimal)) : s;
    const groups = head.split(grouping);
    if (!/^\d{1,3}$/.test(groups[0]) || groups.slice(1).some((g) => !/^\d{2,3}$/.test(g))) return bad;
    s = s.replaceAll(grouping, "");
  }
  if (decimal) s = s.replace(decimal, ".");
  if (!/^(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(s)) return bad;
  const n = sign * Number(s);
  return Number.isFinite(n) ? { ok: true, value: n === 0 ? 0 : n } : bad;
}

const draftCache = new Map<string, Intl.NumberFormat>();

/** A stored number as the editor's text: the locale's decimal separator, no group separators, every digit kept. Text that
 *  `parseNumber` reads back as the same number in the same locale. */
export function numberDraft(value: unknown, locale?: string): string {
  if (value === null || value === undefined || value === "") return "";
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return String(value);
  // Twenty decimals would round a very small number to 0; its exponent form reads back in any locale.
  if (n !== 0 && Math.abs(n) < 1e-6) return String(n);
  const key = locale ?? "";
  let f = draftCache.get(key);
  if (!f) {
    f = new Intl.NumberFormat(locale, { useGrouping: false, maximumFractionDigits: 20 });
    draftCache.set(key, f);
  }
  return f.format(n).replace("−", "-");
}
