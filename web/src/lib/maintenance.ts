/** Maintenance: while a full restore (or going back from one) runs, the API answers 503 `code: "maintenance"` to everything
 *  (api.ts tells this store), and the tab that started it follows it by a status token kept in its sessionStorage, since
 *  sessions don't survive a restore. layout/MaintenanceScreen.tsx shows either over the whole app. */
import { useSyncExternalStore } from "react";

const TOKEN_KEY = "plugboard:restore-token";

function storedToken(): string | null {
  try {
    return sessionStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

let state: { active: boolean; label: string | null; token: string | null } = { active: false, label: null, token: storedToken() };
const listeners = new Set<() => void>();
const set = (next: Partial<typeof state>) => { state = { ...state, ...next }; listeners.forEach((l) => l()); };

export function noteMaintenance(label: string | null) {
  if (!state.active || state.label !== label) set({ active: true, label });
}

/** A restore this tab started, to follow until it's done (null: forget it). */
export function setRestoreToken(token: string | null) {
  try {
    if (token) sessionStorage.setItem(TOKEN_KEY, token);
    else sessionStorage.removeItem(TOKEN_KEY);
  } catch {
    /* ignore: the screen then follows the maintenance flag alone */
  }
  set({ token });
}

export const restoreToken = () => state.token;
export const useMaintenance = () => useSyncExternalStore((l) => { listeners.add(l); return () => { listeners.delete(l); }; }, () => state);
