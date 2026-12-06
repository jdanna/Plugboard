/** Move to board (the bulk bar): checked items to another board, with their history, comments and subitems. The server
 *  decides where each column's values go (`/rows/move` with `preview`), so the dialog shows its plan for the chosen
 *  board and mode rather than working it out again. */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Modal, Segmented, Spinner } from "../components/ui/primitives";
import { TypeIcon } from "../fields/icons";
import { api, errorMessage } from "../lib/api";
import { refetchBoardLists, useApiAction, useBoard } from "../lib/hooks";
import { BoardGroupFields } from "./BoardGroupFields";
import type { Board, MoveMode, MoveResult } from "../lib/types";
import { cx } from "../lib/util";

const MODES: { value: MoveMode; label: string; hint: string }[] = [
  { value: "merge", label: "Merge fields", hint: "Columns with the same name (ignoring case) are filled; the others are added to the board." },
  { value: "add", label: "Add fields", hint: "Every column is added to the board, numbered where the name is taken. Only the item names share a column." },
  { value: "existing", label: "Existing fields only", hint: "Only columns with the same name are filled. Values in columns the board doesn't have are left out." },
];

const ACTION: Record<MoveResult["columns"][number]["action"], string> = { primary: "", match: "", map: "", add: "new", drop: "left out" };

export function MoveDialog({ board, rowIds, onClose, onMoved }: { board: Board; rowIds: string[]; onClose: () => void; onMoved: () => void }) {
  const qc = useQueryClient();
  const run = useApiAction();
  const [targetId, setTargetId] = useState<string | null>(null);
  const [groupId, setGroupId] = useState<string | null>(null);
  const [mode, setMode] = useState<MoveMode>("merge");
  const [busy, setBusy] = useState(false);
  const target = useBoard(targetId ?? undefined);
  const body = { row_ids: rowIds, board_id: targetId, columns: mode, group_id: groupId };
  const preview = useQuery({
    queryKey: ["move-preview", rowIds, targetId, mode],
    queryFn: () => api.post<MoveResult>("/rows/move", { ...body, preview: true }),
    enabled: !!targetId, gcTime: 0, retry: false,
  });
  const n = rowIds.length;
  const items = (k: number) => `${k} ${k === 1 ? "item" : "items"}`;
  const move = async () => {
    if (!targetId) return;
    setBusy(true);
    const name = target.data?.name ?? "the board";
    const res = await run(() => api.post<MoveResult>("/rows/move", body), {
      failed: "Couldn't move the items",
      ok: (r) => `Moved ${items(r.count)} to ${name}${r.problem_count ? ` (${r.problem_count} ${r.problem_count === 1 ? "value" : "values"} left out)` : ""}`,
      invalidate: [["board", targetId], ...rowIds.flatMap((id) => [["row", id], ["activity", id], ["subitems", id]])],
    });
    setBusy(false);
    for (const b of [board.id, targetId, board.subitems_board?.id, target.data?.subitems_board?.id]) if (b) refetchBoardLists(qc, b);
    if (res) onMoved();
  };
  const plan = preview.data;
  return (
    <Modal open onOpenChange={(o) => !o && onClose()} title={`Move ${items(n)} to another board`}
      description="They keep their history, comments and subitems. Links to other items end."
      footer={<>
        <button className="btn ghost" onClick={onClose}>Cancel</button>
        <button className="btn primary" disabled={!targetId || busy || !plan} onClick={move}>{busy ? <Spinner /> : "Move"}</button>
      </>}>
      <div className="stack">
        <BoardGroupFields workspaceId={board.workspace_id} boardId={targetId} groupId={groupId} onBoard={setTargetId} onGroup={setGroupId}
          exclude={board.id} />
        <div className="field" role="group" aria-label="Columns">
          <span>Columns</span>
          <Segmented label="Columns" value={mode} onChange={setMode} options={MODES} />
          <span className="hint">{MODES.find((m) => m.value === mode)?.hint}</span>
        </div>
        {targetId && (preview.isLoading ? <Spinner /> : preview.error ? <div className="error-text">{errorMessage(preview.error)}</div> : plan && (
          <div className="move-plan" aria-label="Where the columns go">
            {plan.columns.map((c) => (
              <div key={c.name} className={cx("move-plan-row", c.action === "drop" && "dropped")}>
                <span className="move-plan-name"><TypeIcon type={c.type} /> {c.name}</span>
                <span className="subtle">→</span>
                <span className="move-plan-target">
                  {c.target ?? "—"}
                  {(ACTION[c.action] || c.converts) && <span className="move-plan-tag">{ACTION[c.action] || "converted"}</span>}
                </span>
              </div>
            ))}
            {plan.subitems > 0 && <p className="hint">{plan.subitems === 1 ? "1 subitem goes" : `${plan.subitems} subitems go`} along, their columns placed the same way.</p>}
          </div>
        ))}
      </div>
    </Modal>
  );
}
