/** Keeping one open notebook in step with the server: debounced versioned saves, live changes from others, conflicts.
 *  Shared by the notebook page and notebook widgets. No editor imports, so callers decide what shows the body. */
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiError, api, errorMessage } from "../lib/api";
import { useMe, useMembers, useNotebookRefs } from "../lib/hooks";
import type { Notebook, NotebookRefs } from "../lib/types";
import { timeAgo } from "../lib/util";
import { dropUnsaved, readUnsaved, writeUnsaved, type StashKey, type Unsaved } from "../lib/notebookStash";
import { notebookTooLarge } from "../lib/valueSize";

const SAVE_DELAY = 700;
/** Waits before the automatic retries after a failed save: 5 s, 15 s, then every 60 s. */
export const RETRY_DELAYS = [5_000, 15_000, 60_000];
/** A refused save that the same request cannot change (a 4xx other than a timeout or a rate limit): no automatic retry. */
export const finalRefusal = (e: unknown) =>
  e instanceof ApiError && e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429 && e.status !== 409;

/** Same document? The editor adds an empty paragraph after a final table, quote or image when it's clicked into. */
const same = (a: string, b: string) => a.trimEnd() === b.trimEnd();

export type SaveState = "saved" | "pending" | "saving" | "error" | "conflict";

/** `show(body)` puts a body from the server on screen and returns it as the view now holds it (the editor may normalize
 *  it); only differences from that count as edits. It's read through a ref, so it may change between renders. */
export function useNotebookSync(notebook: Notebook, show: (body: string) => string) {
  const qc = useQueryClient();
  const members = useMembers(notebook.workspace_id);
  const serverRefs = useNotebookRefs(notebook.id).data ?? notebook.refs;
  const showRef = useRef(show);
  showRef.current = show;
  // Where this tab keeps text that it could not save (lib/notebookStash.ts): per person, workspace and notebook.
  const user = useMe().data?.user.id ?? null;
  const stash = useRef<StashKey>({ user, workspace: notebook.workspace_id, notebook: notebook.id });
  stash.current = { user, workspace: notebook.workspace_id, notebook: notebook.id };

  // What the view is based on (the server's body and version), that body as the view holds it, the latest Markdown,
  // and whether that's unsaved.
  const base = useRef({ version: notebook.version, body: notebook.body });
  const loaded = useRef(notebook.body);
  const latest = useRef(notebook.body);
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
  // Text that an earlier view of this notebook could not save (a different text than the server's).
  const takeUnsaved = (): Unsaved | null => {
    const u = readUnsaved(stash.current);
    if (u && same(u.body, notebook.body)) { dropUnsaved(stash.current); return null; }
    return u;
  };
  const [unsaved, setUnsaved] = useState<Unsaved | null>(takeUnsaved);
  // `/me` can arrive after the first render: look again when the person is known.
  useEffect(() => { if (user && !unsaved) setUnsaved(takeUnsaved()); }, [user, notebook.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const [uploads, setUploads] = useState(0);
  const [learned, setLearned] = useState<Partial<NotebookRefs>>({});
  // Bumped after each save so a remote version that arrived meanwhile gets looked at again.
  const [saves, setSaves] = useState(0);

  const save = useCallback(async () => {
    window.clearTimeout(timer.current);
    if (inFlight.current || !dirty.current) return;
    const body = latest.current;
    if (same(body, loaded.current)) {
      dirty.current = false;
      if (mounted.current) setState("saved"); else dropUnsaved(stash.current);
      return;
    }
    inFlight.current = true;
    if (mounted.current) setState("saving");
    let ok = false;
    try {
      // Too large for the database: refused here, with no automatic retry (finalRefusal), and the text stays.
      const tooLarge = notebookTooLarge(body);
      if (tooLarge) throw new ApiError(413, tooLarge);
      const res = await api.patch<Notebook>(`/notebooks/${notebook.id}`, { body, version: base.current.version });
      ok = true;
      failures.current = 0;
      refusedRef.current = false;
      if (mounted.current) setRefused(null);
      base.current = { version: res.version, body: res.body };
      loaded.current = body;
      dirty.current = !same(latest.current, body);
      qc.setQueryData<Notebook>(["notebook", notebook.id], res);
      qc.setQueryData(["notebook-refs", notebook.id], res.refs);
      if (mounted.current) setState(dirty.current ? "pending" : "saved");
      else if (!dirty.current) dropUnsaved(stash.current);
    } catch (e) {
      failures.current += 1;
      refusedRef.current = finalRefusal(e);
      if (mounted.current) setRefused(refusedRef.current ? errorMessage(e) : null);
      const conflict = e instanceof ApiError && e.status === 409;
      if (mounted.current) setState(conflict ? "conflict" : "error");
      if (conflict) qc.invalidateQueries({ queryKey: ["notebook", notebook.id] });
    } finally {
      inFlight.current = false;
      if (mounted.current) setSaves((n) => n + 1);
    }
    // The view closed while this save ran, and the person typed more before that: no effect schedules the next save
    // now, so send it here. After a failure the text stays in the tab's storage (written at the unmount).
    if (ok && !mounted.current && dirty.current) void save();
  }, [notebook.id, qc]);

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
  const load = useCallback((body: string) => onLoaded(showRef.current(body)), [onLoaded]);

  // A newer version from someone else: load it when nothing here is unsaved, otherwise let the person choose.
  useEffect(() => {
    if (inFlight.current || notebook.version <= base.current.version) return;
    if (!dirty.current) {
      base.current = { version: notebook.version, body: notebook.body };
      load(notebook.body);
    } else {
      setState("conflict");
    }
  }, [notebook.version, notebook.body, saves, load]);

  // Unmounting saves what's pending; closing the tab with unsaved changes asks first. Unsaved text also goes into the
  // tab's storage until a save took it: a conflict (which a save would only refuse), a failed save, or a reload.
  useEffect(() => {
    mounted.current = true;
    const warn = (e: BeforeUnloadEvent) => {
      if (!dirty.current) return;
      writeUnsaved(stash.current, latest.current);
      e.preventDefault();
    };
    window.addEventListener("beforeunload", warn);
    return () => {
      window.removeEventListener("beforeunload", warn);
      mounted.current = false;
      if (!dirty.current || same(latest.current, loaded.current)) return;
      writeUnsaved(stash.current, latest.current);
      if (stateRef.current !== "conflict") void save();
    };
  }, [save, notebook.id]);

  const loadTheirs = () => {
    base.current = { version: notebook.version, body: notebook.body };
    load(notebook.body);
    dirty.current = false;
    setState("saved");
  };
  const keepMine = () => {
    base.current = { ...base.current, version: notebook.version };
    dirty.current = true;
    setState("pending");
  };
  const retry = () => { dirty.current = true; void save(); };
  /** Put the text of an earlier view on screen and save it over the current version, as "Keep mine" does. */
  const restoreUnsaved = () => {
    if (!unsaved) return;
    latest.current = showRef.current(unsaved.body);
    base.current = { ...base.current, version: notebook.version };
    dirty.current = !same(latest.current, loaded.current);
    dropUnsaved(stash.current);
    setUnsaved(null);
    setState(dirty.current ? "pending" : "saved");
  };
  const discardUnsaved = () => { dropUnsaved(stash.current); setUnsaved(null); };

  // References inserted here show their titles before the save brings the server's.
  const refs = useMemo(() => mergeRefs(learned, serverRefs) as NotebookRefs, [learned, serverRefs]);
  const learn = useCallback((r: Partial<NotebookRefs>) => setLearned((l) => mergeRefs(l, r)), []);
  const onUploading = useCallback((n: number) => setUploads((u) => u + n), []);

  const editorName = members.data?.find((m) => m.id === notebook.updated_by)?.name;
  const status = uploads > 0 ? "Uploading…" : {
    saved: `Edited ${timeAgo(notebook.updated_at)}${editorName ? ` by ${editorName}` : ""}`,
    pending: "Unsaved changes", saving: "Saving…", error: refused ? `Couldn't save: ${refused}` : "Couldn't save", conflict: "Changed elsewhere",
  }[state];

  return {
    state, status, editorName, refs, learn, onUploading, onChange, onLoaded, loadTheirs, keepMine, retry,
    unsaved, restoreUnsaved, discardUnsaved,
    /** The latest Markdown and whether it's unsaved (for views that switch between editors). */
    latest, dirty,
  };
}

const REF_KINDS = ["rows", "boards", "notebooks", "panes", "files", "users"] as const;
/** `b` over `a`, kind by kind. */
const mergeRefs = (a: Partial<NotebookRefs>, b: Partial<NotebookRefs>): Partial<NotebookRefs> =>
  Object.fromEntries(REF_KINDS.map((k) => [k, { ...a[k], ...b[k] }]));
