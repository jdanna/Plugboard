import { createContext, useContext, useEffect, useRef } from "react";
import { useMe } from "../lib/hooks";
import type { Workspace } from "../lib/types";

export { storedWorkspaceId, storeWorkspaceId } from "../lib/storage";

export const WorkspaceContext = createContext<{ workspace: Workspace | undefined; setWorkspace: (id: string) => void }>({
  workspace: undefined,
  setWorkspace: () => {},
});

export const useWorkspace = () => useContext(WorkspaceContext).workspace;
export const useSetWorkspace = () => useContext(WorkspaceContext).setWorkspace;

/** The tab's icon is the workspace's uploaded picture while it has one (a same-origin URL, sent with the session cookie),
 *  else index.html's own; put back when the shell unmounts (sign-out, public pages). */
export function useWorkspaceFavicon(image: string | null | undefined) {
  useEffect(() => {
    const link = document.querySelector<HTMLLinkElement>("link[rel~='icon']");
    if (!link || !image) return;
    const { href, type } = link;
    link.removeAttribute("type");
    link.href = image;
    return () => {
      link.href = href;
      link.type = type;
    };
  }, [image]);
}

/** A page opened from a link may belong to another of the user's workspaces: switch to it, so the page reads that
 *  workspace's role, members and lists. True until the switch has happened (the caller shows its loading state).
 *  Only when the page's workspace first becomes known: switching away with the switcher keeps this page on screen
 *  while Home's chunk loads, and following then would undo the switch. */
export function useFollowWorkspace(workspaceId: string | undefined): boolean {
  const { workspace, setWorkspace } = useContext(WorkspaceContext);
  const mine = useMe().data?.workspaces.some((w) => w.id === workspaceId) ?? false;
  const pending = !!workspaceId && mine && workspace?.id !== workspaceId;
  const seen = useRef<string>(undefined);
  useEffect(() => {
    if (!workspaceId || seen.current === workspaceId) return;
    seen.current = workspaceId;
    if (pending) setWorkspace(workspaceId);
  }, [pending, workspaceId, setWorkspace]);
  return pending;
}
