/** The lines of a key and value list in a step's settings (webhook headers, "Set a column", "Set a field"). The step
 *  stores an object, but the editor keeps the lines as a list: two lines with the same key stay two lines while the
 *  person types (a header name passes through `X-Api` on its way to `X-Api-Key`). Pure: no React. */

/** A line: its key and its value as the step stores it (text mostly; a number, a flag or an object from the API stays
 *  as it is until the person changes it). */
export type Pair = [string, unknown];

export const pairsOf = (value: unknown): Pair[] =>
  value && typeof value === "object" && !Array.isArray(value) ? Object.entries(value as Record<string, unknown>) : [];

/** What the step stores: lines without a key are left out, and for a key used twice the last line counts. */
export const pairsValue = (pairs: Pair[]): Record<string, unknown> => Object.fromEntries(pairs.filter(([k]) => k));

/** A value that a text box cannot show without a change (an object or a list from the API): shown read-only as JSON. */
export const isStructured = (v: unknown) => v !== null && typeof v === "object";
/** The text that a value's text box shows. */
export const pairText = (v: unknown) => (v == null ? "" : typeof v === "string" ? v : isStructured(v) ? JSON.stringify(v) : String(v));

/** The lines whose key an earlier line already uses. */
export function repeatedKeys(pairs: Pair[]): Set<number> {
  const seen = new Set<string>();
  const out = new Set<number>();
  pairs.forEach(([k], i) => {
    if (!k) return;
    if (seen.has(k)) out.add(i);
    seen.add(k);
  });
  return out;
}

/** Whether `value` (from the step) is what `pairs` store: else the step changed elsewhere and the lines start again. */
export const samePairs = (pairs: Pair[], value: unknown) => JSON.stringify(pairsValue(pairs)) === JSON.stringify(pairsValue(pairsOf(value)));
