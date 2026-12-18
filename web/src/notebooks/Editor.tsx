/** The notebook editor: TipTap over the Markdown schema in ./markdown, with reference chips, an @ picker for people,
 *  rows and pages, and image/file uploads (button, paste, drop). Only lazy chunks import this (NotebookPage, notebooks/LongText.tsx
 *  for long text cells), so TipTap stays in its own. */
import { Extension, getMarkRange, type Editor as TEditor, type Range } from "@tiptap/core";
import { EditorContent, NodeViewWrapper, ReactNodeViewRenderer, ReactRenderer, useEditor, useEditorState, type NodeViewProps } from "@tiptap/react";
import { useQueryClient } from "@tanstack/react-query";
import type { EditorView } from "@tiptap/pm/view";
import Suggestion, { exitSuggestion, SuggestionPluginKey } from "@tiptap/suggestion";
import { createContext, forwardRef, useContext, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router";
import { HoverScroll } from "../components/ui/HoverScroll";
import { usePrompt } from "../components/ui/prompt";
import { Avatar } from "../components/ui/primitives";
import { useToast } from "../components/ui/toast";
import { MdiIcon } from "../fields/icons";
import { pageType, usePages } from "../layout/pageTypes";
import { api } from "../lib/api";
import { useMembers } from "../lib/hooks";
import { fileHref, filePath, openFile, useFileUrl } from "../lib/files";
import { tabLeaves } from "../lib/indent";
import type { FileRef, Me, NotebookRefs, Row, User } from "../lib/types";
import { findRefs, type PagePick, type RefPick } from "../lib/refs";
import { colorStyle, copy, cx, formatBytes, modShortcut } from "../lib/util";
import { FILE_URL, fileUrl, notebookExtensions, pastedRef, pasteHasText, tidyEnd, type PageRefKind, type RefKind } from "./markdown";
import { tabKeys } from "./tabKeys";

interface RefActions {
  refs: NotebookRefs;
  /** The reader (none on public links). */
  me?: string;
  openRow: (id: string) => void;
  openBoard: (id: string) => void;
}
const RefContext = createContext<RefActions | null>(null);

export const PLACEHOLDER = "Write something, or type @ to mention someone or link an item or page…";
const NOBODY: User[] = [];

/** What the editor can be told to do from outside (the page loads remote changes through it). */
export interface NotebookEditorHandle {
  /** Replace the document; returns it as the editor writes it back (see `onLoaded`). */
  setMarkdown: (md: string) => string;
}

export const NotebookEditor = forwardRef<NotebookEditorHandle, {
  initial: string;
  refs: NotebookRefs;
  canEdit: boolean;
  workspaceId: string;
  onChange: (markdown: string) => void;
  /** The loaded document as the editor serializes it. Loading can normalize it (tables, spacing) and fire an update, so
   *  changes only count when the Markdown differs from this. */
  onLoaded: (markdown: string) => void;
  /** Titles and names for things just inserted, so their chips read right before the save brings the server's. */
  onLearn: (refs: Partial<NotebookRefs>) => void;
  onUploading: (n: number) => void;
  openRow: (id: string) => void;
  openBoard: (id: string) => void;
  /** Where to put the formatting toolbar (e.g. a pinned header); undefined puts it above the text, null hides it. */
  toolbarSlot?: HTMLElement | null;
  /** A single newline is a line break (`notebookExtensions`' `breaks`). */
  breaks?: boolean;
  placeholder?: string;
  autoFocus?: boolean;
}>(function NotebookEditor({ initial, refs, canEdit, workspaceId, onChange, onLoaded, onLearn, onUploading, openRow, openBoard,
  toolbarSlot, breaks = false, placeholder = PLACEHOLDER, autoFocus = false }, ref) {
  const toast = useToast();
  const editorRef = useRef<TEditor | null>(null);
  const created = useRef(false);
  // The editor is built once; these refs let its plugins see the latest props.
  // Boards, notebooks and panes in sidebar order, for the @ picker and pasted links.
  const pages: PagePick[] = usePages(workspaceId).pages.map(({ kind, item }) => ({ kind, id: item.id, name: item.name, color: item.color }));
  // Read, not fetched: the shell has it, and a public link has nobody.
  const me = useQueryClient().getQueryData<Me>(["me"])?.user.id;
  // Who the @ picker offers; readers (public links too) need no list.
  const members = useMembers(canEdit ? workspaceId : undefined).data ?? NOBODY;
  const live = useRef({ workspaceId, pages, members, onChange, onLoaded, onLearn, onUploading, toast });
  live.current = { workspaceId, pages, members, onChange, onLoaded, onLearn, onUploading, toast };

  /** A pasted Plugboard link becomes the chip the @ picker would insert, with its title learned first so it never reads
   *  "Unavailable". Pages outside this workspace's lists, and rows on them or that fail to load, paste as the plain link. */
  const pasteRef = async (editor: TEditor, { kind, id }: { kind: "row" | PageRefKind; id: string }, text: string) => {
    const { pages, onLearn } = live.current;
    const board = (bid: string) => pages.find((p) => p.kind === "board" && p.id === bid);
    if (kind !== "row") {
      const p = pages.find((p) => p.kind === kind && p.id === id);
      if (p) {
        onLearn(learnPage(p));
        return insertRef(editor, editor.state.selection, kind, id);
      }
    } else {
      const row = await api.get<Row>(`/rows/${id}`).catch(() => null);
      const top = row?.parent_row_id ? await api.get<Row>(`/rows/${row.parent_row_id}`).catch(() => null) : row;
      const b = top && board(top.board_id);
      if (row && b && !editor.isDestroyed) {
        onLearn({ rows: { [id]: { title: row.title || "Untitled", number: row.number, board_id: b.id, board_name: b.name, board_color: b.color,
          subitem: !!row.parent_row_id } } });
        return insertRef(editor, editor.state.selection, "row", id);
      }
    }
    if (!editor.isDestroyed) editor.view.pasteText(text);
  };

  const upload = async (editor: TEditor, files: File[], at?: number) => {
    const { workspaceId, onLearn, onUploading, toast } = live.current;
    onUploading(files.length);
    try {
      for (const file of files) {
        try {
          const f = await api.uploadFile<FileRef>(file, { workspace_id: workspaceId });
          onLearn({ files: { [f.id]: { name: f.name, size: f.size, content_type: f.content_type } } });
          // SVGs are only ever served as downloads, so they attach rather than show inline.
          const node = isInlineImage(f.content_type)
            ? { type: "image", attrs: { src: fileUrl(f.id), alt: f.name } }
            : { type: "reference", attrs: { kind: "file", id: f.id } };
          const chain = editor.chain().focus();
          (at !== undefined ? chain.insertContentAt(at, node) : chain.insertContent(node)).run();
          at = undefined;
        } catch (e) {
          toast.error(`Couldn't upload ${file.name}`, e);
        }
      }
    } finally {
      onUploading(-files.length);
    }
  };

  const editor = useEditor({
    extensions: [
      ...notebookExtensions({
        placeholder: canEdit ? placeholder : "",
        links: !canEdit,
        breaks,
        // Clicking a live chip opens it without selecting the node, so typing afterwards can't replace the reference.
        refView: () => ReactNodeViewRenderer(RefChip, {
          as: "span",
          stopEvent: ({ event }) => /^(mouse(down|up)|click)$/.test(event.type) && !!(event.target as HTMLElement).closest?.("button.ref-chip, a.ref-chip"),
        }),
        // The resize handle runs its own pointer events; ProseMirror would otherwise start a drag or a selection.
        imageView: () => ReactNodeViewRenderer(ImageView, {
          stopEvent: ({ event }) => !!(event.target as HTMLElement).closest?.(".image-resize"),
        }),
      }),
      RefPicker.configure({ live }),
      ...tabKeys,
    ],
    content: initial,
    contentType: "markdown",
    editable: canEdit,
    autofocus: autoFocus && canEdit ? "end" : false,
    shouldRerenderOnTransaction: false,
    // Loading can fire updates before "create" (normalizing the document); only later ones are edits.
    onCreate: ({ editor }) => { created.current = true; live.current.onLoaded(tidyEnd(editor.getMarkdown())); },
    onUpdate: ({ editor }) => { if (created.current) live.current.onChange(tidyEnd(editor.getMarkdown())); },
    editorProps: {
      attributes: { class: "notebook-prose", spellcheck: "true", ...(canEdit && { "aria-description": "Press Escape, then Tab, to leave the text" }) },
      handlePaste: (view, event) => {
        const files = [...(event.clipboardData?.files ?? [])];
        if (!view.editable || !editorRef.current) return false;
        const text = event.clipboardData?.getData("text/plain") ?? "";
        // Files go up only when the paste holds no text: copied cells come with a picture of themselves too.
        if (files.length && !pasteHasText(event.clipboardData?.getData("text/html") ?? "", text, files.map((f) => f.name))) {
          void upload(editorRef.current, files);
          return true;
        }
        const ref = pastedRef(text, location.origin);
        if (!ref || view.state.selection.$from.parent.type.spec.code) return false;
        void pasteRef(editorRef.current, ref, text);
        return true;
      },
      handleDrop: (view, event, _slice, moved) => {
        const files = [...((event as DragEvent).dataTransfer?.files ?? [])];
        if (moved || !files.length || !view.editable || !editorRef.current) return false;
        const pos = view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos;
        void upload(editorRef.current, files, pos);
        return true;
      },
      // A plain click puts the cursor in a link (its bubble opens it); ⌘/Ctrl-click opens it straight away.
      handleDOMEvents: {
        // True keeps the key from the editor, so the browser moves the focus.
        keydown: (view, event) => view.editable && tabLeaves(event, view.dom),
        click: (view, event) => {
          const a = (event.target as HTMLElement).closest?.("a[href]:not(.ref-chip)") as HTMLAnchorElement | null;
          if (!view.editable || !(event.metaKey || event.ctrlKey) || !a || !view.dom.contains(a)) return false;
          event.preventDefault();
          window.open(a.href, "_blank", "noopener,noreferrer");
          return true;
        },
      },
    },
  });
  editorRef.current = editor;
  useEffect(() => { editor?.setEditable(canEdit); }, [editor, canEdit]);

  useImperativeHandle(ref, () => ({
    setMarkdown: (md: string) => {
      if (!editor) return md;
      const { from, to } = editor.state.selection;
      editor.commands.setContent(md, { contentType: "markdown", emitUpdate: false });
      const size = editor.state.doc.content.size;
      editor.commands.setTextSelection({ from: Math.min(from, size), to: Math.min(to, size) });
      return tidyEnd(editor.getMarkdown());
    },
  }), [editor]);

  const actions = useMemo(() => ({ refs, me, openRow, openBoard }), [refs, me, openRow, openBoard]);
  if (!editor) return null;
  return (
    <RefContext.Provider value={actions}>
      {canEdit && toolbarSlot !== null && (toolbarSlot
        ? createPortal(<Toolbar editor={editor} onFiles={(files) => upload(editor, files)} />, toolbarSlot)
        : <Toolbar editor={editor} onFiles={(files) => upload(editor, files)} />)}
      {/* Dialogs wrap the focus on Tab even when the editor took the key. */}
      <div className="notebook-body" onKeyDown={(e) => { if (e.key === "Tab" && e.defaultPrevented) e.stopPropagation(); }}>
        <EditorContent editor={editor} className="notebook-doc" />
        {canEdit && <LinkBubble editor={editor} />}
      </div>
    </RefContext.Provider>
  );
});

const noop = () => {};

/** A text shown read-only, without a toolbar: the item panel's long text box and the PDF exports of notebooks and long
 *  text. Chips open nothing unless `openRow` and `openBoard` say what. */
export function ReadOnlyText({ body, refs, workspaceId, breaks = false, openRow = noop, openBoard = noop }: {
  body: string; refs: NotebookRefs; workspaceId: string; breaks?: boolean; openRow?: (id: string) => void; openBoard?: (id: string) => void;
}) {
  return (
    <NotebookEditor initial={body} refs={refs} canEdit={false} workspaceId={workspaceId} breaks={breaks} toolbarSlot={null}
      onChange={noop} onLoaded={noop} onLearn={noop} onUploading={noop} openRow={openRow} openBoard={openBoard} />
  );
}

const isInlineImage = (type: string) => type.startsWith("image/") && type !== "image/svg+xml";

/** Images show only when they're Plugboard files; others become a link, so opening a notebook never calls other servers.
 *  While editing, a corner handle sets the width (double-click it for the original size). */
/** The narrowest an image can be made, in px. */
const IMAGE_MIN = 60;

/** The width that a key gives the image handle (null: the key does nothing): ← and → step 10 px, Home and End go to the
 *  ends. Always between IMAGE_MIN and `max` (the editor's width). */
export function imageKeyWidth(key: string, now: number, max: number): number | null {
  const step = key === "ArrowLeft" || key === "ArrowDown" ? -10 : key === "ArrowRight" || key === "ArrowUp" ? 10 : 0;
  const to = key === "Home" ? IMAGE_MIN : key === "End" ? max : step ? now + step : null;
  if (to === null) return null;
  return Math.round(Math.min(Math.max(max, IMAGE_MIN), Math.max(IMAGE_MIN, to)));
}

function ImageView({ node, editor, selected, updateAttributes }: NodeViewProps) {
  const src = String(node.attrs.src ?? "");
  const [dragWidth, setDragWidth] = useState<number | null>(null);
  const id = FILE_URL.exec(src)?.[1];
  const url = useFileUrl(id ? filePath(id) : null);
  if (!id) {
    const web = /^https?:\/\//i.test(src);
    return (
      <NodeViewWrapper>
        <a className="notebook-external-image" title={src} {...(web ? { href: src, target: "_blank", rel: "noopener noreferrer nofollow" } : {})}>
          Image: {node.attrs.alt || src}
        </a>
      </NodeViewWrapper>
    );
  }
  const width = dragWidth ?? (Number(node.attrs.width) || null);
  const startResize = (e: React.PointerEvent<HTMLElement>) => {
    e.preventDefault();
    const img = e.currentTarget.parentElement?.querySelector("img");
    if (!img) return;
    const startX = e.clientX, startW = img.getBoundingClientRect().width;
    const max = editor.view.dom.clientWidth;
    let next = Math.round(startW);
    const move = (ev: PointerEvent) => {
      next = Math.round(Math.min(max, Math.max(IMAGE_MIN, startW + ev.clientX - startX)));
      setDragWidth(next);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      setDragWidth(null);
      updateAttributes({ width: next });
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };
  return (
    <NodeViewWrapper className={cx("notebook-image", selected && "selected")} data-drag-handle>
      <img src={url ?? undefined} alt={node.attrs.alt ?? ""} loading="lazy" draggable={false} style={width ? { width } : undefined} />
      {editor.isEditable && (
        <span className="image-resize" role="slider" tabIndex={0} aria-label="Image width" aria-valuenow={width ?? undefined}
          aria-valuemin={IMAGE_MIN} aria-valuemax={editor.view.dom.clientWidth || undefined} aria-valuetext={width ? `${width} pixels` : "Original size"}
          title="Drag to resize, or use ← and →. Double-click for the original size." onPointerDown={startResize}
          onKeyDown={(e) => {
            // The keyboard's way to resize: 10 px a step, Home for the smallest, End for the full width.
            const img = e.currentTarget.parentElement?.querySelector("img");
            const next = img && imageKeyWidth(e.key, Math.round(img.getBoundingClientRect().width), editor.view.dom.clientWidth);
            if (!next) return;
            e.preventDefault();
            e.stopPropagation();
            updateAttributes({ width: next });
          }}
          onDoubleClick={() => updateAttributes({ width: null })} />
      )}
      {dragWidth !== null && <span className="image-size">{dragWidth}px</span>}
    </NodeViewWrapper>
  );
}

function RefChip({ node, selected }: NodeViewProps) {
  const ctx = useContext(RefContext);
  const navigate = useNavigate();
  const kind = node.attrs.kind as RefKind;
  const id = node.attrs.id as string;
  const open = (fn: () => void) => (e: React.MouseEvent) => { e.preventDefault(); e.stopPropagation(); fn(); };
  let body: ReactNode;
  if (kind === "row") {
    const r = ctx?.refs.rows[id];
    body = r ? (
      <button type="button" className="ref-chip row" style={colorStyle(r.board_color)} onClick={open(() => ctx!.openRow(id))}
        title={`${r.title} · ${r.board_name}${r.subitem ? " (subitem)" : ""}`}>
        <span className="board-dot" /><span className="ref-title">{r.title}</span><span className="ref-hint">{r.board_name}</span>
      </button>
    ) : <span className="ref-chip missing" title="Deleted, or you don't have access">Unavailable item</span>;
  } else if (kind === "user") {
    const u = ctx?.refs.users[id];
    body = u ? <span className={cx("mention", id === ctx?.me && "me")}>@{u.name}</span>
      : <span className="mention" title="Not in this workspace anymore">@someone</span>;
  } else if (kind !== "file") {
    const t = pageType(kind);
    const p = ctx?.refs[t.path as PagePath][id];
    body = p ? (
      <button type="button" className="ref-chip page" style={colorStyle(p.color)} title={`Open ${p.name}`}
        onClick={open(() => kind === "board" ? ctx!.openBoard(id) : navigate(`/${t.path}/${id}`))}>
        <MdiIcon name={pageIcon(kind)} size={14} /><span className="ref-title">{p.name}</span>
      </button>
    ) : <span className="ref-chip missing" title="Deleted, or you don't have access">Unavailable {t.label.toLowerCase()}</span>;
  } else {
    const f = ctx?.refs.files[id];
    body = f ? (
      <a className="ref-chip file" href={fileHref(id)} target="_blank" rel="noopener" onClick={(e) => { e.stopPropagation(); openFile(e, [{ id, ...f }], { id, ...f }); }} title={`${f.name} · ${formatBytes(f.size)}`}>
        <MdiIcon name="paperclip" size={14} /><span className="ref-title">{f.name}</span><span className="ref-hint">{formatBytes(f.size)}</span>
      </a>
    ) : <span className="ref-chip missing">Unavailable file</span>;
  }
  return <NodeViewWrapper as="span" className={cx("ref-wrap", selected && "selected")} data-drag-handle>{body}</NodeViewWrapper>;
}

// ── @ picker ─────────────────────────────────────────────────────────────

type Live = { current: { workspaceId: string; pages: PagePick[]; members: User[]; onLearn: (r: Partial<NotebookRefs>) => void } };
type PagePath = "boards" | "notebooks" | "panes";

/** Boards show a table in chips and the picker (their sidebar dot needs the name's initial); other pages their kind's glyph. */
const pageIcon = (kind: PageRefKind) => kind === "board" ? "table-large" : pageType(kind).glyph;
const learnPage = (p: PagePick): Partial<NotebookRefs> => ({ [pageType(p.kind).path]: { [p.id]: { name: p.name, color: p.color } } });

const RefPicker = Extension.create<{ live: Live | null }>({
  name: "refPicker",
  addOptions: () => ({ live: null }),
  addProseMirrorPlugins() {
    const live = this.options.live!;
    return [Suggestion<RefPick, RefPick>({
      editor: this.editor,
      char: "@",
      debounce: 150,
      // Code holds plain text only, so an @ there is just an @.
      allow: ({ state, range }) => !state.doc.resolve(range.from).parent.type.spec.code,
      items: async ({ query, signal }) => {
        const { workspaceId, pages, members } = live.current;
        const picks = await findRefs(workspaceId, members, pages, (k) => pageType(k).label, query);
        return signal.aborted ? [] : picks;
      },
      command: ({ editor, range, props }) => {
        const learn = live.current.onLearn;
        if (props.kind === "row") {
          if (props.row) learn({ rows: { [props.id]: props.row } });
        } else if (props.kind === "user") learn({ users: { [props.id]: { name: props.title } } });
        else learn(learnPage({ kind: props.kind, id: props.id, name: props.title, color: props.color }));
        insertRef(editor, range, props.kind, props.id);
      },
      render: () => {
        let menu: ReactRenderer<PickerHandle, PickerProps> | null = null;
        let unmount: (() => void) | undefined;
        // Escape closes only this. Taken before anything else hears it: a dialog or popover around the editor would close on
        // it, and their preventing that would keep the key from the editor.
        let view: EditorView | null = null;
        const onEscape = (e: KeyboardEvent) => {
          if (e.key !== "Escape" || !view || view.isDestroyed) return;
          e.preventDefault();
          e.stopPropagation();
          exitSuggestion(view, SuggestionPluginKey);
        };
        return {
          onStart: (props) => {
            view = props.editor.view;
            window.addEventListener("keydown", onEscape, true);
            menu = new ReactRenderer(PickerMenu, { props, editor: props.editor });
            unmount = props.mount(menu.element as HTMLElement);
          },
          onUpdate: (props) => menu?.updateProps(props),
          onKeyDown: ({ event }) => menu?.ref?.onKeyDown(event) ?? false,
          onExit: () => { window.removeEventListener("keydown", onEscape, true); unmount?.(); menu?.destroy(); menu = null; },
        };
      },
    })];
  },
});

function insertRef(editor: TEditor, range: Range, kind: RefKind, id: string) {
  editor.chain().focus().insertContentAt(range, [{ type: "reference", attrs: { kind, id } }, { type: "text", text: " " }]).run();
}

interface PickerProps { items: RefPick[]; query: string; loading: boolean; command: (p: RefPick) => void }
interface PickerHandle { onKeyDown: (e: KeyboardEvent) => boolean }

const PickerMenu = forwardRef<PickerHandle, PickerProps>(function PickerMenu({ items, query, loading, command }, ref) {
  const [active, setActive] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => setActive(0), [items]);
  // Arrow keys move the highlight; keep it in view when the list scrolls. Not when the pointer moved it: that item is in view,
  // and scrolling to it would run on as the list scrolls under a resting pointer (its hover arrows).
  const byKey = useRef(false);
  useEffect(() => {
    if (!byKey.current) return;
    byKey.current = false;
    list.current?.querySelector("[data-highlighted]")?.scrollIntoView({ block: "nearest" });
  }, [active]);
  useImperativeHandle(ref, () => ({
    onKeyDown: (e) => {
      if (e.key === "ArrowDown") { byKey.current = true; setActive((a) => (items.length ? (a + 1) % items.length : 0)); return true; }
      if (e.key === "ArrowUp") { byKey.current = true; setActive((a) => (items.length ? (a + items.length - 1) % items.length : 0)); return true; }
      if (e.key === "Enter" || e.key === "Tab") {
        if (!items[active]) return false;
        command(items[active]);
        return true;
      }
      return false;
    },
  }), [items, active, command]);
  return (
    <div className="pop-frame ref-picker">
      <HoverScroll ref={list} className="menu" role="listbox" aria-label="Reference">
        {!query && <div className="menu-label tag">People and pages · type to find items</div>}
        {items.map((it, i) => (
          <button key={`${it.kind}:${it.id}`} type="button" className="menu-item" data-highlighted={i === active ? "" : undefined} role="option"
            aria-selected={i === active} onMouseEnter={() => setActive(i)} onMouseDown={(e) => { e.preventDefault(); command(it); }}>
            {it.kind === "user" ? <Avatar name={it.title} image={it.image} seed={it.id} /> : it.kind === "row" ? <span className="board-dot" style={colorStyle(it.color)} />
              : <span style={colorStyle(it.color)} className="ref-picker-icon"><MdiIcon name={pageIcon(it.kind)} size={14} /></span>}
            <span className="truncate">{it.title}</span>
            <span className="shortcut truncate">{it.hint}</span>
          </button>
        ))}
        {!items.length && <div className="hint" style={{ padding: "6px 10px" }}>{loading ? "Searching…" : query ? "No matches" : "Type to find items"}</div>}
      </HoverScroll>
    </div>
  );
});

// ── links ────────────────────────────────────────────────────────────────

/** Asks for the address of the link at the cursor, or of a new one; an empty answer removes the link. */
function useLinkPrompt(editor: TEditor) {
  const prompt = usePrompt();
  return async () => {
    const chain = () => editor.chain().focus();
    const current = editor.getAttributes("link").href as string | undefined;
    const value = await prompt({ title: current ? "Edit link" : "Add link", value: current ?? "", placeholder: "https://…", confirm: "Save" });
    if (value === null) return;
    const href = value.trim();
    if (!href) { chain().extendMarkRange("link").unsetLink().run(); return; }
    const url = /^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith("/") ? href : `https://${href}`;
    if (editor.state.selection.empty && !current) chain().insertContent({ type: "text", text: href, marks: [{ type: "link", attrs: { href: url } }] }).run();
    else chain().extendMarkRange("link").setLink({ href: url }).run();
  };
}

/** Under a link while the cursor is in it: where it goes (click to open), and copy, edit and remove. Clicking a link
 *  only moves the cursor, so its text stays as easy to edit and select as any other. */
function LinkBubble({ editor }: { editor: TEditor }) {
  const toast = useToast();
  const editLink = useLinkPrompt(editor);
  const box = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState<{ left: number; top: number } | null>(null);
  const link = useEditorState({
    editor,
    selector: ({ editor: e }) => {
      if (!e.isFocused || !e.isActive("link")) return null;
      const range = getMarkRange(e.state.selection.$from, e.schema.marks.link);
      const href = e.getAttributes("link").href as string | undefined;
      return range && href ? { href, from: range.from } : null;
    },
  });
  useLayoutEffect(() => {
    const el = box.current, parent = el?.offsetParent;
    if (!link || !el || !parent) { setAt(null); return; }
    const place = () => {
      const p = parent.getBoundingClientRect(), c = editor.view.coordsAtPos(link.from, 1);
      setAt({ left: Math.max(0, Math.min(c.left - p.left, p.width - el.offsetWidth)), top: c.bottom - p.top + 4 });
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [link, editor]);
  if (!link) return null;
  const keep = (e: React.MouseEvent) => e.preventDefault();
  return (
    <div ref={box} className="link-bubble" style={at ?? { visibility: "hidden" }} onMouseDown={keep}>
      <a href={link.href} target="_blank" rel="noopener noreferrer nofollow" className="link-bubble-url" title="Open in a new tab (or ⌘/Ctrl-click the link)">
        <MdiIcon name="open-in-new" size={14} /><span className="truncate">{link.href}</span>
      </a>
      <span className="sep" />
      <button type="button" className="btn ghost icon sm" aria-label="Copy link" title="Copy link"
        onClick={() => copy(link.href).then(() => toast.info("Link copied"), (e) => toast.error("Couldn't copy the link", e))}>
        <MdiIcon name="content-copy" size={15} />
      </button>
      <button type="button" className="btn ghost icon sm" aria-label="Edit link" title="Edit link" onClick={editLink}>
        <MdiIcon name="pencil-outline" size={15} />
      </button>
      <button type="button" className="btn ghost icon sm" aria-label="Remove link" title="Remove link"
        onClick={() => editor.chain().focus().extendMarkRange("link").unsetLink().run()}>
        <MdiIcon name="link-variant-off" size={15} />
      </button>
    </div>
  );
}

// ── toolbar ──────────────────────────────────────────────────────────────

function Toolbar({ editor, onFiles }: { editor: TEditor; onFiles: (files: File[]) => void }) {
  const setLink = useLinkPrompt(editor);
  const fileInput = useRef<HTMLInputElement>(null);
  const s = useEditorState({
    editor,
    selector: ({ editor: e }) => ({
      h1: e.isActive("heading", { level: 1 }), h2: e.isActive("heading", { level: 2 }), h3: e.isActive("heading", { level: 3 }),
      bold: e.isActive("bold"), italic: e.isActive("italic"), strike: e.isActive("strike"), code: e.isActive("code"), link: e.isActive("link"),
      bullet: e.isActive("bulletList"), ordered: e.isActive("orderedList"), task: e.isActive("taskList"),
      quote: e.isActive("blockquote"), codeBlock: e.isActive("codeBlock"), table: e.isActive("table"),
      header: e.isActive("tableHeader"),
      undo: e.can().undo(), redo: e.can().redo(),
    }),
  });
  const chain = () => editor.chain().focus();
  const reference = () => {
    // The picker opens on an @ that starts a word.
    const { from } = editor.state.selection;
    const before = from > 1 ? editor.state.doc.textBetween(from - 1, from, "\n", "\n") : "";
    chain().insertContent(before && !/\s/.test(before) ? " @" : "@").run();
  };
  const B = ({ icon, label, on, run, disabled }: { icon: string; label: string; on?: boolean; run: () => void; disabled?: boolean }) => (
    <button type="button" className={cx("btn ghost icon sm", on && "active")} aria-label={label} title={label} aria-pressed={on} disabled={disabled}
      onMouseDown={(e) => e.preventDefault()} onClick={run}>
      <MdiIcon name={icon} size={17} />
    </button>
  );
  return (
    <div className="notebook-toolbar" role="toolbar" aria-label="Formatting">
      {/* Table cells are one line of inline text in Markdown, so block formatting is off inside a table. */}
      <B icon="undo" label="Undo" disabled={!s.undo} run={() => chain().undo().run()} />
      <B icon="redo" label="Redo" disabled={!s.redo} run={() => chain().redo().run()} />
      <span className="sep" />
      <B icon="format-header-1" label="Heading 1" on={s.h1} disabled={s.table} run={() => chain().toggleHeading({ level: 1 }).run()} />
      <B icon="format-header-2" label="Heading 2" on={s.h2} disabled={s.table} run={() => chain().toggleHeading({ level: 2 }).run()} />
      <B icon="format-header-3" label="Heading 3" on={s.h3} disabled={s.table} run={() => chain().toggleHeading({ level: 3 }).run()} />
      <span className="sep" />
      <B icon="format-bold" label={`Bold (${modShortcut("B")})`} on={s.bold} run={() => chain().toggleBold().run()} />
      <B icon="format-italic" label={`Italic (${modShortcut("I")})`} on={s.italic} run={() => chain().toggleItalic().run()} />
      <B icon="format-strikethrough" label="Strikethrough" on={s.strike} run={() => chain().toggleStrike().run()} />
      <B icon="code-tags" label="Inline code" on={s.code} run={() => chain().toggleCode().run()} />
      <B icon="link-variant" label="Link" on={s.link} run={setLink} />
      <span className="sep" />
      <B icon="format-list-bulleted" label="Bulleted list" on={s.bullet} disabled={s.table} run={() => chain().toggleBulletList().run()} />
      <B icon="format-list-numbered" label="Numbered list" on={s.ordered} disabled={s.table} run={() => chain().toggleOrderedList().run()} />
      <B icon="format-list-checks" label="Checklist" on={s.task} disabled={s.table} run={() => chain().toggleTaskList().run()} />
      <B icon="format-quote-close" label="Quote" on={s.quote} disabled={s.table} run={() => chain().toggleBlockquote().run()} />
      <B icon="code-braces" label="Code block" on={s.codeBlock} disabled={s.table} run={() => chain().toggleCodeBlock().run()} />
      <B icon="minus" label="Divider" disabled={s.table} run={() => chain().setHorizontalRule().run()} />
      <B icon="table" label="Table" on={s.table} disabled={s.table} run={() => chain().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run()} />
      {s.table && (
        // Markdown tables always start with one header row, so rows can't go above it and it can't be deleted on its own.
        <span className="notebook-toolbar-group" role="group" aria-label="Table">
          <B icon="table-row-plus-before" label="Add row above" disabled={s.header} run={() => chain().addRowBefore().run()} />
          <B icon="table-row-plus-after" label="Add row below (Tab in the last cell)" run={() => chain().addRowAfter().run()} />
          <B icon="table-row-remove" label={s.header ? "The header row can't be deleted" : "Delete row"} disabled={s.header} run={() => chain().deleteRow().run()} />
          <B icon="table-column-plus-before" label="Add column left" run={() => chain().addColumnBefore().run()} />
          <B icon="table-column-plus-after" label="Add column right" run={() => chain().addColumnAfter().run()} />
          <B icon="table-column-remove" label="Delete column" run={() => chain().deleteColumn().run()} />
          <B icon="table-remove" label="Delete table" run={() => chain().deleteTable().run()} />
        </span>
      )}
      <span className="sep" />
      <B icon="at" label="Reference an item or board (@)" run={reference} />
      <B icon="image-outline" label="Add image or file" run={() => fileInput.current?.click()} />
      <input ref={fileInput} type="file" multiple hidden onChange={(e) => { onFiles([...(e.target.files ?? [])]); e.target.value = ""; }} />
    </div>
  );
}
