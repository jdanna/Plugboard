/** Keeping one open notebook in step with the server: versioned saves (the save loop is lib/autosave.ts), live changes
 *  from others, conflicts, and text kept in the tab when it could not be saved.
 *  Shared by the notebook page and notebook widgets. No editor imports, so callers decide what shows the body. */
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../lib/api";
import { saveStatus, same, useAutosave } from "../lib/autosave";
import { useMe, useMembers, useNotebookRefs } from "../lib/hooks";
import type { Notebook, NotebookRefs } from "../lib/types";
import { timeAgo } from "../lib/util";
import { dropUnsaved, readUnsaved, writeUnsaved, type StashKey, type Unsaved } from "../lib/notebookStash";
import { mergeRefs } from "../lib/refs";
import { notebookTooLarge } from "../lib/valueSize";

export { RETRY_DELAYS, finalRefusal, type SaveState } from "../lib/autosave";

/** `show(body)` puts a body from the server on screen and returns it as the view now holds it (the editor may normalize
 *  it); only differences from that count as edits. It's read through a ref, so it may change between renders. */
export function useNotebookSync(notebook: Notebook, show: (body: string) => string) {
  const qc = useQueryClient();
  const members = useMembers(notebook.workspace_id);
  const serverRefs = useNotebookRefs(notebook.id).data ?? notebook.refs;
  // Where this tab keeps text that it could not save (lib/notebookStash.ts): per person, workspace and notebook.
  const user = useMe().data?.user.id ?? null;
  const stash = useRef<StashKey>({ user, workspace: notebook.workspace_id, notebook: notebook.id });
  stash.current = { user, workspace: notebook.workspace_id, notebook: notebook.id };

  // What the view is based on: the server's body and version.
  const base = useRef({ version: notebook.version, body: notebook.body });
  const auto = useAutosave({
    initial: notebook.body,
    show,
    // Too large for the database: refused here, with no automatic retry, and the text stays.
    tooLarge: notebookTooLarge,
    send: async (body) => {
      const res = await api.patch<Notebook>(`/notebooks/${notebook.id}`, { body, version: base.current.version });
      base.current = { version: res.version, body: res.body };
      qc.setQueryData<Notebook>(["notebook", notebook.id], res);
      qc.setQueryData(["notebook-refs", notebook.id], res.refs);
    },
    onConflict: () => qc.invalidateQueries({ queryKey: ["notebook", notebook.id] }),
    // Unsaved text goes into the tab's storage until a save took it: a conflict (which a save would only refuse), a
    // failed save, or a reload.
    onLeave: (body) => writeUnsaved(stash.current, body),
    onSettled: () => dropUnsaved(stash.current),
  });
  const { state, refused, saves, load, latest, dirty, inFlight } = auto;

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

  // A newer version from someone else: load it when nothing here is unsaved, otherwise let the person choose.
  useEffect(() => {
    if (inFlight.current || notebook.version <= base.current.version) return;
    if (!dirty.current) {
      base.current = { version: notebook.version, body: notebook.body };
      load(notebook.body);
    } else {
      auto.conflict();
    }
  }, [notebook.version, notebook.body, saves, load]); // eslint-disable-line react-hooks/exhaustive-deps

  const loadTheirs = () => {
    base.current = { version: notebook.version, body: notebook.body };
    auto.loadTheirs(notebook.body);
  };
  const keepMine = () => {
    base.current = { ...base.current, version: notebook.version };
    auto.keepMine();
  };
  /** Put the text of an earlier view on screen and save it over the current version, as "Keep mine" does. */
  const restoreUnsaved = () => {
    if (!unsaved) return;
    base.current = { ...base.current, version: notebook.version };
    auto.restore(unsaved.body);
    dropUnsaved(stash.current);
    setUnsaved(null);
  };
  const discardUnsaved = () => { dropUnsaved(stash.current); setUnsaved(null); };

  // References inserted here show their titles before the save brings the server's.
  const refs = useMemo(() => mergeRefs(learned, serverRefs), [learned, serverRefs]);
  const learn = useCallback((r: Partial<NotebookRefs>) => setLearned((l) => mergeRefs(l, r)), []);
  const onUploading = useCallback((n: number) => setUploads((u) => u + n), []);

  const editorName = members.data?.find((m) => m.id === notebook.updated_by)?.name;
  const status = uploads > 0 ? "Uploading…"
    : saveStatus(state, refused, `Edited ${timeAgo(notebook.updated_at)}${editorName ? ` by ${editorName}` : ""}`);

  return {
    state, status, editorName, refs, learn, onUploading, onChange: auto.onChange, onLoaded: auto.onLoaded, loadTheirs, keepMine,
    retry: auto.retry, unsaved, restoreUnsaved, discardUnsaved,
    /** The latest Markdown and whether it's unsaved (for views that switch between editors). */
    latest, dirty,
  };
}
