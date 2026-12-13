/** Long text cells whose content is HTML (`config.html`): the item panel's rendered box (`HtmlTextBox`) and the large
 *  view (`HtmlTextDialog`), which switches between the rendered HTML and its text.
 *  The HTML is never put into the app's own page. A sandboxed frame shows it: no scripts, no forms, and links open in a new tab.
 *  Its page is light or dark as the app is. */
import { Dialog } from "radix-ui";
import { useCallback, useEffect, useMemo, useRef, useState, type SyntheticEvent } from "react";
import { textareaTabKeys } from "../lib/indent";
import { cx, isEnter } from "../lib/util";
import { htmlDocument, LIGHT_FRAME, type FrameTheme } from "./htmlText";
import { MdiIcon } from "./icons";
import { TooLargeBanner } from "../components/TooLargeBanner";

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
const same = (a: string, b: string) => a.trimEnd() === b.trimEnd();

export function HtmlTextDialog({ open, onOpenChange, title, subtitle, value, canEdit, onSave, tooLarge }: {
  open: boolean; onOpenChange: (open: boolean) => void; title: string; subtitle?: string | null; value: string; canEdit: boolean;
  onSave: (value: string | null) => void;
  /** The warning when the edited text would be too large to save (`lib/valueSize.ts`), or null: the dialog stays open. */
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
 *  on the text for an editor. The text is saved when the dialog closes (Done, Escape, outside, ⌘/Ctrl+Enter). */
function Body({ title, subtitle, value, canEdit, onSave, tooLarge, onClose }: {
  title: string; subtitle?: string | null; value: string; canEdit: boolean; onSave: (value: string | null) => void;
  tooLarge?: (text: string) => string | null; onClose: () => void;
}) {
  const [mode, setMode] = useState<"html" | "text">(() => (canEdit && !value.trim() ? "text" : "html"));
  const [source, setSource] = useState(value);
  const done = useRef(false);
  const [tooBig, setTooBig] = useState<string | null>(null);
  const finish = useCallback((save: boolean) => {
    if (done.current) return;
    done.current = true;
    if (save) onSave(source.trim() ? source.trimEnd() : null);
    onClose();
  }, [source, onSave, onClose]);
  const close = useCallback(() => {
    if (done.current) return;
    const edited = canEdit && !same(source, value);
    // Too large to save: keep the dialog and the text open, and say why.
    const big = edited ? tooLarge?.(source) ?? null : null;
    setTooBig(big);
    if (!big) finish(edited);
  }, [source, canEdit, value, tooLarge, finish]);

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
        <div className="notebook-mode" role="group" aria-label="View">
          <button className={cx("btn ghost sm", mode === "html" && "active")} aria-pressed={mode === "html"} onClick={() => setMode("html")}
            title="Show the HTML as a page"><MdiIcon name="language-html5" /> HTML</button>
          <button className={cx("btn ghost sm", mode === "text" && "active")} aria-pressed={mode === "text"} onClick={() => setMode("text")}
            title={canEdit ? "View and edit the HTML as text" : "View the HTML as text"}><MdiIcon name="code-tags" /> Text</button>
        </div>
        <button className="btn primary sm" onClick={close}>{canEdit ? "Done" : "Close"}</button>
      </div>
      {tooBig && <TooLargeBanner text={tooBig} onDiscard={() => finish(false)} />}
      <div className={cx("long-text-scroll", mode === "html" && "html-text-scroll")}>
        {mode === "html" ? (
          source.trim() ? <HtmlFrame html={source} title={title} /> : <div className="hint html-text-empty">Empty</div>
        ) : (
          <textarea className="notebook-source long-text-source" value={source} spellCheck={false} aria-label="HTML as text" autoFocus
            readOnly={!canEdit} onChange={(e) => setSource(e.target.value)} onKeyDown={canEdit ? textareaTabKeys : undefined} />
        )}
      </div>
      {canEdit && (
        <div className="long-text-foot hint">
          {mode === "html" ? "Switch to Text to change the content · " : ""}Saves when closed · <span className="kbd">⌘/Ctrl</span> + <span className="kbd">Enter</span>
        </div>
      )}
    </Dialog.Content>
  );
}
