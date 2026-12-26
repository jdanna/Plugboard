/** Long text cells whose content is HTML (`config.html`): the item panel's rendered box (`HtmlTextBox`) and the large
 *  view (`HtmlTextDialog`), which switches between the rendered HTML and its text.
 *  The HTML is never put into the app's own page. A sandboxed frame shows it: no scripts, no forms, and links open in a new tab.
 *  Its page is light or dark as the app is. */
import { Dialog } from "radix-ui";
import { useCallback, useEffect, useMemo, useRef, useState, type SyntheticEvent } from "react";
import { saveStatus, useValueAutosave } from "../lib/autosave";
import { textareaTabKeys } from "../lib/indent";
import { cx, isEnter } from "../lib/util";
import { htmlDocument, LIGHT_FRAME, type FrameTheme } from "./htmlText";
import { MdiIcon } from "./icons";
import { SaveStatus } from "../components/SaveStatus";
import { TooLargeBanner } from "../components/TooLargeBanner";
import { ConflictBanner } from "../notebooks/Conflict";
import { ViewSwitch } from "../components/ui/ViewSwitch";

/** `allow-same-origin` without `allow-scripts`: the frame still runs nothing, and this page can read the content's height. */
const SANDBOX = "allow-same-origin allow-popups allow-popups-to-escape-sandbox";

/** The app's scheme as the frame's colors, read from the tokens on `<html>` (theme/engine.ts). */
function readTheme(): FrameTheme {
  if (typeof document === "undefined") return LIGHT_FRAME;
  const root = document.documentElement;
  const css = getComputedStyle(root);
  const token = (name: string) => css.getPropertyValue(name);
  return { dark: root.dataset.theme !== "light", surface: token("--surface"), text: token("--text"), link: token("--accent"), border: token("--border-strong") };
}
const sameTheme = (a: FrameTheme, b: FrameTheme) => a.dark === b.dark && a.surface === b.surface && a.text === b.text && a.link === b.link && a.border === b.border;

/** The frame's colors now, and again after the person changes the scheme (or the system changes between light and dark). */
function useFrameTheme(): FrameTheme {
  const [theme, setTheme] = useState(readTheme);
  useEffect(() => {
    const update = () => setTheme((old) => { const next = readTheme(); return sameTheme(old, next) ? old : next; });
    const mo = new MutationObserver(update);
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["style", "data-theme"] });
    return () => mo.disconnect();
  }, []);
  return theme;
}

/** The rendered HTML, on a page with the colors of the app's scheme. `fit` makes the frame as tall as its content (the box scrolls); without it the frame fills its parent
 *  and scrolls itself. */
export function HtmlFrame({ html, fit, title }: { html: string; fit?: boolean; title: string }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(72);
  const theme = useFrameTheme();
  const doc = useMemo(() => htmlDocument(html, theme), [html, theme]);
  const measure = useCallback(() => {
    const h = frame.current?.contentDocument?.documentElement?.scrollHeight;
    if (h) setHeight(Math.min(h, 4000));
  }, []);
  useEffect(() => {
    const el = frame.current;
    if (!fit || !el || typeof ResizeObserver === "undefined") return;
    // A new width wraps the text again.
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [fit, measure]);
  return <iframe ref={frame} className={cx("html-frame", fit && "fit")} title={title} sandbox={SANDBOX} referrerPolicy="no-referrer"
    srcDoc={doc} style={fit ? { height } : undefined} onLoad={fit ? measure : undefined} />;
}

/** The item panel's view: the rendered HTML, scrolling past the box's height. A click anywhere opens the large view,
 *  where links work. */
export function HtmlTextBox({ value, onOpen, canEdit }: { value: string; onOpen: () => void; canEdit: boolean }) {
  return (
    <div className="long-text-box html-text-box" onClick={onOpen}>
      <div className="long-text-box-scroll">
        <div className="html-frame-wrap">
          <HtmlFrame html={value} fit title="Rendered HTML" />
          <div className="html-frame-cover" />
        </div>
      </div>
      <button type="button" className="btn ghost icon sm long-text-expand" aria-label={canEdit ? "Edit in a larger view" : "Open in a larger view"}
        title={canEdit ? "Edit" : "Open"} onClick={(e) => { e.stopPropagation(); onOpen(); }}>
        <MdiIcon name={canEdit ? "pencil-outline" : "arrow-expand"} size={15} />
      </button>
    </div>
  );
}

/** Events in the dialog bubble through React to whatever rendered it (a grid cell); they stop here. */
const stop = (e: SyntheticEvent) => e.stopPropagation();
export function HtmlTextDialog({ open, onOpenChange, title, subtitle, value, canEdit, onSave, tooLarge }: {
  open: boolean; onOpenChange: (open: boolean) => void; title: string; subtitle?: string | null; value: string; canEdit: boolean;
  /** Writes the text; resolves to `NOT_SAVED` (lib/autosave.ts) when the write failed. */
  onSave: (value: string | null) => Promise<unknown>;
  /** The warning when the edited text would be too large to save (`lib/valueSize.ts`), or null: nothing is sent. */
  tooLarge?: (text: string) => string | null;
}) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="overlay" onContextMenu={stop} />
        {open && <Body title={title} subtitle={subtitle} value={value} canEdit={canEdit} onSave={onSave} tooLarge={tooLarge} onClose={() => onOpenChange(false)} />}
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/** "HTML" shows the content rendered. "Text" shows the HTML itself, and an editor changes it there. An empty cell opens
 *  on the text for an editor. The text is saved as the person types, as a notebook is (lib/autosave.ts); Done, Escape,
 *  outside and ⌘/Ctrl+Enter close it and send what is still unsaved. */
function Body({ title, subtitle, value, canEdit, onSave, tooLarge, onClose }: {
  title: string; subtitle?: string | null; value: string; canEdit: boolean; onSave: (value: string | null) => Promise<unknown>;
  tooLarge?: (text: string) => string | null; onClose: () => void;
}) {
  const [mode, setMode] = useState<"html" | "text">(() => (canEdit && !value.trim() ? "text" : "html"));
  const [source, setSource] = useState(value);
  const sync = useValueAutosave({ value, onSave, tooLarge: canEdit ? tooLarge : undefined, show: (body) => { setSource(body); return body; } });
  const edit = (text: string) => { setSource(text); sync.onChange(text); };
  const done = useRef(false);
  /** Close; the unmount sends what is unsaved. The dialog stays open while someone else's change waits for a choice
   *  or the text is too large to save. */
  const close = useCallback(() => {
    if (done.current || sync.state === "conflict" || sync.refused) return;
    // Too large: the save shows the warning, and the dialog and the text stay open.
    if (sync.dirty.current && tooLarge?.(sync.latest.current)) { sync.retry(); return; }
    done.current = true;
    onClose();
  }, [sync, tooLarge, onClose]);
  const discard = () => { sync.discard(); done.current = true; onClose(); };

  return (
    <Dialog.Content className="dialog long-text-dialog" aria-describedby={undefined}
      onEscapeKeyDown={(e) => { e.preventDefault(); close(); }}
      onPointerDownOutside={(e) => { e.preventDefault(); close(); }}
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
        <ViewSwitch options={[
          { value: "html", label: "HTML", icon: "language-html5", title: "Show the HTML as a page" },
          { value: "text", label: "Text", icon: "code-tags", title: canEdit ? "View and edit the HTML as text" : "View the HTML as text" },
        ]} value={mode} onChange={setMode} />
        <button className="btn primary sm" onClick={close}>{canEdit ? "Done" : "Close"}</button>
      </div>
      {sync.refused && <TooLargeBanner text={sync.refused} onDiscard={discard} />}
      {sync.state === "conflict" && <ConflictBanner who={undefined} theirs="Keep theirs" onTheirs={sync.loadTheirs} onMine={sync.keepMine} />}
      <div className={cx("long-text-scroll", mode === "html" && "html-text-scroll")}>
        {mode === "html" ? (
          source.trim() ? <HtmlFrame html={source} title={title} /> : <div className="hint html-text-empty">Empty</div>
        ) : (
          <textarea className="notebook-source long-text-source" value={source} spellCheck={false} aria-label="HTML as text" autoFocus
            readOnly={!canEdit} onChange={(e) => edit(e.target.value)} onKeyDown={canEdit ? textareaTabKeys : undefined} />
        )}
      </div>
      {canEdit && (
        <div className="long-text-foot hint">
          <SaveStatus state={sync.state} onRetry={sync.retry} text={saveStatus(sync.state, sync.refused, sync.saves > 0 ? "Saved" : "Saves as you type")} />
          <span className="long-text-keys">{mode === "html" ? "Switch to Text to change the content · " : ""}Close with <span className="kbd">⌘/Ctrl</span> + <span className="kbd">Enter</span></span>
        </div>
      )}
    </Dialog.Content>
  );
}
