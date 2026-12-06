/** api/routes/files.py, mounted at /api/v1: uploads, downloads and preview pictures of stored files (services/files.ts).
 *  The bytes live in R2 (`ctx.env.FILES`) and stream straight from it. */
import { Hono } from "hono";
import type { Context } from "hono";
import { z } from "zod";
import { typeClass } from "../../fields/base";
import type { Field, StoredFile } from "../../models";
import { requireBoard, requireWorkspace } from "../../services/access";
import type { Actor } from "../../services/actor";
import { Conflict, HttpError, Invalid, NotFound } from "../../services/errors";
import { canReadFile, checkUploadSize, maxUploadBytes, serializeFile, serveFile, servePreview, storeUpload } from "../../services/files";
import { Uuid } from "../../services/layouts";
import { isUuid } from "../../services/refs";
import type { Ctx } from "../../ctx";
import { saveBrowserPreview } from "../../previews"; // also registers the job that draws preview pictures
import type { HonoEnv } from "../app";
import { actorOf } from "../deps";
import { RequestInvalid, query, uuidParam } from "../validate";

export const router = new Hono<HonoEnv>();

const FORM_OVERHEAD_BYTES = 1024 * 1024;

/** The body length a request declares: a whole number of bytes, or null when the header is missing or is no number. */
export function declaredLength(header: string | null | undefined): number | null {
  if (header === null || header === undefined || !/^\d{1,15}$/.test(header.trim())) return null;
  return Number(header.trim());
}

/** Python's `bool` query parameter. */
export const Flag = z.enum(["true", "false", "1", "0", "yes", "no", "on", "off", "True", "False"]).optional()
  .transform((v) => v !== undefined && ["true", "1", "yes", "on", "True"].includes(v));

/** A multipart form with one file (FastAPI's `UploadFile`): the form, and its `file`. Refuses a body over the upload
 *  limit before reading it: the whole form is read into memory, so the declared length is the only early check. A
 *  request that does not declare its length is refused (411). */
export async function uploadForm(c: Context<HonoEnv>, name = "file"): Promise<{ form: FormData; file: File }> {
  const ctx = c.get("ctx");
  const length = declaredLength(c.req.header("content-length"));
  if (length === null) throw new HttpError(411, "Send the Content-Length of the upload");
  // The form's other parts and its boundaries are small; a megabyte covers them.
  if (length > maxUploadBytes(ctx) + FORM_OVERHEAD_BYTES) checkUploadSize(ctx, length);
  let form: FormData;
  try {
    form = await c.req.raw.formData();
  } catch {
    throw new RequestInvalid([{ type: "missing", loc: ["body", name], msg: "Field required" }]);
  }
  const file = form.get(name) as unknown;
  if (!(file instanceof File)) throw new RequestInvalid([{ type: "missing", loc: ["body", name], msg: "Field required" }]);
  return { form, file };
}

function formUuid(form: FormData, name: string, required: boolean): string | null {
  const v = form.get(name);
  if (v === null || v === "") {
    if (required) throw new RequestInvalid([{ type: "missing", loc: ["body", name], msg: "Field required" }]);
    return null;
  }
  if (typeof v !== "string" || !isUuid(v)) throw new RequestInvalid([{ type: "uuid_parsing", loc: ["body", name], msg: "Input should be a valid UUID" }]);
  return v.toLowerCase();
}

/** Upload a file; put the returned id into a Files column value or a notebook (`{{file:id}}`, or an image's URL).
 *  `field_id`: the Files column it's for, whose storage it then goes to (a connected service it may keep its files in);
 *  without it, Plugboard keeps the file. */
router.post("/files", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const { form, file } = await uploadForm(c);
  const workspaceId = formUuid(form, "workspace_id", true)!;
  const fieldId = formUuid(form, "field_id", false);
  requireWorkspace(ctx, workspaceId, act, "member");
  checkUploadSize(ctx, file.size);
  let field: Field | undefined;
  if (fieldId !== null) {
    field = ctx.db.get<Field>("field", fieldId);
    if (!field || !typeClass(field.type)?.acceptsUploads) throw new NotFound("Column not found");
    const board = requireBoard(ctx, field.board_id, act, { write: true });
    if (board.workspace_id !== workspaceId) throw new NotFound("Column not found");
  }
  // Every check is done; the bytes go to R2 (no database stretch is open), then the record is added.
  const stored = await storeUpload(ctx, act, workspaceId, file, { field });
  return c.json(serializeFile(stored), 201);
});

function readable(ctx: Ctx, fileId: string, act: Actor, row: string | null): StoredFile {
  const f = ctx.db.get<StoredFile>("stored_file", fileId);
  if (!f) throw new NotFound("File not found");
  requireWorkspace(ctx, f.workspace_id, act);
  if (!canReadFile(ctx, f, act, row)) throw new NotFound("File not found");
  return f;
}

const DownloadQuery = z.object({ download: Flag, row: Uuid.nullable().optional() });
export const PreviewQuery = z.object({ size: z.enum(["tile", "large"]).default("tile"), row: Uuid.nullable().optional() });

/** The file itself (or the part a `Range` header asks for). `row`: a row holding it, which makes the access check quicker. */
router.get("/files/:file_id", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const q = query(c, DownloadQuery);
  const f = readable(ctx, uuidParam(c, "file_id"), act, q.row ?? null);
  return serveFile(ctx, f, { download: q.download, range: c.req.header("range") ?? null, remote: true });
});

/** A picture of the file (WebP): images, PDFs' first page, and Office files that carry one. 202 while it's still to be
 *  drawn, 404 when there's none. `size` "large" (for a whole window) exists only for images browsers can't show themselves. */
router.get("/files/:file_id/preview", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const q = query(c, PreviewQuery);
  const f = readable(ctx, uuidParam(c, "file_id"), act, q.row ?? null);
  return servePreview(ctx, f, q.size);
});

/** The browser's drawing of a PDF's first page (PNG, JPEG or WebP, up to 8 MB), for a file whose preview waits for one
 *  (the preview answered 204). Members only. 204 stored · 409 no longer waiting · 413 too large · 422 not a picture. */
const BROWSER_PREVIEW_MAX = 8 * 2 ** 20;
router.put("/files/:file_id/preview", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const q = query(c, PreviewQuery);
  const f = readable(ctx, uuidParam(c, "file_id"), act, q.row ?? null);
  requireWorkspace(ctx, f.workspace_id, act, "member");
  if (f.preview !== "client") throw new Conflict("This file's preview isn't waiting for a drawing");
  if (!/^image\/(png|jpeg|webp)$/.test(c.req.header("content-type") ?? "")) throw new Invalid("Send a PNG, JPEG or WebP picture");
  const length = declaredLength(c.req.header("content-length"));
  if (length === null || length === 0) throw new Invalid("Send the picture's length");
  if (length > BROWSER_PREVIEW_MAX) return c.json({ detail: "That picture is too large" }, 413);
  // The body is not read into memory here: it goes to the Images binding as a stream. Its length is the declared one
  // (the runtime ends a body at its Content-Length), which was checked above.
  const stream = c.req.raw.body;
  if (!stream) throw new Invalid("Send a PNG, JPEG or WebP picture");
  if (!(await saveBrowserPreview(ctx, f, stream))) throw new Conflict("This file's preview isn't waiting for a drawing");
  return c.body(null, 204);
});

export { Invalid };
