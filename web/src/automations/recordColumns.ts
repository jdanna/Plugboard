/** Which record columns an integration step may name (F11, F12 of github-integration-plan.md, section 4.16). Pure, so
 *  the rules are tested (recordColumns.test.ts). The server checks the same rules on save (`checkStep` in
 *  app/src/integrations/automations.ts).
 *
 *  - A trigger's `subitem_record_column` setting names a record column of the subitems board.
 *  - In an automation that a subitem starts, a remote step's `record_column` setting may also name a record column of
 *    the subitems board: the step then acts on the subitem's record. "Set up the new record's item" (`record_item`)
 *    stays on the item's board: it sets up the item itself. */
import type { Board, Field, SettingMeta, StepMeta } from "../lib/types";

/** The step key suffix of "Set up the new record's item" (`<provider>.record_item`): it never takes a subitem's column. */
const RECORD_ITEM = ".record_item";

/** Whether this step (an action's `/meta` entry) may name a record column of the subitems board: a step with a
 *  `record_column` setting, other than `record_item`, in an automation whose trigger fires on subitems (`onSubitems`). */
export function takesSubitemRecords(action: Pick<StepMeta, "key" | "settings"> | undefined, onSubitems: boolean): boolean {
  if (!onSubitems || !action || action.key.endsWith(RECORD_ITEM)) return false;
  return action.settings.some((s) => s.type === "record_column");
}

/** Whether the settings of the step with this key read its record column on the subitems board too (`record_key`:
 *  events, fields, values): a trigger with a `subitem_record_column` setting, or an action that `takesSubitemRecords`. */
export function readsSubitemColumns(meta: { actions: StepMeta[]; triggers: StepMeta[] } | undefined, key: string, onSubitems: boolean): boolean {
  const action = meta?.actions.find((a) => a.key === key);
  if (action) return takesSubitemRecords(action, onSubitems);
  return !!meta?.triggers.find((t) => t.key === key)?.settings.some((s: SettingMeta) => s.type === "subitem_record_column");
}

/** The record column a setting names (`record_key`, default `field_id`): on the board, else, when the step reads them,
 *  on its subitems board. */
export function namedRecordColumn(board: Pick<Board, "fields" | "subitems_board">, id: unknown, subitems: boolean): Field | undefined {
  return board.fields.find((f) => f.id === id) ?? (subitems ? board.subitems_board?.fields.find((f) => f.id === id) : undefined);
}

export interface ColumnOption { value: string; label: string; disabled?: boolean; heading?: boolean }

/** The options of a record column picker. With subitem columns, two groups under a heading each: "Item" and "Subitem".
 *  A group with no column is left out. `label` names a column as the picker shows it. */
export function groupedColumns(item: Field[], subitem: Field[] | null, label: (f: Field) => string): ColumnOption[] {
  const plain = (fs: Field[]) => fs.map((f) => ({ value: f.id, label: label(f) }));
  if (!subitem) return plain(item);
  const group = (name: string, fs: Field[]): ColumnOption[] =>
    fs.length ? [{ value: `__group_${name.toLowerCase()}`, label: name, disabled: true, heading: true }, ...plain(fs)] : [];
  return [...group("Item", item), ...group("Subitem", subitem)];
}
