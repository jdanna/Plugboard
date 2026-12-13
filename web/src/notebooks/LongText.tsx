/** Long text cells as Markdown, through the notebook editor: the item panel's rendered box (`LongTextBox`) and the near
 *  full-screen editor that cells and the box open (`LongTextDialog`). The same references, images and files as notebooks;
 *  their titles come from `POST /workspaces/{id}/refs` for the reader. A lazy chunk (fields/editors.tsx `lazyNamed`), so
 *  TipTap stays out of the shell and the grid. */
import { Dialog } from "radix-ui";
import { useCallback, useMemo, useRef, useState, type SyntheticEvent } from "react";
import { useNavigate } from "react-router";
import { useRowParam } from "../board/context";
import { MdiIcon } from "../fields/icons";
import { textareaTabKeys } from "../lib/indent";
import { PHONE, useMediaQuery } from "../lib/media";
import { NO_REFS, useTextRefs } from "../lib/refs";
import { readLocal, writeLocal } from "../lib/storage";
import type { NotebookRefs } from "../lib/types";
import { cx, isEnter } from "../lib/util";
import { NotebookEditor, PLACEHOLDER, type NotebookEditorHandle } from "./Editor";
import { ConflictBanner } from "./Conflict";
import { TooLargeBanner } from "../components/TooLargeBanner";

const MODE_KEY = "plugboard:notebook-mode";
const same = (a: string, b: string) => a.trimEnd() === b.trimEnd();
const noop = () => {};

const merge = (a: NotebookRefs, b: Partial<NotebookRefs>): NotebookRefs => ({
  rows: { ...a.rows, ...b.rows }, boards: { ...a.boards, ...b.boards }, notebooks: { ...a.notebooks, ...b.notebooks },
  panes: { ...a.panes, ...b.panes }, files: { ...a.files, ...b.files },
  users: { ...a.users, ...b.users },
});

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
        <NotebookEditor key={value} initial={value} refs={refs} canEdit={false} workspaceId={workspaceId} breaks toolbarSlot={null}
          onChange={noop} onLoaded={noop} onLearn={noop} onUploading={noop} openRow={openRow} openBoard={openBoard} />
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
  const refs = useMemo(() => merge(serverRefs, learned), [serverRefs, learned]);
  const learn = useCallback((r: Partial<NotebookRefs>) => setLearned((l) => merge(merge(NO_REFS, l), r)), []);
  const [uploads, setUploads] = useState(0);
  const onUploading = useCallback((n: number) => setUploads((u) => u + n), []);

  const editor = useRef<NotebookEditorHandle>(null);
  // What the editor made of the value (loading can normalize it), and the latest text; only differences count as edits.
  const loaded = useRef(value);
  const latest = useRef(value);
  const onLoaded = useCallback((md: string) => { loaded.current = md; latest.current = md; }, []);
  const onChange = useCallback((md: string) => { latest.current = md; }, []);

  const phone = useMediaQuery(PHONE);
  const [mode, setMode] = useState<"rich" | "markdown">(() => (!phone && readLocal(MODE_KEY) === "markdown" ? "markdown" : "rich"));
  const [source, setSource] = useState(value);
  const switchMode = (next: "rich" | "markdown") => {
    if (next === mode) return;
    if (next === "markdown") setSource(latest.current);
    else latest.current = editor.current?.setMarkdown(source) ?? source;
    setMode(next);
    writeLocal(MODE_KEY, next);
  };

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
        {canEdit && !phone && (
          <div className="notebook-mode" role="group" aria-label="View">
            <button className={cx("btn ghost sm", mode === "rich" && "active")} aria-pressed={mode === "rich"} onClick={() => switchMode("rich")}
              title="Edit as formatted text"><MdiIcon name="format-text" /> Editor</button>
            <button className={cx("btn ghost sm", mode === "markdown" && "active")} aria-pressed={mode === "markdown"} onClick={() => switchMode("markdown")}
              title="View and edit the Markdown"><MdiIcon name="language-markdown-outline" /> Markdown</button>
          </div>
        )}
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
