/** "Move up" and "Move down" in an item's menu: the keyboard's way to change the order of a table's items, which a drag
 *  changes with a pointer. Each moves the item past its neighbor in the group as the table shows it. */
import { ArrowDownIcon, ArrowUpIcon } from "@radix-ui/react-icons";
import { createElement } from "react";
import type { MenuEntry } from "../components/ui/menu";
import type { Row } from "../lib/types";

/** The group that shows the row first, and its neighbors there. null: no group shows it. */
export function rowNeighbors(rowId: string, byGroup: Map<string | null, Row[]>): { groupId: string | null; up?: Row; down?: Row } | null {
  for (const [groupId, list] of byGroup) {
    const i = list.findIndex((r) => r.id === rowId);
    if (i >= 0) return { groupId, up: list[i - 1], down: list[i + 1] };
  }
  return null;
}

export function rowMoveEntries(row: Row, byGroup: Map<string | null, Row[]>,
  move: (target: Row, after: boolean, groupId: string | null) => void): MenuEntry[] {
  const n = rowNeighbors(row.id, byGroup);
  if (!n) return [];
  return [
    { label: "Move up", icon: createElement(ArrowUpIcon), disabled: !n.up, onSelect: () => n.up && move(n.up, false, n.groupId) },
    { label: "Move down", icon: createElement(ArrowDownIcon), disabled: !n.down, onSelect: () => n.down && move(n.down, true, n.groupId) },
  ];
}
