/** People columns (fields/people.py) and Files columns (fields/files.py). */
import type { Ctx } from "../ctx";
import { ids } from "../db/sql";
import type { Row, StoredFile } from "../models";
import type { Actor } from "../services/actor";
import { ServiceError } from "../services/errors";
import type { DataGraph } from "../services/graph";
import { fileRef, markForCheck, markHeld } from "../services/files";
import { type ConfigContext, FieldConfigError, FieldType, FieldValueError, type WriteContext, register } from "./base";

export class PeopleField extends FieldType {
  static override key = "people";
  static override label = "People";
  static override description = "Assign workspace members";
  static override category = "choice";
  static override multiValued = true;
  static override convertible = true;
  static override namesUsers = true;
  static override showsNames = true;
  static override groupable = ["table"];
  static override operators = ["contains", "not_contains", "empty", "not_empty"];
  static override defaultConfig: Record<string, unknown> = { multiple: true, avatars_only: false };

  override userIds(value: unknown): Set<string> {
    return Array.isArray(value) ? new Set(value.map(String)) : new Set();
  }

  override coerce(raw: unknown, w: WriteContext): unknown {
    const members = w.graph.workspaceUsers(w.workspaceId);
    const items = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(",").map((p) => p.trim()) : [raw];
    const out: string[] = [];
    for (let item of items) {
      if (item && typeof item === "object") item = (item as Record<string, unknown>).id || (item as Record<string, unknown>).email;
      let key = String(item).trim();
      if (key.toLowerCase() === "me" && w.actorUserId) key = w.actorUserId;
      const low = key.toLowerCase();
      const user = members.get(key) ?? [...members.values()].find((u) => u.email.toLowerCase() === low || (u.name ?? "").toLowerCase() === low);
      if (!user) throw new FieldValueError(`'${key}' is not a member of this workspace`);
      if (!out.includes(user.id)) out.push(user.id);
    }
    const kept = this.config.multiple ?? true ? out : out.slice(-1);
    return kept.length ? kept : null;
  }

  override formulaValue(value: unknown, graph: DataGraph): unknown {
    return (Array.isArray(value) ? value : []).map((uid) => graph.userName(uid));
  }

  override matches(value: unknown, op: string, operand: unknown, graph: DataGraph): boolean {
    if ((op === "contains" || op === "not_contains") && operand !== null && operand !== undefined) {
      const needle = String(operand).toLowerCase();
      const hit = (Array.isArray(value) ? value : []).some((uid: string) =>
        needle === uid.toLowerCase() || graph.userName(uid).toLowerCase().includes(needle) || graph.userEmail(uid).toLowerCase().includes(needle));
      return op === "contains" ? hit : !hit;
    }
    return super.matches(value, op, operand, graph);
  }
}
register(PeopleField);

export class FileField extends FieldType {
  static override key = "file";
  static override label = "Files";
  static override description = "Upload attachments (kept by Plugboard, or in a connected Dropbox or Google Drive)";
  static override category = "media";
  static override multiValued = true;
  static override acceptsUploads = true;
  /** A cell can't hold the file itself. */
  static override importable = false;
  static override operators = ["contains", "not_contains", "empty", "not_empty"];

  /** `storage`: a connected service (Dropbox, Google Drive) and a folder there that new uploads go to
   *  (services/fileStorage.ts, which sets `FileField.prepareStorage` so this module doesn't import the integrations);
   *  absent or null, Plugboard's bucket. Files already in the column stay where they are. */
  static prepareStorage: ((ctx: Ctx, workspaceId: string, storage: unknown, old: Record<string, any> | null | undefined,
    actor: Actor | null | undefined, column: string) => Record<string, any>) | null = null;

  static override prepareConfig(config: Record<string, unknown> | null | undefined, c: ConfigContext) {
    const cfg = super.prepareConfig(config, c);
    const storage = cfg.storage;
    delete cfg.storage;
    if (!storage) return cfg;
    if (!this.prepareStorage) throw new FieldConfigError("Files can only be kept by Plugboard on this server");
    const existing = c.existing && c.existing.type === this.key ? c.existing.config : null;
    try {
      cfg.storage = this.prepareStorage(c.ctx, c.board.workspace_id, storage, (existing ?? {}).storage, c.actor, c.existing ? c.existing.name : "The column");
    } catch (e) {
      if (!(e instanceof ServiceError)) throw e;
      throw new FieldConfigError(e.message);
    }
    return cfg;
  }

  override coerce(raw: unknown, w: WriteContext): unknown {
    const items = Array.isArray(raw) ? raw : [raw];
    const list: string[] = [];
    for (let item of items) {
      if (item && typeof item === "object") item = (item as Record<string, unknown>).id;
      const s = String(item ?? "").trim().toLowerCase();
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(s)) throw new FieldValueError(`'${item}' is not a file id`);
      list.push(s);
    }
    if (!list.length) return null;
    const found = new Map(w.ctx.db.all<StoredFile>("stored_file",
      "SELECT * FROM stored_file WHERE id IN (SELECT value FROM json_each(?)) AND workspace_id = ?", ids(list), w.workspaceId).map((f) => [f.id, f]));
    const missing = list.filter((i) => !found.has(i));
    if (missing.length) throw new FieldValueError(`Unknown file(s): ${missing.join(", ")}`);
    return [...new Set(list)].map((i) => ({ id: i, ...fileRef(found.get(i)!) }));
  }

  override write(row: Row, raw: unknown, w: WriteContext) {
    const ch = super.write(row, raw, w);
    if (ch) {
      const now = new Set(((ch.new as { id: string }[]) ?? []).map((f) => f.id));
      const had = new Set(((ch.old as { id: string }[]) ?? []).map((f) => f.id));
      markForCheck(w.ctx, [...had].filter((i) => !now.has(i)));
      markHeld(w.ctx, w.workspaceId, [...now].filter((i) => !had.has(i)));
    }
    return ch;
  }

  override onValuesMoved(ctx: Ctx, values: unknown[]): void {
    markForCheck(ctx, values.flatMap((v) => (Array.isArray(v) ? v : []).filter((f) => f && typeof f === "object" && "id" in f).map((f) => f.id)));
  }

  override onValuesDropped(ctx: Ctx): void {
    ctx.db.run(`UPDATE stored_file SET needs_check = 1 WHERE id IN (
      SELECT json_extract(e.value, '$.id') FROM "row" r, json_each(r.data, '$."' || ? || '"') e
       WHERE r.board_id = ? AND json_type(r.data, '$."' || ? || '"') = 'array')`, this.fid, this.field.board_id, this.fid);
  }

  override formulaValue(value: unknown): unknown {
    return (Array.isArray(value) ? value : []).map((f: { name: string }) => f.name);
  }
}
register(FileField);
