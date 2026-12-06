import { PlusIcon } from "@radix-ui/react-icons";
import { useState } from "react";
import { Link } from "react-router";
import { useFolders } from "../board/actions";
import { useBoardCtxValue, useRowParam } from "../board/context";
import { WithContextMenu, type MenuEntry } from "../components/ui/menu";
import { Spinner } from "../components/ui/primitives";
import { MdiIcon } from "../fields/icons";
import { PageGlyph, pageHref, usePageMenu, usePages, useNewPage, type Page, type PageKind } from "../layout/pageTypes";
import { useWorkspace } from "../layout/workspace";
import { useBoard, useMembers } from "../lib/hooks";
import { canEditRole, type BoardSummary } from "../lib/types";
import { colorStyle, timeAgo } from "../lib/util";
import { viewColumns } from "../views/registry";
import { NewItemDialog } from "./draft";
import { GhostDash, GhostPage, GhostTable } from "./ghosts";
import { useFrame, WidgetFrame } from "./frame";
import { UNFILED, type PagesWidget } from "./types";

const TILE = 250; // the tiles' minimum width (.bento), in px
const LINE = 220; // the same in the small size (.page-lines)
const GAP = 16;
const SIZES = [{ value: "default", label: "Default" }, { value: "small", label: "Small" }] as const;

/** The bottom of the first row of tiles, from the top of the widget body: the widget never gets shorter than one row. */
function firstRow(body: HTMLElement): number {
  const tiles = [...body.querySelectorAll<HTMLElement>(".bento-tile, .page-line")].map((t) => t.getBoundingClientRect());
  if (!tiles.length) return 0;
  const top = Math.min(...tiles.map((r) => r.top));
  return Math.max(...tiles.filter((r) => r.top < top + 4).map((r) => r.bottom)) - body.getBoundingClientRect().top + body.scrollTop;
}

/** The workspace's pages as tiles, a section per folder in sidebar order. Sections sit side by side when there's room,
 *  each as wide as up to three of its tiles. The small size draws each page as one line instead. */
export function PagesWidgetView({ widget }: { widget: PagesWidget }) {
  const ws = useWorkspace();
  const pages = usePages(ws?.id);
  const folders = useFolders(ws?.id);
  const pageMenu = usePageMenu(ws?.id);
  const newPage = useNewPage(ws?.id);
  const { onChange, editable } = useFrame();
  const canEdit = canEditRole(ws?.role);
  const hidden = new Set(widget.hidden_folders ?? []);
  const small = widget.tile_size === "small";
  const all = pages.pages;
  const known = new Set((folders.data ?? []).map((f) => f.id));
  const loose = all.filter((t) => !t.item.folder_id || !known.has(t.item.folder_id));
  // Folders and loose pages share one order; the loose pages' section goes where the first of them is.
  const sections = [
    ...(folders.data ?? []).map((f) => ({ key: f.id, name: f.name, color: f.color as string | null, position: f.position,
      tiles: all.filter((t) => t.item.folder_id === f.id) })),
    { key: UNFILED, name: "Other pages", color: null, position: loose[0]?.item.position ?? Infinity, tiles: loose },
  ].filter((s) => s.tiles.length && !hidden.has(s.key)).sort((a, b) => a.position - b.position);
  // The title bar already says what this is, so pages outside folders only get a heading when folders show beside them.
  const headed = sections.some((s) => s.key !== UNFILED);

  const show = (key: string, on: boolean) => {
    const next = on ? [...hidden].filter((k) => k !== key) : [...hidden, key];
    onChange({ hidden_folders: next }, true);
  };
  const menu: MenuEntry[] = [
    ...(canEdit ? newPage.entries() : []),
    editable && { kind: "sub", label: "Show folders", icon: <MdiIcon name="folder-eye-outline" />, items: [
      ...(folders.data ?? []).map((f): MenuEntry => ({ kind: "check", label: f.name, checked: !hidden.has(f.id), onChange: (v) => show(f.id, v) })),
      { kind: "check", label: "Pages not in a folder", checked: !hidden.has(UNFILED), onChange: (v) => show(UNFILED, v) },
    ] },
    editable && { kind: "sub", label: "Size", icon: <MdiIcon name="resize" />, items: SIZES.map((z) => ({
      kind: "check", label: z.label, checked: (widget.tile_size ?? "default") === z.value, onChange: () => onChange({ tile_size: z.value }, true) })) },
    { kind: "separator" },
  ];

  return (
    <WidgetFrame title="Pages" className="pages-widget" menu={menu} minContent={firstRow}>
      {pages.isLoading ? <Spinner /> : !all.length ? <p className="hint">No pages yet.</p>
        : !sections.length ? <p className="hint">Every folder is hidden here.{editable && " Choose what to show in this widget's menu (⋯ → Show folders)."}</p> : (
        <div className="page-sections">
          {sections.map((sec) => {
            const across = Math.min(sec.tiles.length, 3);
            const min = small ? LINE : TILE;
            return (
              <section key={sec.key} className="page-section" style={{ flex: `${across} 1 ${across * min + (across - 1) * GAP}px` }}>
                {(sec.key !== UNFILED || headed) && (
                  <div className="tag section-tag" style={sec.color ? colorStyle(sec.color) : undefined}>
                    {sec.key !== UNFILED && <MdiIcon name="folder" size={13} />}{sec.name}
                  </div>
                )}
                <div className={small ? "page-lines" : "bento"}>
                  {sec.tiles.map((t) => {
                    if (small) return <PageLine key={t.item.id} page={t} canEdit={canEdit} menu={() => pageMenu(t, canEdit)} />;
                    const Tile = TILES[t.kind] as (p: { page: Page; canEdit: boolean; menu: () => MenuEntry[] }) => React.ReactNode;
                    return <Tile key={t.item.id} page={t} canEdit={canEdit} menu={() => pageMenu(t, canEdit)} />;
                  })}
                </div>
              </section>
            );
          })}
        </div>
      )}
      {newPage.dialogs}
    </WidgetFrame>
  );
}

type TileProps<K extends PageKind> = { page: Extract<Page, { kind: K }>; canEdit: boolean; menu: () => MenuEntry[] };
/** Each kind of page draws its own tile. */
const TILES: { [K in PageKind]: (p: TileProps<K>) => React.ReactNode } = {
  board: ({ page, canEdit, menu }) => <BoardTile board={page.item} canEdit={canEdit} menu={menu} />,
  notebook: ({ page, menu }) => (
    <SimpleTile page={page} menu={menu} className="notebook-tile" kind="Notebook"><GhostPage seed={page.item.id} /></SimpleTile>
  ),
  pane: ({ page, menu }) => (
    <SimpleTile page={page} menu={menu} className="pane-tile" kind="Pane"><GhostDash seed={page.item.id} /></SimpleTile>
  ),
};

// The context menu wraps the link itself: its trigger has to reach a DOM element. The new item dialog sits beside the link,
// so events from inside it don't reach the link (React passes them up through portals).
function BoardTile({ board: b, canEdit, menu }: { board: BoardSummary; canEdit: boolean; menu: () => MenuEntry[] }) {
  const [creating, setCreating] = useState(false);
  return (
    <>
      <WithContextMenu items={menu}>
        <Link to={`/boards/${b.id}`} className="card accent-top glow bento-tile" style={colorStyle(b.color, "--tile")}>
          {canEdit && (
            <button className="btn icon sm tile-add" title={`New item in ${b.name}`} aria-label={`New item in ${b.name}`}
              onClick={(e) => { e.preventDefault(); e.stopPropagation(); setCreating(true); }}>
              <PlusIcon />
            </button>
          )}
          <GhostTable seed={b.id} />
          <div className="name">{b.name}</div>
          {b.description && <p className="muted" style={{ fontSize: 14.5 }}>{b.description}</p>}
          <div className="foot">
            {b.updated_at && <span>Updated {timeAgo(b.updated_at)}</span>}
          </div>
        </Link>
      </WithContextMenu>
      {creating && <TileNewItem boardId={b.id} onClose={() => setCreating(false)} />}
    </>
  );
}

/** A page in the small size: one line with its glyph, name and when it changed (boards' New item shows on hover). */
function PageLine({ page, canEdit, menu }: { page: Page; canEdit: boolean; menu: () => MenuEntry[] }) {
  const [creating, setCreating] = useState(false);
  const n = page.item;
  const add = page.kind === "board" && canEdit;
  return (
    <>
      <WithContextMenu items={menu}>
        <Link to={pageHref(page)} className="page-line" style={colorStyle(n.color)}>
          <PageGlyph page={page} />
          <span className="name">{n.name}</span>
          {n.updated_at && <span className="when">{timeAgo(n.updated_at)}</span>}
          {add && (
            <button className="btn icon sm line-add" title={`New item in ${n.name}`} aria-label={`New item in ${n.name}`}
              onClick={(e) => { e.preventDefault(); e.stopPropagation(); setCreating(true); }}>
              <PlusIcon />
            </button>
          )}
        </Link>
      </WithContextMenu>
      {creating && <TileNewItem boardId={n.id} onClose={() => setCreating(false)} />}
    </>
  );
}

/** A board tile's "New item", as in board view widgets: filled in first, created in the board's first group on Create.
 *  Every column shows (a tile is the board, not one of its views). The board loads when the dialog opens, not per tile. */
function TileNewItem({ boardId, onClose }: { boardId: string; onClose: () => void }) {
  const ws = useWorkspace();
  const board = useBoard(boardId);
  const members = useMembers(ws?.id);
  const { openRow } = useRowParam();
  const ctx = useBoardCtxValue(board.data, ws, members.data, openRow);
  if (!ctx) return null;
  return <NewItemDialog ctx={ctx} groupId={ctx.board.groups[0]?.id ?? null} onClose={onClose} first={viewColumns(ctx.board, undefined)} />;
}

/** A page without counts of its own: its ghost, name, kind and when it changed. */
function SimpleTile({ page, menu, className, kind, children }: {
  page: Extract<Page, { kind: "notebook" | "pane" }>; menu: () => MenuEntry[]; className: string; kind: string; children: React.ReactNode;
}) {
  const n = page.item;
  return (
    <WithContextMenu items={menu}>
      <Link to={pageHref(page)} className={`card accent-top glow bento-tile ${className}`} style={colorStyle(n.color, "--tile")}>
        {children}
        <div className="name">{n.name}</div>
        <div className="foot">
          <span>{kind}</span>
          <span>Updated {timeAgo(n.updated_at)}</span>
        </div>
      </Link>
    </WithContextMenu>
  );
}
