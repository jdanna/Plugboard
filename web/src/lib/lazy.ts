import { lazy, useState, type ComponentType } from "react";

/** `React.lazy` for a named export: the module becomes its own chunk, fetched the first time the component renders.
 *  `preload` fetches it earlier (a pointer on a link to it), so the render that follows waits less. */
export function lazyNamed<M extends Record<K, ComponentType<any>>, K extends keyof M>(load: () => Promise<M>, name: K) {
  return Object.assign(lazy(async () => ({ default: (await load())[name] })), { preload: () => { void load().catch(() => {}); } });
}

/** True from the first time `open` is true: mount a lazy dialog only once it's been used, then keep it mounted so its
 *  close animation still plays. */
export function useOpenedOnce(open: boolean): boolean {
  const [opened, setOpened] = useState(open);
  if (open && !opened) setOpened(true);
  return opened || open;
}

/** True for a chunk that wouldn't load: the browsers' messages for a failed dynamic import or its CSS. After a deploy, an open
 *  tab still asks for the old build's chunks, which are gone (Caddyfile: a 404). */
export function isChunkError(e: unknown): boolean {
  const m = e instanceof Error ? e.message : String(e ?? "");
  return /dynamically imported module|importing a module script failed|unable to preload css/i.test(m);
}

const RELOADED = "plugboard:chunk-reload";
let reloading = false;

/** Reload for the current build, once: not again within a minute (a chunk missing from the current build would loop), nor
 *  offline (the chunk didn't come because the network is down), nor without session storage to remember the try. True while
 *  the page is reloading. */
export function reloadForNewBuild(): boolean {
  if (reloading) return true;
  if (!navigator.onLine) return false;
  try {
    if (Date.now() - Number(sessionStorage.getItem(RELOADED) ?? 0) < 60_000) return false;
    sessionStorage.setItem(RELOADED, String(Date.now()));
  } catch {
    return false;
  }
  reloading = true;
  location.reload();
  return true;
}
