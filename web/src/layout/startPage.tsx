/** A member's start page: the page the app opens on instead of Home, per workspace (`/me` workspaces' `start_page`, set
 *  with `PUT /workspaces/{id}/start-page`; the server drops it while they can't see the page). Home stays in the sidebar. */
import { HomeIcon } from "@radix-ui/react-icons";
import type { MenuEntry } from "../components/ui/menu";
import { api } from "../lib/api";
import { useApiAction, useMe } from "../lib/hooks";
import type { Workspace } from "../lib/types";
import { pageType, type Page } from "./pageTypes";

export function startPageHref(ws: Workspace | undefined): string | null {
  const start = ws?.start_page;
  return start ? `/${pageType(start.kind).path}/${start.id}` : null;
}

export const isStartPage = (ws: Workspace | undefined, page: Page) => ws?.start_page?.id === page.item.id;

/** "Make home" for a page, or "Remove as home" on the current one. */
export function useStartPageEntry(workspaceId: string | undefined): (page: Page) => MenuEntry {
  const ws = useMe().data?.workspaces.find((w) => w.id === workspaceId);
  const run = useApiAction();
  const set = (body: { kind: Page["kind"] | null; id?: string }, ok: string) => run(
    () => api.put(`/workspaces/${workspaceId}/start-page`, body), { failed: "Couldn't change your home page", ok, invalidate: [["me"]] });
  return (page) => isStartPage(ws, page)
    ? { label: "Remove as home", icon: <HomeIcon />, onSelect: () => set({ kind: null }, "Plugboard opens on Home again") }
    : { label: "Make home", icon: <HomeIcon />, onSelect: () => set({ kind: page.kind, id: page.item.id }, `Plugboard will open on “${page.item.name}”`) };
}
