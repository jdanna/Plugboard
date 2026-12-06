import { ChevronRightIcon } from "@radix-ui/react-icons";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { Checkbox, Modal, Spinner, SwitchRow } from "../components/ui/primitives";
import { api } from "../lib/api";
import { useApiAction } from "../lib/hooks";
import { roleLabel, type User, type Workspace } from "../lib/types";
import { MdiIcon } from "../fields/icons";
import { colorStyle, cx } from "../lib/util";
import { SIMPLE_PAGES, type SimplePageKind } from "../layout/pageActions";
import { pageType } from "../layout/pageTypes";

interface TreeView { id: string; name: string; type: string }
interface TreeBoard { id: string; name: string; color: string | null; folder_id: string | null; views: TreeView[] }
interface TreePage { id: string; name: string; color: string | null; folder_id: string | null; kind: SimplePageKind }
/** Pages other than boards are granted whole, listed by kind under their API path ("notebooks", "panes"). */
const KINDS = Object.keys(SIMPLE_PAGES) as SimplePageKind[];
type PagePath = (typeof SIMPLE_PAGES)[SimplePageKind]["path"];
type Tree = { folders: { id: string; name: string; color: string | null }[]; boards: TreeBoard[] } & { [P in PagePath]: Omit<TreePage, "kind">[] };
/** board id → granted views (null = all views, including ones added later). */
type Grants = Record<string, { views: string[] | null }>;
interface MemberAccess { role: string; access: ({ boards: Grants } & { [P in PagePath]?: string[] }) | null }

type Tri = boolean | "indeterminate";

/** Per-member access: a checkbox tree of folders → boards → views, and the other pages (notebooks, panes). */
export function AccessDialog({ workspace, member, open, onOpenChange }: {
  workspace: Workspace; member: User; open: boolean; onOpenChange: (o: boolean) => void;
}) {
  const run = useApiAction();
  const tree = useQuery({ queryKey: ["access-tree", workspace.id], queryFn: () => api.get<Tree>(`/workspaces/${workspace.id}/access-tree`), enabled: open });
  const current = useQuery({
    queryKey: ["member-access", workspace.id, member.id], enabled: open,
    queryFn: () => api.get<MemberAccess>(`/workspaces/${workspace.id}/members/${member.id}/access`),
  });
  const [everything, setEverything] = useState(true);
  const [grants, setGrants] = useState<Grants>({});
  // Granted notebooks, panes… by id (ids are unique across kinds).
  const [pageGrants, setPageGrants] = useState<Set<string>>(new Set());
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open || !current.data || !tree.data) return;
    const a = current.data.access;
    setEverything(a === null);
    // Turning "everything" off starts from everything checked, so admins only untick what to hide.
    setGrants(a?.boards ?? Object.fromEntries(tree.data.boards.map((b) => [b.id, { views: null }])));
    setPageGrants(new Set(KINDS.flatMap((k) => { const path = SIMPLE_PAGES[k].path; return a ? a[path] ?? [] : tree.data![path].map((n) => n.id); })));
    setExpanded(new Set(Object.entries(a?.boards ?? {}).filter(([, g]) => g.views !== null).map(([id]) => id)));
  }, [open, current.data, tree.data]);

  const sections = useMemo(() => {
    const t = tree.data;
    if (!t) return [];
    const known = new Set(t.folders.map((f) => f.id));
    const loose = (x: { folder_id: string | null }) => !x.folder_id || !known.has(x.folder_id);
    const others = KINDS.flatMap((kind) => t[SIMPLE_PAGES[kind].path].map((n) => ({ ...n, kind })));
    return [
      ...t.folders.map((f) => ({ id: f.id, name: f.name, color: f.color, boards: t.boards.filter((b) => b.folder_id === f.id),
        pages: others.filter((n) => n.folder_id === f.id) })),
      { id: "", name: "Pages", color: null, boards: t.boards.filter(loose), pages: others.filter(loose) },
    ].filter((s) => s.boards.length || s.pages.length);
  }, [tree.data]);

  const boardState = (b: TreeBoard): Tri => {
    const g = grants[b.id];
    if (!g) return false;
    if (g.views === null || (b.views.length > 0 && g.views.length === b.views.length)) return true;
    return "indeterminate";
  };
  const groupState = (boards: TreeBoard[], pages: TreePage[]): Tri => {
    const states = [...boards.map(boardState), ...pages.map((n) => pageGrants.has(n.id))];
    if (states.every((s) => s === true)) return true;
    return states.some((s) => s !== false) ? "indeterminate" : false;
  };
  const setBoards = (boards: TreeBoard[], on: boolean) => setGrants((g) => {
    const next = { ...g };
    for (const b of boards) {
      if (on) next[b.id] = { views: null };
      else delete next[b.id];
    }
    return next;
  });
  const setPages = (pages: { id: string }[], on: boolean) => setPageGrants((cur) => {
    const next = new Set(cur);
    for (const n of pages) if (on) next.add(n.id); else next.delete(n.id);
    return next;
  });
  const allPages = KINDS.flatMap((k) => tree.data?.[SIMPLE_PAGES[k].path] ?? []);
  const toggleView = (b: TreeBoard, viewId: string, on: boolean) => setGrants((g) => {
    const cur = g[b.id]?.views ?? (g[b.id] ? b.views.map((v) => v.id) : []);
    const views = on ? [...new Set([...cur, viewId])] : cur.filter((v) => v !== viewId);
    const next = { ...g };
    if (!views.length) delete next[b.id];
    else next[b.id] = { views: views.length === b.views.length ? null : views };
    return next;
  });

  const save = async () => {
    setSaving(true);
    await run(async () => {
      const pages = Object.fromEntries(KINDS.map((k) => { const path = SIMPLE_PAGES[k].path; return [path, tree.data![path].filter((n) => pageGrants.has(n.id)).map((n) => n.id)]; }));
      await api.put(`/workspaces/${workspace.id}/members/${member.id}/access`, { access: everything ? null : { boards: grants, ...pages } });
      onOpenChange(false);
    }, { failed: "Couldn't save access", ok: `Access updated for ${member.name}`, invalidate: [["members", workspace.id], ["member-access", workspace.id, member.id]] });
    setSaving(false);
  };

  const granted = Object.keys(grants).length;
  return (
    <Modal open={open} onOpenChange={onOpenChange} wide title={`Access for ${member.name}`}
      description={`${roleLabel(member.role)}s see every shared page unless you limit them here.`}
      footer={<>
        <button className="btn ghost" onClick={() => onOpenChange(false)}>Cancel</button>
        <button className="btn primary" disabled={saving || !tree.data || !current.data} onClick={save}>Save access</button>
      </>}>
      {!tree.data || !current.data ? <Spinner /> : (
        <div className="stack" style={{ gap: 12 }}>
          <SwitchRow label="Access to everything" hint="Includes pages and views added later. Turn off to pick specific ones."
            checked={everything} onChange={setEverything} />
          {!everything && (
            <>
              <div className="row">
                <span className="hint" style={{ flex: 1 }}>
                  {granted || pageGrants.size
                    ? [`${granted} of ${tree.data.boards.length} boards`, ...KINDS.map((k) => {
                      const list = tree.data![SIMPLE_PAGES[k].path];
                      return `${list.filter((n) => pageGrants.has(n.id)).length} of ${list.length} ${SIMPLE_PAGES[k].path}`;
                    })].join(", ") + "."
                    : "Nothing selected: they won't see any pages."}
                  {" "}Choosing only some views also limits which items they see to the ones those views show.
                </span>
                <button className="btn ghost sm" onClick={() => { setBoards(tree.data!.boards, true); setPages(allPages, true); }}>All</button>
                <button className="btn ghost sm" onClick={() => { setGrants({}); setPageGrants(new Set()); }}>None</button>
              </div>
              <div className="access-tree">
                {sections.map((s) => (
                  <div key={s.id || "loose"} className="access-section">
                    <label className="access-node folder" style={colorStyle(s.color)}>
                      <Checkbox checked={groupState(s.boards, s.pages)} onChange={(v) => { setBoards(s.boards, v); setPages(s.pages, v); }}
                        label={`Everything in ${s.name}`} />
                      <span className="access-name">{s.name}</span>
                    </label>
                    {s.boards.map((b) => {
                      const open = expanded.has(b.id);
                      const g = grants[b.id];
                      return (
                        <div key={b.id} className="access-board">
                          <div className="access-node board">
                            <button className={cx("btn ghost icon sm access-caret", open && "open")} aria-label={open ? "Hide views" : "Show views"}
                              onClick={() => setExpanded((e) => { const n = new Set(e); if (n.has(b.id)) n.delete(b.id); else n.add(b.id); return n; })}>
                              <ChevronRightIcon />
                            </button>
                            <label className="row" style={{ gap: 8, flex: 1, minWidth: 0, cursor: "pointer" }}>
                              <Checkbox checked={boardState(b)} onChange={(v) => setBoards([b], v)} label={b.name} />
                              <span className="board-dot" style={colorStyle(b.color)} />
                              <span className="access-name truncate">{b.name}</span>
                            </label>
                            <span className="hint">{!g ? "" : g.views === null ? "All views" : `${g.views.length} of ${b.views.length} views`}</span>
                          </div>
                          {open && b.views.map((v) => (
                            <label key={v.id} className="access-node view">
                              <Checkbox checked={!!g && (g.views === null || g.views.includes(v.id))} onChange={(on) => toggleView(b, v.id, on)} label={v.name} />
                              <span className="truncate">{v.name}</span>
                              <span className="hint">{v.type}</span>
                            </label>
                          ))}
                        </div>
                      );
                    })}
                    {s.pages.map((n) => (
                      <label key={n.id} className="access-node board notebook">
                        <span className="access-caret-spacer" />
                        <Checkbox checked={pageGrants.has(n.id)} onChange={(v) => setPages([n], v)} label={n.name} />
                        <span className="page-glyph" style={colorStyle(n.color)}><MdiIcon name={pageType(n.kind).glyph} size={14} /></span>
                        <span className="access-name truncate">{n.name}</span>
                        <span className="hint">{pageType(n.kind).label}</span>
                      </label>
                    ))}
                  </div>
                ))}
                {!sections.length && <p className="hint">Nothing shared yet. Private pages can't be shared with others.</p>}
              </div>
            </>
          )}
        </div>
      )}
    </Modal>
  );
}
