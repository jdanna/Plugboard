/** Which columns of a board a Gantt reads: the view's Customize popover and each board of the Gantt widget's settings. */
import { PlusIcon } from "@radix-ui/react-icons";
import { Field as FormField } from "../components/ui/primitives";
import { holdsDates } from "../fields/dates";
import { api } from "../lib/api";
import { useApiAction } from "../lib/hooks";
import type { Board, Field, GanttColumnIds } from "../lib/types";
import { colorColumns, dependencyColumns, ganttColumns, isMilestoneColumn } from "../views/ganttFields";
import { ColumnSelect } from "./sources";

/** `anyBoard`: links to other boards count too, for a widget showing several. `canEdit`: they may add a column. `color`: what
 *  bars take without a column to color them. */
export function GanttColumnForm({ board, value, onChange, anyBoard, canEdit, color = "Group color" }: {
  board: Board; value: GanttColumnIds; onChange: (patch: GanttColumnIds) => void; anyBoard?: boolean; canEdit: boolean; color?: string;
}) {
  const run = useApiAction();
  const columns = ganttColumns(board, value);
  const links = dependencyColumns(board, !!anyBoard);
  const start = columns?.start, end = columns?.end;
  const setDates = (first: string | null | undefined, last: string | null | undefined) =>
    onChange({ fields: [...new Set([first, last])].filter((id): id is string => !!id) });
  const addColumn = async () => {
    const made = await run(() => api.post<Field>(`/boards/${board.id}/fields`, { name: "Depends on", type: "connection", config: { target_board_id: board.id, two_way: false } }),
      { failed: "Couldn't add the column", invalidate: [["board", board.id]] });
    if (made) onChange({ depends: made.id });
  };
  return (
    <div className="stack">
      <FormField label={end ? "Start" : "Dates"}>
        <ColumnSelect board={board} value={start?.id} filter={holdsDates} placeholder="Choose a date column" onChange={(id) => setDates(id, end?.id)} />
      </FormField>
      <FormField label="End" hint={end ? undefined : "Without one, bars run across each cell's date range."}>
        <ColumnSelect board={board} value={end?.id} filter={(f) => holdsDates(f) && f.id !== start?.id} none="Same column" onChange={(id) => setDates(start?.id, id)} />
      </FormField>
      {links.length > 0 ? (
        <FormField label="Depends on" hint="A connection column listing what each item waits for.">
          <ColumnSelect board={board} value={columns?.depends?.id} filter={(f) => links.includes(f)} none="None" onChange={(id) => onChange({ depends: id })} />
        </FormField>
      ) : (
        <div className="stack gantt-no-links">
          <p className="hint">A column listing what each item waits for draws arrows between items.</p>
          {canEdit && <button className="btn sm" style={{ alignSelf: "flex-start" }} onClick={addColumn}><PlusIcon /> Add a Depends on column</button>}
        </div>
      )}
      <FormField label="Milestones" hint="Checked items show as diamonds.">
        <ColumnSelect board={board} value={columns?.milestone?.id} filter={isMilestoneColumn} none="None" onChange={(id) => onChange({ milestone: id })} />
      </FormField>
      <FormField label="Color by">
        <ColumnSelect board={board} value={columns?.color?.id} filter={(f) => colorColumns(board).includes(f)} none={color} onChange={(id) => onChange({ color_by: id })} />
      </FormField>
    </div>
  );
}
