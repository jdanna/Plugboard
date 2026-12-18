/** Long text cells as Markdown, through the notebook editor: the item panel's rendered box (`LongTextBox`) and the near
 *  full-screen editor that cells and the box open (`LongTextDialog`). The same references, images and files as notebooks;
 *  their titles come from `POST /workspaces/{id}/refs` for the reader. A lazy chunk (fields/editors.tsx `lazyNamed`), so
 *  TipTap stays out of the shell and the grid. */
import { CopyIcon, DotsHorizontalIcon, DownloadIcon } from "@radix-ui/react-icons";
import { Dialog } from "radix-ui";
import { useCallback, useMemo, useRef, useState, type SyntheticEvent } from "react";
import { useNavigate } from "react-router";
import { useRowParam } from "../board/context";
import { TooLargeBanner } from "../components/TooLargeBanner";
import { ActionMenu, type MenuEntry } from "../components/ui/menu";
import { useToast } from "../components/ui/toast";
import { ViewSwitch } from "../components/ui/ViewSwitch";
import { MdiIcon } from "../fields/icons";
import { isPublic } from "../lib/api";
import { textareaTabKeys } from "../lib/indent";
import { PHONE, useMediaQuery } from "../lib/media";
import { mergeRefs, useTextRefs } from "../lib/refs";
import type { NotebookRefs } from "../lib/types";
import { copy, isEnter } from "../lib/util";
import { exportPdf } from "../pdf/request";
import { ConflictBanner } from "./Conflict";
import { NotebookEditor, PLACEHOLDER, ReadOnlyText, type NotebookEditorHandle } from "./Editor";
import { EDIT_MODES, rememberedMode, rememberMode, type EditMode } from "./modes";

const same = (a: string, b: string) => a.trimEnd() === b.trimEnd();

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
 *  notebook page, and the text saved when it closes (Done, Escape, outside, ⌘/Ctrl+Enter). */
export function LongTextDialog({ open, onOpenChange, title, subtitle, value, workspaceId, canEdit, onSave, tooLarge }: {
  open: boolean; onOpenChange: (open: boolean) => void; title: string; subtitle?: string | null; value: string; workspaceId: string;
  canEdit: boolean; onSave: (value: string | null) => void;
  /** The warning when the edited text would be too large to save (`lib/valueSize.ts`), or null: the dialog stays open. */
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
  title: string; subtitle?: string | null; value: string; workspaceId: string; canEdit: boolean; onSave: (value: string | null) => void;
  tooLarge?: (text: string) => string | null; onClose: () => void;
}) {
  const { refs: serverRefs } = useTextRefs(workspaceId, value);
  const [learned, setLearned] = useState<Partial<NotebookRefs>>({});
  const refs = useMemo(() => mergeRefs(serverRefs, learned), [serverRefs, learned]);
  const learn = useCallback((r: Partial<NotebookRefs>) => setLearned((l) => mergeRefs(l, r)), []);
  const [uploads, setUploads] = useState(0);
  const onUploading = useCallback((n: number) => setUploads((u) => u + n), []);

  const editor = useRef<NotebookEditorHandle>(null);
  // What the editor made of the value (loading can normalize it), and the latest text; only differences count as edits.
  const loaded = useRef(value);
  const latest = useRef(value);
  const onLoaded = useCallback((md: string) => { loaded.current = md; latest.current = md; }, []);
  const onChange = useCallback((md: string) => { latest.current = md; }, []);

  const phone = useMediaQuery(PHONE);
  const [mode, setMode] = useState<EditMode>(() => (phone ? "rich" : rememberedMode()));
  const [source, setSource] = useState(value);
  const switchMode = (next: EditMode) => {
    if (next === mode) return;
    if (next === "markdown") setSource(latest.current);
    else latest.current = editor.current?.setMarkdown(source) ?? source;
    setMode(next);
    rememberMode(next);
  };
  /** The text as shown now, saved or not. */
  const current = () => (mode === "markdown" ? source : latest.current);

  const [toolbarSlot, setToolbarSlot] = useState<HTMLDivElement | null>(null);
  const done = useRef(false);
  // The cell's value when the editor opened. `value` follows the cell, so a change by someone else shows here.
  const opened = useRef(value);
  const [clash, setClash] = useState(false);
  const [tooBig, setTooBig] = useState<string | null>(null);
  const finish = useCallback((save: boolean) => {
    if (done.current) return;
    done.current = true;
    const text = mode === "markdown" ? source : latest.current;
    if (save) onSave(text.trim() ? text.trimEnd() : null);
    onClose();
  }, [mode, source, onSave, onClose]);
  /** Close, saving an edit. False when the dialog stays open (an upload runs, or the person must choose). */
  const close = useCallback((): boolean => {
    if (done.current) return true;
    if (uploads > 0) return false;
    const text = mode === "markdown" ? source : latest.current;
    const edited = canEdit && !same(text, value) && !same(text, loaded.current);
    // Someone else changed the cell while this editor was open: saving would remove their change, so ask first.
    if (edited && !same(value, opened.current)) { setClash(true); return false; }
    // Too large to save: keep the dialog and the text open, and say why.
    const big = edited ? tooLarge?.(text) ?? null : null;
    setTooBig(big);
    if (big) return false;
    finish(edited);
    return true;
  }, [uploads, mode, source, canEdit, value, finish, tooLarge]);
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
      {tooBig && <TooLargeBanner text={tooBig} onDiscard={() => finish(false)} />}
      {clash && <ConflictBanner who={undefined} theirs="Keep theirs" onTheirs={() => finish(false)} onMine={() => finish(true)} />}
      {canEdit && <div ref={setToolbarSlot} className="long-text-toolbar" hidden={mode === "markdown"} />}
      <div className="long-text-scroll">
        <div hidden={mode === "markdown"}>
            <NotebookEditor ref={editor} initial={value} refs={refs} canEdit={canEdit} workspaceId={workspaceId} breaks autoFocus
              placeholder={PLACEHOLDER} toolbarSlot={canEdit ? toolbarSlot : null}
              onChange={onChange} onLoaded={onLoaded} onLearn={learn} onUploading={onUploading} openRow={openRow} openBoard={openBoard} />
        </div>
        {mode === "markdown" && (
          <textarea className="notebook-source long-text-source" value={source} spellCheck={false} aria-label="Markdown" autoFocus
            onChange={(e) => setSource(e.target.value)} onKeyDown={canEdit ? textareaTabKeys : undefined} />
        )}
      </div>
      {canEdit && !phone && <div className="long-text-foot hint">Saves when closed · <span className="kbd">⌘/Ctrl</span> + <span className="kbd">Enter</span></div>}
    </Dialog.Content>
  );
}
