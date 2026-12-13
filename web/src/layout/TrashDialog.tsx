import { useQueryClient, type InfiniteData } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { rowAdded } from "../board/actions";
import { Modal, Spinner } from "../components/ui/primitives";
import { SearchInput } from "../components/ui/SearchInput";
import { MdiIcon } from "../fields/icons";
import { api } from "../lib/api";
import { useApiAction, useDebounced, useMe, useTrash } from "../lib/hooks";
import { isAdmin, type Row, type TrashItem, type TrashPage } from "../lib/types";
import { timeAgo } from "../lib/util";
import { useEmptyTrash } from "./emptyTrash";
import { pageListKeys, pageType } from "./pageTypes";

/** The user menu's Trash: everything deleted in the workspace that this member could restore, whoever deleted it,
 *  newest first. Pages load as the list scrolls. */
export function TrashDialog({ open, onOpenChange, workspaceId }: { open: boolean; onOpenChange: (o: boolean) => void; workspaceId: string | undefined }) {
  const qc = useQueryClient();
  const run = useApiAction();
  const [q, setQ] = useState("");
  const query = useDebounced(q.trim(), 250);
  const trash = useTrash(workspaceId, query, open);
  const [restoring, setRestoring] = useState<ReadonlySet<string>>(new Set());
  const pages = trash.data?.pages ?? [];
  const items = pages.flatMap((p) => p.items);
  const purgeDays = pages[0]?.purge_days;
  // Workspace admins can empty the trash now; the server checks the role too.
  const workspace = useMe().data?.workspaces.find((w) => w.id === workspaceId);
  const emptyTrash = useEmptyTrash();
  const [emptying, setEmptying] = useState(false);
  const empty = async () => {
    if (!workspace) return;
    setEmptying(true);
    try {
      await emptyTrash(workspace);
    } finally {
      setEmptying(false);
    }
  };

  const restore = async (it: TrashItem) => {
    setRestoring((s) => new Set(s).add(it.id));
    const path = it.kind === "row" ? "rows" : pageType(it.kind).path;
    await run(async () => {
      const out = await api.post<unknown>(`/${path}/${it.id}/restore`);
      qc.setQueriesData<InfiniteData<TrashPage>>({ queryKey: ["trash", workspaceId] }, (d) => d && {
        ...d, pages: d.pages.map((p) => ({ ...p, items: p.items.filter((x) => x.id !== it.id) })),
      });
      if (it.kind === "row") rowAdded(qc, out as Row);
    }, {
      failed: "Couldn't restore", ok: `Restored “${it.name}”`,
      invalidate: it.kind === "row" ? [["row", it.id]] : [...pageListKeys(workspaceId), [it.kind, it.id]],
    });
    setRestoring((s) => { const n = new Set(s); n.delete(it.id); return n; });
  };

  return (
    <Modal open={open} onOpenChange={onOpenChange} wide title="Trash"
      description={purgeDays ? `Deleted items, boards, notebooks and panes. Each is removed for good ${purgeDays} days after it was deleted.`
        : "Deleted items, boards, notebooks and panes."}>
      <div className="row trash-tools">
        <SearchInput className="trash-search grow" placeholder="Search the trash" value={q} onChange={setQ} autoFocus />
        {workspace && isAdmin(workspace.role) && (
          <button className="btn sm danger" onClick={empty} disabled={emptying || (!items.length && !trash.hasNextPage && !query)}
            title="Delete everything in this trash for good">Empty trash</button>
        )}
      </div>
      <div className="trash-list" aria-busy={trash.isLoading}>
        {trash.isLoading ? <div className="trash-status"><Spinner /></div>
          : trash.isError ? <p className="trash-status hint">Couldn't load the trash.</p>
          : !items.length && !trash.hasNextPage ? <p className="trash-status hint">{query ? "Nothing in the trash matches." : "The trash is empty."}</p>
          : items.map((it) => <TrashRow key={it.id} item={it} busy={restoring.has(it.id)} onRestore={() => restore(it)} onOpen={() => onOpenChange(false)} />)}
        {trash.hasNextPage && <NextPage pages={pages.length} loading={trash.isFetchingNextPage} load={() => trash.fetchNextPage()} />}
      </div>
    </Modal>
  );
}

function TrashRow({ item: it, busy, onRestore, onOpen }: { item: TrashItem; busy: boolean; onRestore: () => void; onOpen: () => void }) {
  const where = it.kind === "row" ? [it.board?.name, it.parent && `in ${it.parent.title}`].filter(Boolean).join(" · ") : pageType(it.kind).label;
  const when = `Deleted ${it.deleted_by ? `by ${it.deleted_by.name} ` : ""}${timeAgo(it.deleted_at)}`;
  return (
    <div className="trash-item">
      <span className="trash-glyph" aria-hidden><MdiIcon name={it.kind === "row" ? "card-text-outline" : pageType(it.kind).glyph} /></span>
      <div className="grow" style={{ minWidth: 0 }}>
        {/* A trashed item opens in its board's panel, which says it's in the trash; trashed pages don't open. */}
        {it.kind === "row" && it.board ? <Link className="truncate strong trash-name" to={`/boards/${it.board.id}?row=${it.id}`} onClick={onOpen}>{it.name}</Link>
          : <div className="truncate strong">{it.name}</div>}
        <div className="hint truncate">{where} · {when}</div>
      </div>
      <button className="btn sm" onClick={onRestore} disabled={busy}>Restore</button>
    </div>
  );
}

/** Loads the next page while it's in view. A page can come back short (or empty: rows hidden from the reader), so it
 *  keeps going while it stays in view. */
function NextPage({ pages, loading, load }: { pages: number; loading: boolean; load: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    const io = new IntersectionObserver(([e]) => setSeen(e.isIntersecting), { rootMargin: "200px" });
    io.observe(ref.current!);
    return () => io.disconnect();
  }, []);
  // `load` is new each render; a page arriving (while still in view) is what should load the next.
  useEffect(() => { if (seen && !loading) load(); }, [seen, loading, pages]);
  return (
    <div ref={ref} className="trash-status">
      {loading ? <Spinner /> : <button className="btn ghost sm" onClick={load}>Load more</button>}
    </div>
  );
}
