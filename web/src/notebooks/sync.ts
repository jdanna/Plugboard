/** Keeping one open notebook in step with the server: debounced versioned saves, live changes from others, conflicts.
 *  Shared by the notebook page and notebook widgets. No editor imports, so callers decide what shows the body. */
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiError, api } from "../lib/api";
import { useMembers, useNotebookRefs } from "../lib/hooks";
import type { Notebook, NotebookRefs } from "../lib/types";
import { timeAgo } from "../lib/util";

const SAVE_DELAY = 700;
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

  // What the view is based on (the server's body and version), that body as the view holds it, the latest Markdown,
  // and whether that's unsaved.
  const base = useRef({ version: notebook.version, body: notebook.body });
  const loaded = useRef(notebook.body);
  const latest = useRef(notebook.body);
  const dirty = useRef(false);
  const inFlight = useRef(false);
  const timer = useRef<number | undefined>(undefined);
  const [state, setState] = useState<SaveState>("saved");
  const [uploads, setUploads] = useState(0);
  const [learned, setLearned] = useState<Partial<NotebookRefs>>({});
  // Bumped after each save so a remote version that arrived meanwhile gets looked at again.
  const [saves, setSaves] = useState(0);

  const save = useCallback(async () => {
    window.clearTimeout(timer.current);
    if (inFlight.current || !dirty.current) return;
    const body = latest.current;
    if (same(body, loaded.current)) { dirty.current = false; setState("saved"); return; }
    inFlight.current = true;
    setState("saving");
    try {
      const res = await api.patch<Notebook>(`/notebooks/${notebook.id}`, { body, version: base.current.version });
      base.current = { version: res.version, body: res.body };
      loaded.current = body;
      dirty.current = !same(latest.current, body);
      qc.setQueryData<Notebook>(["notebook", notebook.id], res);
      qc.setQueryData(["notebook-refs", notebook.id], res.refs);
      setState(dirty.current ? "pending" : "saved");
    } catch (e) {
      setState(e instanceof ApiError && e.status === 409 ? "conflict" : "error");
      if (e instanceof ApiError && e.status === 409) qc.invalidateQueries({ queryKey: ["notebook", notebook.id] });
    } finally {
      inFlight.current = false;
      setSaves((n) => n + 1);
    }
  }, [notebook.id, qc]);

  // Keep saving while typing continues, and once more after a save that was overtaken by new edits.
  useEffect(() => {
    if (state === "pending" && !inFlight.current) timer.current = window.setTimeout(save, SAVE_DELAY);
    return () => window.clearTimeout(timer.current);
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

  // Unmounting saves what's pending; closing the tab with unsaved changes asks first.
  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => { if (dirty.current) e.preventDefault(); };
    window.addEventListener("beforeunload", warn);
    return () => {
      window.removeEventListener("beforeunload", warn);
      void save();
    };
  }, [save]);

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

  // References inserted here show their titles before the save brings the server's.
  const refs = useMemo(() => mergeRefs(learned, serverRefs) as NotebookRefs, [learned, serverRefs]);
  const learn = useCallback((r: Partial<NotebookRefs>) => setLearned((l) => mergeRefs(l, r)), []);
  const onUploading = useCallback((n: number) => setUploads((u) => u + n), []);

  const editorName = members.data?.find((m) => m.id === notebook.updated_by)?.name;
  const status = uploads > 0 ? "Uploading…" : {
    saved: `Edited ${timeAgo(notebook.updated_at)}${editorName ? ` by ${editorName}` : ""}`,
    pending: "Unsaved changes", saving: "Saving…", error: "Couldn't save", conflict: "Changed elsewhere",
  }[state];

  return {
    state, status, editorName, refs, learn, onUploading, onChange, onLoaded, loadTheirs, keepMine, retry,
    /** The latest Markdown and whether it's unsaved (for views that switch between editors). */
    latest, dirty,
  };
}

const REF_KINDS = ["rows", "boards", "notebooks", "panes", "files", "users"] as const;
/** `b` over `a`, kind by kind. */
const mergeRefs = (a: Partial<NotebookRefs>, b: Partial<NotebookRefs>): Partial<NotebookRefs> =>
  Object.fromEntries(REF_KINDS.map((k) => [k, { ...a[k], ...b[k] }]));
