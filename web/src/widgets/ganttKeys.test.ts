import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COMMIT_MS, keyMover, type KeyMove } from "./ganttKeys";

describe("the keyboard move of a Gantt bar", () => {
  let commits: KeyMove<string>[];
  let shown: (KeyMove<string> | null)[];
  const make = () => keyMover<string>({ show: (m) => shown.push(m && { ...m }), commit: (m) => commits.push({ ...m }) });
  beforeEach(() => { vi.useFakeTimers(); commits = []; shown = []; });
  afterEach(() => vi.useRealTimers());

  it("writes ten presses once, after the keys stop", () => {
    const k = make();
    for (let i = 0; i < 10; i++) { k.press("a", "move", 1); vi.advanceTimersByTime(100); }
    expect(commits).toEqual([]);
    expect(shown.at(-1)).toEqual({ item: "a", kind: "move", delta: 10 });
    vi.advanceTimersByTime(COMMIT_MS);
    expect(commits).toEqual([{ item: "a", kind: "move", delta: 10 }]);
    expect(shown.at(-1)).toBeNull();
  });

  it("writes a held key at its release", () => {
    const k = make();
    k.press("a", "move", 1);
    for (let i = 0; i < 29; i++) k.press("a", "move", 1, true);
    k.release();
    expect(commits).toEqual([{ item: "a", kind: "move", delta: 30 }]);
    vi.advanceTimersByTime(COMMIT_MS);
    expect(commits.length).toBe(1);
  });

  it("does not write single presses at each release", () => {
    const k = make();
    k.press("a", "move", -1);
    k.release();
    k.press("a", "move", -1);
    k.release();
    expect(commits).toEqual([]);
    k.settle(); // the bar lost focus
    expect(commits).toEqual([{ item: "a", kind: "move", delta: -2 }]);
  });

  it("writes the first bar's move before another bar or kind of move starts", () => {
    const k = make();
    k.press("a", "move", 1);
    k.press("a", "end", 1);
    k.press("b", "end", -1);
    expect(commits).toEqual([{ item: "a", kind: "move", delta: 1 }, { item: "a", kind: "end", delta: 1 }]);
  });

  it("drops the preview on Escape, and writes nothing for a move back to the start", () => {
    const k = make();
    k.press("a", "move", 1);
    expect(k.cancel()).toBe(true);
    vi.advanceTimersByTime(COMMIT_MS);
    k.press("a", "move", 1);
    k.press("a", "move", -1);
    vi.advanceTimersByTime(COMMIT_MS);
    expect(commits).toEqual([]);
    expect(k.cancel()).toBe(false);
  });
});
