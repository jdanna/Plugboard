import { isStatusLookup } from "../fields/groups";
import { isGroupable } from "../fields/types";
import { GROUPS_COLUMN, NONE_COLUMN, type Board, type Field, type KanbanConfig, type Row, type ViewConfig } from "../lib/types";

/** Columns whose values a Kanban can write: one option per item (a single select). Kept out of Kanban.tsx so the view
 *  registry can use it without loading the Kanban chunk. */
export const groupableFields = (board: Board) => board.fields.filter((f) => isGroupable(f.type, "kanban"));

/** Every column a Kanban can be grouped by: the single selects first, then the integration status fields. The service
 *  owns a status, so the Kanban only shows it: a card does not move between its columns. */
export const kanbanGroupFields = (board: Board) => [...groupableFields(board), ...board.fields.filter(isStatusLookup)];

/** A status field's statuses as options, in the service's order. A status is known by its label. */
const statusOptions = (field: Field): Option[] =>
  (Array.isArray(field.config.statuses) ? field.config.statuses as { label: string; color?: string | null }[] : [])
    .map((st) => ({ id: st.label, label: st.label, color: st.color }));

export interface Option { id: string; label: string; color?: string | null }

/** The Kanban settings with defaults filled in for this board. `byGroups`: the columns are the board's groups (the
 *  view asks for them, or the board has no column to group by); `field` is then unset and `options` are the groups.
 *  An integration status field is the column only when the view names it: a view without a saved column never changes
 *  to one. `readOnly`: the column's values come from a service, so the Kanban never writes them.
 *  The backend reads the same rule for public links (`viewFields` in app/src/services/publicLinks.ts). */
export function kanbanSettings(board: Board, config: ViewConfig) {
  const k: KanbanConfig = config.kanban ?? {};
  const groupable = groupableFields(board);
  const named = k.field_id === GROUPS_COLUMN ? undefined : kanbanGroupFields(board).find((f) => f.id === k.field_id);
  const byGroups = k.field_id === GROUPS_COLUMN || (!named && !groupable.length);
  const field = byGroups ? undefined : named ?? groupable[0];
  const readOnly = !!field && isStatusLookup(field);
  const options: Option[] = byGroups ? board.groups.map((g) => ({ id: g.id, label: g.name, color: g.color }))
    : field && readOnly ? statusOptions(field) : field?.config.options ?? [];
  const allColumns = byGroups ? options.map((o) => o.id) : [...options.map((o) => o.id), NONE_COLUMN];
  const order = (k.columns ?? allColumns).filter((c) => allColumns.includes(c));
  // Groups: every group shows unless the view hides it, so a new group gets a column. Options: only the listed ones.
  const hidden = k.hidden_columns ?? [];
  const columns = byGroups ? [...order.filter((c) => !hidden.includes(c)), ...allColumns.filter((c) => !order.includes(c) && !hidden.includes(c))] : order;
  const cardable = board.fields.filter((f) => !f.is_primary && f.id !== field?.id);
  // Default cards show the first couple of columns, so a new Kanban isn't just titles.
  const cardFields = (k.card_fields ?? cardable.slice(0, 2).map((f) => f.id))
    .map((id) => cardable.find((f) => f.id === id)).filter((f): f is Field => !!f);
  return { k, field, byGroups, readOnly, options, allColumns, columns, cardable, cardFields, showLabels: k.show_labels !== false };
}

/** A column's cards when the columns are groups: in the board's order (a moved card's cached copy keeps its place in
 *  the list until the next fetch), unless the view sorts. */
export const groupCards = (rows: Row[], sorted: boolean): Row[] => (sorted ? rows : [...rows].sort((a, b) => a.position - b.position));

/** The position that puts a card after the last of `rows` (the cards of the group it moves to). */
export const afterLast = (rows: Row[]): number => Math.max(0, ...rows.map((r) => r.position)) + 1;

/** The columns a Kanban shows: the one it groups by, then the cards' (new items' dialogs show these first). */
export function kanbanColumns(board: Board, config: ViewConfig): Field[] {
  const { field, cardFields } = kanbanSettings(board, config);
  return [...(field ? [field] : []), ...cardFields];
}
