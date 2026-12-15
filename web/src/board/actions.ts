/** Reusable row and board actions, shared by dropdowns, context menus and the row panel. */
import {
  BookmarkIcon, CopyIcon, CounterClockwiseClockIcon, DownloadIcon, EnterFullScreenIcon, ExitIcon, FileTextIcon, Link2Icon, LockClosedIcon, LockOpen1Icon, Pencil1Icon, ReaderIcon, StackIcon, TrashIcon,
} from "@radix-ui/react-icons";
import { QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";
import { createElement } from "react";
import { useNavigate } from "react-router";
import { useConfirm } from "../components/ui/confirm";
import type { MenuEntry } from "../components/ui/menu";
import { usePrompt } from "../components/ui/prompt";
import { useToast } from "../components/ui/toast";
import { api } from "../lib/api";
import { foldersQuery, insertRow, refetchOrderedLists, refreshRow, removeRow, subitemsOf, useApiAction, useMe, useUpdateRow } from "../lib/hooks";
import type { Board, BoardSummary, Folder, Preset, Row, ViewConfig } from "../lib/types";
import { copy } from "../lib/util";
import { openPublicLinks } from "../layout/publicLinks";
import { BOARD_FULL_HINT } from "./context";
import { openRestoreBoard } from "../backups/restoreRequest";
import { openMergeToBoard } from "./mergeRequest";
import { openBoardExport, type DialogFormat } from "./exportRequest";

const icon = (I: React.ComponentType) => createElement(I);

export function useRowActions(board: Board, opts: { openRow?: (id: string) => void; onDeleted?: () => void; full?: boolean } = {}) {
  const toast = useToast();
  const apiAction = useApiAction();
  const confirm = useConfirm();
  const update = useUpdateRow();
  const qc = useQueryClient();
  const presets = usePresetActions(board);
  const actions = {
    savePreset: presets.save,
    duplicate: (row: Row) => apiAction(async () => {
      const r = await api.post<Row>(`/rows/${row.id}/duplicate`);
      rowAdded(qc, r);
      opts.openRow?.(r.id);
    }, { failed: "Action failed", ok: "Duplicated" }),
    remove: async (row: Row) => {
      if (!(await confirm({ title: `Delete “${row.title}”?`, description: "It moves to the trash with its subitems.", confirm: "Delete", danger: true }))) return;
      const done = await apiAction(async () => {
        await api.del(`/rows/${row.id}`);
        rowRemoved(qc, row);
        return true;
      }, { failed: "Couldn't delete the item", ok: "Moved to trash" });
      // A failed delete keeps the item panel open on the item.
      if (done) opts.onDeleted?.();
    },
    setGroup: (row: Row, groupId: string) => update.mutate({ rowId: row.id, group_id: groupId }),
    copyLink: (row: Row) => copy(`${location.origin}/rows/${row.id}`).then(() => toast.info("Link copied"), (e) => toast.error("Couldn't copy", e)),
    copyId: (row: Row) => copy(row.id).then(() => toast.info("ID copied", row.id), (e) => toast.error("Couldn't copy", e)),
  };
  const menu = (row: Row, canEdit: boolean): MenuEntry[] => [
    opts.openRow && { label: "Open", icon: icon(EnterFullScreenIcon), onSelect: () => opts.openRow!(row.id) },
    { label: "Copy link", icon: icon(Link2Icon), onSelect: () => actions.copyLink(row) },
    { label: "Copy ID", icon: icon(CopyIcon), onSelect: () => actions.copyId(row) },
    canEdit && { kind: "separator" },
    canEdit && { label: "Duplicate", icon: icon(CopyIcon), onSelect: () => actions.duplicate(row), disabled: opts.full, title: opts.full ? BOARD_FULL_HINT : undefined },
    canEdit && { label: "Save preset", icon: icon(BookmarkIcon), onSelect: () => actions.savePreset(row) },
    canEdit && board.kind === "board" && board.groups.length > 1 && {
      kind: "sub", label: "Move to group", icon: icon(ReaderIcon),
      items: board.groups.filter((g) => g.id !== row.group_id).map((g) => ({ label: g.name, onSelect: () => actions.setGroup(row, g.id) })),
    },
    canEdit && { kind: "separator" },
    canEdit && { label: "Delete", icon: icon(TrashIcon), danger: true, onSelect: () => actions.remove(row) },
  ];
  return { ...actions, menu };
}

/** A board's presets (the subitems board's for subitems): saved from a row, listed in the + menu of its add row. Subitem
 *  tables read their board from the subitems lists, so those refresh too. */
export function usePresetActions(board: Board) {
  const run = useApiAction();
  const prompt = usePrompt();
  const confirm = useConfirm();
  const qc = useQueryClient();
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["board", board.parent_board_id ?? board.id] });
    qc.invalidateQueries({ queryKey: ["subitems"], predicate: subitemsOf(board.id) });
  };
  const kind = board.kind === "subitems" ? "subitem" : "item";
  return {
    save: async (row: Row) => {
      const name = (await prompt({ title: "Save preset", label: `New ${kind}s made from it get this ${kind}'s values${kind === "item" ? " and subitems" : ""}`,
        value: row.title ?? "", confirm: "Save" }))?.trim();
      if (name) await run(() => api.post(`/boards/${row.board_id}/presets`, { name, row_id: row.id }), { failed: "Couldn't save preset", ok: "Preset saved" }).then(refresh);
    },
    rename: async (p: Preset) => {
      const name = (await prompt({ title: "Rename preset", value: p.name }))?.trim();
      if (name && name !== p.name) await run(() => api.patch(`/presets/${p.id}`, { name }), { failed: "Couldn't rename preset" }).then(refresh);
    },
    remove: async (p: Preset) => {
      if (!(await confirm({ title: `Delete preset “${p.name}”?`, description: `${kind === "item" ? "Items" : "Subitems"} made from it stay as they are.`,
        confirm: "Delete", danger: true }))) return;
      await run(() => api.del(`/presets/${p.id}`), { failed: "Couldn't delete preset" }).then(refresh);
    },
  };
}

/** Show a row the server just made (a duplicate, a restored row) without refetching its board. */
export function rowAdded(qc: QueryClient, row: Row) {
  insertRow(qc, row);
  refetchOrderedLists(qc, row.board_id);
  if (row.parent_row_id) refreshRow(qc, row.parent_row_id);
}

/** Take a row the server just trashed out of the caches; its parent (a subitem's) recounts. */
export function rowRemoved(qc: QueryClient, row: Row) {
  removeRow(qc, row.id);
  qc.invalidateQueries({ queryKey: ["row", row.id] });
  if (row.parent_row_id) refreshRow(qc, row.parent_row_id);
}

export function useBoardActions(workspaceId: string | undefined) {
  const toast = useToast();
  const run = useApiAction();
  const confirm = useConfirm();
  const prompt = usePrompt();
  const navigate = useNavigate();
  const me = useMe();
  const folders = useFolders(workspaceId);
  const patch = (b: BoardSummary, body: Record<string, unknown>) =>
    run(() => api.patch(`/boards/${b.id}`, body), { failed: "Couldn't update board", invalidate: [["boards", workspaceId], ["board", b.id]] });
  const actions = {
    rename: async (b: BoardSummary) => {
      const name = await prompt({ title: "Rename board", value: b.name });
      if (name?.trim()) await patch(b, { name: name.trim() });
    },
    describe: async (b: BoardSummary) => {
      const d = await prompt({ title: "Board description", value: b.description ?? "", multiline: true });
      if (d !== null) await patch(b, { description: d });
    },
    setColor: (b: BoardSummary, color: string) => patch(b, { color }),
    moveToFolder: (b: BoardSummary, folderId: string | null) => patch(b, { folder_id: folderId }),
    setVisibility: async (b: BoardSummary, visibility: "workspace" | "private") => {
      const ok = await confirm(visibility === "private"
        ? { title: `Make “${b.name}” private?`, description: "Only you will be able to see it. Everyone else loses access, including admins and superadmins.", confirm: "Make private" }
        : { title: `Share “${b.name}”?`, description: "Everyone in this workspace will be able to see it.", confirm: "Share with workspace" });
      if (ok) await patch(b, { visibility });
    },
    remove: async (b: BoardSummary) => {
      if (!(await confirm({ title: `Delete “${b.name}”?`, description: "The board, its rows and automations will be removed.", confirm: "Delete board", danger: true }))) return;
      await run(async () => {
        await api.del(`/boards/${b.id}`);
        if (location.pathname.startsWith(`/boards/${b.id}`)) navigate("/");
      }, { failed: "Couldn't delete board", invalidate: [["boards", workspaceId]] });
    },
  };
  /** `open`: the board page's open view (else the board's default view) with its config and search text, which are
   *  what the exports call visible; `extra`: that page's own entries for the open view, after the exports. */
  const menu = (b: BoardSummary, canEdit: boolean, open?: { viewId?: string; config?: ViewConfig; search?: string }, extra: MenuEntry[] = []): MenuEntry[] => {
    const view = open?.viewId ?? b.default_view_id ?? undefined;
    const ask = (format: DialogFormat) => openBoardExport({ format, boardId: b.id, name: b.name, viewId: view, config: open?.config, search: open?.search });
    return [
    { label: "Open", icon: icon(EnterFullScreenIcon), onSelect: () => navigate(`/boards/${b.id}`) },
    { label: "Copy link", icon: icon(Link2Icon), onSelect: () => copy(`${location.origin}/boards/${b.id}`).then(() => toast.info("Link copied"), (e) => toast.error("Couldn't copy", e)) },
    {
      kind: "sub", label: "Export board", icon: icon(DownloadIcon),
      items: [
        { label: "CSV…", onSelect: () => ask("csv") },
        { label: "Excel (XLSX)…", onSelect: () => ask("xlsx") },
        { label: "PDF…", onSelect: () => ask("pdf") },
        { label: "HTML…", onSelect: () => ask("html") },
      ],
    },
    ...extra,
    canEdit && { kind: "separator" },
    canEdit && { label: "Rename", icon: icon(Pencil1Icon), onSelect: () => actions.rename(b) },
    canEdit && { label: "Edit description", icon: icon(Pencil1Icon), onSelect: () => actions.describe(b) },
    canEdit && {
      kind: "sub", label: "Move to folder", icon: icon(ExitIcon),
      items: [
        b.folder_id ? { label: "No folder (top level)", onSelect: () => actions.moveToFolder(b, null) } : null,
        ...(folders.data ?? []).filter((f) => f.id !== b.folder_id).map((f) => ({ label: f.name, onSelect: () => actions.moveToFolder(b, f.id) })),
      ],
    },
    canEdit && { kind: "colors", label: "Color", value: b.color, onSelect: (c) => actions.setColor(b, c) },
    canEdit && { label: "Forms…", icon: icon(FileTextIcon), onSelect: () => openPublicLinks({ board_id: b.id }, b.name) },
    canEdit && { label: "Merge to board…", icon: icon(StackIcon), onSelect: () => openMergeToBoard(b.id, b.name) },
    // The server allows it to the workspace's admins and to owners (app/src/api/routes/restores.ts).
    !!workspaceId && (me.data?.superadmin || me.data?.workspaces.find((w) => w.id === workspaceId)?.role === "admin")
      && { label: "Restore from a backup…", icon: icon(CounterClockwiseClockIcon), onSelect: () => openRestoreBoard({ workspaceId, boardId: b.id, name: b.name }) },
    canEdit && (!b.created_by || b.created_by === me.data?.user.id) && visibilityEntry(b, folders.data, (v) => actions.setVisibility(b, v)),
    canEdit && { kind: "separator" },
    canEdit && { label: "Delete board", icon: icon(TrashIcon), danger: true, onSelect: () => actions.remove(b) },
    ];
  };
  return { ...actions, menu };
}

export const useFolders = (workspaceId: string | undefined) => useQuery(foldersQuery(workspaceId));

/** A page's visibility entry in its menu: the same toggle in a shared folder as at the top level (private there overrides
 *  the folder; shared follows it again), and a note in a private folder, whose pages stay private. */
export function visibilityEntry(page: { visibility: string; folder_id?: string | null }, folders: Folder[] | undefined,
  set: (visibility: "workspace" | "private") => void): MenuEntry {
  const folder = page.folder_id ? folders?.find((f) => f.id === page.folder_id) : undefined;
  if (folder?.visibility === "private") return { label: "Private (from parent)", icon: icon(LockClosedIcon), disabled: true, onSelect: () => {} };
  return page.visibility === "private"
    ? { label: folder ? "Share (from parent)" : "Share with workspace", icon: icon(LockOpen1Icon), onSelect: () => set("workspace") }
    : { label: "Make private (only me)", icon: icon(LockClosedIcon), onSelect: () => set("private") };
}
