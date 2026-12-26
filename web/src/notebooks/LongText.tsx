/** Long text cells as Markdown, through the notebook editor: the item panel's rendered box (`LongTextBox`) and the near
 *  full-screen editor that cells and the box open (`LongTextDialog`). The same references, images and files as notebooks;
 *  their titles come from `POST /workspaces/{id}/refs` for the reader. A lazy chunk (fields/editors.tsx `lazyNamed`), so
 *  TipTap stays out of the shell and the grid. */
import { CopyIcon, DotsHorizontalIcon, DownloadIcon } from "@radix-ui/react-icons";
import { Dialog } from "radix-ui";
import { useCallback, useMemo, useRef, useState, type SyntheticEvent } from "react";
import { useNavigate } from "react-router";
import { useRowParam } from "../board/context";
import { SaveStatus } from "../components/SaveStatus";
import { TooLargeBanner } from "../components/TooLargeBanner";
import { ActionMenu, type MenuEntry } from "../components/ui/menu";
import { useToast } from "../components/ui/toast";
import { ViewSwitch } from "../components/ui/ViewSwitch";
import { MdiIcon } from "../fields/icons";
import { isPublic } from "../lib/api";
import { saveStatus, useValueAutosave } from "../lib/autosave";
import { textareaTabKeys } from "../lib/indent";
import { PHONE, useMediaQuery } from "../lib/media";
import { mergeRefs, useTextRefs } from "../lib/refs";
import type { NotebookRefs } from "../lib/types";
import { copy, isEnter } from "../lib/util";
import { exportPdf } from "../pdf/request";
import { ConflictBanner } from "./Conflict";
import { NotebookEditor, PLACEHOLDER, ReadOnlyText, type NotebookEditorHandle } from "./Editor";
import { EDIT_MODES, rememberedMode, rememberMode, type EditMode } from "./modes";

/** Following a chip: rows open in the item panel (closing what's over it first), pages as pages. */
/** `before` runs first and may answer false to stay (the long text editor asks about a change by someone else). */
function useOpeners(before?: () => boolean) {
  const navigate = useNavigate();
  const { openRow } = useRowParam();
  const openRowFn = useCallback((id: string) => { if (before?.() !== false) openRow(id); }, [before, openRow]);
  const openBoard = useCallback((id: string) => { if (before?.() !== false) navigate(`/boards/${id}`); }, [before, navigate]);
  return { openRow: openRowFn, openBoard };
}

/** The item panel's view of a long text: rendered, scrolling past its height. Clicking anywhere but a link or a chip
 *  opens the editor (`onOpen`). */
export function LongTextBox({ value, workspaceId, onOpen, canEdit }: { value: string; workspaceId: string; onOpen: () => void; canEdit: boolean }) {
  const { refs } = useTextRefs(workspaceId, value);
  const { openRow, openBoard } = useOpeners();
  const open = (e: React.MouseEvent) => {
    if ((e.target as HTMLElement).closest("a, button, .ref-chip")) return;
    onOpen();
  };
  return (
    <div className="long-text-box" onClick={open}>
      <div className="long-text-box-scroll">
        <ReadOnlyText key={value} body={value} refs={refs} workspaceId={workspaceId} breaks openRow={openRow} openBoard={openBoard} />
      </div>
      <button type="button" className="btn ghost icon sm long-text-expand" aria-label={canEdit ? "Edit in a larger view" : "Open in a larger view"}
        title={canEdit ? "Edit" : "Open"} onClick={(e) => { e.stopPropagation(); onOpen(); }}>
        <MdiIcon name={canEdit ? "pencil-outline" : "arrow-expand"} size={15} />
      </button>
    </div>
  );
}

/** Events in the dialog bubble through React to whatever rendered it (a grid cell, whose keys and clicks mean something
 *  else); they stop here. */
const stop = (e: SyntheticEvent) => e.stopPropagation();

/** The long text editor, almost the whole screen (all of it on phones): the notebook toolbar, Editor/Markdown as on a
 *  notebook page, and the text saved as the person types, as a notebook is (lib/autosave.ts). Done, Escape, outside and
 *  ⌘/Ctrl+Enter close it and send what is still unsaved. */
export function LongTextDialog({ open, onOpenChange, title, subtitle, value, workspaceId, canEdit, onSave, tooLarge }: {
  open: boolean; onOpenChange: (open: boolean) => void; title: string; subtitle?: string | null; value: string; workspaceId: string;
  canEdit: boolean;
  /** Writes the text; resolves to `NOT_SAVED` (lib/autosave.ts) when the write failed. */
  onSave: (value: string | null) => Promise<unknown>;
  /** The warning when the edited text would be too large to save (`lib/valueSize.ts`), or null: nothing is sent. */
  tooLarge?: (text: string) => string | null;
}) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="overlay" onContextMenu={stop} />
        {open && <Body title={title} subtitle={subtitle} value={value} workspaceId={workspaceId} canEdit={canEdit} onSave={onSave}
          tooLarge={tooLarge} onClose={() => onOpenChange(false)} />}
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function Body({ title, subtitle, value, workspaceId, canEdit, onSave, tooLarge, onClose }: {
  title: string; subtitle?: string | null; value: string; workspaceId: string; canEdit: boolean;
  onSave: (value: string | null) => Promise<unknown>; tooLarge?: (text: string) => string | null; onClose: () => void;
}) {
  const { refs: serverRefs } = useTextRefs(workspaceId, value);
  const [learned, setLearned] = useState<Partial<NotebookRefs>>({});
  const refs = useMemo(() => mergeRefs(serverRefs, learned), [serverRefs, learned]);
  const learn = useCallback((r: Partial<NotebookRefs>) => setLearned((l) => mergeRefs(l, r)), []);
  const [uploads, setUploads] = useState(0);
  const onUploading = useCallback((n: number) => setUploads((u) => u + n), []);

  const editor = useRef<NotebookEditorHandle>(null);
  const phone = useMediaQuery(PHONE);
  // As on the notebook page (pages/NotebookPage.tsx): the editor stays mounted in Markdown mode and takes the text back.
  // A reader always gets the editor, which is read-only for them.
  const [mode, setMode] = useState<EditMode>(() => (phone || !canEdit ? "rich" : rememberedMode()));
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const [source, setSource] = useState(value);
  const sync = useValueAutosave({
    value, onSave, tooLarge: canEdit ? tooLarge : undefined,
    show: (body) => {
      if (modeRef.current === "markdown") { setSource(body); return body; }
      return editor.current?.setMarkdown(body) ?? body;
    },
  });
  const switchMode = (next: EditMode) => {
    if (next === mode) return;
    if (next === "markdown") {
      setSource(sync.latest.current);
    } else {
      const md = editor.current?.setMarkdown(sync.latest.current) ?? sync.latest.current;
      if (sync.dirty.current) sync.onChange(md); else sync.onLoaded(md);
    }
    setMode(next);
    rememberMode(next);
  };
  /** The editor reports what it loaded; in Markdown mode the text shown is the cell's own, so that stays the baseline. */
  const onEditorLoaded = useCallback((md: string) => { if (modeRef.current === "rich") sync.onLoaded(md); }, [sync.onLoaded]);
  const editSource = (text: string) => {
    setSource(text);
    sync.onChange(text);
  };
  /** The text as shown now, saved or not. */
  const current = () => sync.latest.current;

  const [toolbarSlot, setToolbarSlot] = useState<HTMLDivElement | null>(null);
  const done = useRef(false);
  /** Close; the unmount sends what is unsaved. False when the dialog stays open: an upload runs, someone else changed
   *  the cell (the person chooses), or the text is too large to save. */
  const close = useCallback((): boolean => {
    if (done.current) return true;
    if (uploads > 0 || sync.state === "conflict" || sync.refused) return false;
    // Too large: the save shows the warning, and the dialog and the text stay open.
    if (sync.dirty.current && tooLarge?.(sync.latest.current)) { sync.retry(); return false; }
    done.current = true;
    onClose();
    return true;
  }, [uploads, sync, tooLarge, onClose]);
  const discard = () => { sync.discard(); done.current = true; onClose(); };
  const { openRow, openBoard } = useOpeners(close);
  const toast = useToast();
  // The item's name heads the PDF and the column's name stands under it; a cell outside an item has only the column's.
  const menu: MenuEntry[] = [
    !isPublic() && { label: "Export PDF", icon: <DownloadIcon />, onSelect: () => exportPdf({
      kind: "long_text", name: subtitle ? `${subtitle} – ${title}` : title, title: subtitle || title, subtitle: subtitle ? title : undefined,
      text: current(), workspaceId,
    }) },
    { label: "Copy Markdown", icon: <CopyIcon />, onSelect: () => void copy(current()).then(() => toast.info("Markdown copied"), (e) => toast.error("Couldn't copy the Markdown", e)) },
  ];

  return (
    <Dialog.Content className="dialog long-text-dialog" aria-describedby={undefined}
      onEscapeKeyDown={(e) => {
        e.preventDefault();
        close();
      }}
      onPointerDownOutside={(e) => {
        e.preventDefault();
        // The @ picker is mounted on the page's body, outside the dialog.
        if (!(e.target as HTMLElement | null)?.closest?.(".ref-picker")) close();
      }}
      onInteractOutside={(e) => e.preventDefault()}
      onKeyDown={(e) => {
        stop(e);
        if (isEnter(e) && (e.metaKey || e.ctrlKey)) { e.preventDefault(); close(); }
      }}
      onClick={stop} onPointerDown={stop} onMouseDown={stop} onDoubleClick={stop} onContextMenu={stop} onDragStart={stop}>
      <div className="long-text-head">
        <div className="long-text-title">
          <Dialog.Title className="dialog-title">{title}</Dialog.Title>
          {subtitle && <div className="long-text-sub truncate">{subtitle}</div>}
        </div>
        {canEdit && !phone && <ViewSwitch options={EDIT_MODES} value={mode} onChange={switchMode} />}
        <ActionMenu items={menu} align="end">
          <button type="button" className="btn ghost icon sm" aria-label="Long text options" title="More"><DotsHorizontalIcon /></button>
        </ActionMenu>
        <button className="btn primary sm" onClick={() => close()} disabled={uploads > 0}>{uploads > 0 ? "Uploading…" : canEdit ? "Done" : "Close"}</button>
      </div>
      {sync.refused && <TooLargeBanner text={sync.refused} onDiscard={discard} />}
      {sync.state === "conflict" && <ConflictBanner who={undefined} theirs="Keep theirs" onTheirs={sync.loadTheirs} onMine={sync.keepMine} />}
      {canEdit && <div ref={setToolbarSlot} className="long-text-toolbar" hidden={mode === "markdown"} />}
      <div className="long-text-scroll">
        <div hidden={mode === "markdown"}>
            <NotebookEditor ref={editor} initial={value} refs={refs} canEdit={canEdit} workspaceId={workspaceId} breaks autoFocus
              placeholder={PLACEHOLDER} toolbarSlot={canEdit ? toolbarSlot : null}
              onChange={sync.onChange} onLoaded={onEditorLoaded} onLearn={learn} onUploading={onUploading} openRow={openRow} openBoard={openBoard} />
        </div>
        {mode === "markdown" && (
          <textarea className="notebook-source long-text-source" value={source} spellCheck={false} aria-label="Markdown" autoFocus
            onChange={(e) => editSource(e.target.value)} onKeyDown={canEdit ? textareaTabKeys : undefined} />
        )}
      </div>
      {canEdit && (
        <div className="long-text-foot hint">
          <SaveStatus state={sync.state} onRetry={sync.retry}
            text={uploads > 0 ? "Uploading…" : saveStatus(sync.state, sync.refused, sync.saves > 0 ? "Saved" : "Saves as you type")} />
          {!phone && <span className="long-text-keys">Close with <span className="kbd">⌘/Ctrl</span> + <span className="kbd">Enter</span></span>}
        </div>
      )}
    </Dialog.Content>
  );
}
