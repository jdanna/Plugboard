/** Notebook text that could not be saved when its view closed (a conflict, or a save that failed), kept in the tab's
 *  sessionStorage. The next open of the notebook offers it back. The key names the person and the workspace, so another
 *  person who signs in to the same tab never sees it. Sign-out removes every kept text (`clearUnsaved`). A text older
 *  than 24 hours is not offered. */

const PREFIX = "plugboard:notebook-unsaved:";
/** A kept text older than this is dropped, not offered. */
export const STASH_MAX_AGE = 24 * 60 * 60 * 1000;

export type Unsaved = { body: string; at: string };
/** Whose text it is: the person, the workspace and the notebook. Without a person nothing is kept. */
export interface StashKey { user: string | null | undefined; workspace: string; notebook: string }

const keyOf = (k: StashKey) => (k.user ? `${PREFIX}${k.user}:${k.workspace}:${k.notebook}` : null);

export function readUnsaved(k: StashKey, now = Date.now()): Unsaved | null {
  const key = keyOf(k);
  if (!key) return null;
  try {
    const raw = sessionStorage.getItem(key);
    const v = raw ? (JSON.parse(raw) as Unsaved) : null;
    if (!v || typeof v.body !== "string") return null;
    const at = Date.parse(v.at);
    if (!Number.isFinite(at) || now - at > STASH_MAX_AGE) {
      sessionStorage.removeItem(key);
      return null;
    }
    return v;
  } catch {
    return null;
  }
}

export function writeUnsaved(k: StashKey, body: string, at = new Date()) {
  const key = keyOf(k);
  if (!key) return;
  try { sessionStorage.setItem(key, JSON.stringify({ body, at: at.toISOString() })); } catch { /* storage refused */ }
}

export function dropUnsaved(k: StashKey) {
  const key = keyOf(k);
  if (!key) return;
  try { sessionStorage.removeItem(key); } catch { /* storage refused */ }
}

/** Removes the kept text of every notebook and person. Call it at sign-out. */
export function clearUnsaved() {
  try {
    const keys: string[] = [];
    for (let i = 0; i < sessionStorage.length; i++) {
      const key = sessionStorage.key(i);
      if (key?.startsWith(PREFIX)) keys.push(key);
    }
    for (const key of keys) sessionStorage.removeItem(key);
  } catch { /* storage refused */ }
}
