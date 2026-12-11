/** The warnings about "GitHub: start a workflow" (review finding S-L3): board values go into workflow inputs, and a
 *  workflow that puts an input into a `run:` command runs it. No allowlist: the step's help and the connection's "Who can
 *  use it" say so. */
import { describe, expect, it } from "vitest";
import { ACTIONS } from "../src/automations/actions";
import "../src/automations";
import "../src/integrations";
import { getProvider } from "../src/integrations/registry";

describe("start a workflow", () => {
  it("the step's help warns about inputs in a run: command", () => {
    const step = ACTIONS.get("github.run_workflow")!;
    expect(step.description).toMatch(/run: command runs that text as a command/);
    expect(step.settings.find((s) => s.key === "inputs")?.help).toMatch(/never put an input straight into a run: command/);
  });

  it("the connection's \"Who can use it\" says that members can start any workflow; other providers say nothing", () => {
    expect(getProvider("github").describe().usable_by_help).toMatch(/start any workflow with a workflow_dispatch trigger/);
    for (const key of ["quickbooks", "dropbox", "gdrive", "slack"]) expect(getProvider(key).describe()).not.toHaveProperty("usable_by_help");
  });
});
