/** Stored files' addresses, and opening them in the viewer from anywhere (components/FileViewer.tsx, loaded when first
 *  opened; mounted once by AppShell and public pages). Light: cells import it. */
import { useEffect, useState, useSyncExternalStore } from "react";
import { apiUrl, fetchBytes, needsGrant, saveFile } from "./api";
import type { FileRef } from "./types";

/** `row`: the row holding the file, which makes the server's access check quick (and which public links need). */
export interface FileParams { row?: string; preview?: "tile" | "large"; download?: boolean }

export function filePath(id: string, { row, preview, download }: FileParams = {}): string {
  const q = new URLSearchParams();
  if (row) q.set("row", row);
  if (preview === "large") q.set("size", preview);
  if (download) q.set("download", "true");
  const query = q.toString();
  return `/files/${id}${preview ? "/preview" : ""}${query ? `?${query}` : ""}`;
}

export const fileHref = (id: string, params: FileParams = {}) => apiUrl(filePath(id, params));

/** A file's address, whatever keeps it: a service's (`remote`) is read through its row's record column, its pictures by
 *  version (so the browser keeps them until the file changes); a stored one by its id. */
export function refPath(f: FileRef, params: FileParams = {}): string {
  if (!f.remote) return filePath(f.id, params);
  const { row, field, version } = f.remote;
  const q = new URLSearchParams();
  if (params.preview === "large") q.set("size", "large");
  if (params.preview && version) q.set("v", version);
  if (params.download) q.set("download", "true");
  const query = q.toString();
  return `/rows/${row}/records/${field}/${params.preview ? "preview" : "content"}${query ? `?${query}` : ""}`;
}
export const refHref = (f: FileRef, params: FileParams = {}) => apiUrl(refPath(f, params));

/** A path's address for an element to load: at once, or on a password link once it's been fetched (null until then, and
 *  undefined when that failed). */
export function useFileUrl(path: string | null): string | null | undefined {
  const grant = needsGrant();
  const [url, setUrl] = useState<string | null | undefined>(null);
  useEffect(() => {
    if (!grant || !path) return;
    let made: string | null = null, gone = false;
    setUrl(null);
    fetchBytes(path).then((r) => r.blob()).then((b) => { if (!gone) setUrl(made = URL.createObjectURL(b)); }, () => { if (!gone) setUrl(undefined); });
    return () => { gone = true; if (made) URL.revokeObjectURL(made); };
  }, [grant, path]);
  return !path ? null : grant ? url : apiUrl(path);
}

/** Save a file to the visitor's computer. */
export async function downloadFile(f: FileRef, row?: string): Promise<void> {
  const path = refPath(f, { row, download: true });
  if (needsGrant()) return saveFile(await (await fetchBytes(path)).blob(), f.name);
  const a = Object.assign(document.createElement("a"), { href: apiUrl(path), download: f.name });
  document.body.append(a);
  a.click();
  a.remove();
}

/** A file in the viewer. `rowId`: the row holding it. `item`: what it's on, named beside it; `open` opens that. */
export interface ViewedFile { key: string; file: FileRef; rowId?: string; item?: string; column?: string; open?: () => void; remove?: () => void }
export interface FileViewing { files: ViewedFile[]; at: string }

let current: FileViewing | null = null;
const listeners = new Set<() => void>();
export const viewFiles = (v: FileViewing | null) => { current = v; listeners.forEach((l) => l()); };
/** A click on a link to a file opens the viewer, with the files beside it; one asking for a new tab is left alone. */
export function openFile(e: { metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean; preventDefault: () => void }, files: FileRef[], file: FileRef, rowId?: string) {
  if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  e.preventDefault();
  viewFiles({ files: files.map((f) => ({ key: f.id, file: f, rowId })), at: file.id });
}
export const useFileViewing = () => useSyncExternalStore((l) => { listeners.add(l); return () => listeners.delete(l); }, () => current);
