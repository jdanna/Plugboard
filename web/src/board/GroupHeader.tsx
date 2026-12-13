import { ArrowDownIcon, ArrowUpIcon, ChevronDownIcon, DotsHorizontalIcon, DragHandleDots2Icon, Pencil1Icon, PlusIcon, TrashIcon } from "@radix-ui/react-icons";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useContext, useRef, useState } from "react";
import { useConfirm } from "../components/ui/confirm";
import { ActionMenu, nativeContextMenu, WithContextMenu, type MenuEntry } from "../components/ui/menu";
import { useToast } from "../components/ui/toast";
import { api } from "../lib/api";
import { refetchBoardLists } from "../lib/hooks";
import type { Board, Group } from "../lib/types";
import { cx, isEnter } from "../lib/util";
import { useBoardCtx } from "./context";
import { DEFAULT_MAX_ROWS, DndContext } from "./gridShared";

/** Change a group, showing the change right away. */
function usePatchGroup(board: Board) {
  const qc = useQueryClient();
  const toast = useToast();
  return useMutation({
    mutationFn: ({ id, ...body }: Partial<Group> & { id: string }) => api.patch(`/boards/${board.id}/groups/${id}`, body),
    onMutate: ({ id, ...body }) => qc.setQueryData<Board>(["board", board.id], (b) =>
      b && { ...b, groups: b.groups.map((g) => (g.id === id ? { ...g, ...body } : g)) }),
    onError: (e) => toast.error("Couldn't update group", e),
    onSettled: () => qc.invalidateQueries({ queryKey: ["board", board.id] }),
  });
}

export function GroupHeader({ board, group, count, collapsed, setCollapsed, fixedRows, setFixedRows, dropTarget, dropProps, byValue, onAdd, reorderBlocked = null }: {
  board: Board; group: Group; count: number; collapsed: boolean; setCollapsed: (v: boolean) => void;
  fixedRows: number | null; setFixedRows?: (rows: number | null) => void; dropTarget: boolean;
  dropProps: React.HTMLAttributes<HTMLDivElement>;
  /** A group of rows by a column's value (the view's "Group by"): it only collapses, as it isn't one of the board's groups. */
  byValue?: boolean;
  /** Set where a table can't add items through the group's menu (a combine widget's): a + that goes to its add row. */
  onAdd?: () => void;
  /** Why the group cannot move now (a search hides some groups), or null when it can: no grip, and Move up and down are off. */
  reorderBlocked?: string | null;
}) {
  const [editing, setEditing] = useState(false);
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const canEdit = useBoardCtx().canEdit && !byValue;
  const dnd = useContext(DndContext)!;
  const head = useRef<HTMLDivElement>(null);
  const index = board.groups.findIndex((g) => g.id === group.id);
  const canMove = canEdit && board.groups.length > 1;
  const patch = usePatchGroup(board);
  const del = useMutation({
    mutationFn: () => api.del(`/boards/${board.id}/groups/${group.id}`),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["board", board.id] });
      refetchBoardLists(qc, board.id);
    },
    onError: (e) => toast.error("Couldn't delete group", e),
  });
  const items: MenuEntry[] = [
    { label: collapsed ? "Expand" : "Collapse", icon: <ChevronDownIcon />, onSelect: () => setCollapsed(!collapsed) },
    canEdit && { label: "Rename", icon: <Pencil1Icon />, onSelect: () => setEditing(true) },
    canEdit && { kind: "colors", label: "Color", value: group.color, onSelect: (c) => patch.mutate({ id: group.id, color: c }) },
    !!setFixedRows && { kind: "check", label: "Fixed height", checked: !!fixedRows, onChange: (v) => setFixedRows(v ? DEFAULT_MAX_ROWS : null) },
    canMove && { label: "Move up", icon: <ArrowUpIcon />, disabled: index <= 0 || !!reorderBlocked, title: reorderBlocked ?? undefined,
      onSelect: () => dnd.moveGroup(group.id, board.groups[index - 1].id, false) },
    canMove && { label: "Move down", icon: <ArrowDownIcon />, disabled: index >= board.groups.length - 1 || !!reorderBlocked, title: reorderBlocked ?? undefined,
      onSelect: () => dnd.moveGroup(group.id, board.groups[index + 1].id, true) },
    canEdit && { kind: "separator" },
    canEdit && {
      label: "Delete group", icon: <TrashIcon />, danger: true, disabled: board.groups.length <= 1,
      onSelect: async () => {
        if (await confirm({ title: `Delete “${group.name}”?`, description: `Its ${count} item(s) move to the trash.`, confirm: "Delete group", danger: true })) del.mutate();
      },
    },
  ];
  return (
    <WithContextMenu items={items}>
      <div ref={head} className={cx("group-head", dropTarget && "drop-target")} {...dropProps}>
        {canMove && !reorderBlocked && (
          <span className="group-grip" draggable aria-label="Drag to reorder group" title="Drag to reorder"
            onDragStart={(e) => {
              e.dataTransfer.effectAllowed = "move";
              e.dataTransfer.setData("text/x-group", group.id);
              if (head.current) e.dataTransfer.setDragImage(head.current, 12, 16);
              dnd.startGroup(group.id);
            }}
            onDragEnd={dnd.endGroup}>
            <DragHandleDots2Icon />
          </span>
        )}
        <button className="collapse-btn" data-collapsed={collapsed} onClick={() => setCollapsed(!collapsed)} aria-label={collapsed ? "Expand group" : "Collapse group"}>
          <ChevronDownIcon width={18} height={18} />
        </button>
        {editing ? (
          <input
            className="input bare group-name"
            autoFocus
            defaultValue={group.name}
            {...nativeContextMenu}
            onBlur={(e) => {
              setEditing(false);
              if (e.target.value.trim() && e.target.value !== group.name) patch.mutate({ id: group.id, name: e.target.value.trim() });
            }}
            onKeyDown={(e) => isEnter(e) && (e.target as HTMLInputElement).blur()}
          />
        ) : (
          <button className="group-name" onClick={() => canEdit && setEditing(true)}>{group.name}</button>
        )}
        <span className="subtle" style={{ fontSize: 13.5 }}>{count} {count === 1 ? "item" : "items"}</span>
        {onAdd && (
          <button className="btn ghost icon sm" title="New item" aria-label={`New item in ${group.name}`} onClick={onAdd}><PlusIcon /></button>
        )}
        <ActionMenu items={items}>
          <button className="btn ghost icon sm" aria-label="Group options"><DotsHorizontalIcon /></button>
        </ActionMenu>
      </div>
    </WithContextMenu>
  );
}
