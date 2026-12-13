/** The keyboard move of a Gantt bar. Each arrow key press moves the bar's preview by a day; the move is written once,
 *  when the keys stop: `COMMIT_MS` after the last press, at the release of a held key, when the bar loses focus, or
 *  before another bar or kind of move starts. Escape drops the preview. A held key repeats about 30 times a second,
 *  and a write per press would be a row update each, with its own automations and webhooks. Pure: no React. */
import type { DragKind } from "./ganttLayout";

export const COMMIT_MS = 500;

export interface KeyMove<T> { item: T; kind: DragKind; delta: number }

export function keyMover<T>(opts: {
  /** The preview to show, or null. */
  show: (move: KeyMove<T> | null) => void;
  /** Write the move (called once per run of presses, never with a delta of 0). */
  commit: (move: KeyMove<T>) => void;
  same?: (a: T, b: T) => boolean;
}) {
  const same = opts.same ?? ((a: T, b: T) => a === b);
  let move: KeyMove<T> | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let held = false;
  const settle = () => {
    clearTimeout(timer);
    held = false;
    const m = move;
    move = null;
    if (!m) return;
    opts.show(null);
    if (m.delta) opts.commit(m);
  };
  return {
    /** An arrow key went down on a bar: `step` is -1 or 1; `repeat` comes from the key event. */
    press(item: T, kind: DragKind, step: number, repeat = false) {
      if (move && (!same(move.item, item) || move.kind !== kind)) settle();
      move = { item, kind, delta: (move?.delta ?? 0) + step };
      held = held || repeat;
      opts.show(move);
      clearTimeout(timer);
      timer = setTimeout(settle, COMMIT_MS);
    },
    /** An arrow key came up: a held key that repeated writes at once. */
    release() { if (held) settle(); },
    /** Write now (the bar lost focus, the chart closes). */
    settle,
    /** Escape: drop the preview without a write. True when there was one. */
    cancel(): boolean {
      clearTimeout(timer);
      held = false;
      if (!move) return false;
      move = null;
      opts.show(null);
      return true;
    },
    get pending() { return move; },
  };
}

/** Which part of a bar an arrow key moves: Alt moves the start, Shift the end, no modifier the whole bar. A milestone has
 *  one day, so it always moves whole. */
export function keyKind(e: { altKey: boolean; shiftKey: boolean }, milestone: boolean): DragKind {
  if (milestone) return "move";
  return e.altKey ? "start" : e.shiftKey ? "end" : "move";
}
