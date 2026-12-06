import { isGroupable } from "../fields/types";
import { NONE_COLUMN, type Board, type Field, type KanbanConfig, type ViewConfig } from "../lib/types";

/** Fields a Kanban board can be grouped by (one value per item). Kept out of Kanban.tsx so the view registry can use it
 *  without loading the Kanban chunk. */
export const groupableFields = (board: Board) => board.fields.filter((f) => isGroupable(f.type, "kanban"));

export interface Option { id: string; label: string; color?: string | null }

/** The Kanban settings with defaults filled in for this board. */
export function kanbanSettings(board: Board, config: ViewConfig) {
  const k: KanbanConfig = config.kanban ?? {};
  const field = groupableFields(board).find((f) => f.id === k.field_id) ?? groupableFields(board)[0];
  const options: Option[] = field?.config.options ?? [];
  const allColumns = [...options.map((o) => o.id), NONE_COLUMN];
  const columns = (k.columns ?? allColumns).filter((c) => allColumns.includes(c));
  const cardable = board.fields.filter((f) => !f.is_primary && f.id !== field?.id);
  // Default cards show the first couple of columns, so a new Kanban isn't just titles.
  const cardFields = (k.card_fields ?? cardable.slice(0, 2).map((f) => f.id))
    .map((id) => cardable.find((f) => f.id === id)).filter((f): f is Field => !!f);
  return { k, field, options, allColumns, columns, cardable, cardFields, showLabels: k.show_labels !== false };
}

/** The columns a Kanban shows: the one it groups by, then the cards' (new items' dialogs show these first). */
export function kanbanColumns(board: Board, config: ViewConfig): Field[] {
  const { field, cardFields } = kanbanSettings(board, config);
  return [...(field ? [field] : []), ...cardFields];
}
