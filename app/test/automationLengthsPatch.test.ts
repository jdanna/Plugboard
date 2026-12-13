/** A PATCH of an automation compares its step texts with the stored ones in the stored form (api/routes/automations.ts
 *  `storedChecked`): a saved text over the limit that names a column (`{Status}`) stays valid when it comes back. */
import { describe, expect, it } from "vitest";
import { MAX_STEP_TEXT, storedChecked } from "../src/api/routes/automations";
import * as columns from "../src/automations/columns";
import { Invalid } from "../src/services/errors";
import { ctx, db, seed } from "./rowQueryWorld";

describe("the step texts of a PATCH", () => {
  it("keep a saved text over the limit that names a column, and refuse a new one", () => {
    const w = seed(5);
    const name = db.value<string>("SELECT name FROM field WHERE id = ?", w.f.status)!;
    const long = `${"x".repeat(MAX_STEP_TEXT)} {${name}}`;
    const shownSteps = [{ type: "add_comment", body: long }];
    const saved = { name: "A", actions: columns.stored(ctx, w.main.id, shownSteps as never) };
    // The stored text holds the column id, not the name.
    expect(JSON.stringify(saved.actions)).not.toContain(`{${name}}`);
    // An edit that sends the same steps (as the client shows them) and one more step passes.
    const out = storedChecked(ctx, w.main.id, undefined, [...shownSteps, { type: "add_comment", body: "new" }] as never, saved);
    expect(out).toHaveLength(2);
    // A changed long text is refused.
    expect(() => storedChecked(ctx, w.main.id, undefined, [{ type: "add_comment", body: `${long}!` }] as never, saved)).toThrow(Invalid);
    // No steps sent: nothing to check.
    expect(storedChecked(ctx, w.main.id, "B", undefined, saved)).toBeUndefined();
  });
});
