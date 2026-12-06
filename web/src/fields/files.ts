import { isPublic } from "../lib/api";
import type { Field } from "../lib/types";
import { acceptsUploads, isMarkdown, LISTING, referenceElement, remoteFiles } from "./types";

export type FileSource = "column" | "text" | "linked" | "record";

/** How a column holds files: its own, those its Markdown shows or attaches, linked rows' (a Reference listing a Files
 *  column), or a service's (a record column of files: Dropbox, Google Drive). Null: it holds none. Public links never
 *  show a service's files (the server leaves them out too). */
export function fileSource(field: Field, lookup: (id: string) => Field | undefined): FileSource | null {
  if (acceptsUploads(field.type)) return "column";
  if (remoteFiles(field)) return isPublic() ? null : "record";
  if (isMarkdown(field.type)) return "text";
  if (field.type !== "reference" || !LISTING.includes(field.config.aggregate ?? "list")) return null;
  const el = referenceElement(field, lookup);
  return el && acceptsUploads(el.type) ? "linked" : null;
}
