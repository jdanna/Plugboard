/** The pure parts of Google's file picker (GooglePicker.tsx): what the picker answers, how it is set up, and the
 *  values the server gives for it (`POST /connections/{id}/picker`). */
import type { components } from "../lib/api-types";
import type { Field } from "../lib/types";

export type PickerGrant = components["schemas"]["PickerGrant"];

/** A file the person chose. */
export interface PickedFile {
  id: string;
  name: string;
  mimeType: string;
}

/** The address of Google's API loader. The page's Content-Security-Policy allows this host (app/src/worker.ts). */
export const GAPI_SRC = "https://apis.google.com/js/api.js";
/** The most files one cell or one "add items" takes (the server's `/records/pick` limit). */
export const MAX_PICK = 50;
/** The most files one import of chosen files takes (the server's `IntegrationImportIn.ids` limit). */
export const MAX_IMPORT_PICK = 200;
/** Google's picker refuses a token that ends sooner than this many seconds from now. */
const TOKEN_MARGIN = 60;

const FOLDER = "application/vnd.google-apps.folder";

/** What the picker's callback says: `picked` with files, `cancel`, `error`, or nothing yet (the picker's `loaded`). */
export type PickerResult = { action: "picked"; files: PickedFile[] } | { action: "cancel" } | { action: "error" } | null;

/** Reads the picker's callback data. Folders are left out: with the scope `drive.file`, a chosen folder gives no access
 *  to the files in it. A file listed twice counts once. */
export function pickerResult(data: unknown): PickerResult {
  const d = (data ?? {}) as { action?: unknown; docs?: unknown };
  if (d.action === "cancel") return { action: "cancel" };
  if (d.action === "error") return { action: "error" };
  if (d.action !== "picked") return null;
  const seen = new Set<string>();
  const files: PickedFile[] = [];
  for (const doc of Array.isArray(d.docs) ? (d.docs as Record<string, unknown>[]) : []) {
    const id = typeof doc?.id === "string" ? doc.id : "";
    const mimeType = typeof doc?.mimeType === "string" ? doc.mimeType : "";
    if (!id || seen.has(id) || mimeType === FOLDER || doc?.type === "folder") continue;
    seen.add(id);
    files.push({ id, name: typeof doc.name === "string" ? doc.name : id, mimeType });
  }
  return { action: "picked", files };
}

/** Whether the picker can open with this grant now: it has every value, and its token does not end at once. */
export function grantUsable(grant: PickerGrant | undefined | null, nowMs: number): grant is PickerGrant {
  return !!grant && !!grant.access_token && !!grant.app_id && !!grant.api_key && grant.expires_at > nowMs / 1000 + TOKEN_MARGIN;
}

/** How many files the picker lets the person choose: one for a cell, else up to `max`. */
export const pickLimit = (multi: boolean, max = MAX_PICK) => (multi ? Math.max(1, max) : 1);

/** The files chosen so far with more added: each file once, in the order chosen, at most `max`. */
export function addPicked(have: PickedFile[], more: PickedFile[], max = MAX_IMPORT_PICK): PickedFile[] {
  const seen = new Set(have.map((f) => f.id));
  const out = [...have];
  for (const f of more) {
    if (seen.has(f.id) || out.length >= max) continue;
    seen.add(f.id);
    out.push(f);
  }
  return out;
}

/** The values of a new item for a chosen file: the record column links it, and the item takes the file's name when the
 *  board's first column is a plain one that can be typed in. */
export function itemValues(column: Field, primary: Field | undefined, primaryEditable: boolean, file: { id: string; name: string }): Record<string, unknown> {
  return { [column.id]: file.id, ...(primary && primary.id !== column.id && primaryEditable ? { [primary.id]: file.name } : {}) };
}

/** "3 files", "1 file". */
export const fileCount = (n: number) => `${n.toLocaleString()} ${n === 1 ? "file" : "files"}`;
