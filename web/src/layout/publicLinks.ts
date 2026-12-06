/** Opening the Public links dialog from any menu (board views, panes, notebooks), or a board's Forms dialog (`board_id`,
 *  components/FormsDialog.tsx). Light: the shell imports it; the dialogs (components/PublicLinksDialog.tsx) load when
 *  first opened, mounted once by AppShell. */
import { useSyncExternalStore } from "react";

export type PublicLinkTarget = { view_id: string } | { pane_id: string } | { notebook_id: string } | { board_id: string };
/** `feed`: a view showing a date column, which can also have calendar feeds (links of kind "calendar"). */
export interface PublicLinksRequest { target: PublicLinkTarget; name: string; feed?: boolean }

let current: PublicLinksRequest | null = null;
const listeners = new Set<() => void>();
const set = (v: PublicLinksRequest | null) => { current = v; listeners.forEach((l) => l()); };

/** HTML that shows a public link in another site's page (only `/p/<token>` may be framed: frontend/Caddyfile). */
export const embedCode = (url: string, title: string) =>
  `<iframe src="${url}" title="${title.replace(/[&"<>]/g, (c) => `&#${c.charCodeAt(0)};`)}" width="100%" height="800" style="border: 0" loading="lazy"></iframe>`;

export const openPublicLinks = (target: PublicLinkTarget, name: string, feed?: boolean) => set({ target, name, feed });
export const closePublicLinks = () => set(null);
export const usePublicLinksRequest = () => useSyncExternalStore((l) => { listeners.add(l); return () => listeners.delete(l); }, () => current);
