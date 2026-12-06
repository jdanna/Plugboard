/** Actions on pages that aren't boards (notebooks, panes), shared by the sidebar, page tiles and the pages themselves.
 *  Light on purpose: the shell imports it, so the notebook editor and widget code stay in their pages' chunks. */
import { DownloadIcon, EnterFullScreenIcon, ExitIcon, GlobeIcon, Link2Icon, Pencil1Icon, TrashIcon } from "@radix-ui/react-icons";
import { useQueryClient } from "@tanstack/react-query";
import { createElement } from "react";
import { useNavigate } from "react-router";
import { useFolders, visibilityEntry } from "../board/actions";
import { useConfirm } from "../components/ui/confirm";
import type { MenuEntry } from "../components/ui/menu";
import { usePrompt } from "../components/ui/prompt";
import { useToast } from "../components/ui/toast";
import { api } from "../lib/api";
import { useApiAction, useMe } from "../lib/hooks";
import type { NotebookSummary, PaneSummary } from "../lib/types";
import { copy } from "../lib/util";
import { exportPdf } from "../pdf/request";
import { openPublicLinks } from "./publicLinks";

const icon = (I: React.ComponentType) => createElement(I);

/** `noun` names it in menus and is its detail query's key (["notebook", id]); `path` is its API collection and route. */
export const SIMPLE_PAGES = {
  notebook: { noun: "notebook", path: "notebooks" },
  pane: { noun: "pane", path: "panes" },
} as const;
export type SimplePageKind = keyof typeof SIMPLE_PAGES;
type Summary = NotebookSummary | PaneSummary;

export function usePageActions(kind: SimplePageKind, workspaceId: string | undefined) {
  const { noun, path } = SIMPLE_PAGES[kind];
  const qc = useQueryClient();
  const toast = useToast();
  const run = useApiAction();
  const confirm = useConfirm();
  const prompt = usePrompt();
  const navigate = useNavigate();
  const me = useMe();
  const folders = useFolders(workspaceId);
  const patch = (n: Summary, body: Record<string, unknown>) => run(async () => {
    // Keep the open page's copy in step with the server's.
    qc.setQueryData([noun, n.id], await api.patch(`/${path}/${n.id}`, body));
  }, { failed: `Couldn't update ${noun}`, invalidate: [[path, workspaceId]] });
  const actions = {
    rename: async (n: Summary) => {
      const name = await prompt({ title: `Rename ${noun}`, value: n.name });
      if (name?.trim()) await patch(n, { name: name.trim() });
    },
    setColor: (n: Summary, color: string) => patch(n, { color }),
    moveToFolder: (n: Summary, folderId: string | null) => patch(n, { folder_id: folderId }),
    setVisibility: async (n: Summary, visibility: "workspace" | "private") => {
      const ok = await confirm(visibility === "private"
        ? { title: `Make “${n.name}” private?`, description: "Only you will be able to see it. Everyone else loses access, including admins.", confirm: "Make private" }
        : { title: `Share “${n.name}”?`, description: "Everyone in this workspace will be able to see it, and members can edit it.", confirm: "Share with workspace" });
      if (ok) await patch(n, { visibility });
    },
    remove: async (n: Summary) => {
      if (!(await confirm({ title: `Delete “${n.name}”?`, description: `The ${noun} is removed for everyone. The boards and rows it shows aren't touched.`,
        confirm: `Delete ${noun}`, danger: true }))) return;
      await run(async () => {
        await api.del(`/${path}/${n.id}`);
        if (location.pathname.startsWith(`/${path}/${n.id}`)) navigate("/");
      }, { failed: `Couldn't delete ${noun}`, invalidate: [[path, workspaceId]] });
    },
  };
  const menu = (n: Summary, canEdit: boolean): MenuEntry[] => [
    { label: "Open", icon: icon(EnterFullScreenIcon), onSelect: () => navigate(`/${path}/${n.id}`) },
    { label: "Copy link", icon: icon(Link2Icon), onSelect: () => copy(`${location.origin}/${path}/${n.id}`).then(() => toast.info("Link copied")) },
    kind !== "pane" && { label: "Export PDF", icon: icon(DownloadIcon), onSelect: () => exportPdf({ kind, id: n.id, name: n.name }) },  // panes: off for now
    canEdit && { kind: "separator" },
    canEdit && { label: "Rename", icon: icon(Pencil1Icon), onSelect: () => actions.rename(n) },
    canEdit && { label: "Public links…", icon: icon(GlobeIcon), onSelect: () => openPublicLinks(kind === "pane" ? { pane_id: n.id } : { notebook_id: n.id }, n.name) },
    canEdit && {
      kind: "sub", label: "Move to folder", icon: icon(ExitIcon),
      items: [
        n.folder_id ? { label: "No folder (top level)", onSelect: () => actions.moveToFolder(n, null) } : null,
        ...(folders.data ?? []).filter((f) => f.id !== n.folder_id).map((f) => ({ label: f.name, onSelect: () => actions.moveToFolder(n, f.id) })),
      ],
    },
    canEdit && { kind: "colors", label: "Color", value: n.color, onSelect: (c) => actions.setColor(n, c) },
    canEdit && (!n.created_by || n.created_by === me.data?.user.id) && visibilityEntry(n, folders.data, (v) => actions.setVisibility(n, v)),
    canEdit && { kind: "separator" },
    canEdit && { label: `Delete ${noun}`, icon: icon(TrashIcon), danger: true, onSelect: () => actions.remove(n) },
  ];
  return { ...actions, menu };
}
