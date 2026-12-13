import { describe, expect, it, vi } from "vitest";
import { layoutEntries } from "./frame";
import { stepLayout } from "./WidgetGrid";

const box = (id: string, x: number, y: number, w: number, h: number) => ({ id, x, y, w, h, mw: 1 });
const at = (boxes: ReturnType<typeof box>[] | null, id: string) => boxes?.find((b) => b.id === id);

describe("the widget menu's Move entries", () => {
  const layout = [box("a", 0, 0, 6, 4), box("b", 0, 4, 6, 3), box("c", 6, 0, 6, 5)];

  it("move one column left or right, inside the grid", () => {
    expect(stepLayout(layout, "a", "left")).toBeNull();
    const right = stepLayout(layout, "a", "right")!;
    expect(at(right, "a")).toMatchObject({ x: 1, y: 0 });
    // The widget it now overlaps goes down below it.
    expect(at(right, "c")!.y).toBeGreaterThanOrEqual(4);
    expect(stepLayout(layout, "c", "right")).toBeNull();
  });

  it("swap with the nearest widget above or below in the same columns", () => {
    const up = stepLayout(layout, "b", "up")!;
    expect(at(up, "b")).toMatchObject({ x: 0, y: 0 });
    expect(at(up, "a")).toMatchObject({ x: 0, y: 3 });
    const down = stepLayout(layout, "a", "down")!;
    expect(at(down, "b")).toMatchObject({ y: 0 });
    expect(at(down, "a")).toMatchObject({ y: 3 });
  });

  it("give null when nothing is there", () => {
    expect(stepLayout(layout, "a", "up")).toBeNull();
    expect(stepLayout(layout, "c", "down")).toBeNull();
    expect(stepLayout(layout, "x", "left")).toBeNull();
  });
});

describe("the widget menu's layout entries", () => {
  type Sub = { label: string; items: { label: string; disabled?: boolean; onSelect: () => void }[] };
  const sub = (list: unknown[], label: string) => list.find((e) => !!e && (e as Sub).label === label) as Sub | undefined;
  const widget = { id: "w", type: "notes", w: 6, h: 3 } as never;

  it("offer only up and down in the one-column layout", () => {
    const onStep = () => {};
    const wide = layoutEntries({ widget, steps: ["left", "right", "up", "down"], onStep, onChange: () => {}, maximized: false, shaded: false });
    expect(sub(wide, "Move")!.items.map((i) => i.label)).toEqual(["Move left", "Move right", "Move up", "Move down"]);
    const narrow = layoutEntries({ widget, steps: ["up", "down"], onStep, onChange: () => {}, maximized: false, shaded: false });
    expect(sub(narrow, "Move")!.items.map((i) => i.label)).toEqual(["Move up", "Move down"]);
  });

  it("change the height two rows a step, never under the smallest", () => {
    const onChange = vi.fn();
    const list = layoutEntries({ widget, steps: [], onChange, maximized: false, shaded: false });
    const [taller, shorter] = sub(list, "Height")!.items;
    expect(shorter.disabled).toBe(true);
    taller.onSelect();
    expect(onChange).toHaveBeenCalledWith({ h: 5 }, true);
    expect(layoutEntries({ widget, steps: [], onChange, maximized: true, shaded: false })).toEqual([]);
  });
});
