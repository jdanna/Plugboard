/** A combine widget keeps its own column widths (`view.widths`, by its column keys); the source boards keep theirs. */
import { describe, expect, it } from "vitest";
import { WidgetIn } from "../src/services/layouts";

const combine = (widths: unknown) => ({
  type: "combine", x: 0, y: 0, w: 6, h: 6,
  sources: [{ board_id: "0f8fad5b-d9cb-469f-a165-70867728950e", fields: [] }],
  view: { widths },
});

describe("combine widget widths", () => {
  it("keeps widths by column key, and none by default", () => {
    expect(WidgetIn.parse(combine({ $name: 240, "n:people:owner": 300 })).view).toMatchObject({ widths: { $name: 240, "n:people:owner": 300 } });
    expect(WidgetIn.parse(combine(undefined)).view).toMatchObject({ widths: null });
  });

  it("refuses widths the table can't show", () => {
    expect(WidgetIn.safeParse(combine({ $name: 40 })).success).toBe(false);
    expect(WidgetIn.safeParse(combine({ $name: 900 })).success).toBe(false);
    expect(WidgetIn.safeParse(combine({ $name: 120.5 })).success).toBe(false);
  });
});
