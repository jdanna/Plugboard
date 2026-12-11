/** A public link (`/p/:token`): one board view, pane or notebook for anyone with the link, read-only and live (while the
 *  page is visible it polls the page's version and fetches again only what a new version makes out of date,
 *  lib/publicPoll.ts; there's no live feed without an account), or a board's form (PublicForm). Every call goes through the link (lib/api.ts
 *  `setPublicLink`), whose server routes answer only within what the page shows. The usual views, widgets and notebook
 *  editor render it, as a workspace viewer would see them. */
import { LockClosedIcon, MagnifyingGlassIcon } from "@radix-ui/react-icons";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Suspense, useEffect, useMemo, useState } from "react";
import { useParams } from "react-router";
import { BoardContext, useBoardCtxValue } from "../board/context";
import { activeFilters } from "../board/Toolbar";
import { BrandMark } from "../components/ui/BrandMark";
import { nativeContextMenu } from "../components/ui/menu";
import { Skeleton, TitleSkeleton } from "../components/ui/primitives";
import { useWorkspace, WorkspaceContext } from "../layout/workspace";
import { api, ApiError, apiUrl, needsGrant, publicPicture, setPublicLink } from "../lib/api";
import { useBoard, useDebounced, useMembers, useMeta, useNotebook, usePane, useRows } from "../lib/hooks";
import { useFileViewing } from "../lib/files";
import { publicRefetchInterval, usePublicVersion } from "../lib/publicPoll";
import { lazyNamed, useOpenedOnce } from "../lib/lazy";
import type { ViewConfig, Workspace } from "../lib/types";
import { colorStyle } from "../lib/util";
import { viewType } from "../views/registry";
import { PageSearchContext, PublicPaneContext } from "../widgets/frame";
import { onTab, tabOf, type Widget } from "../widgets/types";
import { TabStrip } from "../components/ui/TabStrip";
import { WidgetGrid } from "../widgets/WidgetGrid";
import { NotebookLoading, NotebookView } from "./NotebookPage";
import { PublicForm } from "./PublicForm";

const FileViewerHost = lazyNamed(() => import("../components/FileViewer"), "FileViewerHost");

interface PublicInfo {
  locked: boolean; kind?: "view" | "pane" | "notebook" | "form"; name?: string; title?: string; icon?: string | null; workspace_id?: string;
  board_id?: string | null; view_id?: string | null; pane_id?: string | null; notebook_id?: string | null;
}

const accessKey = (token: string) => `plugboard:public:${token}`;
const readAccess = (token: string) => { try { return sessionStorage.getItem(accessKey(token)); } catch { return null; } };
const noop = () => {};

export function PublicPage() {
  const { token = "" } = useParams();
  const qc = useQueryClient();
  const [access, setAccess] = useState(() => readAccess(token));
  // Before any query of this render runs, so none reaches the signed-in API.
  setPublicLink({ token, access });
  useEffect(() => {
    // Only the version polls and refetches on focus (it sets its own `refetchOnWindowFocus`).
    qc.setDefaultOptions({ queries: { ...qc.getDefaultOptions().queries, refetchInterval: publicRefetchInterval, refetchIntervalInBackground: false,
      refetchOnWindowFocus: false } });
  }, [qc]);
  const info = useQuery({ queryKey: ["public", token, access], queryFn: () => api.get<PublicInfo>(""), retry: false });
  const meta = useMeta();
  // A form has nothing to keep current.
  usePublicVersion(token, access, !!info.data && !info.data.locked && info.data.kind !== "form");
  useTab(info.data?.title, info.data?.icon);
  const unlock = (grant: string) => {
    try { sessionStorage.setItem(accessKey(token), grant); } catch { /* the grant just won't outlive this page */ }
    setPublicLink({ token, access: grant });
    qc.removeQueries();
    setAccess(grant);
  };

  if (info.isLoading || (info.data && !info.data.locked && meta.isLoading)) return <Shell><Skeleton header rows={8} /></Shell>;
  if (info.error || !info.data) {
    return <Shell><div className="empty"><p>This link doesn't work any more.</p><p className="hint">It may have been deleted, or what it showed is gone.</p></div></Shell>;
  }
  if (info.data.locked) return <Shell><Unlock onUnlock={unlock} /></Shell>;
  return <PublicContent info={info.data} />;
}

/** The browser tab's title and favicon: the page's and its workspace's, as far as the link tells them. */
function useTab(title: string | undefined, icon: string | null | undefined) {
  useEffect(() => {
    if (!title) return;
    const before = document.title;
    document.title = title;
    return () => { document.title = before; };
  }, [title]);
  useEffect(() => {
    const link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
    if (!icon || !link) return;
    const { href, type } = link;
    let gone = false, blob: string | undefined;
    const show = (url: string) => { link.removeAttribute("type"); link.href = url; };
    if (!needsGrant()) show(apiUrl(icon));
    else publicPicture(icon).then((url) => { if (gone) URL.revokeObjectURL(url); else show(blob = url); }, noop); // Plugboard's stays
    return () => {
      gone = true;
      link.type = type;
      link.href = href;
      if (blob) URL.revokeObjectURL(blob);
    };
  }, [icon]);
}

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <div className="public-page">
      <div className="public-brand"><BrandMark /> Plugboard</div>
      {children}
    </div>
  );
}

function Unlock({ onUnlock }: { onUnlock: (grant: string) => void }) {
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      onUnlock((await api.post<{ access: string }>("/unlock", { password })).access);
    } catch (err) {
      setError(err instanceof ApiError && err.status === 429 ? "Too many tries. Wait a minute and try again." : "That password isn't right.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="public-unlock card" onSubmit={submit}>
      <LockClosedIcon width={22} height={22} />
      <h2>This link needs a password</h2>
      <input className="input" type="password" autoFocus value={password} placeholder="Password" aria-label="Password"
        onChange={(e) => setPassword(e.target.value)} />
      {error && <p className="field-error">{error}</p>}
      <button className="btn primary" disabled={busy || !password}>Open</button>
    </form>
  );
}

function PublicContent({ info }: { info: PublicInfo }) {
  // Seen as a workspace viewer would: nothing editable, nothing that needs an account.
  const workspace = useMemo(() => ({ id: info.workspace_id!, name: "", role: "viewer" }) as unknown as Workspace, [info.workspace_id]);
  const ctx = useMemo(() => ({ workspace, setWorkspace: noop }), [workspace]);
  const viewerUsed = useOpenedOnce(!!useFileViewing());
  return (
    <WorkspaceContext.Provider value={ctx}>
      {info.kind === "view" && <PublicView boardId={info.board_id!} viewId={info.view_id!} name={info.name!} />}
      {info.kind === "pane" && <PublicPane paneId={info.pane_id!} />}
      {info.kind === "notebook" && <PublicNotebook notebookId={info.notebook_id!} />}
      {info.kind === "form" && <PublicForm boardId={info.board_id!} workspaceId={info.workspace_id!} />}
      {viewerUsed && <Suspense fallback={null}><FileViewerHost /></Suspense>}
    </WorkspaceContext.Provider>
  );
}

function SearchBox({ value, onChange, placeholder }: { value: string; onChange: (v: string) => void; placeholder: string }) {
  return (
    <label className="page-search">
      <MagnifyingGlassIcon />
      <input value={value} placeholder={placeholder} aria-label={placeholder} {...nativeContextMenu} onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => e.key === "Escape" && onChange("")} />
    </label>
  );
}

function PublicView({ boardId, viewId, name }: { boardId: string; viewId: string; name: string }) {
  const board = useBoard(boardId);
  const ws = useWorkspace();
  const members = useMembers(ws?.id);
  const view = board.data?.views.find((v) => v.id === viewId);
  // Group folding and the like stay in this page; the filters the server applies are the view's own.
  const [local, setLocal] = useState<ViewConfig | null>(null);
  const config: ViewConfig = local ?? view?.config ?? {};
  const [search, setSearch] = useState("");
  const q = useDebounced(search.trim(), 250);
  const rows = useRows(view ? boardId : undefined, { q: q || undefined, filters: activeFilters(view?.config.filters), sort: config.sort });
  const ctx = useBoardCtxValue(board.data, ws, members.data, noop);
  if (board.isLoading) return (
    <div className="page public-page board-page" aria-busy="true">
      <div className="board-head public-head"><TitleSkeleton className="page-title" /><span className="sk-bar sk-search" /></div>
      <div className="board-body"><Skeleton rows={8} /></div>
    </div>
  );
  if (!board.data || !view || !ctx) return <Shell><div className="empty">This link doesn't work any more.</div></Shell>;
  return (
    <div className="page public-page board-page" style={colorStyle(board.data.color, "--tile")}>
      <div className="board-head public-head">
        <h1 className="page-title">{name}</h1>
        <SearchBox value={search} onChange={setSearch} placeholder="Search" />
      </div>
      <div className={`board-body view-${viewType(view.type).key}`}>
        {rows.isLoading ? <Skeleton rows={8} /> : (
          <BoardContext.Provider value={ctx}>
            {viewType(view.type).render({ board: board.data, rows: rows.data?.rows ?? [], config, viewId: view.id, search: q, setConfig: (c) => setLocal({ ...c, filters: view.config.filters }) })}
          </BoardContext.Provider>
        )}
      </div>
      <PublicFoot />
    </div>
  );
}

function PublicPane({ paneId }: { paneId: string }) {
  const pane = usePane(paneId);
  const [search, setSearch] = useState("");
  const [tabId, setTabId] = useState<string | null>(null);
  if (pane.isLoading) return (
    <div className="page widget-page pane-page public-page" aria-busy="true">
      <div className="page-inner wide">
        <div className="page-header"><div className="row pane-title"><TitleSkeleton className="page-title" /></div><span className="sk-bar sk-search" /></div>
        <Skeleton rows={6} />
      </div>
    </div>
  );
  if (!pane.data) return <Shell><div className="empty">This link doesn't work any more.</div></Shell>;
  // The pane's tabs, those with something on them.
  const all = pane.data.widgets as Widget[];
  const tabs = pane.data.tabs.filter((t) => all.some((w) => tabOf(w, pane.data.tabs) === t.id));
  const tab = tabs.find((t) => t.id === tabId)?.id ?? tabs[0]?.id;
  const widgets = onTab(all, pane.data.tabs, tab);
  return (
    <div className="page widget-page pane-page public-page" style={colorStyle(pane.data.color, "--tile")}>
      <div className="page-inner wide">
        <div className="page-header">
          <div className="row pane-title">
            <h1 className="page-title">{pane.data.name}</h1>
            {tabs.length > 1 && <TabStrip label="Tabs" active={tab} onOpen={setTabId} tabs={tabs.map((t) => ({ id: t.id, label: t.name }))} />}
          </div>
          <SearchBox value={search} onChange={setSearch} placeholder="Search all widgets" />
        </div>
        {widgets.length ? (
          <PageSearchContext.Provider value={search}>
            <PublicPaneContext.Provider value={paneId}><WidgetGrid key={tab} widgets={widgets} fill={pane.data.fill_height} onChange={noop} editable={false} lazy /></PublicPaneContext.Provider>
          </PageSearchContext.Provider>
        ) : <div className="empty">Nothing to show.</div>}
        <PublicFoot />
      </div>
    </div>
  );
}

function PublicNotebook({ notebookId }: { notebookId: string }) {
  const nb = useNotebook(notebookId);
  if (nb.isLoading) return <NotebookLoading bare />;
  if (!nb.data) return <Shell><div className="empty">This link doesn't work any more.</div></Shell>;
  return <NotebookView key={nb.data.id} notebook={nb.data} bare />;
}

// "Plugboard" links to the product site, in a new tab: the page may be framed on another site.
const PublicFoot = () => <p className="public-foot hint"><BrandMark /> Shared from <a href="https://plugboard.cc/" target="_blank" rel="noopener">Plugboard</a> · read-only, updates live</p>;
