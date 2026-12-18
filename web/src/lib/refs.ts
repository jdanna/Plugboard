/** References in notebooks and long text, without the editor: titles for a text's tokens, and what typing @ offers (the
 *  notebook editor's picker and long text's quick editor share it). */
import { useQuery } from "@tanstack/react-query";
import { api } from "./api";
import type { NotebookRefs, User } from "./types";

export const NO_REFS: NotebookRefs = { rows: {}, boards: {}, notebooks: {}, panes: {}, files: {}, users: {} };

const REF_KINDS = ["rows", "boards", "notebooks", "panes", "files", "users"] as const;
/** `b` over `a`, kind by kind: titles of references just inserted (`b`) over the server's, or the reverse. */
export const mergeRefs = (a: Partial<NotebookRefs>, b: Partial<NotebookRefs>): NotebookRefs =>
  Object.fromEntries(REF_KINDS.map((k) => [k, { ...a[k], ...b[k] }])) as NotebookRefs;

/** Titles for the text's references, as the reader may see them (none to ask for: no request). `ready`: here, or not coming. */
export function useTextRefs(workspaceId: string | undefined, text: string): { refs: NotebookRefs; ready: boolean } {
  const wanted = !!workspaceId && /\{\{|\/api\/v1\/files\//.test(text);
  const q = useQuery({
    queryKey: ["text-refs", workspaceId, text],
    queryFn: () => api.post<NotebookRefs>(`/workspaces/${workspaceId}/refs`, { text }),
    enabled: wanted,
    staleTime: 30_000,
  });
  return { refs: (wanted && q.data) || NO_REFS, ready: !wanted || !q.isPending };
}

type PageKind = "board" | "notebook" | "pane";
export interface PagePick { kind: PageKind; id: string; name: string; color: string | null }
export interface RefPick {
  kind: "row" | "user" | PageKind; id: string; title: string; hint: string; color: string | null;
  row?: NotebookRefs["rows"][string]; image?: string | null;
}
interface SearchHit { id: string; title: string; board_id: string; board_name: string; parent_row_id: string | null }

/** Members by name, and by address before the @ (every address shares its domain). */
export const matchMembers = (members: User[], q: string, limit: number): User[] =>
  members.filter((m) => !m.deactivated && `${m.name} ${m.email.split("@")[0]}`.toLowerCase().includes(q.toLowerCase())).slice(0, limit);

/** People, items (once something is typed) and pages matching `query`. */
export async function findRefs(workspaceId: string, members: User[], pages: PagePick[], pageLabel: (k: PageKind) => string, query: string): Promise<RefPick[]> {
  const q = query.trim().toLowerCase();
  const people: RefPick[] = matchMembers(members, q, 5).map((m) => ({ kind: "user", id: m.id, title: m.name, hint: m.email, color: null, image: m.image }));
  const pagePicks: RefPick[] = pages.filter((p) => !q || p.name.toLowerCase().includes(q)).slice(0, q ? 4 : 6)
    .map((p) => ({ kind: p.kind, id: p.id, title: p.name, hint: pageLabel(p.kind), color: p.color }));
  if (!q) return [...people, ...pagePicks];
  const byId = new Map(pages.filter((p) => p.kind === "board").map((b) => [b.id, b]));
  const hits = await api.get<SearchHit[]>(`/workspaces/${workspaceId}/search?q=${encodeURIComponent(q)}&limit=8`).catch(() => []);
  const rows: RefPick[] = hits.map((h) => {
    const top = byId.get(h.board_id);
    const sub = !!h.parent_row_id;
    return { kind: "row", id: h.id, title: h.title || "Untitled", hint: h.board_name + (sub ? " · subitem" : ""), color: top?.color ?? null,
      row: { title: h.title || "Untitled", number: 0, board_id: top?.id ?? h.board_id, board_name: h.board_name, board_color: top?.color ?? null, subitem: sub } };
  });
  return [...people, ...rows, ...pagePicks];
}
