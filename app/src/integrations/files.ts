/** Records that are files (`EntitySpec.files`: Dropbox, Google Drive; integrations/files.py): their bytes and thumbnails,
 *  served through Plugboard to whoever sees the row linking one, and files members upload to the service. Access is the
 *  row's: the row names the file (never the caller), so a file nobody links stays out of reach, and public links never
 *  come here (`publicLinks.publicValue` drops what would point at one). */
import type { Ctx } from "../ctx";
import { fieldType } from "../fields/base";
import { isBlank } from "../formula/values";
import type { Board, Field, IntegrationConnection, Row } from "../models";
import { requireBoard, requireRow } from "../services/access";
import type { Actor } from "../services/actor";
import { Invalid, NotFound } from "../services/errors";
import { guessType } from "../services/fileKinds";
import { safeName } from "../services/files";
import type { EntitySpec, Provider, RecordData } from "./base";
import * as connections from "./connections";
import * as records from "./records";
import { PROVIDERS } from "./registry";

/** A record column of file records, with what it links through. */
export interface FileColumn {
  field: Field;
  board: Board;
  conn: IntegrationConnection;
  provider: Provider;
  spec: EntitySpec;
}

function column(ctx: Ctx, board: Board, fieldId: string): FileColumn {
  const f = ctx.db.get<Field>("field", fieldId);
  if (!f || f.board_id !== board.id || !fieldType(f).cls.linksRecords) throw new NotFound("Column not found");
  const cfg = f.config ?? {};
  const provider = PROVIDERS.get(String(cfg.provider ?? ""));
  const spec = provider?.entities[String(cfg.entity ?? "")];
  if (!provider || !spec || !spec.files) throw new NotFound("Column not found");
  let conn: IntegrationConnection;
  try {
    conn = connections.forWorkspace(ctx, board.workspace_id, cfg.connection_id);
  } catch (e) {
    if (!(e instanceof NotFound)) throw e;
    throw new Invalid("This column's connection was removed");
  }
  return { field: f, board, conn, provider, spec };
}

export interface LinkedFile {
  col: FileColumn;
  row: Row;
  externalId: string;
  name: string;
  contentType: string;
}

/** The file a row links in a record column, for someone who can see the row (its board, grants and row gate). 404 when
 *  there's none, it's gone from the service, or the connection is. */
export function linkedFile(ctx: Ctx, act: Actor, rowId: string, fieldId: string): LinkedFile {
  const [row, board] = requireRow(ctx, rowId, act);
  let col: FileColumn;
  try {
    col = column(ctx, board, fieldId);
  } catch (e) {
    if (e instanceof NotFound || !(e instanceof Invalid)) throw e;
    throw new NotFound("File not found");
  }
  const externalId = (row.data ?? {})[col.field.id];
  if (isBlank(externalId)) throw new NotFound("File not found");
  const rec = records.getMany(ctx, col.conn.id, col.spec.key, [String(externalId)]).get(String(externalId));
  if (!rec || rec.deleted) throw new NotFound("File not found");
  const ref = col.provider.fileRef(col.spec.key, rec.fields ?? {}, rec.version);
  return { col, row, externalId: String(externalId), name: String(ref.name || rec.display || "file"), contentType: String(ref.content_type ?? "") };
}

/** A record column a member may upload a file into: its kind takes uploads, the plan includes the integration (a
 *  paused connection takes no upload; its files can still be downloaded), they may use the connection, and the
 *  connection may write there (not read-only, credentials allowed to). */
export function uploadTarget(ctx: Ctx, act: Actor, board: Board, fieldId: string): FileColumn {
  const col = column(ctx, board, fieldId);
  if (!col.spec.uploads) throw new Invalid(`${col.provider.label} ${col.spec.label.toLowerCase()}s can't be uploaded from Plugboard`);
  connections.requirePlan(ctx, col.conn.provider);
  connections.checkUsable(ctx, col.conn, act);
  connections.checkWritable(col.conn, `“${col.field.name}”`, col.spec.key);
  return col;
}

export function boardForUpload(ctx: Ctx, act: Actor, fieldId: string): Board {
  const f = ctx.db.get<Field>("field", fieldId);
  if (!f) throw new NotFound("Column not found");
  return requireBoard(ctx, f.board_id, act, { write: true });
}

/** The file, uploaded to the service (outside any transaction: it may take a while). Returns its record. */
export async function send(ctx: Ctx, col: FileColumn, file: Blob, filename: string, contentType: string | null, size: number): Promise<RecordData> {
  const name = safeName(filename);
  const ctype = contentType || guessType(name) || "application/octet-stream";
  return col.provider.upload(await connections.api(ctx, col.conn), col.spec.key, file, name, ctype, size);
}

/** A thumbnail's type from its first bytes: only pictures go out as pictures. */
export function imageType(data: Uint8Array): string | null {
  const starts = (...b: number[]) => b.every((v, i) => data[i] === v);
  if (starts(0xff, 0xd8, 0xff)) return "image/jpeg";
  if (starts(0x89, 0x50, 0x4e, 0x47)) return "image/png";
  if (starts(0x47, 0x49, 0x46, 0x38)) return "image/gif";
  const ascii = (from: number) => String.fromCharCode(...data.slice(from, from + 4));
  return data.length >= 12 && ascii(0) === "RIFF" && ascii(8) === "WEBP" ? "image/webp" : null;
}
