/** Where items go: a top-level board in the workspace, then one of its groups once it has several (Import into an
 *  existing board, Move to board). Choosing another board resets the group to the board's first. */
import { Field as FormField, Select } from "../components/ui/primitives";
import { useBoard, useBoards } from "../lib/hooks";

export function BoardGroupFields({ workspaceId, boardId, groupId, onBoard, onGroup, exclude, groupLabel = "Group" }: {
  workspaceId: string; boardId: string | null; groupId: string | null; onBoard: (id: string) => void; onGroup: (id: string | null) => void;
  exclude?: string; groupLabel?: string;
}) {
  const boards = useBoards(workspaceId);
  const board = useBoard(boardId ?? undefined);
  const options = (boards.data ?? []).filter((b) => b.kind === "board" && b.id !== exclude);
  const groups = board.data?.groups ?? [];
  return (
    <>
      <FormField label="Board">
        <Select value={boardId} onChange={(v) => { onBoard(v); onGroup(null); }} ariaLabel="Board"
          placeholder={options.length ? "Choose a board" : exclude ? "No other boards" : "No boards yet"}
          options={options.map((b) => ({ value: b.id, label: b.name }))} />
      </FormField>
      {groups.length > 1 && (
        <FormField label={groupLabel}>
          <Select value={groupId ?? groups[0].id} onChange={onGroup} ariaLabel="Group" options={groups.map((g) => ({ value: g.id, label: g.name }))} />
        </FormField>
      )}
    </>
  );
}
