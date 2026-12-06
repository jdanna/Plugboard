/** Google's file picker. A Google Drive connection with the scope `drive.file` reads only the files Plugboard made and
 *  the files a person chooses here: the picker gives each chosen file to the connection's Google app (`setAppId`).
 *
 *  The loader script (`apis.google.com/js/api.js`) comes on the first use only. The server gives the access token and
 *  the picker's values (`POST /connections/{id}/picker`), and only for a limited connection (`Connection.picker`). The
 *  browser keeps the token in memory for the time the picker is open. Folders show, to walk through them, but cannot be
 *  chosen: a chosen folder gives no access to its files. The pure parts are in picker.ts. */
import { useCallback } from "react";
import { useBoardCtx } from "../board/context";
import { useToast } from "../components/ui/toast";
import { remoteFiles } from "../fields/types";
import { api } from "../lib/api";
import { useConnections } from "../lib/hooks";
import { canPick } from "../lib/integrations";
import type { Connection, Field, RecordOption } from "../lib/types";
import { GAPI_SRC, MAX_PICK, type PickedFile, type PickerGrant, grantUsable, pickLimit, pickerResult } from "./picker";

// The small part of `gapi` and `google.picker` used here.
interface DocsView {
  setIncludeFolders(on: boolean): DocsView;
  setSelectFolderEnabled(on: boolean): DocsView;
  setEnableDrives(on: boolean): DocsView;
  setMode(mode: string): DocsView;
}
interface Picker { setVisible(on: boolean): void; dispose?(): void }
interface PickerBuilder {
  addView(view: DocsView): PickerBuilder;
  enableFeature(feature: string): PickerBuilder;
  setOAuthToken(token: string): PickerBuilder;
  setDeveloperKey(key: string): PickerBuilder;
  setAppId(id: string): PickerBuilder;
  setOrigin(origin: string): PickerBuilder;
  setMaxItems(n: number): PickerBuilder;
  setTitle(title: string): PickerBuilder;
  setCallback(fn: (data: unknown) => void): PickerBuilder;
  build(): Picker;
}
interface PickerApi {
  DocsView: new (viewId?: string) => DocsView;
  PickerBuilder: new () => PickerBuilder;
  ViewId: { DOCS: string };
  DocsViewMode: { LIST: string };
  Feature: { MULTISELECT_ENABLED: string; SUPPORT_DRIVES: string };
}
interface Gapi { load(name: string, opts: { callback: () => void; onerror: () => void; timeout: number; ontimeout: () => void }): void }
type GoogleWindow = Window & { gapi?: Gapi; google?: { picker?: PickerApi } };

/** A failure the person can read as it is. */
export class PickerError extends Error {}

const LOAD_TIMEOUT = 15_000;
let loading: Promise<PickerApi> | null = null;

/** Loads Google's loader script and its picker module, once. A failure (offline, a blocker, a network that refuses
 *  Google) is not kept: the next try loads again. */
function loadPicker(): Promise<PickerApi> {
  const w = window as GoogleWindow;
  if (w.google?.picker) return Promise.resolve(w.google.picker);
  if (loading) return loading;
  const blocked = () => new PickerError("Google's file picker did not load. Check the connection to the internet, and that no blocker stops apis.google.com.");
  const mine = new Promise<PickerApi>((resolve, reject) => {
    const module = () => {
      if (!w.gapi) return reject(blocked());
      w.gapi.load("picker", {
        callback: () => (w.google?.picker ? resolve(w.google.picker) : reject(blocked())),
        onerror: () => reject(blocked()), timeout: LOAD_TIMEOUT, ontimeout: () => reject(blocked()),
      });
    };
    if (w.gapi) return module();
    const script = document.createElement("script");
    script.src = GAPI_SRC;
    script.async = true;
    script.onload = module;
    script.onerror = () => { script.remove(); reject(blocked()); };
    document.head.appendChild(script);
  });
  loading = mine;
  mine.catch(() => { if (loading === mine) loading = null; });
  return mine;
}

/** Opens the picker for a connection. Gives the chosen files, or null when the person closed it. Throws `PickerError`
 *  (or the server's error) when it cannot open. */
export async function pickFiles(connectionId: string, opts: { multi?: boolean; max?: number; title?: string } = {}): Promise<PickedFile[] | null> {
  // Both at once: the script is the slow part on the first use.
  const [picker, first] = await Promise.all([loadPicker(), api.post<PickerGrant>(`/connections/${connectionId}/picker`)]);
  // The script can take long on a slow network: ask again when the token is at its end.
  const grant = grantUsable(first, Date.now()) ? first : await api.post<PickerGrant>(`/connections/${connectionId}/picker`);
  if (!grantUsable(grant, Date.now())) throw new PickerError("The sign-in to Google Drive has expired. Try again.");
  const limit = pickLimit(!!opts.multi, opts.max);
  return new Promise<PickedFile[] | null>((resolve, reject) => {
    let shown: Picker | null = null;
    const close = () => { try { shown?.dispose?.(); } catch { /* gone already */ } };
    try {
      const files = () => new picker.DocsView(picker.ViewId.DOCS).setIncludeFolders(true).setSelectFolderEnabled(false).setMode(picker.DocsViewMode.LIST);
      const builder = new picker.PickerBuilder()
        .addView(files())
        .addView(files().setEnableDrives(true)) // shared drives, on a tab of their own
        .enableFeature(picker.Feature.SUPPORT_DRIVES)
        .setOAuthToken(grant.access_token)
        .setDeveloperKey(grant.api_key)
        .setAppId(grant.app_id) // gives the chosen files to the connection's Google app
        .setOrigin(window.location.origin)
        .setMaxItems(limit)
        .setCallback((data) => {
          const result = pickerResult(data);
          if (!result) return; // the picker's own "loaded"
          close();
          if (result.action === "picked") resolve(result.files.slice(0, limit));
          else if (result.action === "cancel") resolve(null);
          else reject(new PickerError("Google's file picker stopped with an error. Its sign-in may have expired: try again."));
        });
      if (limit > 1) builder.enableFeature(picker.Feature.MULTISELECT_ENABLED);
      if (opts.title) builder.setTitle(opts.title);
      shown = builder.build();
      shown.setVisible(true);
    } catch (e) {
      close();
      reject(e instanceof Error ? new PickerError(`Google's file picker did not open: ${e.message}`) : e);
    }
  });
}

/** `pick(connectionId, opts)`: the chosen files, or null when there are none (closed, or a failure, which is shown). */
export function useFilePicker() {
  const toast = useToast();
  return useCallback(async (connectionId: string, opts: Parameters<typeof pickFiles>[1] = {}): Promise<PickedFile[] | null> => {
    try {
      const files = await pickFiles(connectionId, opts);
      return files?.length ? files : null;
    } catch (e) {
      toast.error("Couldn't open the file picker", e);
      return null;
    }
  }, [toast]);
}

/** The records of the chosen files, read by the server and cached there, so that a cell can link them. Files the
 *  connection cannot read after all are left out. */
export const pickRecords = (fieldId: string, files: PickedFile[]) =>
  api.post<RecordOption[]>(`/fields/${fieldId}/records/pick`, { ids: files.slice(0, MAX_PICK).map((f) => f.id) });

/** Record columns among `fields` whose files this member can choose in the service's own picker, each with its
 *  connection. The connections load only when a column links a service's files. */
export function usePickerFields(fields: Field[]): { field: Field; connection: Connection }[] {
  const ctx = useBoardCtx();
  const wanted = ctx.canEdit && fields.some((f) => remoteFiles(f));
  const connections = useConnections(wanted ? ctx.workspaceId : undefined).data;
  if (!wanted || !connections) return [];
  return fields.flatMap((field) => {
    const connection = remoteFiles(field) ? connections.find((c) => c.id === field.config.connection_id) : undefined;
    return connection && canPick(connection) ? [{ field, connection }] : [];
  });
}
