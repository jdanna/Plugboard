/** Formula tiles of the summary widget, the parts without React: column names in a formula's text, the ready-made
 *  formulas, and the text of an answer. The server computes the answers (`POST /workspaces/{id}/formulas/evaluate`). */
import { formatDateValue } from "../fields/dates";
import type { Board, Field } from "../lib/types";
import { formatNumber } from "../lib/util";
import type { FormulaTile } from "./types";

/** One tile's answer, as the server gives it. */
export interface TileResult {
  id: string;
  ok: boolean;
  type?: "blank" | "number" | "text" | "boolean" | "date" | "datetime";
  value?: number | string | boolean | null;
  /** Items left out of a total because their value is in error. */
  skipped?: number;
  error?: string;
}
export interface TileAnswer { results: TileResult[]; volatile: boolean }

type Named = Pick<Board, "id" | "name"> & { fields: Pick<Field, "id" | "name">[] };

const lower = (s: string) => s.trim().toLowerCase();

/** The `{…}` tokens of a formula's text, outside its quoted texts: [start, end after the brace, the name inside]. */
export function tokens(expression: string): [number, number, string][] {
  const out: [number, number, string][] = [];
  for (let i = 0; i < expression.length; i++) {
    const c = expression[i];
    if (c === '"' || c === "'") {
      for (i++; i < expression.length && expression[i] !== c; i++) if (expression[i] === "\\") i++;
    } else if (c === "{") {
      const end = expression.indexOf("}", i + 1);
      if (end < 0) break;
      out.push([i, end + 1, expression.slice(i + 1, end).trim()]);
      i = end;
    }
  }
  return out;
}

/** A stored formula as a person reads and edits it: column ids as names. A name that several columns of the boards have
 *  gets its board (`{Board::Column}`). A token that names no column stays as it is. */
export function displayExpression(expression: string, boards: Named[]): string {
  const all = boards.flatMap((b) => b.fields);
  let out = "", last = 0;
  for (const [start, end, name] of tokens(expression)) {
    const hit = boards.flatMap((board) => board.fields.filter((f) => f.id === name.toLowerCase()).map((field) => ({ board, field })))[0];
    if (!hit) continue;
    const shared = all.filter((f) => lower(f.name) === lower(hit.field.name)).length > 1;
    out += `${expression.slice(last, start)}{${shared ? `${hit.board.name}::` : ""}${hit.field.name}}`;
    last = end;
  }
  return out + expression.slice(last);
}

/** The token to type for a column: its name, with its board when another column of the boards has the same name. */
export function columnToken(board: Named, field: Pick<Field, "id" | "name">, boards: Named[]): string {
  const shared = boards.flatMap((b) => b.fields).filter((f) => lower(f.name) === lower(field.name)).length > 1;
  return `{${shared ? `${board.name}::` : ""}${field.name}}`;
}

// ── ready-made formulas ──

export type PresetKey = "per_week" | "per_month" | "per_item" | "share";
export interface Preset {
  key: PresetKey;
  label: string;
  hint: string;
  /** The columns a person picks, in order: a number, a date, or a column whose value the share counts. */
  needs: ("number" | "date" | "match")[];
}

export const PRESETS: Preset[] = [
  { key: "per_week", label: "Total per week", hint: "The total of a number column, for each week between the first and the last date.", needs: ["number", "date"] },
  { key: "per_month", label: "Total per month", hint: "The total of a number column, for each month between the first and the last date.", needs: ["number", "date"] },
  { key: "per_item", label: "Average per item", hint: "The total of a number column, divided by the number of all items.", needs: ["number"] },
  { key: "share", label: "Share of total", hint: "How much of a number column's total the items with one value hold, in percent.", needs: ["number", "match"] },
];

/** Days in an average month. */
const MONTH_DAYS = 30.4375;

/** A ready-made tile: its label, its formula with these column tokens, and its number format. `equals`: the value that the
 *  `match` column must have (the share). */
export function presetTile(key: PresetKey, cols: { number: string; date?: string; match?: string; equals?: string }): Omit<FormulaTile, "id"> {
  const days = `MAX(1, DAYS(LATEST(${cols.date}), EARLIEST(${cols.date})) + 1)`;
  const text = JSON.stringify(cols.equals ?? "");
  switch (key) {
    case "per_week": return { label: "Per week", expression: `SUM(${cols.number}) / ${days} * 7`, decimals: 2 };
    case "per_month": return { label: "Per month", expression: `SUM(${cols.number}) / ${days} * ${MONTH_DAYS}`, decimals: 2 };
    case "per_item": return { label: "Average per item", expression: `SUM(${cols.number}) / MAX(1, COUNTROWS(${cols.number}))`, decimals: 2 };
    case "share": return { label: `Share of ${cols.equals || "total"}`, expression: `SUMIF(${cols.match} = ${text}, ${cols.number}) / SUM(${cols.number}) * 100`, decimals: 1, suffix: "%" };
  }
}

// ── answers ──

/** The text a tile shows for its answer; null for an empty answer (the tile shows a dash). */
export function tileText(r: TileResult, tile: Pick<FormulaTile, "decimals" | "prefix" | "suffix">): string | null {
  // `kind` is the kind of the answer, not a column type.
  const kind = r.type;
  if (!r.ok || kind === "blank" || r.value === null || r.value === undefined) return null;
  const wrap = (s: string) => `${tile.prefix ?? ""}${s}${tile.suffix ?? ""}`;
  if (kind === "number") {
    // Without a number of decimals, at most two: a rate such as 116.666666 reads as 116.67.
    const auto = tile.decimals === null || tile.decimals === undefined;
    const n = Number(r.value);
    return formatNumber(auto ? Math.round(n * 100) / 100 : n, { decimals: tile.decimals ?? undefined, prefix: tile.prefix, suffix: tile.suffix });
  }
  if (kind === "date" || kind === "datetime") return formatDateValue(r.value);
  if (kind === "boolean") return wrap(r.value ? "Yes" : "No");
  return wrap(String(r.value));
}

/** The note under an answer that left items out. */
export const skippedNote = (n: number) => `${n.toLocaleString()} ${n === 1 ? "item was" : "items were"} left out: ${n === 1 ? "its" : "their"} value is in error.`;

let seq = 0;
/** An id for a new tile, unique in its widget. */
export const newTileId = (taken: string[]): string => {
  for (;;) {
    const id = `f${Date.now().toString(36)}${(seq++).toString(36)}`;
    if (!taken.includes(id)) return id;
  }
};
