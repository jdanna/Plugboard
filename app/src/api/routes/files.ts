/** api/routes/files.py, mounted at /api/v1: uploads, downloads and preview pictures of stored files (services/files.ts).
 *  The bytes live in R2 (`ctx.env.FILES`) and stream straight from it. */
import { Hono } from "hono";
import type { Context } from "hono";
import { z } from "zod";
import { edition } from "../../edition";
import { typeClass } from "../../fields/base";
import type { Field, StoredFile } from "../../models";
import { requireBoard, requireRow, requireWorkspace } from "../../services/access";
import type { Actor } from "../../services/actor";
import { Conflict, HttpError, Invalid, NotFound } from "../../services/errors";
import { target as remoteTarget } from "../../services/fileStorage";
import { canReadFile, checkUploadSize, maxUploadBytes, serializeFile, serveFile, servePreview, storeStream, storeUpload } from "../../services/files";
import { RowService } from "../../services/rows";
import { Uuid } from "../../services/layouts";
import { isUuid } from "../../services/refs";
import type { Ctx } from "../../ctx";
import { DIRECT_TILE_MAX, saveBrowserPreview } from "../../previews"; // also registers the job that draws preview pictures
import type { HonoEnv } from "../app";
import { actorOf, largeBodyTurn } from "../deps";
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
  // One large form in memory at a time. The route checked who asks before it called this.
  await largeBodyTurn(c);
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
  // A large form reaches a hosted home without its workspace read (the form is read only here). The home must not
  // store a file for a workspace whose data another database holds.
  if (edition.holdsWorkspace && !edition.holdsWorkspace(ctx.db, workspaceId)) {
    throw new HttpError(400, "Name the workspace of this upload: add ?workspace_id=<id> to the address, or send the file with PUT /api/v1/files/raw");
  }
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

const RawQuery = z.object({
  name: z.string().min(1).max(1024),
  workspace_id: Uuid.nullable().optional(),
  field_id: Uuid.nullable().optional(),
  row_id: Uuid.nullable().optional(),
  /** "client": the sender draws the picture's tile and sends it (`PUT /files/{file_id}/preview`). */
  tile: z.enum(["client"]).nullable().optional(),
});

/** Upload a file as the request body (no form). The body goes to R2 as a stream, so the file is never whole in memory:
 *  use this route for large files. Query: `name` (the file's name), and either `workspace_id` (with an optional
 *  `field_id`, as `POST /files`) or `row_id` and `field_id` (the file is also added to that row's Files column, as
 *  `POST /rows/{row_id}/fields/{field_id}/files`). `Content-Length` is required (411 without it). `Content-Type` is the
 *  file's type. A column that keeps its files in a connected service is refused (422): send a form to that column. */
router.put("/files/raw", async (c) => {
  try {
    return await rawUpload(c);
  } catch (e) {
    await discardBody(c);
    throw e;
  }
});

/** Read the rest of a refused upload and drop it, chunk by chunk. An answer that goes out while the client still
 *  sends the body can reach the client as a broken connection (seen behind the `wrangler dev` proxy, which a self-hosted
 *  server also has): the client then does not get the reason. Only for a body within the upload limit; a longer body
 *  gets its answer at once. */
async function discardBody(c: Context<HonoEnv>): Promise<void> {
  const stream = c.req.raw.body;
  const length = declaredLength(c.req.header("content-length"));
  if (!stream || stream.locked || length === null || length > maxUploadBytes(c.get("ctx"))) return;
  await stream.pipeTo(new WritableStream()).catch(() => undefined);
}

async function rawUpload(c: Context<HonoEnv>): Promise<Response> {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const q = query(c, RawQuery);
  const length = declaredLength(c.req.header("content-length"));
  if (length === null) throw new HttpError(411, "Send the Content-Length of the upload");
  const rowId = q.row_id ?? null, fieldId = q.field_id ?? null;
  let workspaceId: string;
  let field: Field | undefined;
  // Every check is done before the body is read.
  if (rowId !== null) {
    if (fieldId === null) throw new RequestInvalid([{ type: "missing", loc: ["query", "field_id"], msg: "Field required" }]);
    const [, board] = requireRow(ctx, rowId, act, { write: true });
    field = ctx.db.get<Field>("field", fieldId);
    if (!field || field.board_id !== board.id || !typeClass(field.type)?.acceptsUploads) throw new Invalid("Not a Files column on this row's board");
    if (q.workspace_id && q.workspace_id.toLowerCase() !== board.workspace_id) throw new Invalid("Not a Files column on this row's board");
    workspaceId = board.workspace_id;
  } else {
    if (!q.workspace_id) throw new RequestInvalid([{ type: "missing", loc: ["query", "workspace_id"], msg: "Field required" }]);
    workspaceId = q.workspace_id.toLowerCase();
    requireWorkspace(ctx, workspaceId, act, "member");
    if (fieldId !== null) {
      field = ctx.db.get<Field>("field", fieldId);
      if (!field || !typeClass(field.type)?.acceptsUploads) throw new NotFound("Column not found");
      const board = requireBoard(ctx, field.board_id, act, { write: true });
      if (board.workspace_id !== workspaceId) throw new NotFound("Column not found");
    }
  }
  checkUploadSize(ctx, length);
  // A connected service takes a file as one block, not as a stream. `remoteTarget` also refuses a broken connection.
  if (field && remoteTarget(ctx, workspaceId, field)) {
    throw new Invalid(`“${field.name}” keeps its files in a connected service. Send the file as a form.`);
  }
  // A plain "application/octet-stream" says nothing: the name then gives the type.
  const sent = (c.req.header("content-type") ?? "").trim().slice(0, 255);
  const type = sent && sent.toLowerCase() !== "application/octet-stream" ? sent : null;
  const stored = await storeStream(ctx, act, workspaceId, { name: q.name, type, size: length, body: c.req.raw.body, browserTile: q.tile === "client" });
  if (rowId !== null && field) {
    const column = field;
    ctx.db.tx(() => {
      const [row] = requireRow(ctx, rowId, act, { write: true }); // it may have changed meanwhile
      const current = ((row.data ?? {})[column.id] as { id: string }[] | null | undefined) ?? [];
      new RowService(ctx, act).update(row, { [column.id]: [...current.map((x) => x.id), stored.id] });
    });
  }
  return c.json(serializeFile(stored), 201);
}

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

/** The tile a browser drew of a file whose preview waits for one (the preview answered 204): a PDF's first page, or a
 *  picture. PNG, JPEG or WebP. A tile up to 1 MB is stored as it is; a larger drawing (up to 8 MB) is resized, where the
 *  server can. Members only. 204 stored · 409 no longer waiting · 413 too large · 422 not a picture. */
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
  // A tile is small: it is read here and stored as it is. A larger drawing is not read into memory: it goes to the
  // Images binding as a stream. The length is the declared one (the runtime ends a body at its Content-Length).
  const stream = c.req.raw.body;
  if (!stream) throw new Invalid("Send a PNG, JPEG or WebP picture");
  const body = length <= DIRECT_TILE_MAX ? await c.req.arrayBuffer() : stream;
  const fresh = ctx.db.get<StoredFile>("stored_file", f.id); // the body was awaited: the file may have changed
  if (!fresh || !(await saveBrowserPreview(ctx, fresh, body))) throw new Conflict("This file's preview isn't waiting for a drawing");
  return c.body(null, 204);
});

export { Invalid };
