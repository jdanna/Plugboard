/** Connection fields (fields/connection.py): bidirectional links between rows. A link is stored once in `row_link` under
 *  the field it was created through. A connection field F with a synced inverse G (on the target board) reads links of F
 *  forwards and links of G backwards, so both sides always agree without duplicated storage. */
import { ids, nowIso, uuid } from "../db/sql";
import type { Board, Field, Row, RowLink } from "../models";
import { boardScope, getBoard } from "../services/access";
import type { DataGraph } from "../services/graph";
import { isUuid } from "../services/refs";
import { freeName } from "../services/validation";
import {
  type Change, type ConfigContext, FieldConfigError, FieldType, FieldValueError, type Lookup, type Prefetch, type WriteContext,
  change, register,
} from "./base";

export class ConnectionField extends FieldType {
  static override key = "connection";
  static override label = "Connection";
  static override category = "relational";
  static override description = "Link rows to rows on another (or the same) board, optionally synced both ways";
  static override multiValued = true;
  static override linksBoards = true;
  static override typeLocked = true;
  static override operators = ["contains", "not_contains", "empty", "not_empty"];
  static override defaultConfig: Record<string, unknown> = { target_board_id: null, inverse_field_id: null, two_way: true, multiple: true };

  get targetBoardId(): string {
    return String(this.config.target_board_id);
  }

  get inverseId(): string | null {
    return this.config.inverse_field_id ? String(this.config.inverse_field_id) : null;
  }

  /** The text is the linked rows' titles, which are volatile when their board's primary column is. */
  override volatile(graph: DataGraph, seen: ReadonlySet<string> = new Set()): boolean {
    if (seen.has(this.fid) || !this.config.target_board_id) return false;
    const prim = graph.primaryField(this.targetBoardId);
    return prim !== null && graph.ftype(prim).volatile(graph, new Set([...seen, this.fid]));
  }

  // ── config lifecycle ──
  static override prepareConfig(config: Record<string, unknown> | null | undefined, c: ConfigContext) {
    const cfg: Record<string, any> = { ...this.defaultConfig, ...(config ?? {}) };
    if (c.existing) {
      const old = c.existing.config ?? {};
      if (String(old.target_board_id) !== String(cfg.target_board_id)) throw new FieldConfigError("The target board of a connection cannot be changed");
      cfg.inverse_field_id = old.inverse_field_id ?? null;
    }
    if (!cfg.target_board_id) throw new FieldConfigError("Choose a board to connect to");
    const target = isUuid(String(cfg.target_board_id)) ? c.ctx.db.get<Board>("board", String(cfg.target_board_id)) : undefined;
    if (!target || target.deleted_at || target.workspace_id !== c.board.workspace_id) throw new FieldConfigError("Target board not found in this workspace");
    if (target.kind !== "board") throw new FieldConfigError("Connections must point at a top-level board");
    // Links show the other board's rows, so both sides must be visible to the same people.
    if (boardScope(c.ctx, target) !== boardScope(c.ctx, c.board)) {
      throw new FieldConfigError("Connected boards must be visible to the same people (both shared, or both private to you)");
    }
    cfg.target_board_id = target.id;
    cfg.two_way = Boolean(cfg.two_way);
    cfg.multiple = Boolean(cfg.multiple ?? true);
    return cfg;
  }

  override onCreated(c: ConfigContext): void {
    if (this.config.two_way) this.createInverse(c);
  }

  override onUpdated(_old: Record<string, unknown>, c: ConfigContext): void {
    if (this.config.two_way && !this.inverseId) this.createInverse(c);
    else if (!this.config.two_way && this.inverseId) {
      const inverse = c.ctx.db.get<Field>("field", this.inverseId);
      this.set({ inverse_field_id: null });
      if (inverse) {
        // Fold the inverse's links into this field, then drop it.
        this.absorbLinks(c, inverse.id, this.field.id);
        c.ctx.db.run("DELETE FROM field WHERE id = ?", inverse.id);
      }
    }
  }

  /** Keep the other side's data: re-home links onto the inverse and make it one-way. */
  override onDeleted(c: ConfigContext): void {
    if (!this.inverseId) return;
    const inverse = c.ctx.db.get<Field>("field", this.inverseId);
    if (!inverse) return;
    this.absorbLinks(c, this.field.id, inverse.id);
    c.ctx.db.update("field", { config: { ...(inverse.config ?? {}), inverse_field_id: null, two_way: false }, updated_at: nowIso() }, "id = ?", inverse.id);
  }

  /** Mirror columns are created fresh for a copy (never shared). */
  override copyConfig(config: Record<string, unknown>) {
    return { ...config, inverse_field_id: null };
  }

  override onCopied(sourceConfig: Record<string, unknown>, c: ConfigContext): void {
    if (sourceConfig.inverse_field_id) this.onCreated(c);
  }

  /** Reverse direction while moving, skipping edges that already exist on the target field. */
  private absorbLinks(c: ConfigContext, fromFieldId: string, intoFieldId: string): void {
    const db = c.ctx.db;
    db.run(`DELETE FROM row_link WHERE field_id = ? AND EXISTS (SELECT 1 FROM row_link o WHERE o.field_id = ?
              AND o.source_row_id = row_link.target_row_id AND o.target_row_id = row_link.source_row_id)`, fromFieldId, intoFieldId);
    db.run(`UPDATE row_link SET field_id = ?, source_row_id = target_row_id, target_row_id = source_row_id WHERE field_id = ?`, intoFieldId, fromFieldId);
  }

  private createInverse(c: ConfigContext): void {
    const db = c.ctx.db;
    let siblings = db.all<Field>("field", "SELECT * FROM field WHERE board_id = ? ORDER BY position, created_at", this.targetBoardId);
    if (this.targetBoardId === c.board.id && !siblings.some((f) => f.id === this.field.id)) siblings = [...siblings, this.field];
    const name = freeName(this.targetBoardId !== c.board.id ? c.board.name : `${this.field.name} (back)`, new Set(siblings.map((f) => f.name.toLowerCase())));
    const now = nowIso();
    const inverse: Field = {
      id: uuid(), board_id: this.targetBoardId, name, type: this.key,
      config: { target_board_id: c.board.id, inverse_field_id: this.field.id, two_way: true, multiple: true },
      description: null, position: Math.max(0, ...siblings.map((f) => f.position)) + 1, width: 200, is_primary: false,
      fit_width: false, header: "both", icon: null, created_at: now, updated_at: now,
    };
    db.insert("field", inverse);
    this.set({ inverse_field_id: inverse.id });
    if (getBoard(c.ctx, this.targetBoardId)) c.createdInverse = inverse;
  }

  private set(kw: Record<string, unknown>): void {
    Object.assign(this.config, kw);
    this.field.config = { ...(this.field.config ?? {}), ...kw };
  }

  // ── values ──
  override prefetch(graph: DataGraph, rowIds: Set<string>): Prefetch {
    graph.ensureLinks(this.field, rowIds);
    const linked = new Set<string>();
    for (const r of rowIds) for (const x of graph.links.get(`${this.field.id}|${r}`) ?? []) linked.add(x);
    const target = [...this.linkedBoardIds()][0];
    if (!linked.size || !target) return new Map();
    graph.loadBoards([target]);
    const prim = graph.primaryField(target);
    return new Map([[target, [linked, new Set(prim ? [prim.id] : [])]]]);
  }

  override subBoard(_lookup: Lookup): string | null {
    return [...this.linkedBoardIds()][0] ?? null;
  }

  /** A column of the linked rows. */
  override subItems(graph: DataGraph, items: unknown[], name: string): [unknown, string][] | null {
    const target = [...this.linkedBoardIds()][0];
    if (!target) return null;
    graph.loadBoards([target]);
    const tf = graph.tokenField(target, name);
    if (!tf || !graph.ftype(tf).hasValue) return null;
    const rowIds = items.map((x) => String(x && typeof x === "object" ? (x as Record<string, unknown>).id : x)).filter(isUuid);
    graph.fetchRows(rowIds);
    const rows = rowIds.map((i) => graph.rows.get(i)).filter((r): r is Row => Boolean(r));
    graph.load(rows, [tf.id]);
    return rows.map((r) => [graph.formulaValue(r, tf), graph.text(r, tf)]);
  }

  override copyInput(value: unknown): unknown {
    return (value as { id: string }[]).map((x) => x.id);
  }

  override compute(row: Row, graph: DataGraph): unknown {
    const rows = graph.linkedRows(this.field, row);
    return rows.length ? rows.map((r) => ({ id: r.id, title: graph.title(r) })) : null;
  }

  override formulaValue(value: unknown): unknown {
    return ((value as { title: string }[]) ?? []).map((v) => v.title);
  }

  override sortKey(value: unknown): unknown {
    return ((value as { title: string }[]) ?? []).map((v) => v.title.toLowerCase()).join(", ");
  }

  resolveTargets(raw: unknown, w: WriteContext): string[] {
    const items = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(",") : [raw];
    const ordered: { id?: string; title?: string }[] = [];
    for (let item of items) {
      if (item && typeof item === "object") item = (item as Record<string, unknown>).id || (item as Record<string, unknown>).title;
      if (item === null || item === undefined || !String(item).trim()) continue;
      const s = String(item).trim();
      ordered.push(isUuid(s) ? { id: s.toLowerCase() } : { title: s });
    }
    const titles = ordered.filter((x) => x.title !== undefined).map((x) => x.title!);
    let found = new Map<string, string>();
    if (titles.length) {
      found = w.graph.findRowsByTitle(this.targetBoardId, titles);
      const missing = titles.filter((t) => !found.has(t.toLowerCase()));
      if (missing.length) throw new FieldValueError(`No row titled ${missing.map((m) => `'${m}'`).join(", ")} in the connected board`);
    }
    let list = ordered.map((x) => (x.title !== undefined ? found.get(x.title.toLowerCase())! : x.id!));
    if (list.length) {
      const valid = w.graph.existingRowIds(this.targetBoardId, list);
      const bad = list.filter((i) => !valid.has(i));
      if (bad.length) throw new FieldValueError(`Row(s) not found on the connected board: ${bad.join(", ")}`);
    }
    list = [...new Set(list)];
    if (!(this.config.multiple ?? true)) list = list.slice(-1);
    return list;
  }

  override write(row: Row, raw: unknown, w: WriteContext): Change | null {
    const graph = w.graph;
    graph.ensureLinks(this.field, [row.id]);
    const oldValue = graph.value(row, this.field);
    const current = graph.linkedRows(this.field, row).map((r) => r.id);
    let wanted: string[] | null = raw === null || raw === undefined || raw === "" || (Array.isArray(raw) && !raw.length) ? [] : null;
    if (raw && typeof raw === "object" && !Array.isArray(raw) && ("add" in raw || "remove" in raw)) {
      const r = raw as Record<string, unknown>;
      const add = this.resolveTargets(r.add ?? [], w);
      const remove = new Set(this.resolveTargets(r.remove ?? [], w));
      wanted = [...current.filter((i) => !remove.has(i)), ...add.filter((i) => !current.includes(i))];
    } else if (wanted === null) wanted = this.resolveTargets(raw, w);
    const added = wanted!.filter((i) => !current.includes(i));
    const removed = current.filter((i) => !wanted!.includes(i));
    if (!added.length && !removed.length) return null;
    const inv = this.inverseId;
    const db = w.ctx.db;
    if (removed.length) {
      db.run("DELETE FROM row_link WHERE field_id = ? AND source_row_id = ? AND target_row_id IN (SELECT value FROM json_each(?))", this.field.id, row.id, ids(removed));
      if (inv) db.run("DELETE FROM row_link WHERE field_id = ? AND target_row_id = ? AND source_row_id IN (SELECT value FROM json_each(?))", inv, row.id, ids(removed));
    }
    const now = nowIso();
    added.forEach((targetId, i) => {
      db.insert<RowLink>("row_link", { id: uuid(), field_id: this.field.id, source_row_id: row.id, target_row_id: targetId, position: current.length + i, created_at: now });
    });
    graph.forgetLinks(this.field, [row.id, ...added, ...removed]);
    graph.ensureLinks(this.field, [row.id]);
    const newValue = graph.value(row, this.field);
    if (inv) {
      for (const tid of added) w.sideEffects.push({ row_id: tid, field_id: inv, action: "linked", other_row_id: row.id });
      for (const tid of removed) w.sideEffects.push({ row_id: tid, field_id: inv, action: "unlinked", other_row_id: row.id });
    }
    return change(this.field, oldValue, newValue, this.text(oldValue, graph), this.text(newValue, graph), { added, removed });
  }
}
register(ConnectionField);
