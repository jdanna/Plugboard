/** Where an import's source columns go (`columns` of `POST /workspaces/{id}/import`, backend services/imports.py), and
 *  the mapping the Import page starts from. Pure, so it's tested (importMapping.test.ts). */
import type { Board, ImportColumn } from "../lib/types";

export type TargetKind = "skip" | "field" | "primary" | "new" | "group";
export interface Target { target: TargetKind; field_id?: string; name?: string; type?: string }

const GROUP_NAME = "group";
const norm = (s: string) => s.trim().toLowerCase();

/** A new board: the first column names the items, a "Group" column sets groups, the rest become new columns of their
 *  guessed type. An existing board: columns go to the board's columns of the same name (or its groups), the rest are
 *  left out until chosen. */
export function defaultMapping(columns: ImportColumn[], board: Board | null, importable: (type: string) => boolean): Target[] {
  let grouped = false;
  const taken = new Set<string>();
  return columns.map((c, i) => {
    const name = norm(c.name);
    if (!board) {
      if (i === 0) return { target: "primary", name: c.name };
      if (name === GROUP_NAME && !grouped) { grouped = true; return { target: "group" }; }
      return { target: "new", name: c.name, type: c.type };
    }
    const f = board.fields.find((x) => norm(x.name) === name && !taken.has(x.id) && (x.is_primary || importable(x.type)));
    if (f) {
      taken.add(f.id);
      return f.is_primary ? { target: "primary" } : { target: "field", field_id: f.id };
    }
    if (name === GROUP_NAME && !grouped && board.kind === "board") { grouped = true; return { target: "group" }; }
    return { target: "skip" };
  });
}

/** The most different values of a group column (backend services/imports.ts `MAX_IMPORT_GROUPS`). */
export const MAX_IMPORT_GROUPS = 200;

/** How many different group names column `col` holds (as the backend counts them: trimmed, lowercased). */
export function groupCount(rows: unknown[][], col: number): number {
  const names = new Set<string>();
  for (const r of rows) {
    const v = r[col];
    if (v === null || v === undefined) continue;
    const name = String(v).trim();
    if (name) names.add(name.slice(0, 200).toLowerCase());
  }
  return names.size;
}

/** Why the mapping can't be imported yet, per source column (or "" for the mapping as a whole). With `rows`, a group
 *  column with too many different values is a problem too. */
export function mappingProblems(targets: Target[], rows?: unknown[][]): Partial<Record<number | "", string>> {
  const out: Partial<Record<number | "", string>> = {};
  if (!targets.some((t) => t.target !== "skip")) out[""] = "Choose at least one column to import.";
  const seen = new Map<string, number>();
  targets.forEach((t, i) => {
    const key = t.target === "field" ? `f:${t.field_id}` : t.target === "primary" || t.target === "group" ? t.target : null;
    if (key && seen.has(key)) out[i] = "Another column already goes here.";
    else if (key) seen.set(key, i);
    if (t.target === "new" && !t.name?.trim()) out[i] = "Name the new column.";
    if (t.target === "new" && !t.type) out[i] = "Choose a type.";
    if (t.target === "group" && rows && !out[i]) {
      const n = groupCount(rows, i);
      if (n > MAX_IMPORT_GROUPS) out[i] = `This column has ${n.toLocaleString("en-US")} different values; a board works with up to ${MAX_IMPORT_GROUPS} groups.`;
    }
  });
  return out;
}
