import { describe, expect, it, vi } from "vitest";
import type { Row } from "../lib/types";
import { rowMoveEntries, rowNeighbors } from "./rowMoves";

const r = (id: string) => ({ id }) as Row;
const groups = new Map<string | null, Row[]>([["g1", [r("a"), r("b"), r("c")]], ["g2", [r("d")]]]);

describe("Move up and Move down of an item", () => {
  it("find the neighbors in the group that shows the item", () => {
    expect(rowNeighbors("b", groups)).toEqual({ groupId: "g1", up: r("a"), down: r("c") });
    expect(rowNeighbors("d", groups)).toEqual({ groupId: "g2", up: undefined, down: undefined });
    expect(rowNeighbors("x", groups)).toBeNull();
  });

  it("move before the item above and after the item below, and are off at the ends", () => {
    const move = vi.fn();
    const [up, down] = rowMoveEntries(r("a"), groups, move) as { disabled: boolean; onSelect: () => void }[];
    expect(up.disabled).toBe(true);
    down.onSelect();
    expect(move).toHaveBeenCalledWith(r("b"), true, "g1");
    const [up2] = rowMoveEntries(r("c"), groups, move) as { onSelect: () => void }[];
    up2.onSelect();
    expect(move).toHaveBeenLastCalledWith(r("b"), false, "g1");
  });
});
