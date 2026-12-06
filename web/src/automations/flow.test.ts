import { describe, expect, it } from "vitest";
import { afterRemoving, canMove, insertStep, laneAt, moveStep, removeStep, setLane, stepAt, stepsBefore, updateStep, walkSteps, type Step } from "./flow";

const a = (n: string): Step => ({ type: "add_comment", body: n });
const tree = (): Step[] => [a("one"), {
  type: "branch",
  paths: [{ name: "Done", conditions: [], actions: [a("done"), { type: "branch", paths: [{ actions: [a("deep")] }], otherwise: [a("deep else")] }] }],
  otherwise: [a("else")],
}];

describe("automation flow tree", () => {
  it("finds steps and lanes by address", () => {
    const t = tree();
    expect(stepAt(t, [0])?.body).toBe("one");
    expect(stepAt(t, [1, 0, 0])?.body).toBe("done");
    expect(stepAt(t, [1, 1, 0])?.body).toBe("else");
    expect(stepAt(t, [1, 0, 1, 1, 0])?.body).toBe("deep else");
    expect(laneAt(t, [1, 0])?.length).toBe(2);
    expect(laneAt(t, [0, 0])).toBeUndefined();
    expect([...walkSteps(t)].map((s) => s.body)).toEqual(["one", "done", "deep", "deep else", "else"]);
  });

  it("edits copies, leaving the rest shared", () => {
    const t = tree();
    const next = updateStep(t, [1, 0, 1, 0, 0], (s) => ({ ...s, body: "changed" }));
    expect(stepAt(next, [1, 0, 1, 0, 0])?.body).toBe("changed");
    expect(stepAt(t, [1, 0, 1, 0, 0])?.body).toBe("deep");
    expect(next[0]).toBe(t[0]);
    expect(setLane(t, [1, 1], [])[1].otherwise).toEqual([]);
  });

  it("inserts, removes and moves within a lane, keeping a branch last", () => {
    let t = insertStep(tree(), [1, 1], 0, a("first else"));
    expect(laneAt(t, [1, 1])?.map((s) => s.body)).toEqual(["first else", "else"]);
    t = removeStep(t, [1, 1, 1]);
    expect(laneAt(t, [1, 1])?.map((s) => s.body)).toEqual(["first else"]);
    expect(canMove(t, [0], 1)).toBe(false);
    expect(moveStep(t, [0], 1)).toEqual(t);
    t = insertStep(t, [], 1, a("two"));
    expect(canMove(t, [0], 1)).toBe(true);
    expect(moveStep(t, [0], 1).map((s) => s.body ?? s.type)).toEqual(["two", "one", "branch"]);
  });

  it("puts the steps after a new branch into its first path", () => {
    const t = insertStep([a("x"), a("y"), a("z")], [], 1, { type: "branch", paths: [{ name: "A", actions: [] }, { name: "B" }], otherwise: [] });
    expect(t.length).toBe(2);
    expect(laneAt(t, [1, 0])?.map((s) => s.body)).toEqual(["y", "z"]);
    expect(laneAt(t, [1, 1])).toEqual([]);
  });

  it("selects the node before a deleted one", () => {
    expect(afterRemoving([2])).toEqual([1]);
    expect(afterRemoving([0])).toBeNull();
    expect(afterRemoving([1, 0, 0])).toEqual([1, 0]);
    expect(afterRemoving([1, 2])).toEqual([1]);
  });

  it("knows which steps run before a step", () => {
    const t = tree();
    const bodies = (at: number[]) => stepsBefore(t, at).map((s) => s.body);
    expect(bodies([0])).toEqual([]);
    expect(bodies([1, 0, 0])).toEqual(["one"]);
    expect(bodies([1, 0, 1, 1, 0])).toEqual(["one", "done"]);
    expect(bodies([1, 1, 0])).toEqual(["one"]); // Otherwise never follows a path's steps
  });
});
