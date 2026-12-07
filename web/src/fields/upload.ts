import { useRef, useState } from "react";
import { useBoardCtx } from "../board/context";
import { api } from "../lib/api";
import { drawsOwnTile, sendPictureTile } from "../lib/picturePreview";
import { useApiAction, useConnections } from "../lib/hooks";
import { canWrite } from "../lib/integrations";
import type { Field, Row } from "../lib/types";
import { remoteFiles } from "./types";

/** How far uploads under way have got: the share of their bytes sent (0 to 1; null when none is under way), across every
 *  batch the hook runs at once. Rough: a file's bytes still go on to the service (Dropbox, Google Drive) after they're sent. */
function useProgress() {
  const batches = useRef(new Map<number, { sent: number; total: number }>());
  const next = useRef(0);
  const [progress, setProgress] = useState<number | null>(null);
  const report = () => {
    let sent = 0, total = 0;
    for (const b of batches.current.values()) { sent += b.sent; total += b.total; }
    setProgress(batches.current.size ? (total ? sent / total : 0) : null);
  };
  /** Send `files` one after another with `send`, counting their bytes; returns when all are sent (or one fails). */
  const track = async (files: File[], send: (f: File, onProgress: (sent: number) => void) => Promise<unknown>) => {
    const id = ++next.current;
    const batch = { sent: 0, total: files.reduce((n, f) => n + Math.max(f.size, 1), 0) };
    batches.current.set(id, batch);
    report();
    try {
      let done = 0;
      for (const f of files) {
        const size = Math.max(f.size, 1);
        await send(f, (share) => { batch.sent = done + share * size; report(); });
        done += size;
        batch.sent = done;
        report();
      }
    } finally {
      batches.current.delete(id);
      report();
    }
  };
  return { progress, track };
}

/** Upload files into a row's Files column, one after another (each is added to the column as it arrives). A record column
 *  of a service's files (Dropbox, Google Drive) holds one: the first file goes to the service and replaces the one linked,
 *  which stays there. `progress`: see `useProgress`. */
export function useUpload() {
  const run = useApiAction();
  const { progress, track } = useProgress();
  const upload = async (row: Row, field: Field, files: Iterable<File> | null) => {
    const list = files ? Array.from(files) : [];
    if (!list.length) return;
    const remote = remoteFiles(field);
    await run(() => track(remote ? list.slice(0, 1) : list, (f, onProgress) => {
      // A file for Plugboard's own storage goes through the streamed route. A connected service (a record column, or a
      // Files column with `storage`) takes a form.
      if (!remote && !field.config?.storage) {
        // A picture too large to be its own preview: this browser draws its tile from the file and sends it.
        const tile = drawsOwnTile(f);
        return api.uploadFile<{ id: string }>(f, { row_id: row.id, field_id: field.id }, onProgress, { tile }).then((stored) => {
          if (tile && stored?.id) void sendPictureTile(f, stored, row.id);
          return stored;
        });
      }
      const form = new FormData();
      form.append("file", f);
      return api.upload(remote ? `/rows/${row.id}/records/${field.id}/upload` : `/rows/${row.id}/fields/${field.id}/files`, form, onProgress);
    }), { failed: remote ? `Couldn't upload to ${remote.service}` : "Upload failed", invalidate: [["rows", row.board_id], ["row", row.id], ["subitems"]] });
  };
  return { upload, busy: progress !== null, progress };
}

/** New items from files uploaded to a service through a record column (one item per file, named as it), in `groupId`. */
export function useUploadItems() {
  const run = useApiAction();
  const { progress, track } = useProgress();
  const upload = async (field: Field, boardId: string, files: Iterable<File> | null, groupId?: string) => {
    const list = files ? Array.from(files) : [];
    if (!list.length) return;
    await run(() => track(list, (f, onProgress) => {
      const form = new FormData();
      form.append("file", f);
      if (groupId) form.append("group_id", groupId);
      return api.upload(`/fields/${field.id}/records/upload`, form, onProgress);
    }), { failed: `Couldn't upload to ${remoteFiles(field)?.service ?? "the service"}`, invalidate: [["rows", boardId]] });
  };
  return { upload, busy: progress !== null, progress };
}

/** Record columns among `fields` that this member can upload files to: of a kind of record taking uploads, through a
 *  connection they may use that isn't read-only and whose credentials may add files (the server checks it all again). */
export function useRemoteUploadFields(fields: Field[]): Field[] {
  const ctx = useBoardCtx();
  const wanted = ctx.canEdit && fields.some((f) => remoteFiles(f)?.uploads);
  const connections = useConnections(wanted ? ctx.workspaceId : undefined).data;
  if (!wanted || !connections) return [];
  return fields.filter((f) => {
    const c = remoteFiles(f)?.uploads && connections.find((x) => x.id === f.config.connection_id);
    return !!c && c.usable && c.status === "connected" && canWrite(c, f.config.entity);
  });
}
