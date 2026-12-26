import { useQueryClient } from "@tanstack/react-query";
import { createContext, useContext, useMemo, type ReactNode } from "react";
import { ReadOnly } from "../fields/editors";
import { fieldUI } from "../fields/registry";
import { acceptsUploads, isClickable } from "../fields/types";
import { api } from "../lib/api";
import { NOT_SAVED } from "../lib/autosave";
import { checkItemSize, patchRowCaches, refetchBoardLists, useApiAction, useUpdateRow } from "../lib/hooks";
import { useToast } from "../components/ui/toast";
import type { Field, Row } from "../lib/types";
import { useBoardCtx } from "./context";
import { SelectionContext, useStableFn, type Selection } from "./gridShared";
import { inBatches } from "./bulk";

interface CellEdits {
  update: ReturnType<typeof useUpdateRow>["mutateAsync"];
  bulkSet: (rowIds: string[], field: Field, value: unknown, display?: unknown) => Promise<unknown>;
}
const CellEditContext = createContext<CellEdits | null>(null);

/** The writes cells make, created once for everything under it (a grid, the item panel, a Kanban board) rather than per cell. */
export function CellEditProvider({ children }: { children: ReactNode }) {
  const update = useUpdateRow();
  const bulkSet = useStableFn(useBulkSet());
  const value = useMemo(() => ({ update: update.mutateAsync, bulkSet }), [update.mutateAsync, bulkSet]);
  return <CellEditContext.Provider value={value}>{children}</CellEditContext.Provider>;
}

export function CellEditor(props: { field: Field; row: Row; mode: "grid" | "panel" }) {
  const edits = useContext(CellEditContext);
  if (!edits) return <CellEditProvider><CellEditor {...props} /></CellEditProvider>;
  return <Cell {...props} edits={edits} />;
}

const same = (v: unknown) => v;

function Cell({ field, row, mode, edits }: { field: Field; row: Row; mode: "grid" | "panel"; edits: CellEdits }) {
  const ui = fieldUI(field.type);
  const { canEdit, writeAs } = useBoardCtx();
  const selection = useContext(SelectionContext);
  const value = row.values?.[field.id];
  const target = writeAs ? writeAs(row, field) : canEdit || isClickable(field.type) ? { field, value: same } : null;
  const Editor = ui.editable && target ? ui.Editor : ReadOnly;
  return <Editor field={field} value={value} row={row} mode={mode}
    onChange={(v, display) => {
      const targets = mode === "grid" && !writeAs ? bulkTargets(selection, row, field) : [];
      // A failed write shows why and resolves to NOT_SAVED (the long text editors' autosave reads it).
      if (targets.length > 1) return edits.bulkSet(targets, field, v, display).then((res) => res ?? NOT_SAVED);
      const { field: to, value: as } = target!;
      // `useUpdateRow` shows the failure and puts the cell back; editors call this bare, so the promise must not reject.
      return edits.update({ rowId: row.id, values: { [to.id]: as(v) }, optimistic: display === undefined ? undefined : { [to.id]: as(display) } })
        .catch(() => NOT_SAVED);
    }} />;
}

/** Editing a cell of a selected row applies the value to every selected row of the same board. Not for the name
 *  (renaming many items alike is rarely meant) or files (uploads go to one row; removals would copy its list). */
function bulkTargets(selection: Selection | null, row: Row, field: Field): string[] {
  if (!selection || selection.rows.size < 2 || !selection.has(row.id) || field.is_primary || acceptsUploads(field.type)) return [];
  return [...selection.rows.values()].filter((r) => r.board_id === field.board_id).map((r) => r.id);
}

function useBulkSet() {
  const qc = useQueryClient();
  const run = useApiAction();
  const toast = useToast();
  const { rootBoard } = useBoardCtx();
  return (rowIds: string[], field: Field, value: unknown, display?: unknown) => {
    const shown = display === undefined ? value : display;
    for (const id of rowIds) {
      try { checkItemSize(qc, id, { [field.id]: value }); } catch (e) { toast.error("Couldn't update the selected items", e); return Promise.resolve(undefined); }
    }
    patchRowCaches(qc, rowIds, (r) => ({ ...r, values: { ...r.values, [field.id]: shown } }));
    return run(async () => {
      try {
        return await inBatches(rowIds, (row_ids) => api.post("/rows/bulk", { row_ids, action: "update", values: { [field.id]: value } }));
      } finally {
        // Subitems' changes show in their parents (subitem math), on the board above.
        for (const b of new Set([field.board_id, rootBoard.id])) refetchBoardLists(qc, b);
      }
    }, {
      failed: "Couldn't update the selected items",
      invalidate: rowIds.flatMap((id) => [["row", id], ["activity", id]]),
    });
  };
}
