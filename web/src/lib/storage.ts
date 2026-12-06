/** Per-browser preferences in localStorage. Reads and writes never throw: storage can be blocked or full,
 *  and a lost preference only means a default. */

export function readLocal(key: string, fallback: string): string;
export function readLocal(key: string, fallback?: null): string | null;
export function readLocal(key: string, fallback: string | null = null): string | null {
  try {
    return localStorage.getItem(key) ?? fallback;
  } catch {
    return fallback;
  }
}

export function writeLocal(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* ignore */
  }
}

/** The workspace this browser showed last: AppShell opens it again, and the boot prefetch asks for its lists. */
export const storedWorkspaceId = () => readLocal("plugboard:workspace");
export const storeWorkspaceId = (id: string) => writeLocal("plugboard:workspace", id);

export function readLocalJSON<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? fallback : (JSON.parse(raw) as T);
  } catch {
    return fallback;
  }
}

export const writeLocalJSON = (key: string, value: unknown) => writeLocal(key, JSON.stringify(value));
