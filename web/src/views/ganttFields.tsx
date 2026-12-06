/** Which columns a Gantt reads. Kept out of GanttView.tsx so the view and widget registries can use it without loading the
 *  chart's chunk. */
import { holdsDates } from "../fields/dates";
import { filterInput, isEditableType, linksBoards } from "../fields/types";
import type { Board, Field, GanttColumnIds, ViewConfig } from "../lib/types";
import type { GanttColumns } from "../widgets/ganttLayout";
import { groupableFields } from "./kanbanFields";

/** Radix has no Gantt icon; drawn to match them (15 × 15). */
export const GanttIcon = () => (
  <svg width="15" height="15" viewBox="0 0 15 15" fill="currentColor" aria-hidden>
    <rect x="1" y="2.5" width="7" height="2" rx="1" /><rect x="4" y="6.5" width="8" height="2" rx="1" /><rect x="8" y="10.5" width="6" height="2" rx="1" />
  </svg>
);

export const isMilestoneColumn = (f: Field) => filterInput(f.type) === "checkbox";
/** Columns whose options can color bars. */
export const colorColumns = (board: Board) => groupableFields(board).filter((f) => Array.isArray(f.config.options));
/** Connection columns; those linking the board to itself first, the others reach boards a widget may show beside it. */
export const dependencyColumns = (board: Board, anyBoard: boolean) => board.fields.filter((f) => linksBoards(f.type) && (anyBoard || f.config.target_board_id === board.id));

/** The columns named, those still on the board; null without a date column to place items by. Unset dates: the board's first. */
export function ganttColumns(board: Board, ids: GanttColumnIds): GanttColumns | null {
  const dated = board.fields.filter(holdsDates);
  const [start, end] = (ids.fields ?? dated.slice(0, 1).map((f) => f.id)).flatMap((id) => dated.find((f) => f.id === id) ?? []);
  if (!start) return null;
  const pick = (id: string | null | undefined, ok: (f: Field) => boolean) => board.fields.find((f) => f.id === id && ok(f)) ?? null;
  return {
    start, end: end ?? null, depends: pick(ids.depends, (f) => linksBoards(f.type)), milestone: pick(ids.milestone, isMilestoneColumn),
    color: pick(ids.color_by, (f) => colorColumns(board).includes(f)),
  };
}

/** The columns a Gantt view shows, for a new item's dialog. */
export function ganttViewColumns(board: Board, config: ViewConfig): Field[] {
  const c = ganttColumns(board, config.gantt ?? {});
  return c ? [c.start, ...(c.end ? [c.end] : [])] : [];
}

/** A first guess at a board's columns, by what they're called: a start and an end column if it has them, else the date column
 *  that sounds like a span, else its first; what it waits for, a checkbox marking milestones, and its status to color by.
 *  A link to its own board counts only if it's called so: arrows from a column like "Related" would claim what it doesn't say. */
export function guessGantt(board: Board): GanttColumnIds {
  const written = board.fields.filter((f) => holdsDates(f) && isEditableType(f.type));
  const dated = written.length ? written : board.fields.filter(holdsDates);
  const named = (list: Field[], re: RegExp) => list.find((f) => re.test(f.name));
  const start = named(dated, /\b(start|begin|kick.?off)/i), end = named(dated, /\b(end|finish|due|deadline|target)/i);
  const one = named(dated, /timeline|schedule|duration|\bdates\b/i) ?? dated[0];
  return {
    fields: start && end && start !== end ? [start.id, end.id] : one ? [one.id] : [],
    depends: named(dependencyColumns(board, false), /depend|blocked|waiting|predecessor/i)?.id ?? null,
    milestone: named(board.fields.filter(isMilestoneColumn), /milestone/i)?.id ?? null,
    color_by: colorColumns(board)[0]?.id ?? null,
  };
}
