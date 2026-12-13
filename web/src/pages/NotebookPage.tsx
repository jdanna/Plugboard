import { DotsHorizontalIcon, LockClosedIcon } from "@radix-ui/react-icons";
import { useQueryClient } from "@tanstack/react-query";
import { Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router";
import { useRowParam } from "../board/context";
import { RowPanel } from "../board/lazy";
import { ActionMenu, WithContextMenu } from "../components/ui/menu";
import { Skeleton, TitleSkeleton } from "../components/ui/primitives";
import { useFollowWorkspace, useWorkspace } from "../layout/workspace";
import { api } from "../lib/api";
import { textareaTabKeys } from "../lib/indent";
import { useOpenedOnce } from "../lib/lazy";
import { PHONE, useMediaQuery } from "../lib/media";
import { useApiAction, useNotebook } from "../lib/hooks";
import { canEditRole, type Notebook } from "../lib/types";
import { useToast } from "../components/ui/toast";
import { MdiIcon } from "../fields/icons";
import { readLocal, writeLocal } from "../lib/storage";
import { colorStyle, copy, cx } from "../lib/util";
import { usePageActions } from "../layout/pageActions";
import { PageTitle } from "../components/ui/PageTitle";
import { ConflictBanner, UnsavedBanner } from "../notebooks/Conflict";
import { NotebookEditor, type NotebookEditorHandle } from "../notebooks/Editor";
import { useNotebookSync } from "../notebooks/sync";
import { LoadError } from "../components/LoadError";

/** A notebook page while it loads: NotebookView's frame, so the title stays where it shows. `bare`: on a public link. */
export function NotebookLoading({ bare = false }: { bare?: boolean }) {
  return (
    <div className={cx("page notebook-page", bare && "public-page")} aria-busy="true">
      <div className="notebook-wrap"><div className="notebook-top"><div className="notebook-head"><TitleSkeleton /></div></div><Skeleton rows={8} /></div>
    </div>
  );
}

export function NotebookPage() {
  const { notebookId } = useParams();
  const nb = useNotebook(notebookId);
  const switching = useFollowWorkspace(nb.data?.workspace_id);
  // The editor keeps its own document, so it starts over only when another notebook opens.
  if (nb.isLoading || switching) return <NotebookLoading />;
  if (nb.error || !nb.data) return <LoadError page what="notebook" error={nb.error} retry={() => void nb.refetch()} />;
  return <NotebookView key={nb.data.id} notebook={nb.data} />;
}

/** `bare`: a public link's notebook (pages/PublicPage.tsx): read-only, without menus or the item panel, references not followed. */
export function NotebookView({ notebook, bare = false }: { notebook: Notebook; bare?: boolean }) {
  const ws = useWorkspace();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const run = useApiAction();
  const rowParam = useRowParam();
  const canEdit = !bare && canEditRole(ws?.role);
  const editor = useRef<NotebookEditorHandle>(null);

  // "rich" (the editor) or "markdown" (the body as text), remembered per browser. The editor stays mounted in Markdown
  // mode and takes the text back when switching.
  const [mode, setMode] = useState<"rich" | "markdown">(() => (readLocal("plugboard:notebook-mode") === "markdown" ? "markdown" : "rich"));
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const [source, setSource] = useState(notebook.body);
  const sync = useNotebookSync(notebook, (body) => {
    if (modeRef.current === "markdown") { setSource(body); return body; }
    return editor.current?.setMarkdown(body) ?? body;
  });
  const switchMode = (next: "rich" | "markdown", remember = true) => {
    if (next === mode) return;
    if (next === "markdown") {
      setSource(sync.latest.current);
    } else {
      const md = editor.current?.setMarkdown(sync.latest.current) ?? sync.latest.current;
      if (sync.dirty.current) sync.onChange(md); else sync.onLoaded(md);
    }
    setMode(next);
    if (remember) writeLocal("plugboard:notebook-mode", next);
  };
  // Phones have no Editor/Markdown switch: always the editor, leaving the choice this browser remembers alone.
  const phone = useMediaQuery(PHONE);
  useEffect(() => { if (phone && mode === "markdown") switchMode("rich", false); }, [phone]); // eslint-disable-line react-hooks/exhaustive-deps
  /** The editor reports what it loaded; in Markdown mode the text shown is the server's own, so that stays the baseline. */
  const onEditorLoaded = useCallback((md: string) => { if (modeRef.current === "rich") sync.onLoaded(md); }, [sync.onLoaded]);
  const editSource = (text: string) => {
    setSource(text);
    sync.onChange(text);
  };

  // The header and the formatting toolbar stay pinned while the document scrolls; the editor renders its toolbar here.
  const [toolbarSlot, setToolbarSlot] = useState<HTMLDivElement | null>(null);
  const rowPanelUsed = useOpenedOnce(!bare && !!rowParam.rowId);
  const openBoard = useCallback((id: string) => { if (!bare) navigate(`/boards/${id}`); }, [navigate, bare]);
  const openRow = useCallback((id: string) => { if (!bare) rowParam.openRow(id); }, [rowParam.openRow, bare]); // eslint-disable-line react-hooks/exhaustive-deps
  const rename = (name: string) => run(() => api.patch<Notebook>(`/notebooks/${notebook.id}`, { name }).then((res) => qc.setQueryData(["notebook", notebook.id], res)),
    { failed: "Couldn't rename notebook", invalidate: [["notebooks", ws?.id]] });

  return (
    <div className={cx("page notebook-page", bare && "public-page")} style={colorStyle(notebook.color, "--tile")}>
      <div className="notebook-wrap">
        <div className="notebook-top">
          <NotebookMenus notebook={notebook} canEdit={canEdit} bare={bare}>
            <div className="notebook-head">
              <PageTitle value={notebook.name} canEdit={canEdit} onSave={rename} />
              {notebook.visibility === "private" && <span className="private-badge" title="Only you can see this notebook"><LockClosedIcon /> Private</span>}
              <div className="notebook-controls">
                {!phone && <div className="notebook-mode" role="group" aria-label="View">
                  <button className={cx("btn ghost sm", mode === "rich" && "active")} aria-pressed={mode === "rich"} onClick={() => switchMode("rich")}
                    title="Edit as formatted text"><MdiIcon name="format-text" /> Editor</button>
                  <button className={cx("btn ghost sm", mode === "markdown" && "active")} aria-pressed={mode === "markdown"} onClick={() => switchMode("markdown")}
                    title="View and edit the Markdown"><MdiIcon name="language-markdown-outline" /> Markdown</button>
                </div>}
                {!bare && <NotebookMenus notebook={notebook} canEdit={canEdit} button />}
              </div>
            </div>
          </NotebookMenus>
          {sync.state === "conflict" && <ConflictBanner who={sync.editorName} onTheirs={sync.loadTheirs} onMine={sync.keepMine} />}
          {canEdit && sync.unsaved && <UnsavedBanner at={sync.unsaved.at} onRestore={sync.restoreUnsaved} onDiscard={sync.discardUnsaved} />}
          <div ref={setToolbarSlot} hidden={mode === "markdown"} />
        </div>
        {ws && (
          <div hidden={mode === "markdown"}>
            <NotebookEditor ref={editor} initial={notebook.body} refs={sync.refs} canEdit={canEdit} workspaceId={ws.id}
              onChange={sync.onChange} onLoaded={onEditorLoaded} onLearn={sync.learn} onUploading={sync.onUploading}
              openRow={openRow} openBoard={openBoard} toolbarSlot={toolbarSlot ?? null} />
          </div>
        )}
        {mode === "markdown" && <MarkdownSource value={source} onChange={editSource} readOnly={!canEdit} />}
        {/* Pinned below the document so its changing text never reflows the header. */}
        <div className="notebook-foot">
          <div className={`notebook-status-dock ${sync.state}`}>
            <span className={`notebook-status ${sync.state}`} aria-live="polite">{sync.status}</span>
            {sync.state === "error" && <button className="btn sm" onClick={sync.retry}>Retry</button>}
          </div>
        </div>
      </div>
      {rowPanelUsed && (
        <Suspense fallback={null}>
          <RowPanel rowId={rowParam.rowId} tab={rowParam.tab} openRow={rowParam.openRow} onClose={rowParam.close} />
        </Suspense>
      )}
    </div>
  );
}

/** The notebook's menu: on its header (right-click), or as the "…" button. None on a public link (`bare`). */
function NotebookMenus({ notebook, canEdit, bare, button, children }: {
  notebook: Notebook; canEdit: boolean; bare?: boolean; button?: boolean; children?: React.ReactNode;
}) {
  if (bare) return <>{children}</>;
  return <NotebookMenusInner notebook={notebook} canEdit={canEdit} button={button}>{children}</NotebookMenusInner>;
}

function NotebookMenusInner({ notebook, canEdit, button, children }: { notebook: Notebook; canEdit: boolean; button?: boolean; children?: React.ReactNode }) {
  const ws = useWorkspace();
  const actions = usePageActions("notebook", ws?.id);
  if (button) {
    return (
      <ActionMenu items={actions.menu(notebook, canEdit)} align="end">
        <button className="btn ghost icon" aria-label="Notebook options"><DotsHorizontalIcon /></button>
      </ActionMenu>
    );
  }
  return <WithContextMenu items={() => actions.menu(notebook, canEdit)}>{children}</WithContextMenu>;
}

/** The body as plain Markdown, growing with its text. References and files appear as their {{row:…}}-style tokens. */
function MarkdownSource({ value, onChange, readOnly }: { value: string; onChange: (v: string) => void; readOnly: boolean }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const toast = useToast();
  useLayoutEffect(() => {
    const t = ref.current;
    if (!t) return;
    // Measuring needs height:auto for a moment; keep the page where it is meanwhile.
    const page = t.closest(".page");
    const top = page?.scrollTop ?? 0;
    t.style.height = "auto";
    t.style.height = `${t.scrollHeight + 2}px`;
    if (page) page.scrollTop = top;
  }, [value]);
  return (
    <div className="notebook-source-wrap">
      <button className="btn sm notebook-source-copy" onClick={() => copy(value).then(() => toast.info("Markdown copied"))}>
        <MdiIcon name="content-copy" size={14} /> Copy
      </button>
      <textarea ref={ref} className="notebook-source" value={value} readOnly={readOnly} spellCheck={false} aria-label="Markdown"
        aria-description={readOnly ? undefined : "Press Escape, then Tab, to leave the text"} onKeyDown={textareaTabKeys} onChange={(e) => onChange(e.target.value)} />
    </div>
  );
}
