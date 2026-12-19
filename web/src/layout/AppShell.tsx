import {
  ArrowDownIcon, ArrowUpIcon, ChevronDownIcon, DoubleArrowLeftIcon, DoubleArrowRightIcon, ExitIcon, GearIcon, HamburgerMenuIcon, HomeIcon, LockClosedIcon, LockOpen1Icon, MagnifyingGlassIcon, MoonIcon,
  Pencil1Icon, PlusIcon, SunIcon, TrashIcon,
} from "@radix-ui/react-icons";
import { useFolders } from "../board/actions";
import { ThemedBrandMark } from "../components/ui/BrandMark";
import { EditionBanner, useChannel, useEditionGate } from "../edition";
import { useConfirm } from "../components/ui/confirm";
import { HoverScroll } from "../components/ui/HoverScroll";
import { ActionMenu, WithContextMenu, type MenuEntry } from "../components/ui/menu";
import { usePrompt } from "../components/ui/prompt";
import { useQueryClient } from "@tanstack/react-query";
import { DropdownMenu } from "radix-ui";
import { Suspense, useContext, useEffect, useMemo, useRef, useState } from "react";
import { Navigate, NavLink, Outlet, useLocation, useNavigate } from "react-router";
import { Avatar, Spinner, WorkspaceIcon } from "../components/ui/primitives";
import { api, errorMessage } from "../lib/api";
import { useApiAction, useMe, useMeta, useSaveAppearance } from "../lib/hooks";
import { useFileViewing } from "../lib/files";
import { lazyNamed, useOpenedOnce } from "../lib/lazy";
import { PHONE, useMediaQuery } from "../lib/media";
import { installPageKeys } from "../lib/pageKeys";
import { installSnapScroll } from "../lib/snap";
import { readLocal, readLocalJSON, setShownWorkspace, writeLocal, writeLocalJSON } from "../lib/storage";
import { canEditRole, isAdmin, type Folder } from "../lib/types";
import { between, colorStyle, cx, modShortcut, stepPosition } from "../lib/util";
import { hoverKeyFree, hovered } from "../lib/hoverKeys";
import { applyAppearance, legacyLight, resolveMode } from "../theme/engine";
import { resolveAppearance } from "../theme/schemes";
import { MdiIcon } from "../fields/icons";
import { InboxBell } from "./InboxBell";
import { NewWorkspaceDialog } from "./NewWorkspaceDialog";
import { PageGlyph, pageHref, pageListKeys, pageType, usePageMenu, usePages, useNewPage, type Page, type PageKind } from "./pageTypes";
import { usePublicLinksRequest } from "./publicLinks";
import { useRestoreRequest } from "../backups/restoreRequest";
import { useMergeRequest } from "../board/mergeRequest";
import { useExportRequest } from "../board/exportRequest";
import { usePdfQueue } from "../pdf/request";
import { SearchPalette } from "./SearchPalette";
import { isStartPage, startPageHref } from "./startPage";
import { WorkspaceContext, storeWorkspaceId, storedWorkspaceId, useWorkspaceFavicon } from "./workspace";
import { clearUnsaved } from "../lib/notebookStash";

const TrashDialog = lazyNamed(() => import("./TrashDialog"), "TrashDialog");
const PublicLinksHost = lazyNamed(() => import("../components/PublicLinksDialog"), "PublicLinksHost");
const MergeDialog = lazyNamed(() => import("../board/MergeDialog"), "MergeDialog");
const ExportDialog = lazyNamed(() => import("../board/ExportDialog"), "ExportDialog");
const RestoreBoardDialog = lazyNamed(() => import("../backups/RestoreBoardDialog"), "RestoreBoardDialog");
const FileViewerHost = lazyNamed(() => import("../components/FileViewer"), "FileViewerHost");
const PdfHost = lazyNamed(() => import("../pdf/PdfMaker"), "PdfHost");

export function AppShell() {
  const me = useMe();
  // A page of the edition in place of the app (the hosted rule "Require two-step verification").
  const gate = useEditionGate(me.data);
  // Cells read column-type facts from /meta (fields/types.ts), so boards wait for it.
  const meta = useMeta();
  const publicLinksUsed = useOpenedOnce(!!usePublicLinksRequest());
  const mergeUsed = useOpenedOnce(!!useMergeRequest());
  const exportUsed = useOpenedOnce(!!useExportRequest());
  const restoreUsed = useOpenedOnce(!!useRestoreRequest());
  const viewerUsed = useOpenedOnce(!!useFileViewing());
  const pdfUsed = useOpenedOnce(usePdfQueue().length > 0);
  const [wsId, setWsId] = useState<string | null>(storedWorkspaceId());
  const [navOpen, setNavOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  // Desktop only: the sidebar can shrink to an icon rail (remembered per browser).
  const [railed, setRailed] = useState(() => readLocal("sidebar-collapsed") === "1");
  const toggleRail = () => setRailed((v) => {
    writeLocal("sidebar-collapsed", v ? "0" : "1");
    return !v;
  });
  const location = useLocation();
  useEffect(() => setNavOpen(false), [location.pathname]);
  // Opening the app on Home goes to the member's start page instead, once; Home itself stays a click away.
  const [landing, setLanding] = useState(() => location.pathname === "/" && !location.search);
  useEffect(() => { if (me.data) setLanding(false); }, [me.data]);
  // Warm the two main pages once the current one has rendered, so moving between them doesn't wait on a download.
  useEffect(() => {
    const warm = () => { void import("../pages/Home"); void import("../pages/BoardPage"); };
    if (typeof requestIdleCallback === "function") {
      const id = requestIdleCallback(warm, { timeout: 5000 });
      return () => cancelIdleCallback(id);
    }
    const id = setTimeout(warm, 2000);
    return () => clearTimeout(id);
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setSearchOpen(true);
      }
      if ((e.metaKey || e.ctrlKey) && e.key === "/") {
        e.preventDefault();
        toggleRail();
      }
    };
    window.addEventListener("keydown", onKey);
    const uninstallPageKeys = installPageKeys();
    return () => {
      window.removeEventListener("keydown", onKey);
      uninstallPageKeys();
    };
  }, []);

  const workspace = useMemo(() => {
    const list = me.data?.workspaces ?? [];
    return list.find((w) => w.id === wsId) ?? list[0];
  }, [me.data, wsId]);
  const ctx = useMemo(() => ({ workspace, setWorkspace: (id: string) => { storeWorkspaceId(id); setShownWorkspace(id); setWsId(id); } }), [workspace]);
  // This tab's workspace, for the request hint and the live feed (lib/storage.ts): another tab may store another one.
  useEffect(() => { if (workspace) setShownWorkspace(workspace.id); }, [workspace]);
  useWorkspaceFavicon(workspace?.image);
  // The saved appearance follows the account; useSaveAppearance patches ["me"] first, so changes show at once.
  const appearance = me.data?.appearance;
  useEffect(() => { if (me.data) applyAppearance(resolveAppearance(appearance, legacyLight())); }, [me.data, appearance]);
  const snap = !!appearance?.snap;
  // Not on phones or touch screens: there it would pull every flick to an edge once it comes to rest.
  const touch = useMediaQuery(`${PHONE}, (hover: none) and (pointer: coarse)`);
  useEffect(() => (snap && !touch ? installSnapScroll() : undefined), [snap, touch]);

  if (me.isLoading) return <ShellFrame railed={railed} />;
  if (gate) return gate;
  if (meta.isLoading) return <ShellFrame railed={railed} />;
  if (me.error || !me.data) return <div className="auth-wrap"><div className="empty">Couldn't load your account. {errorMessage(me.error)}</div></div>;

  return (
    <WorkspaceContext.Provider value={ctx}>
      <div className={cx("shell", navOpen && "nav-open", railed && "sidebar-collapsed")} onClick={(e) => navOpen && e.target === e.currentTarget && setNavOpen(false)}>
        <Sidebar onSearch={() => setSearchOpen(true)} collapsed={railed} onToggleCollapsed={toggleRail} />
        <main className="main">
          <div className="topbar">
            <button className="btn ghost icon" onClick={() => setNavOpen(true)} aria-label="Open navigation"><HamburgerMenuIcon /></button>
            <span className="brand-name" style={{ fontSize: 18 }}>Plugboard</span>
            <span className="spacer" />
            <InboxBell side="bottom" />
            <button className="btn ghost icon" onClick={() => setSearchOpen(true)} aria-label="Search"><MagnifyingGlassIcon /></button>
          </div>
          <EditionBanner me={me.data} />
          {landing && startPageHref(workspace) ? <Navigate to={startPageHref(workspace)!} replace />
            : workspace || /^\/settings/.test(location.pathname) ? <Outlet /> : <NoWorkspace superadmin={!!me.data.superadmin} />}
        </main>
        {navOpen && <div style={{ position: "fixed", inset: 0, zIndex: 39 }} onClick={() => setNavOpen(false)} />}
      </div>
      <SearchPalette open={searchOpen} onOpenChange={setSearchOpen} />
      {publicLinksUsed && <Suspense fallback={null}><PublicLinksHost /></Suspense>}
      {mergeUsed && <Suspense fallback={null}><MergeDialog /></Suspense>}
      {exportUsed && <Suspense fallback={null}><ExportDialog /></Suspense>}
      {restoreUsed && <Suspense fallback={null}><RestoreBoardDialog /></Suspense>}
      {viewerUsed && <Suspense fallback={null}><FileViewerHost /></Suspense>}
      {pdfUsed && <Suspense fallback={null}><PdfHost /></Suspense>}
    </WorkspaceContext.Provider>
  );
}

/** The shell's frame while `/me` and `/meta` load: the sidebar and the page in their places, so nothing moves when they
 *  arrive. A spinner shows only when the wait is long (`.boot-spinner` fades in after half a second). */
function ShellFrame({ railed }: { railed: boolean }) {
  return (
    <div className={cx("shell", railed && "sidebar-collapsed")} aria-busy="true">
      <aside className="sidebar" />
      <main className="main">
        <div className="topbar" aria-hidden="true">
          <span className="btn ghost icon" />
          <span className="brand-name" style={{ fontSize: 18 }}>Plugboard</span>
        </div>
        <div className="page"><div className="boot-spinner"><Spinner /></div></div>
      </main>
    </div>
  );
}

function NoWorkspace({ superadmin }: { superadmin: boolean }) {
  return (
    <div className="page"><div className="page-inner">
      <div className="empty">
        <h3>You're not in a workspace yet</h3>
        <p className="muted">{superadmin ? "Create one from the workspace menu, or add yourself to one in Server settings." : "Ask a superadmin, or an admin of the workspace you need, to add you."}</p>
      </div>
    </div></div>
  );
}

function Sidebar({ onSearch, collapsed, onToggleCollapsed }: { onSearch: () => void; collapsed: boolean; onToggleCollapsed: () => void }) {
  // The sidebar collapses to the icon rail only on wide screens (layout.css); narrow screens show the full drawer.
  const railed = useMediaQuery(WIDE) && collapsed;
  const me = useMe();
  const { workspace, setWorkspace } = useWorkspaceCtx();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const confirm = useConfirm();
  const run = useApiAction();
  const [newWs, setNewWs] = useState(false);
  const [trash, setTrash] = useState(false);
  const trashUsed = useOpenedOnce(trash);
  const saveAppearance = useSaveAppearance();
  const channel = useChannel();
  const appearance = resolveAppearance(me.data?.appearance, legacyLight());
  const dark = resolveMode(appearance.mode) === "dark";
  /** An explicit mode (leaving "system"), keeping the chosen schemes. */
  const toggleMode = () => saveAppearance({ ...appearance, mode: dark ? "light" : "dark" });

  return (
    <aside className="sidebar">
      <div className="sidebar-head">
        <NavLink to="/" className="brand" title="Plugboard"><ThemedBrandMark /><span className="brand-name">Plugboard</span>{channel === "beta" && <span className="brand-beta" title="This workspace runs the beta version of Plugboard">Beta</span>}</NavLink>
        <InboxBell />
      </div>
      <DropdownMenu.Root>
        <DropdownMenu.Trigger asChild>
          <button className="ws-switch" title={collapsed ? workspace?.name : undefined}>
            <WorkspaceIcon name={workspace?.name} image={workspace?.image} />
            <span style={{ minWidth: 0, flex: 1 }}>
              <div className="truncate" style={{ fontWeight: 650 }}>{workspace?.name}</div>
              <div className="hint">{workspace?.role}</div>
            </span>
          </button>
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content className="pop-frame" sideOffset={4} align="start" collisionPadding={8}>
            <HoverScroll className="menu" style={{ width: 240 }}>
              <DropdownMenu.Label className="menu-label tag">Workspaces</DropdownMenu.Label>
              {me.data?.workspaces.map((w) => (
                <DropdownMenu.Item key={w.id} className="menu-item" onSelect={() => { setWorkspace(w.id); navigate(startPageHref(w) ?? "/"); }}>
                  <WorkspaceIcon name={w.name} image={w.image} size={22} />
                  <span className="truncate">{w.name}</span>
                  {w.id === workspace?.id && <span className="shortcut">✓</span>}
                </DropdownMenu.Item>
              ))}
              {(me.data?.superadmin || isAdmin(workspace?.role)) && <DropdownMenu.Separator className="menu-sep" />}
              {isAdmin(workspace?.role) && (
                <DropdownMenu.Item className="menu-item" onSelect={() => navigate("/settings/workspace")}><GearIcon /> Workspace settings</DropdownMenu.Item>
              )}
              {me.data?.superadmin && <DropdownMenu.Item className="menu-item" onSelect={() => setNewWs(true)}><PlusIcon /> New workspace</DropdownMenu.Item>}
              {workspace && (
                <DropdownMenu.Item className="menu-item danger" onSelect={async () => {
                  if (!(await confirm({ title: `Leave “${workspace.name}”?`, description: "You'll lose access until someone invites you again.", confirm: "Leave", danger: true }))) return;
                  await run(async () => {
                    await api.del(`/workspaces/${workspace.id}/members/${me.data?.user.id}`);
                    await qc.invalidateQueries({ queryKey: ["me"] });
                    navigate("/");
                  }, { failed: "Couldn't leave workspace" });
                }}><ExitIcon /> Leave workspace</DropdownMenu.Item>
              )}
            </HoverScroll>
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu.Root>
      <nav className="nav-section">
        <NavLink to="/" end className={({ isActive }) => cx("nav-link", isActive && "active")} title={collapsed ? "Home" : undefined}>
          <HomeIcon /> <span className="nav-label">Home</span>
        </NavLink>
        <button className="nav-link" style={{ background: "none", border: "none", width: "100%" }} onClick={onSearch} title={collapsed ? `Search (${modShortcut("K")})` : undefined}>
          <MagnifyingGlassIcon /> <span className="nav-label">Search</span> <span className="count"><span className="kbd">{modShortcut("K")}</span></span>
        </button>
        <BoardNav railed={railed} />
      </nav>
      <div className="sidebar-footer">
        <DropdownMenu.Root>
          <DropdownMenu.Trigger asChild>
            <button className="user-btn" title={collapsed ? me.data?.user.name : undefined}>
              <Avatar name={me.data?.user.name} image={me.data?.user.image} seed={me.data?.user.id} />
              <span style={{ minWidth: 0 }}>
                <div className="truncate" style={{ fontWeight: 600, fontSize: 14.5 }}>{me.data?.user.name}</div>
                <div className="hint truncate">{me.data?.user.email}</div>
              </span>
            </button>
          </DropdownMenu.Trigger>
          <DropdownMenu.Portal>
            <DropdownMenu.Content className="pop-frame" side="top" align="start" sideOffset={6} collisionPadding={8}>
              <HoverScroll className="menu">
                <DropdownMenu.Item className="menu-item" onSelect={() => navigate("/settings/profile")}><GearIcon /> Settings</DropdownMenu.Item>
                {canEditRole(workspace?.role) && <DropdownMenu.Item className="menu-item" onSelect={() => setTrash(true)}><TrashIcon /> Trash</DropdownMenu.Item>}
                {canEditRole(workspace?.role) && <DropdownMenu.Item className="menu-item" onSelect={() => navigate("/import")}><MdiIcon name="tray-arrow-up" /> Import</DropdownMenu.Item>}
                <DropdownMenu.Item className="menu-item" onSelect={() => navigate("/export")}><MdiIcon name="tray-arrow-down" /> Export</DropdownMenu.Item>
                <DropdownMenu.Item className="menu-item" onSelect={toggleMode}>
                  {dark ? <SunIcon /> : <MoonIcon />} Switch to {dark ? "light" : "dark"}
                </DropdownMenu.Item>
                <DropdownMenu.Separator className="menu-sep" />
                <DropdownMenu.Item className="menu-item" onSelect={async () => { const { authClient } = await import("../lib/auth"); await authClient.signOut(); clearUnsaved(); qc.clear(); navigate("/signin"); }}>
                  <ExitIcon /> Sign out
                </DropdownMenu.Item>
              </HoverScroll>
            </DropdownMenu.Content>
          </DropdownMenu.Portal>
        </DropdownMenu.Root>
        <button className="btn ghost icon sm sidebar-toggle" onClick={onToggleCollapsed}
          title={`${collapsed ? "Expand" : "Collapse"} sidebar (${modShortcut("/")})`} aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}>
          {collapsed ? <DoubleArrowRightIcon /> : <DoubleArrowLeftIcon />}
        </button>
      </div>
      <NewWorkspaceDialog open={newWs} onOpenChange={setNewWs} onCreated={(w) => { setWorkspace(w.id); navigate("/"); }} />
      {trashUsed && <Suspense fallback={null}><TrashDialog open={trash} onOpenChange={setTrash} workspaceId={workspace?.id} /></Suspense>}
    </aside>
  );
}

function useWorkspaceCtx() {
  return useContext(WorkspaceContext);
}

type NavDrag = { type: PageKind | "folder"; id: string } | null;
/** Where a drag would land: before or after the row `i:<id>` or `f:<id>`, into the folder `f:<id>`, or `end`. */
type NavOver = { key: string; after?: boolean; into?: boolean };
/** Screens wide enough for the collapsed icon rail (layout.css). */
const WIDE = "(min-width: 861px)";
/** Within this distance (px) of the sidebar's top or bottom edge, a drag scrolls the list. */
const SCROLL_EDGE = 32;
/** Pages of every kind share the sidebar: one order (`position`) within each folder, and at the top level one order with
 *  the folders. The order is each person's own (the lists come with the caller's positions, `PUT /sidebar/…` sets one), so
 *  anyone may drag to reorder; moving a page into or out of a folder changes it for the workspace, so only editors may. */
type TopItem = { kind: "folder"; item: Folder } | Page;

function BoardNav({ railed }: { railed: boolean }) {
  const { workspace } = useWorkspaceCtx();
  const pages = usePages(workspace?.id);
  const folders = useFolders(workspace?.id);
  const pageMenu = usePageMenu(workspace?.id);
  const newPage = useNewPage(workspace?.id);
  const apiAction = useApiAction();
  const prompt = usePrompt();
  const confirm = useConfirm();
  const canEdit = canEditRole(workspace?.role);
  const location = useLocation();
  const navigate = useNavigate();
  const [drag, setDrag] = useState<NavDrag>(null);
  const [over, setOver] = useState<NavOver | null>(null);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>(() => readLocalJSON("plugboard:folders", {}));
  const toggle = (id: string) => setCollapsed((c) => {
    const n = { ...c, [id]: !c[id] };
    writeLocalJSON("plugboard:folders", n);
    return n;
  });
  const me = useMe();
  /** Folder and list changes refresh every list (a folder's visibility and order apply to what's inside). */
  const run = (fn: () => Promise<unknown>, failed: string) =>
    apiAction(fn, { failed, invalidate: [["folders", workspace?.id], ...pageListKeys(workspace?.id)] });
  const setFolderVisibility = async (f: Folder, visibility: "workspace" | "private") => {
    const ok = await confirm(visibility === "private"
      ? { title: `Make “${f.name}” private?`, description: "Only you will see the folder and everything in it. Pages other people made private in it move to the top level of their sidebar.", confirm: "Make private" }
      : { title: `Share “${f.name}”?`, description: "Everyone in this workspace will see the folder and everything in it, except pages made private on their own.", confirm: "Share with workspace" });
    if (ok) await run(() => api.patch(`/folders/${f.id}`, { visibility }), "Couldn't change visibility");
  };
  const newFolder = async () => {
    const name = await prompt({ title: "New folder", placeholder: "Folder name", confirm: "Create" });
    if (!name?.trim() || !workspace) return;
    await run(() => api.post(`/workspaces/${workspace.id}/folders`, { name: name.trim() }), "Couldn't create folder");
  };
  const addMenu: MenuEntry[] = canEdit ? [
    ...newPage.entries(),
    { label: "New folder", icon: <MdiIcon name="folder-plus-outline" />, onSelect: newFolder },
  ] : [];
  const folderMenu = (f: Folder): MenuEntry[] => [
    { label: collapsed[f.id] ? "Expand" : "Collapse", icon: <ChevronDownIcon />, onSelect: () => toggle(f.id) },
    canEdit && { label: "Rename", icon: <Pencil1Icon />, onSelect: async () => {
      const name = await prompt({ title: "Rename folder", value: f.name });
      if (name?.trim()) await run(() => api.patch(`/folders/${f.id}`, { name: name.trim() }), "Couldn't rename folder");
    } },
    canEdit && { kind: "colors", label: "Color", value: f.color, onSelect: (c) => run(() => api.patch(`/folders/${f.id}`, { color: c }), "Couldn't update folder") },
    canEdit && (!f.created_by || f.created_by === me.data?.user.id) && (f.visibility === "private"
      ? { label: "Share with workspace", icon: <LockOpen1Icon />, onSelect: () => setFolderVisibility(f, "workspace") }
      : { label: "Make private (only me)", icon: <LockClosedIcon />, onSelect: () => setFolderVisibility(f, "private") }),
    canEdit && { kind: "separator" },
    canEdit && { kind: "sub", label: "New page here", icon: <PlusIcon />, items: newPage.entries({ folderId: f.id }) },
    ...addMenu,
    canEdit && { kind: "separator" },
    canEdit && { label: "Delete folder", icon: <TrashIcon />, danger: true, onSelect: async () => {
      if (!(await confirm({ title: `Delete folder “${f.name}”?`, description: "Its pages move back to the top level; nothing is deleted.", confirm: "Delete folder", danger: true }))) return;
      await run(() => api.del(`/folders/${f.id}`), "Couldn't delete folder");
    } },
  ];

  const allItems = pages.pages;
  const allFolders = folders.data ?? [];
  const folderIds = new Set(allFolders.map((f) => f.id));
  const containerOf = (it: Page) => (it.item.folder_id && folderIds.has(it.item.folder_id) ? it.item.folder_id : null);
  const loose = allItems.filter((it) => containerOf(it) === null);
  // The top level holds folders and the pages outside them, in one order.
  const top: TopItem[] = [...allFolders.map((item) => ({ kind: "folder" as const, item })), ...loose].sort((a, b) => a.item.position - b.item.position);
  const dragged: TopItem | undefined = !drag ? undefined
    : drag.type === "folder" ? top.find((t) => t.kind === "folder" && t.item.id === drag.id) : allItems.find((it) => it.item.id === drag.id);
  const draggedPage = dragged && dragged.kind !== "folder" ? dragged : undefined;

  /** Whether the dragged one may land in `folderId` (null: the top level): anywhere for editors, else only where it is. */
  const canDropIn = (folderId: string | null) => canEdit || !draggedPage || containerOf(draggedPage) === folderId;
  /** Put the dragged folder or page at `position` in this person's order; pages may also move into `folderId`. */
  const place = (d: TopItem, position: number, folderId: string | null) => {
    if (d.kind !== "folder" && containerOf(d) !== folderId) {
      if (canEdit) run(() => api.patch(`/${pageType(d.kind).path}/${d.item.id}`, { position, folder_id: folderId }), "Couldn't move");
      return;
    }
    run(() => api.put(`/sidebar/${d.kind}/${d.item.id}`, { position }), "Couldn't move");
  };
  /** Before or after `target` among `siblings` (which may include the dragged one). */
  const positionBeside = (siblings: TopItem[], target: TopItem, after: boolean) => {
    const rest = siblings.filter((t) => t.item.id !== dragged?.item.id);
    const i = rest.findIndex((t) => t.item.id === target.item.id);
    return after ? between(target.item.position, rest[i + 1]?.item.position) : between(rest[i - 1]?.item.position, target.item.position);
  };
  /** Beside a top-level folder or page: folders and pages alike. */
  const dropBeside = (target: TopItem, after: boolean) => {
    if (dragged && dragged.item.id !== target.item.id) place(dragged, positionBeside(top, target, after), null);
  };
  /** Beside a page inside a folder: pages only, which join that folder. */
  const dropBesideNested = (target: Page, after: boolean) => {
    const folderId = containerOf(target);
    if (!draggedPage || draggedPage.item.id === target.item.id) return;
    place(draggedPage, positionBeside(allItems.filter((it) => containerOf(it) === folderId), target, after), folderId);
  };
  /** At the end of a folder (pages) or of the top level (anything). */
  const dropInto = (folderId: string | null) => {
    if (!dragged || (folderId && dragged.kind === "folder") || !canDropIn(folderId)) return;
    const siblings: TopItem[] = folderId ? allItems.filter((it) => containerOf(it) === folderId) : top;
    const last = siblings.filter((t) => t.item.id !== dragged.item.id).pop();
    place(dragged, between(last?.item.position, undefined), folderId);
  };
  /** Move up and Move down in a sidebar menu: the keyboard's way to reorder (a drag needs a pointer). A step past the
   *  neighbor among the same siblings, in this person's order; nothing moves into or out of a folder. */
  const stepEntries = (d: TopItem): MenuEntry[] => {
    const folderId = d.kind === "folder" ? null : containerOf(d);
    const siblings: TopItem[] = folderId ? allItems.filter((it) => containerOf(it) === folderId).sort((a, b) => a.item.position - b.item.position) : top;
    const i = siblings.findIndex((t) => t.item.id === d.item.id);
    const to = (dir: -1 | 1) => {
      const position = stepPosition(siblings.map((t) => t.item.position), i, dir);
      if (position !== null) run(() => api.put(`/sidebar/${d.kind}/${d.item.id}`, { position }), "Couldn't move");
    };
    return [
      { label: "Move up", icon: <ArrowUpIcon />, disabled: i <= 0, onSelect: () => to(-1) },
      { label: "Move down", icon: <ArrowDownIcon />, disabled: i < 0 || i >= siblings.length - 1, onSelect: () => to(1) },
    ];
  };
  // ⌥/⌘ ↑/↓ step through the pages as the sidebar lists them, skipping collapsed folders' pages.
  const order = top.flatMap((t) => (t.kind !== "folder" ? [t] : collapsed[t.item.id] ? [] : allItems.filter((it) => containerOf(it) === t.item.id)));
  const hrefs = order.map(pageHref);
  const hrefKey = hrefs.join(" ");
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.key !== "ArrowUp" && e.key !== "ArrowDown") || !(e.altKey || e.metaKey) || e.ctrlKey || e.shiftKey || e.defaultPrevented || !hrefs.length) return;
      if ((e.target as HTMLElement | null)?.closest?.("input, textarea, select, [contenteditable]:not([contenteditable=false])")) return;
      if (document.querySelector("[role=menu], [role=listbox], [role=dialog][aria-modal=true]")) return;
      e.preventDefault();
      const i = hrefs.indexOf(window.location.pathname);
      const next = e.key === "ArrowDown" ? (i < 0 ? 0 : Math.min(i + 1, hrefs.length - 1)) : (i < 0 ? hrefs.length - 1 : Math.max(i - 1, 0));
      if (next === i) return;
      navigate(hrefs[next]);
      requestAnimationFrame(() => document.querySelector(".board-nav .nav-link.active")?.scrollIntoView({ block: "nearest" }));
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [hrefKey]);  // eslint-disable-line react-hooks/exhaustive-deps
  // ← and → close and open the folder under the pointer (also from a page inside it), else the folder with the focus:
  // the keys of a board's groups (board/GroupSection.tsx `hoverToggle`).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const open = e.key === "ArrowRight";
      if ((!open && e.key !== "ArrowLeft") || !hoverKeyFree(e)) return;
      const folder = hovered(".board-nav .nav-folder") ?? document.querySelector(".board-nav .nav-folder :focus-visible")?.closest<HTMLElement>(".nav-folder");
      const head = folder?.querySelector<HTMLElement>(".folder-link");
      if (!head) return;
      e.preventDefault();
      if ((head.dataset.collapsed === "true") === open) head.click();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  const end = () => { setDrag(null); setOver(null); };
  const first = top.find((t) => t.item.id !== dragged?.item.id);
  /** The drop that the element `el` (a `data-nav-drop` one) takes at the pointer's height `y`. null: this element
   *  refuses the dragged one, so the next `data-nav-drop` element around it decides. "none": nothing takes it. */
  const overAt = (el: HTMLElement, y: number): NavOver | null | "none" => {
    if (!dragged) return "none";
    const [kind, id] = (el.dataset.navDrop ?? "").split(":");
    if (id === dragged.item.id) return "none";
    const r = el.getBoundingClientRect();
    const along = (y - r.top) / r.height;
    switch (kind) {
      case "i": {
        // Inside a folder only pages land beside a page; at the top level folders do too.
        const it = allItems.find((p) => p.item.id === id);
        const folderId = it ? containerOf(it) : null;
        return it && (!folderId || draggedPage) && canDropIn(folderId) ? { key: `i:${id}`, after: along > 0.5 } : null;
      }
      case "f": {
        // A folder dropped on a folder goes above or below it. A page goes above it from the top third, otherwise inside.
        const z = dragged.kind === "folder" ? { after: along > 0.5, into: false } : { after: false, into: along > 0.3 };
        if (z.into && !canDropIn(id)) z.into = false;
        return z.into || canDropIn(null) ? { key: `f:${id}`, ...z } : null;
      }
      case "h": return draggedPage && canDropIn(id) ? { key: `f:${id}`, into: true } : null;
      // The "Pages" heading takes drops for the very top: they go before the first folder or page, shown on that row.
      case "top": return first && canDropIn(null) ? { key: `${first.kind === "folder" ? "f" : "i"}:${first.item.id}`, after: false, into: false } : null;
      case "end": return canDropIn(null) ? { key: "end" } : null;
    }
    return null;
  };
  /** The drop under the pointer at (x, y), if any. */
  const hit = (x: number, y: number): NavOver | null => {
    let el = document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-nav-drop]") ?? null;
    while (el) {
      const o = overAt(el, y);
      if (o === "none") return null;
      if (o) return o;
      el = el.parentElement?.closest<HTMLElement>("[data-nav-drop]") ?? null;
    }
    return null;
  };
  const drop = (o: NavOver | null) => {
    if (!o || !dragged) return;
    const [kind, id] = o.key.split(":");
    if (kind === "end") return dropInto(null);
    if (kind === "f") {
      const f = allFolders.find((x) => x.id === id);
      if (f && o.into) dropInto(f.id);
      else if (f) dropBeside({ kind: "folder", item: f }, !!o.after);
      return;
    }
    const it = allItems.find((p) => p.item.id === id);
    if (it && containerOf(it)) dropBesideNested(it, !!o.after);
    else if (it) dropBeside(it, !!o.after);
  };
  // The window listeners of a drag outlive renders: they call this render's functions through `live`.
  const live = useRef({ hit, drop });
  live.current = { hit, drop };
  const gesture = useRef<{ cancel: () => void; track: () => void } | null>(null);
  useEffect(() => () => gesture.current?.cancel(), []);
  // The first render with the drag marks its drop target (the move that started it ran before `dragged` was known).
  useEffect(() => { if (drag) gesture.current?.track(); }, [drag]);
  /** A press on a row starts a drag only after the pointer moves up or down by the row's height, out of the row's
   *  bounds, so a click that slips a little stays a click. Touch scrolls instead, and the collapsed rail has no drag. */
  const press = (e: React.PointerEvent<HTMLElement>, d: NonNullable<NavDrag>) => {
    if (railed || e.button !== 0 || e.pointerType === "touch" || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
    gesture.current?.cancel();
    const pointerId = e.pointerId, startY = e.clientY, height = e.currentTarget.getBoundingClientRect().height;
    const scroller = e.currentTarget.closest<HTMLElement>(".nav-section");
    let started = false, x = e.clientX, y = startY, frame = 0;
    const track = () => setOver(live.current.hit(x, y));
    // Near the top or bottom edge of the sidebar the list scrolls while the pointer stays there.
    const scroll = () => {
      frame = 0;
      if (!scroller) return;
      const r = scroller.getBoundingClientRect();
      const dir = y < r.top + SCROLL_EDGE ? -1 : y > r.bottom - SCROLL_EDGE ? 1 : 0;
      if (!dir) return;
      const before = scroller.scrollTop;
      scroller.scrollTop += dir * 8;
      if (scroller.scrollTop === before) return;
      track();
      frame = requestAnimationFrame(scroll);
    };
    const move = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      x = ev.clientX; y = ev.clientY;
      if (!started) {
        if (Math.abs(y - startY) < height) return;
        started = true;
        document.body.classList.add("nav-dragging");
        window.getSelection()?.removeAllRanges();
        setDrag(d);
      }
      track();
      if (!frame) frame = requestAnimationFrame(scroll);
    };
    const up = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      if (started) {
        live.current.drop(live.current.hit(ev.clientX, ev.clientY));
        // The click that ends a drag neither opens the page nor opens or closes the folder.
        const swallow = (c: MouseEvent) => { c.preventDefault(); c.stopPropagation(); };
        window.addEventListener("click", swallow, { capture: true, once: true });
        setTimeout(() => window.removeEventListener("click", swallow, true), 0);
      }
      cancel();
    };
    const key = (ev: KeyboardEvent) => {
      if (!started || ev.key !== "Escape") return;
      ev.preventDefault(); ev.stopPropagation();
      cancel();
    };
    const cancel = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("blur", cancel);
      cancelAnimationFrame(frame);
      document.body.classList.remove("nav-dragging");
      gesture.current = null;
      if (started) end();
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("keydown", key, true);
    window.addEventListener("blur", cancel);
    gesture.current = { cancel, track };
  };

  const itemLink = (it: Page, nested: boolean) => {
    const { item } = it;
    const isOver = over?.key === `i:${item.id}`;
    const to = pageHref(it);
    const menu = () => [
      ...pageMenu(it, canEdit),
      { kind: "separator" } as MenuEntry,
      ...stepEntries(it),
      ...(canEdit ? [{ kind: "separator" } as MenuEntry, ...addMenu] : []),
    ];
    return (
      <WithContextMenu key={item.id} items={menu}>
        <NavLink to={to}
          className={cx("nav-link", location.pathname === to && "active", nested && "nested", drag?.id === item.id && "dragging",
            isOver && (over?.after ? "drop-after" : "drop-before"))}
          style={colorStyle(item.color)} draggable={false} title={item.name} data-nav-drop={`i:${item.id}`}
          onPointerDown={(e) => press(e, { type: it.kind, id: item.id })}>
          <PageGlyph page={it} />
          <span className="truncate nav-label">{item.name}</span>
          {isStartPage(workspace, it) && <HomeIcon className="nav-lock" aria-label="Your home page" />}
          {item.visibility === "private" && <LockClosedIcon className="nav-lock" aria-label="Private" />}
        </NavLink>
      </WithContextMenu>
    );
  };

  const folderBlock = (f: Folder) => {
    const inside = allItems.filter((it) => containerOf(it) === f.id);
    const here = over?.key === `f:${f.id}` ? over : null;
    return (
      <div key={f.id} className={cx("nav-folder", here?.into && "drop-over")}>
        <WithContextMenu items={() => [...folderMenu(f).slice(0, 1), ...stepEntries({ kind: "folder", item: f }), ...folderMenu(f).slice(1)]}>
          <button className={cx("nav-link folder-link", drag?.id === f.id && "dragging", here && !here.into && (here.after ? "drop-after" : "drop-before"))}
            onClick={() => toggle(f.id)} data-collapsed={!!collapsed[f.id]} style={colorStyle(f.color)} title={f.name}
            data-nav-drop={`f:${f.id}`} onPointerDown={(e) => press(e, { type: "folder", id: f.id })}>
            <span className="folder-glyph" aria-hidden><MdiIcon name={collapsed[f.id] ? "folder-outline" : "folder-open-outline"} /></span>
            <span className="truncate nav-label" style={{ fontWeight: 650 }}>{f.name}</span>
            {f.visibility === "private" && <LockClosedIcon className="nav-lock" aria-label="Private" />}
            <span className="count">{inside.length}</span>
            <ChevronDownIcon className="folder-caret" data-collapsed={!!collapsed[f.id]} />
          </button>
        </WithContextMenu>
        {!collapsed[f.id] && inside.map((it) => itemLink(it, true))}
        {!collapsed[f.id] && !inside.length && (
          <p className="hint nested-hint" data-nav-drop={`h:${f.id}`}>Drag pages here</p>
        )}
      </div>
    );
  };

  return (
    <WithContextMenu items={addMenu} disabled={!canEdit}>
      <div className="board-nav" data-nav-drop="end">
        <div className="nav-heading" data-nav-drop="top">
          <span className="tag">Pages</span>
          {canEdit && (
            <ActionMenu items={addMenu} align="end">
              <button className="btn ghost icon sm" aria-label="New page or folder"><PlusIcon /></button>
            </ActionMenu>
          )}
        </div>
        {pages.isLoading && <Spinner />}
        {top.map((t) => (t.kind === "folder" ? folderBlock(t.item) : itemLink(t, false)))}
        {pages.ready && !allItems.length && !allFolders.length && <p className="hint" style={{ padding: "4px 10px" }}>No pages yet.</p>}
        <div className="nav-spacer" />
        {newPage.dialogs}
      </div>
    </WithContextMenu>
  );
}
