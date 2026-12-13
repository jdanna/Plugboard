import { CopyIcon, Cross2Icon, ExitIcon, ReaderIcon, TrashIcon } from "@radix-ui/react-icons";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useConfirm } from "../components/ui/confirm";
import { ActionMenu } from "../components/ui/menu";
import { Spinner } from "../components/ui/primitives";
import { api } from "../lib/api";
import { refetchBoardLists, useApiAction } from "../lib/hooks";
import type { Board } from "../lib/types";
import { BOARD_FULL_HINT, useBoardCtx } from "./context";
import { useSelectedRows, type Selection } from "./gridShared";
import { BULK_MAX, inBatches } from "./bulk";
import { MoveDialog } from "./MoveDialog";

export function BulkBar({ board, selection }: { board: Board; selection: Selection }) {
  const apiAction = useApiAction();
  const qc = useQueryClient();
  const confirm = useConfirm();
  const [busy, setBusy] = useState(false);
  const [moving, setMoving] = useState(false);
  const full = useBoardCtx().full;
  const rows = useSelectedRows(selection);
  const count = rows.size;
  const { clear } = selection;
  useEffect(() => {
    if (!count) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !(e.target as HTMLElement | null)?.closest?.("input:not(.row-check), textarea, [role=dialog], [role=menu]")) clear();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [count, clear]);
  if (!count) return null;
  const selected = [...rows.values()];
  const topLevel = board.kind === "board" && selected.every((r) => r.board_id === board.id);
  const canMoveGroup = topLevel && board.groups.length > 1;
  const items = (n: number) => `${n} ${n === 1 ? "item" : "items"}`;
  const run = async (body: Record<string, unknown>, done: (n: number) => string) => {
    setBusy(true);
    await apiAction(async () => {
      try {
        const res = await inBatches(selected.map((r) => r.id), (row_ids) => api.post<{ count: number }>("/rows/bulk", { row_ids, ...body }));
        clear();
        return res;
      } finally {
        // This board's lists, and its subitems board's (whose changes also show in their parents here).
        for (const b of new Set([board.id, ...selected.map((r) => r.board_id)])) refetchBoardLists(qc, b);
      }
    }, { failed: "Couldn't update the selected items", ok: (res) => done(res.count), invalidate: selected.flatMap((r) => [["row", r.id], ["activity", r.id]]) });
    setBusy(false);
  };
  const remove = async () => {
    if (!(await confirm({ title: `Delete ${items(count)}?`, description: "They move to the trash with their subitems.", confirm: "Delete", danger: true }))) return;
    run({ action: "delete" }, (n) => `Moved ${items(n)} to trash`);
  };
  return (
    <div className="bulk-bar" role="toolbar" aria-label="Selected items">
      <span className="bulk-count">{count}</span>
      <span className="bulk-label">{count === 1 ? "item" : "items"} selected</span>
      <span className="bulk-sep" />
      <button className="btn ghost sm" disabled={busy || full} title={full ? BOARD_FULL_HINT : undefined}
        onClick={() => run({ action: "duplicate" }, (n) => `Duplicated ${items(n)}`)}><CopyIcon /> Duplicate</button>
      {canMoveGroup && (
        <ActionMenu side="top" items={board.groups.map((g) => ({
          label: g.name, onSelect: () => run({ action: "update", group_id: g.id }, (n) => `Moved ${items(n)} to ${g.name}`),
        }))}>
          <button className="btn ghost sm" disabled={busy}><ReaderIcon /> Move to group</button>
        </ActionMenu>
      )}
      {topLevel && (
        // A move is one transaction with one column plan, so it is not split into batches.
        <button className="btn ghost sm" disabled={busy || count > BULK_MAX} onClick={() => setMoving(true)}
          title={count > BULK_MAX ? `Move at most ${BULK_MAX.toLocaleString()} items at a time` : undefined}><ExitIcon /> Move to board</button>
      )}
      <button className="btn ghost sm danger" disabled={busy} onClick={remove}><TrashIcon /> Delete</button>
      <span className="bulk-sep" />
      <button className="btn ghost icon sm" onClick={clear} aria-label="Clear selection" title="Clear selection (Esc)">{busy ? <Spinner /> : <Cross2Icon />}</button>
      {moving && <MoveDialog board={board} rowIds={selected.map((r) => r.id)} onClose={() => setMoving(false)} onMoved={() => { setMoving(false); clear(); }} />}
    </div>
  );
}
