/** api/routes/record_files.py, mounted at /api/v1: files in a connected service (Dropbox, Google Drive) that items link
 *  in a record column. Their bytes and thumbnails are read through Plugboard as whoever sees the row, and uploads go to the
 *  service (integrations/files.ts). */
import { Hono, type Context } from "hono";
import { z } from "zod";
import type { Ctx } from "../../ctx";
import type { RecordData } from "../../integrations/base";
import * as connections from "../../integrations/connections";
import * as rf from "../../integrations/files";
import * as sync from "../../integrations/sync";
import type { Group, Row } from "../../models";
import { requireRow } from "../../services/access";
import type { Actor } from "../../services/actor";
import { Invalid, NotFound } from "../../services/errors";
import { checkUploadSize, fileHeaders } from "../../services/files";
import { DataGraph, rowUrl } from "../../services/graph";
import * as ratelimit from "../../services/ratelimit";
import { RowService } from "../../services/rows";
import type { HonoEnv } from "../app";
import { actorOf } from "../deps";
import { commentCounts, subitemCounts } from "../serializers";
import { RequestInvalid, query, uuidParam } from "../validate";
import { Flag, uploadForm } from "./files";

export const router = new Hono<HonoEnv>();
type C = Context<HonoEnv>;

/** Per person: a gallery asks for one per tile it shows. */
const PREVIEWS_PER_MINUTE = 600;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A row as the rows routes return it. NEEDS(rows): api/routes/rows.ts keeps its `rowOut` private; this is a copy. */
function rowOut(ctx: Ctx, row: Row): Record<string, unknown> {
  const g = new DataGraph(ctx);
  g.load([row]);
  const board = g.boards.get(row.board_id)!;
  const counts = subitemCounts(ctx, board, [row.id]), comments = commentCounts(ctx, [row.id]);
  return { ...g.rowDict(row, { named: true, values: true }), subitem_count: counts[row.id] ?? 0, comment_count: comments[row.id] ?? 0,
    url: rowUrl(ctx, row), deleted: row.deleted_at !== null };
}

/** The file the row links in this record column, read from the service as it comes (or the part a `Range` header asks
 *  for). For whoever sees the row. */
router.get("/rows/:row_id/records/:field_id/content", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const q = query(c, z.object({ download: Flag }));
  const f = rf.linkedFile(ctx, act, uuidParam(c, "row_id"), uuidParam(c, "field_id"));
  const content = await f.col.provider.download(await connections.api(ctx, f.col.conn), f.col.spec.key, f.externalId, c.req.header("range") ?? null);
  const ctype = content.contentType || f.contentType || "application/octet-stream";
  const headers: Record<string, string> = { ...fileHeaders(content.filename || f.name, ctype, { download: Boolean(q.download), cache: "private, max-age=300" }),
    "Content-Type": ctype };
  if (content.length !== null) headers["Content-Length"] = String(content.length);
  if (content.contentRange) headers["Content-Range"] = content.contentRange;
  return new Response(content.body, { status: content.status, headers });
});

/** A picture of the file the row links, from the service; 404 when it has none. `v`: the file's version, so a changed
 *  file's picture has another URL (browsers keep each a day). */
router.get("/rows/:row_id/records/:field_id/preview", async (c) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const q = query(c, z.object({ size: z.enum(["tile", "large"]).default("tile"), v: z.string().nullable().optional() }));
  const f = rf.linkedFile(ctx, act, uuidParam(c, "row_id"), uuidParam(c, "field_id"));
  ratelimit.check(ctx, `record-previews:${act.user_id}`, PREVIEWS_PER_MINUTE);
  const data = await f.col.provider.thumbnail(await connections.api(ctx, f.col.conn), f.col.spec.key, f.externalId, q.size);
  const ctype = data ? rf.imageType(data) : null;
  if (!data || ctype === null) throw new NotFound("No preview");
  return new Response(data, { headers: { "Content-Type": ctype, "Content-Length": String(data.byteLength), "Cache-Control": "private, max-age=86400",
    "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "sandbox; default-src 'none'" } });
});

/** The file, sent to the service with no transaction open while it answers. `store` puts its record in the cache and
 *  tells it like a step's write (call it in the transaction that links it). */
async function upload(ctx: Ctx, col: rf.FileColumn, file: File): Promise<RecordData> {
  const size = checkUploadSize(ctx, file.size);
  return rf.send(ctx, col, file, file.name || "file", file.type || null, size);
}

function store(ctx: Ctx, col: rf.FileColumn, rec: RecordData, act: Actor): void {
  const conn = connections.getConnection(ctx, col.conn.id);
  if (!conn) throw new Invalid("The connection was removed while the file was sent");
  sync.written(ctx, conn, col.spec.key, rec, act);
}

/** Upload a file to the column's service (into its connection's upload folder) and link it here, in place of any file the
 *  item linked (that one stays in the service). */
router.post("/rows/:row_id/records/:field_id/upload", async (c: C) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const rowId = uuidParam(c, "row_id"), fieldId = uuidParam(c, "field_id");
  const [, board] = requireRow(ctx, rowId, act, { write: true });
  const col = rf.uploadTarget(ctx, act, board, fieldId);
  const { file } = await uploadForm(c);
  const rec = await upload(ctx, col, file);
  const row = ctx.db.tx(() => {
    store(ctx, col, rec, act);
    const [fresh] = requireRow(ctx, rowId, act, { write: true }); // again: the upload took a while
    new RowService(ctx, act).update(fresh, { [col.field.id]: rec.id });
    return fresh;
  });
  return c.json(rowOut(ctx, row));
});

/** Upload a file to the column's service and add an item for it (named as the file), linking it, in `group_id` (else the
 *  first group). */
router.post("/fields/:field_id/records/upload", async (c: C) => {
  const ctx = c.get("ctx");
  const act = actorOf(c);
  const fieldId = uuidParam(c, "field_id");
  const board = rf.boardForUpload(ctx, act, fieldId);
  if (board.kind !== "board") throw new Invalid("Add subitems from their item");
  const col = rf.uploadTarget(ctx, act, board, fieldId);
  const { form, file } = await uploadForm(c);
  const raw = form.get("group_id");
  let groupId: string | null = null;
  if (raw !== null && raw !== "") {
    if (typeof raw !== "string" || !UUID.test(raw)) throw new RequestInvalid([{ type: "uuid_parsing", loc: ["body", "group_id"], msg: "Input should be a valid UUID" }]);
    groupId = raw.toLowerCase();
  }
  // What would refuse the item after the upload is checked before it, so a refusal leaves no file behind in the service.
  if (groupId !== null && ctx.db.get<Group>("board_group", groupId)?.board_id !== board.id) throw new Invalid("Group not found on this board");
  new RowService(ctx, act).ensureRoom(new Map([[board.id, 1]]));
  const rec = await upload(ctx, col, file);
  const row = ctx.db.tx(() => {
    store(ctx, col, rec, act);
    const g = new DataGraph(ctx);
    g.loadBoards([board.id]);
    const values: Record<string, unknown> = { [col.field.id]: rec.id };
    const primary = g.primaryField(board.id);
    if (primary && primary.id !== col.field.id && !g.ftype(primary).computed) values[primary.id] = rec.display;
    return new RowService(ctx, act).create(board, values, { groupId });
  });
  return c.json(rowOut(ctx, row), 201);
});
