/** Saving one text while a person types it: a save when the typing pauses, one save at a time, one more after a save
 *  that new edits overtook, automatic retries after a failure, a save when the view closes, and a question when the tab
 *  closes with unsaved text. Notebooks (notebooks/sync.ts, which adds versions and live changes) and the large long text
 *  editors (notebooks/LongText.tsx, fields/HtmlText.tsx) use it. No editor imports: the caller shows the text. */
import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, errorMessage } from "./api";

export const SAVE_DELAY = 700;
/** Waits before the automatic retries after a failed save: 5 s, 15 s, then every 60 s. */
export const RETRY_DELAYS = [5_000, 15_000, 60_000];
/** A refused save that the same request cannot change (a 4xx other than a timeout or a rate limit): no automatic retry. */
export const finalRefusal = (e: unknown) =>
  e instanceof ApiError && e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429 && e.status !== 409;

/** Same document? The editor adds an empty paragraph after a final table, quote or image when it's clicked into. */
export const same = (a: string, b: string) => a.trimEnd() === b.trimEnd();

/** What a `send` resolves to when its writer failed and already showed why (a cell's write, board/CellEditor.tsx). */
export const NOT_SAVED = Symbol("not saved");

export type SaveState = "saved" | "pending" | "saving" | "error" | "conflict";

export interface AutosaveOptions {
  /** The text the view opens with. */
  initial: string;
  /** Puts a text on screen and returns it as the view holds it now (the editor may normalize it). */
  show: (body: string) => string;
  /** Sends a text. A rejection or `NOT_SAVED` fails the save; an `ApiError` 409 is a conflict. */
  send: (body: string) => Promise<unknown>;
  /** The warning when a text is too large to save, or null. Such a text is not sent, and no retry follows. */
  tooLarge?: (body: string) => string | null;
  /** After a 409. */
  onConflict?: () => void;
  /** The tab closes, or the view closes, with this text unsaved. */
  onLeave?: (body: string) => void;
  /** After the view closed, nothing is left unsaved. */
  onSettled?: () => void;
}

/** The options are read through a ref, so they may change between renders. Key the view by what it edits: the hook
 *  keeps its state for the life of the component. */
export function useAutosave(options: AutosaveOptions) {
  const opts = useRef(options);
  opts.current = options;

  // The text as the view loaded it (the baseline of edits), the latest text, and whether that's unsaved.
  const loaded = useRef(options.initial);
  const latest = useRef(options.initial);
  const dirty = useRef(false);
  const inFlight = useRef(false);
  const timer = useRef<number | undefined>(undefined);
  const [state, setState] = useState<SaveState>("saved");
  // The state as a ref, for the unmount clean-up, and whether the view is still mounted.
  const stateRef = useRef<SaveState>("saved");
  stateRef.current = state;
  const mounted = useRef(true);
  const failures = useRef(0);
  // The message of a refused save that an automatic retry cannot change (finalRefusal), or null.
  const [refused, setRefused] = useState<string | null>(null);
  const refusedRef = useRef(false);
  // Bumped after each save, so callers look again at a change from elsewhere that arrived meanwhile.
  const [saves, setSaves] = useState(0);

  const save = useCallback(async () => {
    window.clearTimeout(timer.current);
    if (inFlight.current || !dirty.current) return;
    const body = latest.current;
    if (same(body, loaded.current)) {
      dirty.current = false;
      if (mounted.current) setState("saved"); else opts.current.onSettled?.();
      return;
    }
    inFlight.current = true;
    if (mounted.current) setState("saving");
    let ok = false;
    try {
      const tooLarge = opts.current.tooLarge?.(body);
      if (tooLarge) throw new ApiError(413, tooLarge);
      if (await opts.current.send(body) === NOT_SAVED) throw new Error("Couldn't save");
      ok = true;
      failures.current = 0;
      refusedRef.current = false;
      if (mounted.current) setRefused(null);
      loaded.current = body;
      dirty.current = !same(latest.current, body);
      if (mounted.current) setState(dirty.current ? "pending" : "saved");
      else if (!dirty.current) opts.current.onSettled?.();
    } catch (e) {
      failures.current += 1;
      refusedRef.current = finalRefusal(e);
      if (mounted.current) setRefused(refusedRef.current ? errorMessage(e) : null);
      const conflict = e instanceof ApiError && e.status === 409;
      if (mounted.current) setState(conflict ? "conflict" : "error");
      if (conflict) opts.current.onConflict?.();
    } finally {
      inFlight.current = false;
      if (mounted.current) setSaves((n) => n + 1);
    }
    // The view closed while this save ran, and the person typed more before that: no effect schedules the next save
    // now, so send it here.
    if (ok && !mounted.current && dirty.current) void save();
  }, []);

  // Keep saving while typing continues, and once more after a save that was overtaken by new edits.
  useEffect(() => {
    if (state === "pending" && !inFlight.current) timer.current = window.setTimeout(save, SAVE_DELAY);
    return () => window.clearTimeout(timer.current);
  }, [state, saves, save]);

  // A failed save tries again by itself after a growing wait, so text that the person stopped typing still goes out.
  useEffect(() => {
    if (state !== "error" || refusedRef.current) return;
    const wait = RETRY_DELAYS[Math.min(Math.max(failures.current, 1), RETRY_DELAYS.length) - 1];
    const t = window.setTimeout(() => { dirty.current = true; void save(); }, wait);
    return () => window.clearTimeout(t);
  }, [state, saves, save]);

  const onChange = useCallback((md: string) => {
    latest.current = md;
    dirty.current = !same(md, loaded.current);
    setState((s) => (s === "conflict" || s === "saving" ? s : dirty.current ? "pending" : "saved"));
  }, []);
  /** The view's own copy of what was loaded: the baseline edits are measured against. */
  const onLoaded = useCallback((md: string) => { loaded.current = md; latest.current = md; }, []);
  /** Put a text from elsewhere on screen as the new baseline. */
  const load = useCallback((body: string) => onLoaded(opts.current.show(body)), [onLoaded]);

  // Unmounting saves what's pending; closing the tab with unsaved changes asks first.
  useEffect(() => {
    mounted.current = true;
    const warn = (e: BeforeUnloadEvent) => {
      if (!dirty.current) return;
      opts.current.onLeave?.(latest.current);
      e.preventDefault();
    };
    window.addEventListener("beforeunload", warn);
    return () => {
      window.removeEventListener("beforeunload", warn);
      mounted.current = false;
      if (!dirty.current || same(latest.current, loaded.current)) return;
      opts.current.onLeave?.(latest.current);
      if (stateRef.current !== "conflict") void save();
    };
  }, [save]);

  return {
    state, refused, saves, onChange, onLoaded, load,
    /** Send now, also after a failure. */
    retry: () => { dirty.current = true; void save(); },
    /** Someone else changed the text while this view holds unsaved edits: the person chooses. */
    conflict: () => setState("conflict"),
    /** Show the text from elsewhere, dropping the edits here. */
    loadTheirs: (body: string) => { load(body); dirty.current = false; setState("saved"); },
    /** Save the edits here over the text from elsewhere. */
    keepMine: () => { dirty.current = true; setState("pending"); },
    /** Put a text on screen as an edit, to be saved. */
    restore: (body: string) => {
      latest.current = opts.current.show(body);
      dirty.current = !same(latest.current, loaded.current);
      setState(dirty.current ? "pending" : "saved");
    },
    /** Drop the unsaved edits without showing anything else (the view closes). */
    discard: () => { window.clearTimeout(timer.current); latest.current = loaded.current; dirty.current = false; setState("saved"); },
    /** The latest text, whether it's unsaved, and whether a save runs (for views that switch between editors). */
    latest, dirty, inFlight,
  };
}

/** The words for a state; `saved` is the caller's (a notebook names who edited it last). */
export function saveStatus(state: SaveState, refused: string | null, saved: string) {
  return { saved, pending: "Unsaved changes", saving: "Saving…", error: refused ? `Couldn't save: ${refused}` : "Couldn't save", conflict: "Changed elsewhere" }[state];
}

/** Autosave of a cell's text (the large long text editors). `value` follows the cell, so a change by someone else
 *  shows: it loads when nothing here is unsaved, else the person chooses. An empty text saves as null. */
export function useValueAutosave({ value, show, onSave, tooLarge }: {
  value: string; show: (body: string) => string; onSave: (value: string | null) => Promise<unknown>;
  tooLarge?: (body: string) => string | null;
}) {
  // The cell's text as far as this view knows, and the texts sent since then (the cell shows each at once).
  const base = useRef(value);
  const sent = useRef<string[]>([]);
  const auto = useAutosave({
    initial: value, show, tooLarge,
    send: async (text) => {
      sent.current.push(text);
      const res = await onSave(text.trim() ? text.trimEnd() : null);
      if (res !== NOT_SAVED) { base.current = text; sent.current = []; }
      return res;
    },
  });
  const { inFlight, dirty, load, conflict, saves } = auto;
  // Only a change of `value` can come from elsewhere (a value that stays, such as a draft the editor opened on, never
  // does). A change during a save is looked at when the save ends (`saves`).
  const seen = useRef(value);
  const waiting = useRef(false);
  useEffect(() => {
    if (value !== seen.current) { seen.current = value; waiting.current = true; }
    if (!waiting.current || inFlight.current) return;
    waiting.current = false;
    // The cell shows each sent text at once, and a failed save puts it back to `base`.
    if (same(value, base.current) || sent.current.some((t) => same(t, value))) return;
    base.current = value;
    if (dirty.current) conflict(); else load(value);
  }, [value, saves]); // eslint-disable-line react-hooks/exhaustive-deps
  return {
    ...auto,
    loadTheirs: () => { base.current = value; auto.loadTheirs(value); },
    keepMine: () => { base.current = value; auto.keepMine(); },
  };
}
