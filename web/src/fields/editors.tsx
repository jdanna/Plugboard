/** Interactive cell editors. Each receives the current value and an async `onChange`. */
import {
  CheckIcon, ChevronDownIcon, ClockIcon, Cross2Icon, DotsHorizontalIcon, DownloadIcon, EnterFullScreenIcon, Pencil1Icon, PlayIcon, PlusIcon, StopIcon, TrashIcon,
  UploadIcon,
} from "@radix-ui/react-icons";
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { DropdownMenu, Popover } from "radix-ui";
import { cloneElement, Suspense, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactElement, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { TAB_COMMIT, type TabCommit } from "../board/cellTab";
import { BoardContext, findField, useBoardCtx } from "../board/context";
import { RefTextarea } from "../board/RefTextarea";
import { FitItems } from "../components/ui/FitItems";
import { HoverScroll, PopoverBox } from "../components/ui/HoverScroll";
import { Avatar, Checkbox, Pill, Spinner, UploadMeter } from "../components/ui/primitives";
import { useConfirm } from "../components/ui/confirm";
import { useToast } from "../components/ui/toast";
import { api, errorMessage } from "../lib/api";
import { boardDataKeys, useApiAction, useDebounced, useMeta } from "../lib/hooks";
import { fileHref, openFile } from "../lib/files";
import { textareaTabKeys } from "../lib/indent";
import { entityOf, statusColor } from "../lib/integrations";
import type { Field, FileRef, RecordOption, RecordValue, Row } from "../lib/types";
import { COLORS, colorStyle, cx, formatBytes, isEnter } from "../lib/util";
import { numberDraft, parseNumber } from "../lib/numbers";
import { nativeContextMenu } from "../components/ui/menu";
import { SearchInput } from "../components/ui/SearchInput";
import { dayValue, fromDateParts, joinRange, splitRange, toDateParts, type DateParts } from "./dates";
import { formatClock, formatDuration, parseDuration, timerOf, totalSeconds, useNow } from "./durations";
import { isEmptyValue, isMultiValued, referenceElement, remoteFiles } from "./types";
import { useRemoteUploadFields, useUpload } from "./upload";
import { pickRecords, useFilePicker, usePickerFields } from "../integrations/GooglePicker";
import { optionOf, TextTip, tipLines, viewFor } from "./views";
import { htmlPreview, isHtmlColumn } from "./htmlText";
import { markdownPreview, memberNames } from "./markdownText";
import { MdiIcon } from "./icons";
import { lazyNamed, useOpenedOnce } from "../lib/lazy";
import { itemTooLarge } from "../lib/valueSize";

export interface EditorProps {
  field: Field;
  value: any;
  row: Row;
  /** `display` is shown optimistically when the saved value isn't the rendered shape. */
  onChange: (value: any, display?: any) => Promise<unknown>;
  mode: "grid" | "panel";
}

/** `edit`: the mark of the element that edits a cell (board/cellTab.ts): Tab focuses what is inside. */
function Content({ children, wrap, onClick, className, edit }: { children?: ReactNode; wrap?: boolean; onClick?: () => void; className?: string; edit?: "focus" }) {
  return (
    <div className={cx("cell-content", wrap && "wrap", className)} onClick={onClick} data-cell-edit={edit}>
      {children}
    </div>
  );
}

const Placeholder = ({ children = "—" }: { children?: ReactNode }) => <span className="placeholder">{children}</span>;

/** The character that opened a popover, for the search box of its list (`SearchList` takes it once). */
let searchSeed = "";

/** Enter and Space open a popover from a trigger that isn't a <button>. True when the key was handled. With `panel`
 *  (the item panel and the New item dialog; in a table the arrow keys move between cells) ↑ and ↓ open it too. With
 *  `typed`, a typed character opens it with that character in the list's search box. */
function popoverTriggerKeys(e: KeyboardEvent<HTMLElement>, panel = false, typed = false): boolean {
  if (e.target !== e.currentTarget) return false;
  const opens = e.key === "Enter" || e.key === " " || (panel && (e.key === "ArrowDown" || e.key === "ArrowUp"));
  const char = panel && typed && e.key.length === 1 && e.key !== " " && !e.metaKey && !e.ctrlKey && !e.altKey;
  if (!opens && !char) return false;
  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) return false; // the dialog's submit key
  e.preventDefault();
  searchSeed = char ? e.key : "";
  if (char) window.setTimeout(() => { searchSeed = ""; }, 500);
  e.currentTarget.click();
  return true;
}

/** Backspace and Delete clear a filled cell. True when the key was handled. */
function onClearKey(e: KeyboardEvent, value: unknown, onChange: EditorProps["onChange"]): boolean {
  if ((e.key !== "Backspace" && e.key !== "Delete") || isEmptyValue(value)) return false;
  e.preventDefault();
  onChange(null);
  return true;
}

/** A search box over a list of choices: the body of the option, people and connection pickers. */
export function SearchList({ q, setQ, placeholder, onEnter, onTab, chosen, empty, loading, stale = false, onClear, clearLabel = "Clear", showChosen = false, children }: {
  q: string; setQ: (q: string) => void; placeholder: string; onEnter?: () => void;
  /** Tab out of the list commits the edit, as a text box does on blur (a single select's list). It gets the choice
   *  that ↑ or ↓ went to (its button), or nothing: then it picks what the typed text names. It runs after the focus
   *  moved on, when the list can be out of the page already: it must not click the button. Without `onTab`, Tab only
   *  leaves the list. */
  onTab?: (highlighted: HTMLElement | undefined) => void;
  /** The highlight starts on the chosen choice (a single select's). Without it, the first ↑ or ↓ goes to the first
   *  chosen choice. Either way the arrow keys start from the current value, not from the top of the list. */
  showChosen?: boolean;
  /** Shown above the search box (the chosen items of a multi-select). */
  chosen?: ReactNode;
  /** Shown in place of the list when it has nothing to show. */
  empty?: ReactNode;
  loading?: boolean;
  /** The list is the answer of an earlier search (the new one waits or loads): ↑, ↓ and Enter do nothing, so they never
   *  pick a choice of the old list. */
  stale?: boolean;
  /** Offers a button below the list that clears the value. */
  onClear?: () => void;
  clearLabel?: string;
  children: ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);
  // The choice that ↑ and ↓ highlight, by its place in the list; -1: none. Enter picks it.
  const [active, setActive] = useState(-1);
  const byKey = useRef(false);
  // Where the first arrow key goes when nothing is highlighted: the chosen choice (-1: none).
  const start = useRef(-1);
  // ↑ or ↓ changed the highlight since the list opened or the text changed: Tab then picks it.
  const moved = useRef(false);
  const choices = () => [...(box.current?.querySelectorAll<HTMLElement>(".option-list button.option-main, .option-list button.option-btn") ?? [])];
  useLayoutEffect(() => {
    if (searchSeed) {
      setQ(searchSeed);
      searchSeed = "";
      return;
    }
    const at = choices().findIndex((el) => el.closest(".option-btn")?.getAttribute("data-active") === "true");
    if (at < 0) return;
    if (showChosen) {
      byKey.current = true;
      setActive(at);
    } else start.current = at;
  }, []);  // eslint-disable-line react-hooks/exhaustive-deps
  // The choices are the callers' own elements, so the mark is set on the DOM after each render.
  useLayoutEffect(() => {
    const all = choices();
    box.current?.querySelectorAll("[data-highlight]").forEach((el) => el.removeAttribute("data-highlight"));
    const el = all[active]?.closest<HTMLElement>(".option-btn");
    if (!el) return;
    el.setAttribute("data-highlight", "");
    // Only after an arrow key: a list that scrolls to its highlight on every render would move under the pointer.
    if (byKey.current) el.scrollIntoView({ block: "nearest" });
    byKey.current = false;
  });
  const keys = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.metaKey || e.ctrlKey || e.altKey || e.nativeEvent.isComposing) return;
    if (stale && (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Enter")) { e.preventDefault(); return; }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      const n = choices().length;
      if (!n) return;
      e.preventDefault();
      byKey.current = true;
      const from = start.current;
      start.current = -1;
      moved.current = true;
      setActive((a) => (a < 0 && from >= 0 && from < n ? from : e.key === "ArrowDown" ? Math.min(a + 1, n - 1) : a < 0 ? n - 1 : Math.max(a - 1, 0)));
    } else if (isEnter(e)) {
      const el = active >= 0 ? choices()[active] : undefined;
      if (el) {
        e.preventDefault();
        el.click();
      } else onEnter?.();
    }
  };
  // Tab from the list (board/cellTab.ts sends TAB_COMMIT before the focus moves on, and runs the answer after).
  const tabCommit = useRef((_ask: TabCommit) => {});
  tabCommit.current = (ask) => {
    if (!onTab || stale) return;
    const el = moved.current && active >= 0 ? choices()[active] : undefined;
    ask.run = () => onTab(el);
  };
  useEffect(() => {
    const el = box.current;
    const heard = (e: Event) => { const ask = (e as CustomEvent<TabCommit | null>).detail; if (ask) tabCommit.current(ask); };
    el?.addEventListener(TAB_COMMIT, heard);
    return () => el?.removeEventListener(TAB_COMMIT, heard);
  }, []);
  return (
    <div ref={box}>
      {chosen}
      <input className="input" placeholder={placeholder} autoFocus value={q} onChange={(e) => { setQ(e.target.value); setActive(-1); start.current = -1; moved.current = false; }} {...nativeContextMenu}
        onKeyDown={keys} />
      <HoverScroll className="option-list">
        {loading && <div style={{ padding: 8 }}><Spinner /></div>}
        {children}
        {empty && <div className="hint" style={{ padding: 8 }}>{empty}</div>}
      </HoverScroll>
      {onClear && <button className="btn ghost sm" style={{ marginTop: 6 }} onClick={onClear}>{clearLabel}</button>}
    </div>
  );
}

/** One choice in a SearchList, checked when active. */
export function Choice({ active, onClick, children }: { active: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button className="option-btn" data-active={active} onClick={onClick}>
      {children}
      {active && <span className="check"><CheckIcon /></span>}
    </button>
  );
}

/** A cell's popover (its trigger is `children`, one element with no ref, onPointerEnter or onFocus of its own) whose Radix
 *  parts mount when the trigger is first hovered or focused, or when it's opened. A table renders hundreds of cells at
 *  once, and a popover root for each (contexts, ids, cloned props) was most of a row's cost, though almost none are ever
 *  opened. Until then the trigger renders as it is, same markup, so nothing looks or focuses differently. Arming is
 *  synchronous, so the press that follows a hover (or a touch, whose pointerenter comes right before its pointerdown)
 *  finds the real trigger; a trigger armed by focus takes the focus again once remounted. */
function LazyPopover({ children, content, className, open, onOpenChange }: {
  children: ReactElement<Record<string, unknown>>; content: ReactNode; className: string; open?: boolean; onOpenChange?: (o: boolean) => void;
}) {
  const [armed, setArmed] = useState(false);
  const ref = useRef<HTMLElement>(null);
  const refocus = useRef(false);
  useLayoutEffect(() => {
    if (!armed || !refocus.current) return;
    refocus.current = false;
    ref.current?.focus();
  }, [armed]);
  if (!armed && !open) {
    const arm = (viaFocus: boolean) => () => {
      refocus.current = viaFocus;
      flushSync(() => setArmed(true));
    };
    return cloneElement(children, { onPointerEnter: arm(false), onFocus: arm(true) });
  }
  return (
    <Popover.Root open={open} onOpenChange={onOpenChange}>
      <Popover.Trigger asChild>{cloneElement(children, { ref })}</Popover.Trigger>
      <Popover.Portal>
        <PopoverBox className={className} sideOffset={4} align="start" collisionPadding={8}>
          {content}
        </PopoverBox>
      </Popover.Portal>
    </Popover.Root>
  );
}

/** A cell whose editor opens in a popover; always shows a caret so it can be opened even when full. */
function PopoverCell({
  children, content, mode, wide, open, onOpenChange, label, caret, tabOpens = true,
}: {
  children: ReactNode; content: ReactNode; mode: "grid" | "panel"; wide?: boolean; open?: boolean; onOpenChange?: (o: boolean) => void; label: string;
  /** In place of the chevron (long text's expand button, which stops its own clicks). */
  caret?: ReactNode;
  /** Tab into the cell opens the popover (board/cellTab.ts). Not for long text and files: Tab only focuses them. */
  tabOpens?: boolean;
}) {
  return (
    <LazyPopover open={open} onOpenChange={onOpenChange} className={cx("popover", wide && "wide")} content={content}>
      <div className={cx("cell-content popover-cell", mode === "panel" && "wrap")} role="button" tabIndex={0} aria-label={`Edit ${label}`}
        data-cell-edit={tabOpens ? "open" : "focus"} onKeyDown={(e) => { popoverTriggerKeys(e, mode === "panel", mode === "panel"); }}>
        {/* One line in tables and cards: what doesn't fit becomes "+N"; the popover lists everything. */}
        {mode === "grid" ? <FitItems>{children}</FitItems> : <span className="cell-items">{children}</span>}
        {caret ?? <span className="cell-caret" aria-hidden><ChevronDownIcon /></span>}
      </div>
    </LazyPopover>
  );
}

// ── text-like ─────────────────────────────────────────────────────────────
export const TextEditor = (p: EditorProps) => <PlainTextEditor {...p} />;
export const EmailEditor = (p: EditorProps) => <PlainTextEditor {...p} inputMode="email" />;
export const PhoneEditor = (p: EditorProps) => <PlainTextEditor {...p} inputMode="tel" />;
/** A decimal keyboard, right-aligned. */
export const NumberEditor = (p: EditorProps) => <PlainTextEditor {...p} inputMode="decimal" numeric />;

/** A save to run if the editor unmounts while its draft is open. A table renders only the rows near the viewport, so a row
 *  scrolled away unmounts its cells, and a live update can move a row to another group. Without this the typed draft was
 *  lost. Set `current` while a draft is open, and set it to null when the draft is saved or cancelled, so that nothing
 *  saves twice. */
function useSaveOnUnmount() {
  const pending = useRef<(() => void) | null>(null);
  useEffect(() => () => {
    const save = pending.current;
    pending.current = null;
    save?.();
  }, []);
  return pending;
}

/** A draft compared with the cell's value: `changed` with the value to save, or an error for text that is not a number. */
type DraftRead = { changed: false } | { changed: true; value: unknown } | { error: string };

function PlainTextEditor({ field, value, onChange, mode, inputMode, numeric = false }: EditorProps & { inputMode?: "email" | "tel" | "decimal"; numeric?: boolean }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [invalid, setInvalid] = useState<string | null>(null);
  const ref = useRef<HTMLInputElement>(null);
  const display = useRef<HTMLDivElement>(null);
  const refocus = useRef(false);
  const toast = useToast();
  const unsaved = useSaveOnUnmount();
  const View = viewFor(field.type);
  const current = value === null || value === undefined ? "" : String(value);
  // A number opens as the locale writes it ("1,5" in German), without group separators.
  const initial = numeric ? numberDraft(value) : current;
  useEffect(() => {
    if (editing) {
      const el = ref.current;
      if (!el) return;
      el.focus();
      if (el.value === initial) el.select();
      else el.setSelectionRange(el.value.length, el.value.length);
    } else if (refocus.current) {
      refocus.current = false;
      display.current?.focus();
    }
  }, [editing, initial]);
  const read = (text: string): DraftRead => {
    if (numeric) {
      // The server reads every comma as a group separator, so the number is read here, in the browser's locale.
      const r = parseNumber(text, field.config);
      if (!r.ok) return { error: r.error };
      const old = current === "" ? null : Number(value);
      return r.value === old ? { changed: false } : { changed: true, value: r.value };
    }
    const next = text.trim();
    return next === current ? { changed: false } : { changed: true, value: next === "" ? null : next };
  };
  const save = (v: unknown) => void onChange(v).catch(() => undefined); // the cell's writer shows the failure
  const start = (first?: string) => {
    setDraft(first ?? initial);
    setInvalid(null);
    setEditing(true);
  };
  useLayoutEffect(() => {
    if (!editing) return;
    unsaved.current = () => {
      const r = read(draft);
      if ("changed" in r && r.changed) save(r.value);
    };
  });
  const commit = (keepFocus = false) => {
    const r = read(draft);
    if ("error" in r) {
      // Enter keeps the text to fix; leaving the cell keeps the old value and says why.
      if (keepFocus) return setInvalid(r.error);
      toast.error("Not saved", r.error);
    }
    unsaved.current = null;
    refocus.current = keepFocus;
    setEditing(false);
    if ("changed" in r && r.changed) save(r.value);
  };
  if (editing) {
    return (
      <input
        ref={ref}
        className={cx("cell-input", invalid && "invalid")}
        value={draft}
        inputMode={inputMode}
        aria-invalid={invalid ? true : undefined}
        title={invalid ?? undefined}
        onChange={(e) => { setDraft(e.target.value); setInvalid(null); }}
        onBlur={() => commit(false)}
        onKeyDown={(e) => {
          // Tab has no commit here: the blur that follows it commits. A commit first would take the input out of the
          // page before the browser moves the focus, and the focus would land on this field again.
          if (isEnter(e) && !e.metaKey && !e.ctrlKey) {
            e.preventDefault();
            commit(true);
          }
          if (e.key === "Escape") {
            e.stopPropagation();
            unsaved.current = null;
            refocus.current = true;
            setEditing(false);
          }
        }}
        style={numeric ? { textAlign: "right" } : undefined}
        aria-label={invalid ? `${field.name}: ${invalid}` : field.name}
        {...nativeContextMenu}
      />
    );
  }
  return (
    <div
      ref={display}
      className={cx("cell-content", mode === "panel" && "wrap", numeric && "right")}
      tabIndex={0}
      role="button"
      aria-label={`${field.name}: ${current || "empty"}. Press Enter to edit`}
      data-cell-edit="open"
      onClick={() => start()}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === "F2") {
          e.preventDefault();
          start();
        } else if (!onClearKey(e, current, onChange) && e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) {
          e.preventDefault();
          start(e.key);
        }
      }}
    >
      {current === "" ? <Placeholder>{mode === "panel" ? "Empty" : ""}</Placeholder> : <View field={field} value={value} />}
    </div>
  );
}

/** Long text is Markdown (notebooks' syntax and references, notebooks/LongText.tsx). Tables show its first line as plain
 *  text: clicking it opens a quick editor of the Markdown itself, its references as `@Name` (RefTextarea), the expand button
 *  (or the quick editor's) the large one.
 *  The item panel shows it rendered in a box that opens the large editor when clicked.
 *  A column whose content is HTML (`config.html`, fields/HtmlText.tsx) shows the text without its tags in tables, the HTML
 *  itself in the quick editor, and the rendered HTML in the box and in the large view. */
export function LongTextEditor({ field, value, row, onChange, mode }: EditorProps) {
  const [open, setOpen] = useState(false);
  const text = value ? String(value) : "";
  // The large editor opens on the quick editor's draft when it comes from there (the save is still on its way).
  const [from, setFrom] = useState<string | null>(null);
  const [quick, setQuick] = useState(false);
  const [draft, setDraft] = useState("");
  // What the quick editor opened with: only edits made there are saved, not over a change that came in meanwhile.
  const [start, setStart] = useState("");
  const ctx = useBoardCtx();
  const anchor = useRef<HTMLDivElement>(null);
  const quickId = useId();
  // The quick editor's draft, saved if the cell unmounts while it is open.
  const unsaved = useSaveOnUnmount();
  useLayoutEffect(() => {
    unsaved.current = quick && draft !== start ? () => void onChange(draft || null).catch(() => undefined) : null;
  });
  const openLarge = (start: string | null = null) => { setFrom(start); setOpen(true); };
  const html = isHtmlColumn(field);
  const dialog = <LongTextDialogMount open={open} onOpenChange={setOpen} field={field} row={row} value={from ?? text} canEdit onSave={(v) => onChange(v)} />;
  // Tab leaves the quick editor for the next field (board/cellTab.ts, before this sees the key); ⌘/Ctrl+Enter closes it.
  const quickKeys = (e: React.KeyboardEvent<HTMLTextAreaElement>) => { textareaTabKeys(e); if (isEnter(e) && (e.metaKey || e.ctrlKey)) closeQuick(); };
  const openQuick = () => {
    setDraft(text);
    setStart(text);
    setQuick(true);
  };
  const closeQuick = () => {
    unsaved.current = null;
    if (draft !== start) void onChange(draft || null).catch(() => undefined);
    setQuick(false);
  };
  const quickEditor = (
    <>
      {html ? (
        <textarea className="textarea long-text-quick" autoFocus rows={8} defaultValue={text} onChange={(e) => setDraft(e.target.value)}
          {...nativeContextMenu} aria-label={field.name} spellCheck={false} onKeyDown={quickKeys} />
      ) : (
        <RefTextarea className="textarea long-text-quick" autoFocus rows={8} value={text} onChange={setDraft} workspaceId={ctx.rootBoard.workspace_id}
          members={ctx.members} {...nativeContextMenu}
          aria-label={field.name} spellCheck onFocus={(e) => { const t = e.currentTarget; t.setSelectionRange(t.value.length, t.value.length); t.scrollTop = t.scrollHeight; }}
          onKeyDown={quickKeys} />
      )}
      <div className="long-text-quick-foot">
        <span className="hint" title="Saves when closed, or with ⌘/Ctrl + Enter">{html ? "HTML as text · saves when closed" : "Markdown, @ to mention or link · saves when closed"}</span>
        <button type="button" className="btn ghost sm" onClick={() => { const d = draft; closeQuick(); openLarge(d); }}>
          <MdiIcon name="arrow-expand" size={14} /> Full editor
        </button>
      </div>
    </>
  );
  if (mode === "panel") {
    // A press opens the large editor, as before; a click without a pointer (Tab from the field before, Enter) opens the
    // quick editor under the box, so the next Tab goes on to the next field.
    const quickOpen = (e: React.MouseEvent) => { if (e.detail === 0) openQuick(); };
    return (
      <>
        <Popover.Root open={quick} onOpenChange={(o) => { if (o) openQuick(); else closeQuick(); }}>
          <Popover.Anchor asChild>
            {text ? (
              <div ref={anchor} className="long-text-cell" tabIndex={0} role="group" aria-label={`${field.name}. Press Enter to edit`} aria-controls={quick ? quickId : undefined}
                data-cell-edit="open" onClick={quickOpen} onKeyDown={(e) => { popoverTriggerKeys(e); }}>
                <LongTextPanel value={text} html={html} canEdit onOpen={() => openLarge()} />
              </div>
            ) : (
              <div ref={anchor} className="cell-content wrap long-text-empty" role="button" tabIndex={0} aria-label={`Edit ${field.name}`}
                aria-controls={quick ? quickId : undefined} data-cell-edit="open"
                onClick={(e) => (e.detail === 0 ? openQuick() : openLarge())} onKeyDown={(e) => { popoverTriggerKeys(e); }}>
                <Placeholder>Empty</Placeholder>
              </div>
            )}
          </Popover.Anchor>
          <Popover.Portal>
            <PopoverBox id={quickId} className="popover wide" sideOffset={4} align="start" collisionPadding={8}
              onCloseAutoFocus={(e) => e.preventDefault()} onEscapeKeyDown={() => requestAnimationFrame(() => anchor.current?.focus())}>
              {quickEditor}
            </PopoverBox>
          </Popover.Portal>
        </Popover.Root>
        {dialog}
      </>
    );
  }
  const lines = (html ? htmlPreview(text) : markdownPreview(text, memberNames(ctx.members))).split("\n");
  return (
    <>
      <PopoverCell mode={mode} wide label={field.name} open={quick}
        onOpenChange={(o) => { if (o) openQuick(); else closeQuick(); }}
        caret={
          <button type="button" className="cell-caret long-text-max" aria-label={`Open ${field.name} in the full editor`} title="Full editor"
            onPointerDown={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}
            onClick={(e) => { e.stopPropagation(); openLarge(); }}>
            <MdiIcon name="arrow-expand" size={13} />
          </button>
        }
        content={quickEditor}>
        {text ? <TextTip className="truncate" text={tipLines(lines).text} always={lines.length > 1}>{lines[0] + (lines.length > 1 ? " …" : "")}</TextTip> : <Placeholder>{""}</Placeholder>}
      </PopoverCell>
      {dialog}
    </>
  );
}

const LongTextDialog = lazyNamed(() => import("../notebooks/LongText"), "LongTextDialog");
const LongTextBox = lazyNamed(() => import("../notebooks/LongText"), "LongTextBox");
const HtmlTextDialog = lazyNamed(() => import("./HtmlText"), "HtmlTextDialog");
const HtmlTextBox = lazyNamed(() => import("./HtmlText"), "HtmlTextBox");

/** The editor's chunk loads the first time it opens; it stays mounted after, so closing animates. */
function LongTextDialogMount({ open, onOpenChange, field, row, value, canEdit, onSave }: {
  open: boolean; onOpenChange: (o: boolean) => void; field: Field; row: Row; value: string; canEdit: boolean;
  /** Saves as the person types (lib/autosave.ts): the cell's write, which resolves to `NOT_SAVED` when it failed. */
  onSave: (v: string | null) => Promise<unknown>;
}) {
  const workspaceId = useBoardCtx().rootBoard.workspace_id;
  const tooLarge = (text: string) => itemTooLarge({ ...row.values, [field.id]: text });
  if (!useOpenedOnce(open)) return null;
  return (
    <Suspense fallback={null}>
      {isHtmlColumn(field) ? (
        <HtmlTextDialog open={open} onOpenChange={onOpenChange} title={field.name} subtitle={row.title} value={value} canEdit={canEdit} onSave={onSave} tooLarge={tooLarge} />
      ) : <LongTextDialog open={open} onOpenChange={onOpenChange} title={field.name} subtitle={row.title} value={value} workspaceId={workspaceId}
        canEdit={canEdit} onSave={onSave} tooLarge={tooLarge} />}
    </Suspense>
  );
}

/** The rendered box (its chunk shows the plain text until it loads). */
function LongTextPanel({ value, html, canEdit, onOpen }: { value: string; html: boolean; canEdit: boolean; onOpen: () => void }) {
  const { rootBoard: { workspace_id: workspaceId }, members } = useBoardCtx();
  const plain = html ? htmlPreview(value) : markdownPreview(value, memberNames(members));
  return (
    <Suspense fallback={<div className="long-text-box loading" onClick={onOpen}><div className="long-text-box-scroll">{plain}</div></div>}>
      {html ? <HtmlTextBox value={value} canEdit={canEdit} onOpen={onOpen} /> : <LongTextBox value={value} workspaceId={workspaceId} canEdit={canEdit} onOpen={onOpen} />}
    </Suspense>
  );
}

/** Read-only long text in the item panel: rendered, and opened large to read. */
function LongTextReader({ field, row, value }: { field: Field; row: Row; value: unknown }) {
  const [open, setOpen] = useState(false);
  const text = value ? String(value) : "";
  if (!text) return <Content wrap><Placeholder>Empty</Placeholder></Content>;
  return (
    <>
      <LongTextPanel value={text} html={isHtmlColumn(field)} canEdit={false} onOpen={() => setOpen(true)} />
      <LongTextDialogMount open={open} onOpenChange={setOpen} field={field} row={row} value={text} canEdit={false} onSave={async () => undefined} />
    </>
  );
}

// ── simple toggles ────────────────────────────────────────────────────────
export function CheckboxEditor({ value, onChange, field }: EditorProps) {
  return (
    <Content className="center" edit="focus">
      <Checkbox checked={!!value} onChange={(v) => onChange(v)} label={field.name} />
    </Content>
  );
}

export function RatingEditor({ field, value, onChange }: EditorProps) {
  const max = field.config.max ?? 5;
  return (
    <Content>
      <span className="stars" role="group" data-cell-edit="focus" aria-label={`${field.name}: ${value ? `${value} of ${max}` : "no rating"}`}>
        {Array.from({ length: max }, (_, i) => (
          <button key={i} className={`star ${i < (value ?? 0) ? "on" : ""}`} onClick={() => onChange(value === i + 1 ? null : i + 1)}
            aria-label={`${i + 1} ${i === 0 ? "star" : "stars"}`} aria-pressed={value === i + 1}>
            ★
          </button>
        ))}
      </span>
    </Content>
  );
}

/** A date, or a range when an end is given, in a popover; saved when it closes. Any cell can hold either, and either end
 *  may have a time ("Include time" asks for one on each). */
export function DateEditor({ field, value, onChange, mode }: EditorProps) {
  const [open, setOpen] = useState(false);
  const withTime = !!field.config.include_time;
  const View = viewFor("date");
  const blank = { date: "", time: "" };
  const [start, setStart] = useState<DateParts>(blank);
  const [end, setEnd] = useState<DateParts>(blank);
  const loaded = useRef<[DateParts, DateParts]>([blank, blank]);
  // The end inputs show for ranges, and once "End date" asks for one.
  const [adding, setAdding] = useState(false);
  const same = (x: DateParts, y: DateParts) => x.date === y.date && (!x.date || x.time === y.time);
  const changed = !same(start, loaded.current[0]) || !same(end, loaded.current[1]);
  const save = () => void onChange(joinRange(fromDateParts(start, withTime), fromDateParts(end, withTime))).catch(() => undefined);
  // The open popover's changes, saved if the cell unmounts before it closes.
  const unsaved = useSaveOnUnmount();
  useLayoutEffect(() => { unsaved.current = open && changed ? save : null; });
  const toggle = (o: boolean) => {
    setAdding(false);
    if (o) {
      const [a, b] = splitRange(value) ?? ["", null];
      loaded.current = [toDateParts(a), toDateParts(b)];
      setStart(loaded.current[0]);
      setEnd(loaded.current[1]);
    } else {
      unsaved.current = null;
      if (changed) save();
    }
    setOpen(o);
  };
  const keys = (e: KeyboardEvent<HTMLInputElement>) => isEnter(e) && toggle(false);
  const changeStart = (p: DateParts) => { setStart(p); if (end.date && p.date > end.date) setEnd({ ...end, date: p.date }); };
  return (
    <LazyPopover open={open} onOpenChange={toggle} className="popover date-range" content={
      <>
        <DatePartsInput label={end.date ? "Start" : "Date"} parts={start} timed={withTime} autoFocus onKeyDown={keys} onChange={changeStart} />
        {end.date || adding ? (
          <DatePartsInput label="End" parts={end} timed={withTime} min={start.date || undefined} autoFocus={adding} onKeyDown={keys} onChange={setEnd} />
        ) : null}
        <div className="row" style={{ gap: 4 }}>
          <button className="btn ghost sm" title="Set the date to today" onClick={() => changeStart({ ...start, date: dayValue(new Date()) })}>Today</button>
          {end.date || adding
            ? <button className="btn ghost sm" onClick={() => { setEnd(blank); setAdding(false); }}>Remove end date</button>
            : <button className="btn ghost sm" onClick={() => setAdding(true)}><PlusIcon /> End date</button>}
          {(start.date || end.date) && <button className="btn ghost sm" onClick={() => { setStart(blank); setEnd(blank); }}>Clear</button>}
        </div>
      </>
    }>
      <div className={cx("cell-content", mode === "panel" && "wrap")} tabIndex={0} role="button" aria-label={`Edit ${field.name}`} data-cell-edit="open"
        onKeyDown={(e) => popoverTriggerKeys(e, mode === "panel") || onClearKey(e, value, onChange)}>
        {value ? <View field={field} value={value} /> : <Placeholder>{mode === "panel" ? "Pick a date" : ""}</Placeholder>}
      </div>
    </LazyPopover>
  );
}

/** One end of a date: its day, and its time when it has one, the column asks for one (`timed`) or "Add time" was pressed. */
function DatePartsInput({ label, parts, timed, min, autoFocus, onKeyDown, onChange }: {
  label: string; parts: DateParts; timed: boolean; min?: string; autoFocus?: boolean;
  onKeyDown: (e: KeyboardEvent<HTMLInputElement>) => void; onChange: (p: DateParts) => void;
}) {
  const [adding, setAdding] = useState(false);
  const showTime = timed || adding || !!parts.time;
  return (
    <div className="date-range-end">
      <span className="hint">{label}</span>
      <div className="date-parts">
        <input className="input" type="date" aria-label={label} value={parts.date} min={min} autoFocus={autoFocus} onKeyDown={onKeyDown} {...nativeContextMenu}
          onChange={(e) => onChange({ ...parts, date: e.target.value })} />
        {showTime ? (
          <>
            <input className="input date-time" type="time" aria-label={`${label} time`} value={parts.time} autoFocus={adding} onKeyDown={onKeyDown}
              {...nativeContextMenu} onChange={(e) => onChange({ date: parts.date || toDateParts(new Date().toISOString()).date, time: e.target.value })} />
            {!timed && (
              <button className="btn ghost icon sm" title="Remove time" aria-label={`Remove ${label.toLowerCase()} time`}
                onClick={() => { setAdding(false); onChange({ ...parts, time: "" }); }}><Cross2Icon /></button>
            )}
          </>
        ) : (
          <button className="btn ghost sm" title="Add a time" onClick={() => setAdding(true)}><ClockIcon /> Time</button>
        )}
      </div>
    </div>
  );
}

// ── options ───────────────────────────────────────────────────────────────
type Opt = { id: string; label: string; color: string; pending?: boolean };

/** Manage a column's options inline: rename, recolor, delete. */
function useOptionEditing(field: Field) {
  const run = useApiAction();
  const confirm = useConfirm();
  const save = (options: Opt[]) =>
    run(() => api.patch(`/fields/${field.id}`, { config: { options } }), { failed: "Couldn't update options", invalidate: boardDataKeys() });
  const options: Opt[] = field.config.options ?? [];
  return {
    rename: (o: Opt, label: string) => label.trim() && label !== o.label && save(options.map((x) => (x.id === o.id ? { ...x, label: label.trim() } : x))),
    recolor: (o: Opt, color: string) => save(options.map((x) => (x.id === o.id ? { ...x, color } : x))),
    remove: async (o: Opt) => {
      if (await confirm({ title: `Delete option “${o.label}”?`, description: `It will be removed from “${field.name}” and cleared from every row that uses it.`, confirm: "Delete option", danger: true })) {
        await save(options.filter((x) => x.id !== o.id));
      }
    },
  };
}

/** `onToggle` hears whether the press came from the keyboard (a click without a pointer: Enter in the search box). */
function OptionRow({ field, o, active, onToggle, canManage }: { field: Field; o: Opt; active: boolean; onToggle: (byKey: boolean) => void; canManage: boolean }) {
  const [editing, setEditing] = useState(false);
  const edit = useOptionEditing(field);
  if (editing) {
    return (
      <div className="option-btn">
        <input className="input" autoFocus defaultValue={o.label} style={{ minHeight: 30, padding: "3px 8px" }} {...nativeContextMenu}
          onBlur={(e) => { setEditing(false); edit.rename(o, e.target.value); }}
          onKeyDown={(e) => { if (isEnter(e)) (e.target as HTMLInputElement).blur(); if (e.key === "Escape") setEditing(false); e.stopPropagation(); }} />
      </div>
    );
  }
  return (
    <div className="option-btn option-row" data-active={active} data-option-id={o.id}>
      <button className="option-main" onClick={(e) => onToggle(e.detail === 0)}>
        <Pill color={o.color}>{o.label}</Pill>
        {active && <span className="check"><CheckIcon /></span>}
      </button>
      {canManage && (
        <DropdownMenu.Root>
          <DropdownMenu.Trigger asChild>
            <button className="btn ghost icon sm option-more" aria-label={`Options for ${o.label}`}><DotsHorizontalIcon /></button>
          </DropdownMenu.Trigger>
          <DropdownMenu.Portal>
            <DropdownMenu.Content className="pop-frame" sideOffset={4} align="end" collisionPadding={8}>
              <HoverScroll className="menu">
                <DropdownMenu.Item className="menu-item" onSelect={() => setEditing(true)}><Pencil1Icon /> Rename</DropdownMenu.Item>
                <div className="swatches" style={{ padding: "4px 8px 8px", gridTemplateColumns: "repeat(6, 1fr)" }}>
                  {COLORS.map((c) => (
                    <DropdownMenu.Item key={c} asChild onSelect={() => edit.recolor(o, c)}>
                      <button className="swatch" style={colorStyle(c)} data-active={o.color === c} aria-label={c} />
                    </DropdownMenu.Item>
                  ))}
                </div>
                <DropdownMenu.Separator className="menu-sep" />
                <DropdownMenu.Item className="menu-item danger" onSelect={() => edit.remove(o)}><TrashIcon /> Delete option</DropdownMenu.Item>
              </HoverScroll>
            </DropdownMenu.Content>
          </DropdownMenu.Portal>
        </DropdownMenu.Root>
      )}
    </div>
  );
}

function OptionPicker({
  field, selected, multiple, onToggle, onCreate, onClear,
}: {
  field: Field; selected: string[]; multiple: boolean; onToggle: (id: string, byKey?: boolean) => void; onCreate: (label: string) => void; onClear: () => void;
}) {
  const { canEdit } = useBoardCtx();
  const [q, setQ] = useState("");
  const options: Opt[] = field.config.options ?? [];
  const shown = options.filter((o) => o.label.toLowerCase().includes(q.toLowerCase()));
  const exact = options.some((o) => o.label.toLowerCase() === q.trim().toLowerCase());
  const chosen = selected.map((id) => options.find((o) => o.id === id)).filter(Boolean) as Opt[];
  const canCreate = !!q.trim() && !exact && field.config.auto_create !== false;
  return (
    <SearchList q={q} setQ={setQ} placeholder={field.config.auto_create === false ? "Search…" : "Search or create…"} showChosen={!multiple}
      // Tab picks the option that the arrow keys went to, else the one option that typed text leaves. It never creates
      // an option: only Enter and a click do.
      onTab={multiple ? undefined : (el) => {
        const id = el?.closest<HTMLElement>(".option-row")?.dataset.optionId;
        if (id) onToggle(id, true);
        else if (!el && q.trim() && shown.length === 1) onToggle(shown[0].id, true);
      }}
      onEnter={() => {
        if (shown.length === 1) onToggle(shown[0].id);
        else if (canCreate) onCreate(q.trim());
        setQ("");
      }}
      chosen={multiple && chosen.length > 0 && (
        <div className="row" style={{ flexWrap: "wrap", gap: 5, marginBottom: 8 }}>
          {chosen.map((o) => (
            <span key={o.id} className="pill removable" style={colorStyle(o.color)}>
              {o.label}
              <button onClick={() => onToggle(o.id)} aria-label={`Remove ${o.label}`}><Cross2Icon width={12} height={12} /></button>
            </span>
          ))}
        </div>
      )}
      empty={!shown.length && !q && "No options yet — type to create one."}
      onClear={selected.length > 0 ? onClear : undefined} clearLabel={multiple ? "Clear all" : "Clear"}>
      {shown.map((o) => (
        <OptionRow key={o.id} field={field} o={o} active={selected.includes(o.id)} onToggle={(byKey) => onToggle(o.id, byKey)} canManage={canEdit && !o.pending} />
      ))}
      {canCreate && (
        <button className="option-btn" onClick={() => { onCreate(q.trim()); setQ(""); }}>
          <PlusIcon /> Create <strong>{q.trim()}</strong>
        </button>
      )}
    </SearchList>
  );
}

/** Saving an option label that doesn't exist yet creates it; then refresh the column's options. Until the column has it,
 *  `field` lists it by its label (its id while pending), the color the server will give it: a draft (a New item dialog)
 *  keeps the label as its value until the item is created, so without it the choice showed as nothing. */
function useCreateOption(field: Field, onChange: EditorProps["onChange"]) {
  const qc = useQueryClient();
  const [pending, setPending] = useState<string[]>([]);
  const shown = useMemo(() => {
    const options: Opt[] = field.config.options ?? [];
    const known = new Set(options.map((o) => o.label.toLowerCase()));
    const added = pending.filter((l) => !known.has(l.toLowerCase()))
      .map((label, i) => ({ id: label, label, color: COLORS[(options.length + i) % COLORS.length], pending: true }));
    return added.length ? { ...field, config: { ...field.config, options: [...options, ...added] } } : field;
  }, [field, pending]);
  const create = async (label: string, value: unknown) => {
    setPending((p) => [...p, label]);
    await onChange(value);
    qc.invalidateQueries({ queryKey: ["board"] });
  };
  return { field: shown, create };
}

export function SingleSelectEditor({ field: column, value, onChange, mode }: EditorProps) {
  const [open, setOpen] = useState(false);
  const { field, create: createOption } = useCreateOption(column, onChange);
  const opt = value ? optionOf(field, value) : undefined;
  const create = (label: string) => {
    setOpen(false);
    return createOption(label, label);
  };
  const picker = (
    <OptionPicker
      field={field}
      multiple={false}
      selected={value ? [value] : []}
      // A click on the chosen option clears it; Enter on it (the list opens with it highlighted) keeps it.
      onToggle={(id, byKey) => { setOpen(false); if (id !== value || !byKey) onChange(id === value ? null : id); }}
      onCreate={create}
      onClear={() => { setOpen(false); onChange(null); }}
    />
  );
  if (mode === "panel") {
    return (
      <PopoverCell mode={mode} label={field.name} open={open} onOpenChange={setOpen} content={picker}>
        {opt ? <Pill color={opt.color}>{opt.label}</Pill> : <Placeholder>Select…</Placeholder>}
      </PopoverCell>
    );
  }
  return (
    <LazyPopover open={open} onOpenChange={setOpen} className="popover" content={picker}>
      <div className={cx("status-cell", !opt && "is-empty")} style={colorStyle(opt?.color)} role="button" tabIndex={0} aria-label={`Edit ${field.name}`} data-cell-edit="open"
        onKeyDown={(e) => popoverTriggerKeys(e) || onClearKey(e, value, onChange)}>
        <span className="truncate">{opt?.label ?? ""}</span>
        <span className="cell-caret" aria-hidden><ChevronDownIcon /></span>
      </div>
    </LazyPopover>
  );
}

export function MultiSelectEditor({ field: column, value, onChange, mode }: EditorProps) {
  const { field, create: createOption } = useCreateOption(column, onChange);
  const selected: string[] = Array.isArray(value) ? value : [];
  const View = viewFor("multi_select");
  return (
    <PopoverCell
      mode={mode}
      label={field.name}
      content={
        <OptionPicker
          field={field}
          multiple
          selected={selected}
          onToggle={(id) => onChange(selected.includes(id) ? selected.filter((x) => x !== id) : [...selected, id])}
          onCreate={(label) => createOption(label, [...selected, label])}
          onClear={() => onChange([])}
        />
      }
    >
      {selected.length ? <View field={field} value={selected} /> : <Placeholder>{mode === "panel" ? "Select…" : ""}</Placeholder>}
    </PopoverCell>
  );
}

export function PeopleEditor({ field, value, onChange, mode }: EditorProps) {
  const { members } = useBoardCtx();
  const [q, setQ] = useState("");
  const selected: string[] = Array.isArray(value) ? value : [];
  const multiple = field.config.multiple !== false;
  const View = viewFor("people");
  // Deactivated accounts can't be newly assigned, only removed.
  const shown = members.filter((m) => (!m.deactivated || selected.includes(m.id)) && `${m.name} ${m.email}`.toLowerCase().includes(q.toLowerCase()));
  return (
    <PopoverCell
      mode={mode}
      label={field.name}
      content={
        <SearchList q={q} setQ={setQ} placeholder="Search people…" empty={!shown.length && "No matching people"}
          onClear={selected.length > 0 ? () => onChange([]) : undefined}>
          {shown.map((m) => {
            const on = selected.includes(m.id);
            return (
              <Choice key={m.id} active={on} onClick={() => onChange(on ? selected.filter((x) => x !== m.id) : multiple ? [...selected, m.id] : [m.id])}>
                <Avatar name={m.name} image={m.image} seed={m.id} />
                <span style={{ minWidth: 0 }}>
                  <div className="truncate">{m.name}</div>
                  <div className="hint truncate">{m.email}</div>
                </span>
              </Choice>
            );
          })}
        </SearchList>
      }
    >
      {/* The row panel has room, so it always shows names. */}
      {selected.length ? <View field={mode === "panel" ? { ...field, config: { ...field.config, avatars_only: false } } : field} value={selected} />
        : <Placeholder>{mode === "panel" ? "Assign…" : ""}</Placeholder>}
    </PopoverCell>
  );
}

// ── files ─────────────────────────────────────────────────────────────────
export function FileEditor({ field, value, row, onChange, mode }: EditorProps) {
  const files: FileRef[] = Array.isArray(value) ? value : [];
  const [over, setOver] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const { upload, busy, progress } = useUpload();
  const View = viewFor("file");
  const add = (list: FileList | null) => void upload(row, field, list);
  return (
    <PopoverCell
      mode={mode}
      wide
      tabOpens={false}
      label={field.name}
      content={
        <>
          <div
            className={cx("drop-zone", over && "over")}
            // A control of its own for the keyboard: the file input is hidden.
            role="button" tabIndex={0} aria-label={`Upload files to ${field.name}`}
            onKeyDown={(e) => { if (isEnter(e) || e.key === " ") { e.preventDefault(); input.current?.click(); } }}
            onClick={() => input.current?.click()}
            onDragOver={(e) => { e.preventDefault(); setOver(true); }}
            onDragLeave={() => setOver(false)}
            onDrop={(e) => { e.preventDefault(); setOver(false); add(e.dataTransfer.files); }}
          >
            {busy ? <UploadMeter progress={progress} /> : <><UploadIcon /> Drop files or click to upload</>}
            <input ref={input} type="file" multiple hidden onChange={(e) => { add(e.target.files); e.target.value = ""; }} />
          </div>
          <div className="file-list">
            {files.map((f) => (
              <div key={f.id} className="file-item">
                <a className="truncate" style={{ flex: 1 }} href={fileHref(f.id, { row: row.id })} target="_blank" rel="noreferrer" onClick={(e) => openFile(e, files, f, row.id)}>{f.name}</a>
                <span className="hint">{formatBytes(f.size)}</span>
                <a className="btn ghost icon sm" href={fileHref(f.id, { row: row.id, download: true })} aria-label="Download"><DownloadIcon /></a>
                <button className="btn ghost icon sm" aria-label="Remove" onClick={() => onChange(files.filter((x) => x.id !== f.id).map((x) => x.id))}>
                  <Cross2Icon />
                </button>
              </div>
            ))}
          </div>
        </>
      }
    >
      {files.length ? <View field={field} value={files} rowId={row.id} /> : <Placeholder>{mode === "panel" ? "Add files…" : ""}</Placeholder>}
    </PopoverCell>
  );
}

// ── connections ───────────────────────────────────────────────────────────
type Link = { id: string; title: string };

function ConnectionPicker({ field, selected, onChange }: { field: Field; selected: Link[]; onChange: (ids: string[], links: Link[]) => void }) {
  const [q, setQ] = useState("");
  const debounced = useDebounced(q, 180);
  const options = useQuery({
    queryKey: ["conn-options", field.id, debounced],
    queryFn: () => api.get<{ id: string; title: string }[]>(`/fields/${field.id}/options?q=${encodeURIComponent(debounced)}`),
  });
  const ids = selected.map((s) => s.id);
  const multiple = field.config.multiple !== false;
  const merged = useMemo(() => {
    const seen = new Set<string>();
    return [...selected, ...(options.data ?? [])].filter((o) => (seen.has(o.id) ? false : (seen.add(o.id), true)));
  }, [selected, options.data]);
  const toggle = (id: string) => {
    const next = ids.includes(id) ? ids.filter((x) => x !== id) : multiple ? [...ids, id] : [id];
    onChange(next, next.map((x) => merged.find((o) => o.id === x) ?? { id: x, title: "" }));
  };
  const shown = merged.filter((o) => !q || (o.title ?? "").toLowerCase().includes(q.toLowerCase()) || ids.includes(o.id));
  // A linked item opens from here too: the chips in the cell answer only a pointer.
  const openRow = useContext(BoardContext)?.openRow;
  return (
    <SearchList q={q} setQ={setQ} placeholder="Search rows…" loading={options.isLoading} empty={!options.isLoading && !shown.length && "No matching rows"}>
      {shown.map((o) => ids.includes(o.id) ? (
        <div key={o.id} className="option-btn option-row" data-active>
          <button className="option-main" onClick={() => toggle(o.id)}>
            <span className="truncate">{o.title}</span>
            <span className="check"><CheckIcon /></span>
          </button>
          {openRow && <button className="btn ghost icon sm" aria-label={`Open ${o.title || "item"}`} title="Open" onClick={() => openRow(o.id)}><EnterFullScreenIcon /></button>}
        </div>
      ) : (
        <Choice key={o.id} active={false} onClick={() => toggle(o.id)}>
          <span className="truncate">{o.title}</span>
        </Choice>
      ))}
    </SearchList>
  );
}

export function ConnectionEditor({ field, value, onChange, mode }: EditorProps) {
  // Tolerate bare ids (e.g. from an older optimistic update) alongside {id, title} links.
  const selected: Link[] = (Array.isArray(value) ? value : []).map((v: any) => (typeof v === "string" ? { id: v, title: "" } : v));
  const View = viewFor("connection");
  const picker = <ConnectionPicker field={field} selected={selected} onChange={(ids, links) => onChange(ids, links)} />;
  if (mode === "panel" && selected.length > PANEL_LINKS) return <ConnectionList field={field} links={selected} picker={picker} />;
  return (
    <PopoverCell mode={mode} label={field.name} content={picker}>
      {selected.length ? <View field={field} value={selected} /> : <Placeholder>{mode === "panel" ? "Link rows…" : ""}</Placeholder>}
    </PopoverCell>
  );
}

/** Past this many links, the item panel lists them in a box of their own: searchable, scrolling past a few lines. */
const PANEL_LINKS = 8;

function ConnectionList({ field, links, picker }: { field: Field; links: Link[]; picker: ReactNode }) {
  const [q, setQ] = useState("");
  const View = viewFor("connection");
  const needle = q.trim().toLowerCase();
  const shown = needle ? links.filter((l) => (l.title || "").toLowerCase().includes(needle)) : links;
  return (
    <div className="cell-content conn-list">
      <div className="conn-list-head">
        <SearchInput value={q} onChange={setQ} placeholder={`Search ${links.length} items`} className="conn-list-search" />
        <Popover.Root>
          <Popover.Trigger asChild>
            <button className="btn ghost sm" aria-label={`Edit ${field.name}`}><Pencil1Icon /> Edit</button>
          </Popover.Trigger>
          <Popover.Portal>
            <PopoverBox className="popover" sideOffset={4} align="end" collisionPadding={8}>{picker}</PopoverBox>
          </Popover.Portal>
        </Popover.Root>
      </div>
      <div className="conn-list-items">
        {shown.length ? <View field={field} value={shown} /> : <span className="hint">No linked item matches “{q.trim()}”</span>}
      </div>
    </div>
  );
}

// ── integration records ───────────────────────────────────────────────────
/** Records of the column's kind, searched in the service (results are cached server-side, so picking one links it). */
function RecordPicker({ field, selected, picking, onPick }: {
  field: Field; selected: RecordValue | null; onPick: (o: RecordOption | null) => void;
  /** The id of a choice that is read before it links (`pending`): it shows a spinner. */
  picking?: string | null;
}) {
  const [q, setQ] = useState("");
  const debounced = useDebounced(q, 250);
  const meta = useMeta();
  const entity = entityOf(meta.data, field.config.provider, field.config.entity);
  const options = useQuery({
    queryKey: ["record-options", field.id, debounced],
    queryFn: () => api.post<RecordOption[]>(`/fields/${field.id}/records/search`, { q: debounced }),
    staleTime: 30_000,
    retry: false,
    placeholderData: keepPreviousData, // the list stays while the next search loads
  });
  const found = options.data ?? [];
  // For 250 ms after a key press the list is the earlier text's answer, and then until the new answer comes.
  const stale = q !== debounced || options.isPlaceholderData || options.isFetching;
  return (
    <SearchList q={q} setQ={setQ} placeholder={`Search ${(entity?.label ?? "record").toLowerCase()}s…`} loading={options.isLoading || stale} stale={stale}
      empty={options.error ? errorMessage(options.error) : !options.isLoading && !found.length && `No ${(entity?.label ?? "record").toLowerCase()} matches`}
      onClear={selected ? () => onPick(null) : undefined} clearLabel="Unlink">
      {found.map((o) => (
        <Choice key={o.id} active={o.id === selected?.id} onClick={() => onPick(o)}>
          <span className="truncate grow" title={o.name}>{o.name}</span>
          {picking === o.id && <Spinner />}
          {o.status && <Pill color={statusColor(entity, o.status)}>{o.status}</Pill>}
        </Choice>
      ))}
    </SearchList>
  );
}

export function RecordEditor({ field, value, onChange, mode, row }: EditorProps) {
  const [open, setOpen] = useState(false);
  const selected = value && typeof value === "object" ? (value as RecordValue) : null;
  const View = viewFor("record");
  const service = remoteFiles(field);
  const run = useApiAction();
  // A choice being read before it links: the list stays open with a spinner on it, and other picks wait.
  const [picking, setPicking] = useState<string | null>(null);
  /** A hit that the server has not read yet (`pending`: a light search found it) is read first, so the cell can link it.
   *  That read can take seconds (a GitHub pull request). */
  const link = async (o: RecordOption | null) => {
    if (picking) return;
    if (!o?.pending) { setOpen(false); return onChange(o?.id ?? null, o ?? null); }
    setPicking(o.id);
    try {
      const read = await run(() => api.post<RecordOption[]>(`/fields/${field.id}/records/pick`, { ids: [o.id] }).then((list) => {
        if (!list.length) throw new Error("The record is gone, or the connection does not reach it");
        return list[0];
      }), { failed: `Couldn't link “${o.name}”` });
      if (read) { setOpen(false); return onChange(read.id, read); }
    } finally {
      setPicking(null);
    }
  };
  const picker = (
    <>
      <RecordPicker field={field} selected={selected} picking={picking} onPick={(o) => void link(o)} />
      {service && <RecordChoose field={field} service={service.service} onOpen={() => setOpen(false)} onPick={(o) => void onChange(o.id, o)} />}
      {service?.uploads && <RecordUpload field={field} row={row} service={service.service} replaces={!!selected && !selected.missing} onDone={() => setOpen(false)} />}
    </>
  );
  return (
    <PopoverCell mode={mode} label={field.name} content={picker} open={open} onOpenChange={setOpen}>
      {selected ? <View field={field} value={selected} /> : <Placeholder>{mode === "panel" ? "Link a record…" : ""}</Placeholder>}
    </PopoverCell>
  );
}

/** "Choose from Google Drive": the service's own file picker, for a file that the search does not find (a connection
 *  with limited access reads only the files Plugboard made and the files chosen here). Shown only when this member can
 *  open it (`usePickerFields`). The popover closes first: the picker is a window of its own over the page. */
function RecordChoose({ field, service, onOpen, onPick }: { field: Field; service: string; onOpen: () => void; onPick: (o: RecordOption) => void }) {
  const target = usePickerFields([field])[0];
  const pick = useFilePicker();
  const run = useApiAction();
  if (!target) return null;
  const choose = async () => {
    onOpen();
    const files = await pick(target.connection.id, { title: `Choose a file for ${field.name}` });
    if (!files) return;
    const found = await run(() => pickRecords(field.id, files).then((list) => {
      if (!list.length) throw new Error(`${service} did not give Plugboard this file. Choose it again.`);
      return list[0];
    }), { failed: `Couldn't link the file from ${service}` });
    if (found) onPick(found);
  };
  return (
    <div className="record-upload">
      <button className="btn ghost sm" onClick={() => void choose()}><MdiIcon name="folder-search-outline" size={15} /> Choose from {service}</button>
    </div>
  );
}

/** Upload a file to the service (into the connection's upload folder) and link it in place of the one linked. Shown only
 *  when this member may (`useRemoteUploadFields`); mounted with the picker, so the connections load on first open. */
function RecordUpload({ field, row, service, replaces, onDone }: { field: Field; row: Row; service: string; replaces: boolean; onDone: () => void }) {
  const allowed = useRemoteUploadFields([field]).length > 0;
  const { upload, busy, progress } = useUpload();
  const input = useRef<HTMLInputElement>(null);
  if (!allowed) return null;
  return (
    <div className="record-upload">
      <button className="btn ghost sm" disabled={busy} onClick={() => input.current?.click()}
        title={replaces ? `The linked file stays in ${service}` : undefined}>
        {busy ? <UploadMeter progress={progress} /> : <><MdiIcon name="upload" size={15} /> {replaces ? `Upload another file to ${service}` : `Upload a file to ${service}`}</>}
      </button>
      <input ref={input} type="file" hidden onChange={(e) => { const files = e.target.files; void upload(row, field, files).then(onDone); e.target.value = ""; }} />
    </div>
  );
}

// ── time tracking ─────────────────────────────────────────────────────────
/** Start/stop and the time, ticking while the timer runs; clicking the time (or typing) overrides it (`1:30`, `1h 30m`, `90m`,
 *  hours). An override keeps a running timer going from the new time, as the server does. */
export function TimeTrackingEditor({ field, value, onChange, mode }: EditorProps) {
  const timer = timerOf(value);
  const running = timer?.startedAt != null;
  const now = useNow(running);
  const total = timer ? totalSeconds(timer, now) : 0;
  const [draft, setDraft] = useState<string | null>(null);
  const display = useRef<HTMLDivElement>(null);
  const invalid = draft !== null && parseDuration(draft) === undefined;
  const toggle = () => {
    const at = new Date().toISOString();
    onChange({ running: !running }, running ? { seconds: total } : { seconds: timer?.seconds ?? 0, started_at: at });
  };
  const commit = (keepFocus: boolean) => {
    const seconds = draft === null ? undefined : parseDuration(draft);
    setDraft(null);
    if (keepFocus) requestAnimationFrame(() => display.current?.focus());
    if (seconds === undefined || draft === hm(total)) return;
    if (seconds === null && !running) return onChange(null);
    onChange(draft, { seconds: seconds ?? 0, ...(running ? { started_at: new Date().toISOString() } : {}) });
  };
  return (
    <div ref={display} className={cx("cell-content timer-cell", mode === "panel" && "wrap")} tabIndex={draft === null ? 0 : -1} role="group" data-cell-edit="focus"
      aria-label={`${field.name}: ${timer ? formatDuration(total) : "empty"}${running ? ", running" : ""}. Press Enter to edit`}
      onKeyDown={(e) => {
        if (draft !== null || e.target !== e.currentTarget) return;
        if (e.key === "Enter" || e.key === "F2") {
          e.preventDefault();
          setDraft(timer ? hm(total) : "");
        } else if (!onClearKey(e, value, onChange) && e.key.length === 1 && e.key !== " " && !e.metaKey && !e.ctrlKey && !e.altKey) {
          e.preventDefault();
          setDraft(e.key);
        }
      }}>
      <button className={cx("timer-btn", running && "running")} onClick={toggle} aria-label={running ? `Stop ${field.name}` : `Start ${field.name}`}
        title={running ? "Stop the timer" : "Start the timer"}>
        {running ? <StopIcon /> : <PlayIcon />}
      </button>
      {draft !== null ? (
        <input className={cx("cell-input", invalid && "invalid")} autoFocus value={draft} placeholder="1:30" aria-label={field.name} aria-invalid={invalid}
          title={invalid ? "Try 1:30, 1h 30m or 90m" : undefined} {...nativeContextMenu}
          onFocus={(e) => e.currentTarget.select()}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={() => commit(false)}
          onKeyDown={(e) => {
            if (isEnter(e) && !invalid) { e.preventDefault(); commit(true); }
            if (e.key === "Escape") { e.stopPropagation(); setDraft(null); display.current?.focus(); }
          }} />
      ) : (
        <span className={cx("timer-time num", running && "running")} onClick={() => setDraft(timer ? hm(total) : "")}>
          {timer ? (running ? formatClock(total) : formatDuration(total)) : <Placeholder>{mode === "panel" ? "Empty" : ""}</Placeholder>}
        </span>
      )}
    </div>
  );
}

/** A duration to edit: `1:30`. */
const hm = (seconds: number) => `${Math.floor(seconds / 3600)}:${String(Math.floor(seconds / 60) % 60).padStart(2, "0")}`;

// ── buttons ───────────────────────────────────────────────────────────────
export function ButtonEditor({ field, row }: EditorProps) {
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  const run = useApiAction();
  const confirm = useConfirm();
  const click = async () => {
    if (field.config.confirm && !(await confirm({ title: `${field.config.label || "Run"}?`, description: `Runs “${field.name}” for “${row.title}”.`, confirm: field.config.label || "Run" }))) return;
    setBusy(true);
    await run(async () => {
      await api.post(`/rows/${row.id}/buttons/${field.id}`);
      toast.info(`${field.config.label || field.name} triggered`, "Automations run in the background.");
    }, { failed: "Button failed" });
    setBusy(false);
  };
  return (
    <Content className="center" edit="focus">
      <button className={cx("btn-cell", busy && "firing")} style={colorStyle(field.config.color)} onClick={click} disabled={busy}>
        {field.config.label || "Run"}
      </button>
    </Content>
  );
}

/** A Reference to a single select shows its options as status fills, like the column it reads (one segment per linked row). */
function ReferenceStatus({ target, value }: { target: Field; value: any }) {
  const opts = (isEmptyValue(value) ? [] : Array.isArray(value) ? value : [value]).map((id) => optionOf(target, id)).filter((o) => !!o);
  if (!opts.length) return null;
  return (
    <div className="status-split" title={opts.map((o) => o.label).join(", ")}>
      {opts.map((o, i) => <span key={i} className="status-seg" style={colorStyle(o.color)}><span className="truncate">{o.label}</span></span>)}
    </div>
  );
}

export function ReadOnly({ field, value, mode, row }: EditorProps) {
  const ctx = useBoardCtx();
  if (mode === "panel" && field.type === "long_text") return <LongTextReader field={field} row={row} value={value} />;
  const View = viewFor(field.type);
  const target = field.type === "reference" ? referenceElement(field, (id) => findField(ctx, id)) : undefined;
  if (mode === "grid" && target?.type === "single_select" && ["list", "unique", "first"].includes(field.config.aggregate ?? "list")) {
    return <ReferenceStatus target={target} value={value} />;
  }
  return (
    <Content wrap={mode === "panel"} className={["number", "formula", "subitem_math"].includes(field.type) && typeof value === "number" ? "right" : undefined}>
      {mode === "grid" && (isMultiValued(field.type) || field.type === "reference") ? <FitItems><View field={field} value={value} rowId={row.id} /></FitItems> : <View field={field} value={value} rowId={row.id} />}
    </Content>
  );
}
