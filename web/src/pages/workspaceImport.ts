/** Import → Another workspace (WorkspaceImport.tsx): the shapes the server sends (app/src/services/workspaceImport/), and
 *  the checklist of pages, grouped by folder. Not in the API contract (shared-cases/openapi.json), as the board restore
 *  (backups/snapshots.ts) is not. */

export interface SourceWorkspace { id: string; name: string; role: string }

export interface SourceBoard { id: string; name: string; folder_id: string | null; items: number; subitems: number; partial: boolean; private: boolean }
export interface SourcePage { id: string; name: string; folder_id: string | null; private: boolean }
export interface SourceFolder { id: string; name: string; color: string | null; visibility: string }

export interface SourcePages {
  workspace: { id: string; name: string };
  folders: SourceFolder[];
  boards: SourceBoard[];
  notebooks: SourcePage[];
  panes: SourcePage[];
}

export type PageKind = "board" | "notebook" | "pane";

export interface ElementResult {
  kind: PageKind;
  source_id: string;
  id: string;
  name: string;
  items: number;
  subitems: number;
  comments: number;
  files: number;
  links: number;
  notes: string[];
}

export interface WorkspaceImportRun {
  id: string;
  workspace_id: string;
  source: { id: string; name: string };
  status: "running" | "done" | "failed";
  message: string | null;
  done: number | null;
  total: number | null;
  results: ElementResult[] | null;
  notes: string[];
  error: string | null;
  undone: boolean;
  started_at: string;
  finished_at: string | null;
}

/** The most pages of one import (app MAX_PAGES). */
export const MAX_PAGES = 100;

/** One line of the checklist. `key` is `<kind>:<id>`. */
export interface Choice { key: string; kind: PageKind; id: string; name: string; detail: string; private: boolean }

/** A folder of the checklist, or the pages outside a folder (`folder` null). */
export interface ChoiceGroup { folder: SourceFolder | null; choices: Choice[] }

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

/** The pages to choose from, by folder in the source's order, then the pages outside a folder. `q` keeps the pages whose
 *  name (or whose folder's name) holds it. Empty groups go. */
export function choiceGroups(pages: SourcePages, q = ""): ChoiceGroup[] {
  const t = q.trim().toLowerCase();
  const all: (Choice & { folder: string | null })[] = [
    ...pages.boards.map((b) => ({
      key: `board:${b.id}`, kind: "board" as const, id: b.id, name: b.name, folder: b.folder_id, private: b.private,
      detail: ["Board", plural(b.items, "item"), b.subitems ? plural(b.subitems, "subitem") : "", b.partial ? "only the views you see" : ""].filter(Boolean).join(" · "),
    })),
    ...pages.notebooks.map((p) => ({ key: `notebook:${p.id}`, kind: "notebook" as const, id: p.id, name: p.name, folder: p.folder_id, private: p.private, detail: "Notebook" })),
    ...pages.panes.map((p) => ({ key: `pane:${p.id}`, kind: "pane" as const, id: p.id, name: p.name, folder: p.folder_id, private: p.private, detail: "Pane" })),
  ];
  const folders = new Map(pages.folders.map((f) => [f.id, f]));
  const hit = (c: (typeof all)[number]) => !t || c.name.toLowerCase().includes(t) || (!!c.folder && !!folders.get(c.folder)?.name.toLowerCase().includes(t));
  const strip = ({ folder: _, ...c }: (typeof all)[number]): Choice => c;
  const groups: ChoiceGroup[] = pages.folders.map((f) => ({ folder: f, choices: all.filter((c) => c.folder === f.id && hit(c)).map(strip) }));
  groups.push({ folder: null, choices: all.filter((c) => (!c.folder || !folders.has(c.folder)) && hit(c)).map(strip) });
  return groups.filter((g) => g.choices.length);
}

/** The choices with `keys` turned on or off, never past MAX_PAGES. */
export function toggled(chosen: ReadonlySet<string>, keys: string[], on: boolean): Set<string> {
  const next = new Set(chosen);
  for (const k of keys) {
    if (!on) next.delete(k);
    else if (next.size < MAX_PAGES) next.add(k);
  }
  return next;
}

/** Whether a group's box is ticked: all, some ("indeterminate") or none of its pages. */
export function groupState(chosen: ReadonlySet<string>, group: ChoiceGroup): boolean | "indeterminate" {
  const n = group.choices.filter((c) => chosen.has(c.key)).length;
  return n === 0 ? false : n === group.choices.length ? true : "indeterminate";
}

/** The request body of `POST /workspaces/{id}/import/workspace`. Keys of pages the source no longer lists are left out. */
export function importBody(sourceId: string, pages: SourcePages, chosen: ReadonlySet<string>, opts: { comments: boolean; files: boolean; automations: boolean }) {
  const pick = (kind: PageKind, list: { id: string }[]) => list.filter((p) => chosen.has(`${kind}:${p.id}`)).map((p) => p.id);
  return {
    source_workspace_id: sourceId,
    board_ids: pick("board", pages.boards),
    notebook_ids: pick("notebook", pages.notebooks),
    pane_ids: pick("pane", pages.panes),
    include_comments: opts.comments,
    include_files: opts.files,
    include_automations: opts.automations,
  };
}

/** The address of a new page. */
export function pagePath(r: Pick<ElementResult, "kind" | "id">): string {
  return r.kind === "board" ? `/boards/${r.id}` : r.kind === "notebook" ? `/notebooks/${r.id}` : `/panes/${r.id}`;
}

/** What one page of the result holds, in a line. */
export function resultLine(r: ElementResult): string {
  if (r.kind !== "board") return [r.kind === "notebook" ? "Notebook" : "Pane", r.files ? plural(r.files, "file") : ""].filter(Boolean).join(" · ");
  return [plural(r.items, "item"), r.subitems ? plural(r.subitems, "subitem") : "", r.comments ? plural(r.comments, "comment") : "",
    r.links ? plural(r.links, "link") : "", r.files ? plural(r.files, "file") : ""].filter(Boolean).join(" · ");
}

/** The import runs, or the server still removes what a failed import made. */
export const runBusy = (r: WorkspaceImportRun | undefined): boolean => !!r && (r.status === "running" || (r.status === "failed" && !r.undone));
