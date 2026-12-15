/** The kinds of page: what the sidebar, folders, the Pages widget, search and the "New page" menus list. A new kind needs
 *  an entry in PAGE_TYPES (its list query, menu and create dialog), its route in App.tsx, a tile in widgets/PagesWidget.tsx,
 *  its live-update keys in lib/realtime.ts, and its server side (model, `access.Visibility`, grants, nav position). */
import type { UseQueryResult } from "@tanstack/react-query";
import { useState, type ComponentType, type ReactNode } from "react";
import { useBoardActions } from "../board/actions";
import type { MenuEntry } from "../components/ui/menu";
import { MdiIcon } from "../fields/icons";
import { useBoards, useNotebooks, usePanes } from "../lib/hooks";
import type { BoardSummary, NotebookSummary, PaneSummary } from "../lib/types";
import { NewBoardDialog } from "./NewBoardDialog";
import { NewPageDialog, type NewPageProps } from "./NewPageDialog";
import { usePageActions } from "./pageActions";
import { useStartPageEntry } from "./startPage";

export type Page =
  | { kind: "board"; item: BoardSummary }
  | { kind: "notebook"; item: NotebookSummary }
  | { kind: "pane"; item: PaneSummary };
export type PageKind = Page["kind"];
type ItemOf<K extends PageKind> = Extract<Page, { kind: K }>["item"];

export interface PageTypeDef<K extends PageKind = PageKind> {
  kind: K;
  /** "Board"; lower-cased in "New board". */
  label: string;
  /** One line for the "Add page" menu. */
  description: string;
  /** Material Design Icons glyph shown beside its name (boards draw a colored dot instead). */
  glyph: string;
  /** API collection and route segment (`/api/v1/<path>/<id>`, `/<path>/<id>`); `[path, workspaceId]` is its list's query key. */
  path: string;
  useList: (workspaceId: string | undefined) => UseQueryResult<ItemOf<K>[]>;
  /** The page's menu (sidebar, tiles), as a hook so it can use the kind's own actions. */
  useMenu: (workspaceId: string | undefined) => (item: ItemOf<K>, canEdit: boolean) => MenuEntry[];
  Create: ComponentType<NewPageProps>;
  /** What the Export page offers for it (pages/ExportPage.tsx); PDFs are made by pdf/PdfMaker.tsx, HTML files by
   *  board/htmlExport.ts. */
  exports: ExportFormat[];
}

export type ExportFormat = "csv" | "xlsx" | "pdf" | "html";

const def = <K extends PageKind>(d: PageTypeDef<K>) => d as unknown as PageTypeDef;

export const PAGE_TYPES: PageTypeDef[] = [
  def({
    kind: "board", label: "Board", description: "Items in typed columns, shown as a table, Kanban, calendar or Gantt chart.", glyph: "table", path: "boards",
    useList: useBoards, useMenu: (ws) => useBoardActions(ws).menu, Create: NewBoardDialog, exports: ["csv", "xlsx", "pdf", "html"],
  }),
  def({
    kind: "notebook", label: "Notebook", description: "A shared document that can mention items and boards.", glyph: "notebook-outline", path: "notebooks",
    useList: useNotebooks, useMenu: (ws) => usePageActions("notebook", ws).menu,
    Create: (p) => <NewPageDialog {...p} kind="notebook" privateHint="members can edit shared notebooks." />, exports: ["pdf"],
  }),
  def({
    kind: "pane", label: "Pane", description: "A dashboard of widgets everyone in the workspace sees.", glyph: "view-dashboard-outline", path: "panes",
    useList: usePanes, useMenu: (ws) => usePageActions("pane", ws).menu,
    Create: (p) => <NewPageDialog {...p} kind="pane" privateHint="members can edit its layout, and each person sees only the widgets they have access to." />,
    exports: [],  // PDF off for now (pdf/ still renders panes)
  }),
];

export const pageType = (kind: PageKind) => PAGE_TYPES.find((t) => t.kind === kind)!;
export const pageHref = (p: Page) => `/${pageType(p.kind).path}/${p.item.id}`;
/** Query keys of every kind's list, to refresh them all (folder changes apply to whatever is inside). */
export const pageListKeys = (workspaceId: string | undefined) => PAGE_TYPES.map((t) => [t.path, workspaceId]);

/** Every page the user can see in the workspace, in sidebar order. `ready` once every kind has loaded. */
export function usePages(workspaceId: string | undefined) {
  // PAGE_TYPES never changes, so these hooks run in the same order on every render.
  const lists = PAGE_TYPES.map((t) => ({ kind: t.kind, q: t.useList(workspaceId) }));
  const pages = lists.flatMap(({ kind, q }) => ((q.data ?? []) as Page["item"][]).map((item) => ({ kind, item }) as Page))
    .sort((a, b) => a.item.position - b.item.position);
  return { pages, isLoading: lists.some(({ q }) => q.isLoading), ready: lists.every(({ q }) => !!q.data) };
}

/** A menu for any page, whatever its kind: its kind's entries, with "Make home" (anyone may) closing the first group. */
export function usePageMenu(workspaceId: string | undefined): (page: Page, canEdit: boolean) => MenuEntry[] {
  const menus = Object.fromEntries(PAGE_TYPES.map((t) => [t.kind, t.useMenu(workspaceId)]));
  const startEntry = useStartPageEntry(workspaceId);
  return (page, canEdit) => {
    const entries = menus[page.kind](page.item, canEdit);
    const sep = entries.findIndex((e) => !!e && typeof e === "object" && "kind" in e && e.kind === "separator");
    const at = sep < 0 ? entries.length : sep;
    return [...entries.slice(0, at), startEntry(page), ...entries.slice(at)];
  };
}

/** The glyph beside a page's name: a dot with its initial for boards, its kind's icon otherwise. */
export function PageGlyph({ page }: { page: Page }) {
  if (page.kind === "board") return <span className="board-dot" data-initial={page.item.name.trim()[0]?.toUpperCase() ?? ""} />;
  const t = pageType(page.kind);
  return <span className="page-glyph" aria-label={t.label}><MdiIcon name={t.glyph} /></span>;
}

/** "New page" menu entries, one per kind, and the dialogs they open. `described` adds each kind's description (the
 *  "Add page" menus); otherwise entries read "New board", "New notebook"… */
export function useNewPage(workspaceId: string | undefined) {
  const [creating, setCreating] = useState<{ kind: PageKind; folderId: string | null } | null>(null);
  const entries = ({ folderId = null, described = false }: { folderId?: string | null; described?: boolean } = {}): MenuEntry[] =>
    PAGE_TYPES.map((t) => ({
      label: described ? <PageTypeLabel type={t} /> : `New ${t.label.toLowerCase()}`,
      icon: <MdiIcon name={t.glyph} />,
      onSelect: () => setCreating({ kind: t.kind, folderId }),
    }));
  const dialogs: ReactNode = workspaceId && PAGE_TYPES.map(({ kind, Create }) => (
    <Create key={kind} open={creating?.kind === kind} onOpenChange={(o) => !o && setCreating(null)} workspaceId={workspaceId}
      folderId={creating?.kind === kind ? creating.folderId : null} />
  ));
  return { entries, dialogs, create: (kind: PageKind, folderId: string | null = null) => setCreating({ kind, folderId }) };
}

function PageTypeLabel({ type }: { type: PageTypeDef }) {
  return <span className="menu-rich"><span>{type.label}</span><span className="hint">{type.description}</span></span>;
}
