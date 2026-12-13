import { describe, expect, it, vi } from "vitest";
import { dependencyEntries } from "./ganttDeps";
import { keyKind } from "./ganttKeys";
import type { GanttItem } from "./ganttLayout";

describe("the arrow keys on a Gantt bar", () => {
  it("move the start with Alt, the end with Shift, and the whole bar without a modifier", () => {
    expect(keyKind({ altKey: true, shiftKey: false }, false)).toBe("start");
    expect(keyKind({ altKey: false, shiftKey: true }, false)).toBe("end");
    expect(keyKind({ altKey: false, shiftKey: false }, false)).toBe("move");
  });
  it("always move a milestone whole", () => {
    expect(keyKind({ altKey: true, shiftKey: false }, true)).toBe("move");
    expect(keyKind({ altKey: false, shiftKey: true }, true)).toBe("move");
  });
});

describe("the dependency menu of a Gantt bar", () => {
  const it_ = (id: string, title: string, after: string[] = []) => ({ rowId: id, title, after, canEdit: true }) as unknown as GanttItem;
  const a = it_("a", "Design"), b = it_("b", "Build", ["a"]), c = it_("c", "Alpha");
  const byRow = new Map([a, b, c].map((x) => [x.rowId, x]));
  type Sub = { label: string; disabled?: boolean; items: { label: string; onSelect: () => void }[] };

  it("lists what the item may wait for, by name, and adds the one picked", () => {
    const add = vi.fn();
    const [adds] = dependencyEntries(b, byRow.values(), byRow, { canLink: (x, y) => x.rowId !== y.rowId && !y.after.includes(x.rowId), add, remove: () => {} }) as Sub[];
    expect(adds.items.map((i) => i.label)).toEqual(["Alpha"]);
    adds.items[0].onSelect();
    expect(add).toHaveBeenCalledWith(c, b);
  });

  it("lists what the item waits for now and removes the one picked", () => {
    const remove = vi.fn();
    const [, removes] = dependencyEntries(b, byRow.values(), byRow, { canLink: () => false, add: () => {}, remove }) as Sub[];
    expect(removes.items.map((i) => i.label)).toEqual(["Design"]);
    removes.items[0].onSelect();
    expect(remove).toHaveBeenCalledWith(a, b);
    const [adds, none] = dependencyEntries(a, byRow.values(), byRow, { canLink: () => false, add: () => {}, remove }) as Sub[];
    expect(adds.disabled).toBe(true);
    expect(none.disabled).toBe(true);
  });
});
