/** DataGraph (services/graph.py): loader and value computer for rows across connected boards.
 *
 *    const g = new DataGraph(ctx);
 *    g.load(rows);            // prefetch links, linked rows, schemas (optional: everything also loads on demand)
 *    g.value(row, field);     // rich API value (computed fields included)
 *    g.rowDict(row);          // serialized row
 *
 *  The database is synchronous and in-process, so loading is synchronous too, and anything not prefetched loads when a
 *  value asks for it (links and subitems in one query for every loaded row of the board that lacks them). Computing is
 *  memoized and cycle-safe. */
import type { Ctx } from "../ctx";
import { ids } from "../db/sql";
import { type FieldType, fieldType } from "../fields";
import { FieldType as BaseFieldType } from "../fields/base";
import { DateTime, FormulaError, flatten, toJson, toText } from "../formula/values";
import type { Board, ExternalRecord, Field, IntegrationConnection, Row, User } from "../models";
import { ROW_COLUMNS } from "../models";

const COMPUTING = Symbol("computing");
/** `{Column[sub]}`: a column of what the column links to; a column literally named so wins. */
export const SUB_TOKEN = /^(.*?)\s*\[\s*([^[\]]+?)\s*\]$/s;
const COLUMN_ID = /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/g;
export const MAX_DEPTH = 4;

export class DataGraph {
  readonly boards = new Map<string, Board>();
  readonly fields = new Map<string, Field>();
  readonly fieldsByBoard = new Map<string, Field[]>();
  readonly rows = new Map<string, Row>();
  /** `${field}|${row}` → linked row ids in order. */
  readonly links = new Map<string, string[]>();
  readonly subBoards = new Map<string, string | null>();
  readonly children = new Map<string, string[]>();
  readonly users = new Map<string, User>();
  private members = new Map<string, Map<string, User>>();
  private deactivated = new Set<string>();
  private types = new Map<string, FieldType>();
  private rowFieldsCache = new Map<string, [Field, string, boolean][]>();
  private memo = new Map<string, unknown>();
  private tokenCache = new Map<string, Field | null>();
  private allUsers = false;
  /** Integration records: `${connection}|${entity}|${external id}` → the cached record, null when unknown. */
  readonly records = new Map<string, ExternalRecord | null>();
  readonly connections = new Map<string, IntegrationConnection | null>();
  /** `loadTokens`: `${row}|${token}` → [value, text] pairs. */
  readonly subValues = new Map<string, [unknown, string][]>();
  /** Boards whose rows hold current kept values (services/computed.ts `ready`), asked once per graph. */
  readonly kept = new Map<string, boolean>();
  /** Where days are read (filters asking about a day: a time falls on its day here). The viewer's zone, for row queries. */
  tz = "UTC";

  constructor(readonly ctx: Ctx, readonly maxDepth = MAX_DEPTH) {}

  private get db() {
    return this.ctx.db;
  }

  // ── schema ──
  loadBoards(boardIds: Iterable<string | null | undefined>, reload = false): void {
    const want = [...new Set([...boardIds].filter((b): b is string => Boolean(b) && (reload || !this.fieldsByBoard.has(b!))))];
    if (!want.length) return;
    for (const b of this.db.all<Board>("board", "SELECT * FROM board WHERE id IN (SELECT value FROM json_each(?))", ids(want))) this.boards.set(b.id, b);
    const fields = this.db.all<Field>("field", "SELECT * FROM field WHERE board_id IN (SELECT value FROM json_each(?)) ORDER BY position, created_at", ids(want));
    for (const bid of want) {
      this.fieldsByBoard.set(bid, []);
      this.rowFieldsCache.delete(bid);
    }
    for (const f of fields) {
      this.fields.set(f.id, f);
      this.types.delete(f.id);
      this.fieldsByBoard.get(f.board_id)!.push(f);
    }
    this.tokenCache.clear();
  }

  /** Load these boards' columns and those of every board their values read from, as deep as values are computed. */
  loadSchema(boardIds: Iterable<string>): void {
    let frontier = new Set([...boardIds].filter(Boolean));
    for (let i = 0; i <= this.maxDepth; i++) {
      this.loadBoards(frontier);
      const nxt = new Set<string>();
      for (const b of frontier) for (const f of this.boardFields(b)) for (const s of this.ftype(f).sourceBoards(this)) nxt.add(s);
      frontier = new Set([...nxt].filter((b) => !this.fieldsByBoard.has(b)));
      if (!frontier.size) return;
    }
  }

  /** Make a just-created/updated field visible without reloading. */
  registerField(f: Field): void {
    this.tokenCache.clear();
    this.fields.set(f.id, f);
    this.types.delete(f.id);
    this.rowFieldsCache.delete(f.board_id);
    let list = this.fieldsByBoard.get(f.board_id);
    if (!list) this.fieldsByBoard.set(f.board_id, (list = []));
    const i = list.findIndex((x) => x.id === f.id);
    if (i >= 0) list[i] = f;
    else {
      list.push(f);
      list.sort((a, b) => a.position - b.position);
    }
    this.memo.clear();
  }

  field(fid: unknown): Field | null {
    if (fid === null || fid === undefined) return null;
    return this.fields.get(String(fid).toLowerCase()) ?? this.fields.get(String(fid)) ?? null;
  }

  ftype(f: Field): FieldType {
    let t = this.types.get(f.id);
    if (!t || t.field !== f) {
      t = fieldType(f);
      this.types.set(f.id, t);
    }
    return t;
  }

  boardFields(boardId: string): Field[] {
    if (!this.fieldsByBoard.has(boardId)) this.loadBoards([boardId]);
    return this.fieldsByBoard.get(boardId) ?? [];
  }

  board(boardId: string): Board | undefined {
    if (!this.boards.has(boardId)) this.loadBoards([boardId]);
    return this.boards.get(boardId);
  }

  primaryField(boardId: string): Field | null {
    const fields = this.boardFields(boardId);
    return fields.find((f) => f.is_primary) ?? fields[0] ?? null;
  }

  tokenField(boardId: string, token: string): Field | null {
    const key = `${boardId}|${token}`;
    const hit = this.tokenCache.get(key);
    if (hit) return hit;
    const fields = this.boardFields(boardId);
    let f = this.field(token);
    if (!f || f.board_id !== boardId) {
      const name = token.trim().toLowerCase();
      f = fields.find((x) => x.name.trim().toLowerCase() === name) ?? null;
    }
    if (f) this.tokenCache.set(key, f);
    return f;
  }

  // ── rows & links ──
  addRows(rows: Iterable<Row>): void {
    for (const r of rows) this.rows.set(r.id, r);
  }

  fetchRows(rowIds: Iterable<string>): void {
    const missing = [...new Set([...rowIds].filter((i) => !this.rows.has(i)))];
    if (missing.length) {
      this.addRows(this.db.all<Row>("row", `SELECT ${ROW_COLUMNS} FROM "row" WHERE id IN (SELECT value FROM json_each(?)) AND deleted_at IS NULL`, ids(missing)));
    }
  }

  ensureLinks(f: Field, rowIds: Iterable<string>): void {
    const want = [...new Set([...rowIds].filter((r) => !this.links.has(`${f.id}|${r}`)))];
    if (!want.length) return;
    for (const r of want) this.links.set(`${f.id}|${r}`, []);
    const inverse = (f.config ?? {}).inverse_field_id ? String(f.config.inverse_field_id) : null;
    const found = new Map<string, [number, string, string][]>();
    const add = (me: string, pos: number, created: string, other: string) => {
      let l = found.get(me);
      if (!l) found.set(me, (l = []));
      l.push([pos, created, other]);
    };
    for (const l of this.db.raw<{ s: string; t: string; position: number; created_at: string }>(
      `SELECT l.source_row_id AS s, l.target_row_id AS t, l.position, l.created_at FROM row_link l JOIN "row" r ON r.id = l.target_row_id
        WHERE l.field_id = ? AND l.source_row_id IN (SELECT value FROM json_each(?)) AND r.deleted_at IS NULL`, f.id, ids(want))) {
      add(l.s, l.position, l.created_at, l.t);
    }
    if (inverse) {
      for (const l of this.db.raw<{ s: string; t: string; position: number; created_at: string }>(
        `SELECT l.source_row_id AS s, l.target_row_id AS t, l.position, l.created_at FROM row_link l JOIN "row" r ON r.id = l.source_row_id
          WHERE l.field_id = ? AND l.target_row_id IN (SELECT value FROM json_each(?)) AND r.deleted_at IS NULL`, inverse, ids(want))) {
        add(l.t, l.position + 1_000_000, l.created_at, l.s);
      }
    }
    for (const [r, items] of found) {
      items.sort((a, b) => a[0] - b[0] || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
      this.links.set(`${f.id}|${r}`, [...new Set(items.map((i) => i[2]))]);
    }
    this.memo.clear();
  }

  forgetLinks(f: Field, rowIds: Iterable<string>): void {
    const inverse = (f.config ?? {}).inverse_field_id ? String(f.config.inverse_field_id) : null;
    for (const r of rowIds) {
      this.links.delete(`${f.id}|${r}`);
      if (inverse) this.links.delete(`${inverse}|${r}`);
    }
    this.memo.clear();
  }

  /** Rows linked through `f`. Links load on first use for every loaded row of the board, so a list costs one query. */
  linkedRows(f: Field, row: Row): Row[] {
    const key = `${f.id}|${row.id}`;
    if (!this.links.has(key)) {
      const batch = [row.id];
      for (const r of this.rows.values()) if (r.board_id === row.board_id && !this.links.has(`${f.id}|${r.id}`)) batch.push(r.id);
      this.ensureLinks(f, batch);
    }
    const linked = this.links.get(key) ?? [];
    const missing = linked.filter((i) => !this.rows.has(i));
    if (missing.length) {
      // Fetch the targets of every loaded row of the board at once.
      const all = new Set(missing);
      for (const [k, v] of this.links) if (k.startsWith(`${f.id}|`)) for (const i of v) if (!this.rows.has(i)) all.add(i);
      this.fetchRows(all);
    }
    return linked.map((i) => this.rows.get(i)).filter((r): r is Row => Boolean(r));
  }

  // ── integration records ──
  /** Cached outside records by id (`external_record`), and their connection. */
  loadRecords(connectionId: unknown, entity: string, externalIds: Iterable<unknown>): void {
    if (!connectionId) return;
    const conn = String(connectionId);
    if (!this.connections.has(conn)) {
      this.connections.set(conn, this.db.get<IntegrationConnection>("integration_connection", conn) ?? null);
    }
    const missing = [...new Set([...externalIds].filter((i) => i).map(String).filter((i) => !this.records.has(`${conn}|${entity}|${i}`)))];
    if (!missing.length) return;
    for (const i of missing) this.records.set(`${conn}|${entity}|${i}`, null);
    for (const r of this.db.all<ExternalRecord>("external_record",
      "SELECT * FROM external_record WHERE connection_id = ? AND entity = ? AND external_id IN (SELECT value FROM json_each(?))", conn, entity, ids(missing))) {
      this.records.set(`${conn}|${entity}|${r.external_id}`, r);
    }
    this.memo.clear();
  }

  record(connectionId: unknown, entity: string, externalId: unknown): ExternalRecord | null {
    if (!connectionId || !externalId) return null;
    const key = `${connectionId}|${entity}|${externalId}`;
    if (!this.records.has(key)) this.loadRecords(connectionId, entity, [externalId]);
    return this.records.get(key) ?? null;
  }

  // ── subitems ──
  subitemsBoardId(boardId: string): string | null {
    if (!this.subBoards.has(boardId)) {
      const sub = this.db.value<string>("SELECT id FROM board WHERE parent_board_id = ? AND deleted_at IS NULL LIMIT 1", boardId);
      this.subBoards.set(boardId, sub ?? null);
    }
    return this.subBoards.get(boardId) ?? null;
  }

  ensureChildren(boardId: string, rowIds: Iterable<string>): void {
    const want = [...new Set([...rowIds].filter((r) => !this.children.has(r)))];
    if (!want.length) return;
    for (const r of want) this.children.set(r, []);
    const sub = this.subitemsBoardId(boardId);
    if (!sub) return;
    for (const child of this.db.all<Row>("row",
      `SELECT ${ROW_COLUMNS} FROM "row" WHERE board_id = ? AND parent_row_id IN (SELECT value FROM json_each(?)) AND deleted_at IS NULL
        ORDER BY position, number`, sub, ids(want))) {
      if (!this.rows.has(child.id)) this.rows.set(child.id, child);
      this.children.get(child.parent_row_id!)!.push(child.id);
    }
    this.memo.clear();
  }

  subitems(row: Row): Row[] {
    if (!this.children.has(row.id)) {
      const batch = [row.id];
      for (const r of this.rows.values()) if (r.board_id === row.board_id && !this.children.has(r.id)) batch.push(r.id);
      this.ensureChildren(row.board_id, batch);
    }
    return (this.children.get(row.id) ?? []).map((i) => this.rows.get(i)).filter((r): r is Row => Boolean(r));
  }

  /** Prefetch everything needed to compute `fieldIds` (default: all) for `rows`. Optional: values load what they miss. */
  load(rows: Iterable<Row>, fieldIds?: Iterable<string> | null): void {
    const list = [...rows];
    this.addRows(list);
    let frontier = new Map<string, [Set<string>, Set<string> | null]>();
    for (const r of list) {
      let e = frontier.get(r.board_id);
      if (!e) frontier.set(r.board_id, (e = [new Set(), fieldIds ? new Set(fieldIds) : null]));
      e[0].add(r.id);
    }
    for (let i = 0; i <= this.maxDepth && frontier.size; i++) {
      this.loadBoards(frontier.keys());
      const nxt = new Map<string, [Set<string>, Set<string>]>();
      for (const [boardId, [rids, fids]] of frontier) {
        for (const f of this.closure(boardId, fids)) {
          for (const [b, [moreRows, moreFields]] of this.ftype(f).prefetch(this, rids)) {
            let e = nxt.get(b);
            if (!e) nxt.set(b, (e = [new Set(), new Set()]));
            for (const x of moreRows) e[0].add(x);
            for (const x of moreFields) e[1].add(x);
          }
        }
      }
      const want = new Set<string>();
      for (const [rids] of nxt.values()) for (const x of rids) want.add(x);
      this.fetchRows(want);
      frontier = new Map();
      for (const [b, [rids, fids]] of nxt) {
        const present = new Set([...rids].filter((x) => this.rows.has(x)));
        if (present.size) frontier.set(b, [present, fids]);
      }
    }
    this.memo.clear();
  }

  private closure(boardId: string, fids: Set<string> | null): Field[] {
    const fields = this.boardFields(boardId);
    if (fids === null) return fields;
    const byId = new Map(fields.map((f) => [f.id, f]));
    const out = new Map<string, Field>();
    const stack = [...fids].map((i) => byId.get(i)).filter((f): f is Field => Boolean(f));
    while (stack.length) {
      const f = stack.pop()!;
      if (out.has(f.id)) continue;
      out.set(f.id, f);
      for (const dep of this.ftype(f).dependencies()) {
        const d = byId.get(dep);
        if (d && !out.has(d.id)) stack.push(d);
      }
    }
    return [...out.values()];
  }

  // ── users ──
  /** Every account of the tenant (a tenant's user table is small): names for people columns and authors. */
  private loadAllUsers(): void {
    if (this.allUsers) return;
    this.allUsers = true;
    for (const u of this.db.all<User>("user", 'SELECT * FROM "user"')) this.users.set(u.id, u);
  }

  loadUsers(userIds: Iterable<string>): void {
    if ([...userIds].some((i) => i && !this.users.has(i))) this.loadAllUsers();
  }

  workspaceUsers(workspaceId: string): Map<string, User> {
    let m = this.members.get(workspaceId);
    if (!m) {
      m = new Map();
      for (const r of this.db.raw<Record<string, any>>(
        `SELECT u.*, s.deactivated_at AS _off FROM "user" u JOIN workspace_member wm ON wm.user_id = u.id
           LEFT JOIN user_setting s ON s.user_id = u.id WHERE wm.workspace_id = ?`, workspaceId)) {
        const { _off, ...u } = r;
        u.emailVerified = Boolean(u.emailVerified);
        m.set(u.id, u as User);
        this.users.set(u.id, u as User);
        if (_off !== null && _off !== undefined) this.deactivated.add(u.id);
      }
      this.members.set(workspaceId, m);
    }
    return m;
  }

  /** The workspace's members once `workspaceUsers` has loaded them (else none); `active`: less deactivated accounts. */
  loadedMembers(workspaceId: string, active = false): Map<string, User> {
    const m = this.members.get(workspaceId) ?? new Map<string, User>();
    return active ? new Map([...m].filter(([i]) => !this.deactivated.has(i))) : m;
  }

  private user(uid: string | null | undefined): User | undefined {
    if (!uid) return undefined;
    if (!this.users.has(uid)) this.loadAllUsers();
    return this.users.get(uid);
  }

  userName(uid: string | null | undefined): string {
    const u = this.user(uid);
    return u ? u.name || u.email : "";
  }

  userEmail(uid: string | null | undefined): string {
    return this.user(uid)?.email ?? "";
  }

  // ── lookups used by field writers ──
  /** Per board: lower-case title → ids of its live rows, and the reverse, for `findRowsByTitle`. Built once per graph
   *  and board, because one scan of the board per written row made a 10,000-row import with a connection column take
   *  about 50 s. */
  private titleIndex = new Map<string, { byTitle: Map<string, string[]>; byRow: Map<string, string> }>();

  private titles(boardId: string, primId: string): { byTitle: Map<string, string[]>; byRow: Map<string, string> } {
    let idx = this.titleIndex.get(boardId);
    if (idx) return idx;
    idx = { byTitle: new Map(), byRow: new Map() };
    // Ids and titles only: the rows themselves are fetched when a title matches. In the board's order, so that of two
    // rows with one title the first one is found.
    for (const r of this.db.raw<{ id: string; t: unknown }>(
      `SELECT id, json_extract(data, '$."' || ? || '"') AS t FROM "row" WHERE board_id = ? AND deleted_at IS NULL ORDER BY position, number`, primId, boardId)) {
      if (r.t === null || r.t === undefined) continue;
      const k = String(r.t).toLowerCase();
      idx.byRow.set(r.id, k);
      const list = idx.byTitle.get(k);
      if (list) list.push(r.id);
      else idx.byTitle.set(k, [r.id]);
    }
    this.titleIndex.set(boardId, idx);
    return idx;
  }

  /** Tell the graph that `row` was written (created, renamed, moved to another board, trashed or restored), so that
   *  `findRowsByTitle` finds it under its stored title. Whoever writes rows while it keeps a graph calls this after the
   *  write (services/rows.ts does). It costs nothing for a board whose titles were not asked for. */
  noteTitle(row: Row): void {
    for (const [boardId, idx] of this.titleIndex) {
      const old = idx.byRow.get(row.id);
      const prim = boardId === row.board_id && !row.deleted_at ? this.primaryField(boardId) : null;
      const v = prim ? (row.data ?? {})[prim.id] : null;
      const now = v === null || v === undefined ? undefined : String(v).toLowerCase();
      if (old === now) continue;
      if (old !== undefined) {
        const list = (idx.byTitle.get(old) ?? []).filter((id) => id !== row.id);
        if (list.length) idx.byTitle.set(old, list);
        else idx.byTitle.delete(old);
        idx.byRow.delete(row.id);
      }
      if (now !== undefined) {
        idx.byRow.set(row.id, now);
        const list = idx.byTitle.get(now);
        if (list) list.push(row.id);
        else idx.byTitle.set(now, [row.id]);
      }
    }
  }

  /** Lower-case title → the id of a live row of the board with that title (the primary column's stored value), for
   *  each of `titles` that has one. */
  findRowsByTitle(boardId: string, titles: string[]): Map<string, string> {
    const prim = this.primaryField(boardId);
    if (!prim) return new Map();
    const idx = this.titles(boardId, prim.id);
    const out = new Map<string, string>();
    for (const t of titles) {
      const k = t.toLowerCase();
      const id = idx.byTitle.get(k)?.[0];
      if (id !== undefined && !out.has(k)) out.set(k, id);
    }
    this.fetchRows(out.values());
    return out;
  }

  existingRowIds(boardId: string, rowIds: string[]): Set<string> {
    const rows = this.db.all<Row>("row",
      `SELECT ${ROW_COLUMNS} FROM "row" WHERE id IN (SELECT value FROM json_each(?)) AND board_id = ? AND deleted_at IS NULL`, ids(rowIds), boardId);
    this.addRows(rows);
    return new Set(rows.map((r) => r.id));
  }

  // ── computing ──
  invalidate(): void {
    this.memo.clear();
  }

  value(row: Row, f: Field): unknown {
    const key = `${row.id}|${f.id}`;
    if (this.memo.has(key)) {
      const m = this.memo.get(key);
      if (m === COMPUTING) throw new FormulaError(`Circular reference through '${f.name}'`);
      return m;
    }
    this.memo.set(key, COMPUTING);
    let v: unknown;
    try {
      v = this.ftype(f).compute(row, this);
    } catch (e) {
      if (e instanceof FormulaError) v = this.ftype(f).errorValue(e);
      else {
        this.memo.delete(key);
        throw e;
      }
    }
    this.memo.set(key, v);
    return v;
  }

  formulaValue(row: Row, f: Field): unknown {
    return this.ftype(f).formulaValue(this.value(row, f), this);
  }

  text(row: Row, f: Field): string {
    try {
      return this.ftype(f).text(this.value(row, f), this);
    } catch (e) {
      if (e instanceof FormulaError) return "#ERROR";
      throw e;
    }
  }

  title(row: Row): string {
    const prim = this.primaryField(row.board_id);
    if (!prim) return `#${row.number}`;
    let t: string;
    try {
      t = this.text(row, prim);
    } catch (e) {
      if (!(e instanceof FormulaError)) throw e;
      t = "";
    }
    return t || "Untitled";
  }

  /** Resolve a row's `{Column[sub]}` tokens ahead of rendering: they may read other rows, boards and records. */
  loadTokens(row: Row, tokens: Iterable<string>): void {
    for (const t of tokens) {
      const m = SUB_TOKEN.exec(t);
      if (!m || t.startsWith("$") || this.tokenField(row.board_id, t)) continue;
      const f = this.tokenField(row.board_id, m[1]);
      const got = f ? this.ftype(f).subValue(row, this, m[2]) : null;
      if (got !== null) this.subValues.set(`${row.id}|${t.trim().toLowerCase()}`, got);
    }
  }

  private sub(row: Row, token: string): [unknown, string][] {
    const key = `${row.id}|${token.trim().toLowerCase()}`;
    if (!this.subValues.has(key)) this.loadTokens(row, [token]);
    const got = this.subValues.get(key);
    if (!got) throw new FormulaError(`Unknown column {${this.named(token)}}`);
    return got;
  }

  /** A token for messages: column ids in it as names. */
  named(token: string): string {
    return token.replace(COLUMN_ID, (id) => this.field(id)?.name ?? "deleted column");
  }

  tokenValue(row: Row, token: string): unknown {
    if (token.startsWith("$")) return this.specialToken(row, token);
    const f = this.tokenField(row.board_id, token);
    if (!f) {
      const values = flatten(this.sub(row, token).map(([v]) => v).filter((v) => v !== null && v !== undefined));
      return values.length === 1 ? values[0] : values;
    }
    return this.formulaValue(row, f);
  }

  tokenText(row: Row, token: string): string {
    if (token.startsWith("$")) return toText(this.specialToken(row, token));
    const f = this.tokenField(row.board_id, token);
    if (!f) return this.sub(row, token).map(([, t]) => t).filter(Boolean).join(", ");
    return this.text(row, f);
  }

  specialToken(row: Row, token: string): unknown {
    const t = token.toLowerCase();
    switch (t) {
      case "$row.id":
        return row.id;
      case "$row.number":
        return row.number ?? null;
      case "$row.title":
        return this.title(row);
      case "$row.url":
        return rowUrl(this.ctx, row);
      case "$row.created_at":
        return row.created_at ? toDateTime(row.created_at) : null;
      case "$row.updated_at":
        return row.updated_at ? toDateTime(row.updated_at) : null;
      case "$row.parent_id":
        return row.parent_row_id ?? null;
      case "$board.id":
        return row.board_id;
      case "$board.name":
        return this.board(row.board_id)?.name ?? "";
    }
    throw new FormulaError(`Unknown token {${token}}`);
  }

  // ── serialization ──
  /** The columns a row of the board serializes, each with its id and whether its value is the stored one as is. */
  private rowFields(boardId: string): [Field, string, boolean][] {
    let cached = this.rowFieldsCache.get(boardId);
    if (!cached) {
      cached = [];
      for (const f of this.boardFields(boardId)) {
        const t = this.ftype(f);
        if (t.hasValue) cached.push([f, f.id, !t.computed && t.compute === PLAIN_COMPUTE]);
      }
      this.rowFieldsCache.set(boardId, cached);
    }
    return cached;
  }

  rowDict(row: Row, opts: { named?: boolean; values?: boolean } = {}): Record<string, unknown> {
    const fields = this.rowFields(row.board_id);
    const out: Record<string, unknown> = {
      id: row.id,
      number: row.number,
      board_id: row.board_id,
      group_id: row.group_id ?? null,
      parent_row_id: row.parent_row_id ?? null,
      position: row.position,
      title: this.title(row),
      created_at: row.created_at ?? null,
      updated_at: row.updated_at ?? null,
      created_by: row.created_by ?? null,
      updated_by: row.updated_by ?? null,
    };
    if (opts.values ?? true) {
      const data = row.data ?? {};
      const values: Record<string, unknown> = {};
      for (const [f, fid, plain] of fields) values[fid] = plain ? data[fid] ?? null : this.value(row, f);
      out.values = values;
    }
    if (opts.named) {
      const named: Record<string, unknown> = {};
      for (const [f] of fields) named[f.name] = this.plain(row, f);
      out.fields = named;
    }
    return out;
  }

  /** Simple JSON value for external tools: labels, names and titles instead of ids. */
  plain(row: Row, f: Field): unknown {
    try {
      return toJson(this.formulaValue(row, f));
    } catch (e) {
      if (e instanceof FormulaError) return { error: e.message };
      throw e;
    }
  }
}

const PLAIN_COMPUTE = BaseFieldType.prototype.compute;

/** Whether a column's value is what the row stores (`row.data[field id]`, or null), as `DataGraph.value` reads it. */
export function isPlain(t: FieldType): boolean {
  return !t.computed && t.compute === PLAIN_COMPUTE;
}

function toDateTime(iso: string): DateTime {
  return DateTime.parse(iso);
}

export function rowUrl(ctx: Ctx, row: { id: string }): string {
  return `${ctx.tenant.origin.replace(/\/+$/, "")}/rows/${row.id}`;
}
