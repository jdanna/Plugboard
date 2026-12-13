/** Import boards from monday.com (Import → monday.com; services/monday/importer.py): each chosen board becomes a new
 *  Plugboard board with its groups, items, subitems, columns (mapping.ts says what each becomes), files, and updates as
 *  comments. Connections between boards imported together become connections between the new boards; monday's two-way
 *  pairs become one two-way connection.
 *
 *  The import is a job (`monday_import`), not a request: one request has a CPU limit of 30 s, and the object has about
 *  128 MB. `startImport` records a run (runs.ts) and queues the job. The job works in slices. Each slice does one small
 *  step, saves where it is, and defers itself (`Defer`), so the runner gives it a new turn and, after some turns, a new
 *  alarm with a new CPU limit. The page polls the run.
 *
 *  The phases, in order:
 *  1. `schemas`: the boards' columns and groups, and monday.com's people.
 *  2. `read`: per board, a page of items per slice. The page goes to storage (runs.ts `stage`), not to memory. The files
 *     of the page's items are copied next, because monday.com's file links stop after one hour. Then the board's updates.
 *  3. `plan`: one pass over the stored pages for the facts that the columns need (times in dates, two-way pairs).
 *  4. `formulas`: the results of formulas that come in as values.
 *  5. `structure`: the boards, groups and columns, in one transaction. When Plugboard refuses a formula or reference
 *     column, the transaction rolls back, the column becomes one that holds values, and the slice runs again.
 *  6. `rows`, `links`, `comments`: one stored page (or some hundred comment threads) per slice, each in a transaction
 *     that also saves the position. A slice that runs again after a stop does not write twice.
 *  7. `finish`: the boards get their names. Until then a board's name ends with MARK.
 *
 *  A failure deletes what the import made: `failRun` records the error and queues the job `monday_import_undo`, which
 *  deletes the boards, the files and the stored pages in slices. The run says `undone` when that is complete. If the
 *  Worker stops in the middle of a slice, the runner starts the job again (it is `restartable`, and a stop counts as an
 *  attempt after that). When no job is left for a run, `failStoppedRuns` fails it at the next alarm. If the undo job dies
 *  too, the boards stay, marked by their names; the same person's next import puts them in the trash (runs.ts `sweep`).
 *
 *  The monday.com API key is sealed (integrations/crypto.ts) in the working state. It is deleted when the import ends
 *  or fails. It is never in a `job` row and never in plain text in `_meta`.
 *
 *  Memory: a slice holds one page of items (client.ts PAGE), or the updates of one board (MAX_UPDATES), or one file
 *  (MAX_FILE_BYTES), and the ids of the rows that the import made, not the rows.
 *
 *  Pause rule: the job kinds are not in `PAUSED_JOB_KINDS`. A person started the import while the customer was active.
 *  A pause would outlast monday.com's cursors and file links (60 minutes) and would keep the sealed key for an unknown
 *  time, so an import that runs when the customer is suspended runs to its end. A suspended customer cannot start one
 *  (the workspace is read-only). */
import type { Ctx } from "../../ctx";
import { ids, nowIso, uuid } from "../../db/sql";
import { seal, unseal } from "../../integrations/crypto";
import { Defer, afterHousekeeping, registerJob } from "../../jobs";
import type { Board, Field, Group, Row, StoredFile } from "../../models";
import { forgetBoard, requireActive, requireWorkspace } from "../access";
import { type Actor, actor as makeActor } from "../actor";
import { BoardService, subitemsName } from "../boards";
import { CommentService } from "../comments";
import { checkDbRoom, checkStorage } from "../entitlements";
import { Conflict, Invalid, ServiceError } from "../errors";
import { ROWS_BULK, domainEvent, enqueue, publish } from "../events";
import { FieldService, boardFields } from "../fields";
import { maxUploadBytes, objectKey, previewKeys, putFile, saveFile } from "../files";
import { DataGraph } from "../graph";
import { MAX_PROBLEMS } from "../imports";
import { MAX_BOARD_ROWS } from "../limits";
import * as nav from "../nav";
import { RowService } from "../rows";
import { freeName } from "../validation";
import * as audit from "../audit";
import { type Fetcher, MondayClient, MondayError, PAGE } from "./client";
import {
  FILES, FORMULA, GROUP_COLORS, LINK, MIRROR, PRIMARY, SKIP, colorOf, fileAssets, formulaRefs, hasTime, kindOf, linkKey, optionsNote, pairTwoWay,
  settingsOf, staticKind, toNumber, translateFormula,
} from "./mapping";
import {
  IMPORT_JOB, type ImportRun, MARK, UNDO_JOB, allRuns, busy, dropStage, dropWork, dropWorkPart, failRun, failStoppedRuns, getRun, saveRun, setWorkPart,
  stage, staged, sweep, workPart, workParts,
} from "./runs";
import { takeOver } from "../handOver";

export { MARK } from "./runs";
export const MAX_BOARDS = 50;
/** Items and subitems per import. */
export const MAX_ITEMS = 10_000;
/** Updates read per board (and per subitems board). One slice holds them. */
export const MAX_UPDATES = 5_000;
/** The largest file an import copies. One file is in memory at a time. */
export const MAX_FILE_BYTES = 25 * 1024 * 1024;
const SUBITEM_TYPES = ["subtasks", "subitems"];
/** The second column of a monday two-way pair: the first one's connection brings it. */
const INVERSE = "$inverse";
/** Board names (monday allows longer ones). */
const NAME_MAX = 200;
/** Comment threads added per transaction, and per slice. */
const THREADS = 100;
const THREADS_PER_SLICE = 300;
/** A slice that copies files saves its position after this many files, and ends after this time. */
const FILES_PER_SAVE = 20;
const FILE_SLICE_MS = 10_000;
const FAILED_MESSAGE = "The import failed.";

/** For tests: the fake monday.com, and a call before each slice (it gets the phase; a throw fails the slice). */
export const testing: { fetcher?: Fetcher; sleep?: (seconds: number) => Promise<void>; before?: (phase: Phase) => void } = {};

type Dict = Record<string, any>;
type Item = Dict;
export type Phase = "schemas" | "read" | "plan" | "formulas" | "structure" | "rows" | "links" | "comments" | "finish";
type Problem = { item: string; column: string; message: string };

const num = (n: number): string => n.toLocaleString("en-US");

// ── the working state (runs.ts keeps it in `_meta`, one part per key) ──

/** Part `main`. */
interface Work {
  /** The monday.com API key, sealed. Null after the import failed. */
  key: string | null;
  workspace: string;
  folderId: string | null;
  includeFiles: boolean;
  wanted: string[];
  phase: Phase;
  /** The board that the phase is on (an index into `order`). */
  at: number;
  /** Every board, each followed by its subitems board; and the chosen boards alone. */
  order: string[];
  top: string[];
  /** `plan`: the columns (linkKey) that hold a time, and monday's two-way pairs. Null: not planned yet. */
  timed: string[];
  pairs: [string, string][] | null;
  /** Columns that Plugboard refused, or could not make: [board, column, why]. They come in as values. */
  changed: [string, string, string][];
}

/** Part `schema:<board>`: what monday.com says about the board. Written once. */
interface Schema {
  id: string;
  name: string;
  description: string | null;
  groups: Dict[];
  columns: Dict[];
  parent: string | null;
  /** The items that monday.com counted on the board (`items_count`), when it said. Absent in a run from before. */
  expected?: number;
}

/** Part `src:<board>`: how far the import is with one board. The other parts are `rows:<board>` (monday item id → row
 *  id), `files:<board>` (monday asset id → file id) and `ids:<board>` (the item ids of a board with subitems). */
interface SrcState {
  /** Reading: the pages in storage, monday's cursor, the items monday gave, the items kept. */
  pages: number;
  cursor: string | null;
  raw: number;
  items: number;
  readDone: boolean;
  /** The next file of the last stored page to copy (a count over the page's files). Null: no files to copy. */
  fileAt: number | null;
  truncated: boolean;
  /** The updates in storage. Null: not read yet. */
  updates: number | null;
  moreUpdates: boolean;
  /** Formula column → the type its values come in as. */
  statics: Record<string, string>;
  board: string | null;
  groupIds: Record<string, string>;
  /** monday column id → field id. */
  fields: Record<string, string>;
  /** Writing: the pages whose items are rows, the rows made, the pages whose connections are set. */
  rowsAt: number;
  rows: number;
  linksAt: number;
  commentsAt: number;
  commentsDone: boolean;
  comments: number;
  files: number;
  problems: Problem[];
  problemCount: number;
  unmatched: string[];
}

const newState = (): SrcState => ({
  pages: 0, cursor: null, raw: 0, items: 0, readDone: false, fileAt: null, truncated: false, updates: null, moreUpdates: false, statics: {}, board: null,
  groupIds: {}, fields: {}, rowsAt: 0, rows: 0, linksAt: 0, commentsAt: 0, commentsDone: false, comments: 0, files: 0, problems: [], problemCount: 0, unmatched: [],
});

/** One monday column and what it becomes. */
class Col {
  name = "";
  config: Dict = {};
  /** item → value written with the item (null: written another way, or not at all). */
  read: ((it: Item) => unknown) | null = null;
  /** LINK: the monday board it connects to. */
  target: string | null = null;
  multiple = true;
  /** LINK: the column the connection's inverse stands for. */
  partner: Col | null = null;
  /** MIRROR: its connection, and the column it shows from the other board. */
  link: Col | null = null;
  looks: Col | null = null;
  /** FORMULA: the Plugboard formula, when translated. */
  expression: string | null = null;
  /** A formula that comes in as the values monday.com shows. */
  values = false;
  field: Field | null = null;

  /** `source`: monday's type. `becomes`: a Plugboard type key or a mapping marker. */
  constructor(readonly id: string, readonly title: string, readonly source: string, readonly settings: Dict, public becomes: string) {}
}

/** A monday board being imported (or its subitems board: `parent` set). A slice builds it from the working state. */
class Src {
  sub: Src | null = null;
  /** The items that monday.com counted on the board (`Schema.expected`), or null. */
  expected: number | null = null;
  /** The items of the page that the slice works on. */
  items: Item[] = [];
  updates: Dict[] = [];
  cols: Col[] = [];
  board: Board | null = null;
  groupIds = new Map<string, string>();
  /** monday item id → row id (part `rows:<board>`). The rows themselves are read again when a step needs them. */
  rows = new Map<string, string>();
  rowsLoaded = false;
  /** item → column → what monday shows. */
  formulas = new Map<string, Record<string, string>>();
  /** monday asset id → Plugboard file id (part `files:<board>`). */
  files = new Map<string, string>();
  filesLoaded = false;
  notes: string[] = [];
  unmatched: Set<string>;
  /** The workspace members' emails (People columns), set before writing. */
  members = new Set<string>();

  constructor(readonly id: string, readonly name: string, readonly description: string | null, readonly groups: Dict[],
    readonly columns: Dict[], readonly parent: Src | null, readonly st: SrcState) {
    this.unmatched = new Set(st.unmatched);
    this.groupIds = new Map(Object.entries(st.groupIds));
  }

  problem(item: string, column: string, message: string): void {
    this.st.problemCount++;
    if (this.st.problems.length < MAX_PROBLEMS) this.st.problems.push({ item, column, message });
  }
}

/** A formula or reference column Plugboard refused once it was made: the write starts again without it. */
class Refused extends Error {
  constructor(readonly src: Src, readonly col: Col) {
    super("column refused");
  }
}

/** A usable Plugboard column name: no braces, not starting with $. */
export function cleanName(title: string, fallback = "Column"): string {
  return (title || "").replace(/[{}]/g, "").trim().replace(/^\$+/, "").trim().slice(0, 190) || fallback;
}

function cv(item: Item, colId: string): Dict {
  return ((item.column_values as Dict[]) || []).find((v) => v.id === colId) ?? {};
}

function linkedIds(item: Item, colId: string): string[] {
  return ((cv(item, colId).linked_item_ids as unknown[]) || []).map(String);
}

/** What monday displays for a link or mirror (the linked items' names, the mirrored values). */
function shown(colId: string): (it: Item) => unknown {
  return (it) => cv(it, colId).display_value || cv(it, colId).text || null;
}

function label(src: Src): string {
  return src.parent ? `“${src.parent.name}” subitems` : `“${src.name}”`;
}

// ── entry points ──

export async function listBoards(apiKey: string, opts: { fetcher?: Fetcher } = {}): Promise<Record<string, unknown>[]> {
  const boards = await new MondayClient(apiKey, opts).boards();
  return boards.map((b) => ({
    id: String(b.id), name: b.name || "Untitled", workspace: b.workspace?.name || "Main workspace", items: Math.trunc(Number(b.items_count || 0)) || 0,
  }));
}

/** Start an import of the boards in `boardIds` (monday ids), each as a new board: record the run and queue its job.
 *  One import per person at a time. The caller checks access to the workspace first. */
export async function startImport(ctx: Ctx, actor: Actor, workspaceId: string, apiKey: string, boardIds: string[],
  opts: { folderId?: string | null; includeFiles?: boolean } = {}): Promise<ImportRun> {
  const wanted = [...new Set(boardIds.map((b) => String(b).trim()).filter(Boolean))];
  if (!wanted.length) throw new Invalid("Choose at least one board to import");
  if (wanted.length > MAX_BOARDS) throw new Invalid(`Up to ${MAX_BOARDS} boards can be imported at once`);
  const key = (apiKey || "").trim();
  if (!key) throw new Invalid("Enter a monday.com API key");
  checkDbRoom(ctx);
  const mine = (): ImportRun | undefined => allRuns(ctx).find((r) => r.user === actor.user_id && busy(ctx, r));
  const refuse = (r: ImportRun): never => {
    throw new Conflict(r.status === "running" ? "An import is already running; wait for it to finish" : "Your last import failed and is still being removed; try again in a moment");
  };
  const before = mine();
  if (before) refuse(before);
  // Sealing is async: it stays out of the transaction.
  const sealed = await seal(ctx, { key });
  let left: string[] = [];
  const run = ctx.db.tx(() => {
    const now = mine();
    if (now) refuse(now);
    left = sweep(ctx, actor, workspaceId);
    const r: ImportRun = { id: uuid(), workspace: workspaceId, user: actor.user_id, label: actor.label, status: "running", message: "Starting", done: null,
      total: null, boards: [], results: null, error: null, undone: false, at: nowIso(), finished_at: null };
    const work: Work = { key: sealed, workspace: workspaceId, folderId: opts.folderId ?? null, includeFiles: opts.includeFiles ?? true, wanted, phase: "schemas",
      at: 0, order: [], top: [], timed: [], pairs: null, changed: [] };
    saveRun(ctx, r);
    setWorkPart(ctx, r.id, "main", work);
    enqueue(ctx, IMPORT_JOB, { run: r.id });
    audit.record(ctx, actor, "import.started", { kind: "import", id: r.id, label: "monday.com", workspace_id: workspaceId }, { boards: wanted.length });
    return r;
  });
  // What an import that nothing removed left in storage.
  for (const id of left) ctx.waitUntil(dropStage(ctx, id).catch(() => undefined));
  return run;
}

/** One import between two slices: the run, the working state, and the boards built from it. */
class Import {
  readonly id: string;
  work: Work;
  /** The chosen boards, and every board (each followed by its subitems board). */
  srcs: Src[] = [];
  all: Src[] = [];
  byId = new Map<string, Src>();
  /** monday.com's people by id. `loadUsers` fills it for a slice that writes People columns. */
  users = new Map<string, Dict>();
  private mc: MondayClient | null = null;

  constructor(readonly ctx: Ctx, readonly run: ImportRun, readonly actor: Actor) {
    this.id = run.id;
    const work = workPart<Work>(ctx, this.id, "main");
    if (!work) throw new Error("monday.com import: the working state is gone");
    this.work = work;
    for (const sid of work.order) {
      const schema = workPart<Schema>(ctx, this.id, `schema:${sid}`), st = workPart<SrcState>(ctx, this.id, `src:${sid}`);
      if (!schema || !st) throw new Error("monday.com import: the working state of a board is gone");
      const parent = schema.parent ? this.byId.get(schema.parent) ?? null : null;
      const src = new Src(schema.id, schema.name, schema.description, schema.groups, schema.columns, parent, st);
      src.expected = schema.expected ?? null;
      if (parent) parent.sub = src;
      this.byId.set(sid, src);
      this.all.push(src);
    }
    this.srcs = work.top.map((sid) => this.byId.get(sid)!);
    if (work.pairs) {
      planColumns(this.all, this.srcs, this.users, work.includeFiles, new Set(work.timed));
      finishPlan(this.all, this.srcs, work.pairs, work.changed);
    }
  }

  async client(): Promise<MondayClient> {
    if (!this.mc) {
      const key = String((await unseal(this.ctx, this.work.key)).key || "");
      this.mc = new MondayClient(key, { fetcher: testing.fetcher, sleep: testing.sleep, maxBytes: Math.min(maxUploadBytes(this.ctx), MAX_FILE_BYTES) });
    }
    return this.mc;
  }

  progress(message: string, done: number | null = null, total: number | null = null): void {
    Object.assign(this.run, { message, done, total });
  }

  /** Save the run, the part `main`, and the state of these boards. Call it in the transaction of the slice's writes. */
  save(...srcs: Src[]): void {
    saveRun(this.ctx, this.run);
    setWorkPart(this.ctx, this.id, "main", this.work);
    for (const src of srcs) {
      const st = src.st;
      st.unmatched = [...src.unmatched];
      st.groupIds = Object.fromEntries(src.groupIds);
      if (src.board) st.board = src.board.id;
      for (const c of src.cols) if (c.field) st.fields[c.id] = c.field.id;
      setWorkPart(this.ctx, this.id, `src:${src.id}`, st);
    }
  }

  /** A stored page of the board's items. */
  async page(src: Src, n: number): Promise<Item[]> {
    const items = await staged<Item[]>(this.ctx, this.id, pageName(src, n));
    if (!items) throw new Error("monday.com import: a stored page is gone");
    return items;
  }

  async loadUsers(): Promise<void> {
    for (const u of (await staged<Dict[]>(this.ctx, this.id, "users.json")) ?? []) this.users.set(String(u.id), u);
  }

  /** The board that the import made for `src`. A person can delete it while the import runs. */
  loadBoard(src: Src): Board {
    const board = src.st.board ? this.ctx.db.get<Board>("board", src.st.board) : undefined;
    if (!board || board.deleted_at) throw new Invalid("A board of the import was deleted while the import ran");
    src.board = board;
    return board;
  }

  loadFields(src: Src): void {
    for (const c of src.cols) {
      const id = src.st.fields[c.id];
      if (id && !c.field) c.field = this.ctx.db.get<Field>("field", id) ?? null;
    }
  }

  loadRows(src: Src): Map<string, string> {
    if (!src.rowsLoaded) {
      src.rows = new Map(Object.entries(workPart<Record<string, string>>(this.ctx, this.id, `rows:${src.id}`) ?? {}));
      src.rowsLoaded = true;
    }
    return src.rows;
  }

  saveRows(src: Src): void {
    setWorkPart(this.ctx, this.id, `rows:${src.id}`, Object.fromEntries(src.rows));
  }

  loadFiles(src: Src): Map<string, string> {
    if (!src.filesLoaded) {
      src.files = new Map(Object.entries(workPart<Record<string, string>>(this.ctx, this.id, `files:${src.id}`) ?? {}));
      src.filesLoaded = true;
    }
    return src.files;
  }

  saveFiles(src: Src): void {
    setWorkPart(this.ctx, this.id, `files:${src.id}`, Object.fromEntries(src.files));
  }
}

const pageName = (src: Src, n: number): string => `${src.id}/items-${n}.json`;
const updatesName = (src: Src): string => `${src.id}/updates.json`;
const formulasName = (srcId: string): string => `${srcId}/formulas.json`;

// ── the jobs ──

registerJob(IMPORT_JOB, async (ctx, payload, job) => {
  const id = String(payload.run);
  let run = getRun(ctx, id);
  if (!run || run.status !== "running") return;
  let more: boolean;
  try {
    // An import never runs as a deactivated person: it passes to an owner (services/handOver.ts), else it stops.
    if (takeOver(ctx, run.user) !== run.user) run = getRun(ctx, id)!;
    requireActive(ctx, run.user);
    const who = makeActor({ type: "user", user_id: run.user, label: run.label });
    // The person can lose the workspace while the import runs.
    requireWorkspace(ctx, run.workspace, who, "member");
    const imp = new Import(ctx, run, who);
    testing.before?.(imp.work.phase);
    more = await slice(imp);
  } catch (e) {
    // An error that is not a refusal can be a short fault of storage or of the runtime: the slice runs again.
    if (!(e instanceof ServiceError) && job.attempts < job.max_attempts) throw e;
    if (!(e instanceof ServiceError)) console.error("monday.com import failed", e);
    failRun(ctx, id, e instanceof ServiceError ? e.message : FAILED_MESSAGE);
    return;
  }
  if (more) throw new Defer(0, { reason: "the next slice of the import" });
}, { restartable: true });

/** Removes what a failed import made, a part per slice: the boards (the last one first, so subitems go before their
 *  items), then the files, then what the import read. Each part is safe to run again. */
registerJob(UNDO_JOB, async (ctx, payload) => {
  const id = String(payload.run);
  const run = getRun(ctx, id);
  if (!run || run.status !== "failed" || run.undone) return;
  if (run.boards.length) {
    const board = run.boards[run.boards.length - 1];
    ctx.db.tx(() => {
      ctx.db.run('DELETE FROM "row" WHERE board_id = ?', board);
      ctx.db.run("DELETE FROM board WHERE id = ?", board);
      forgetBoard(ctx, board);
      nav.forget(ctx, [board]);
      saveRun(ctx, { ...run, boards: run.boards.slice(0, -1) });
    });
    throw new Defer(0, { reason: "the next board of the undo" });
  }
  const part = workParts(ctx, id, "files:")[0];
  if (part) {
    const fileIds = Object.values(workPart<Record<string, string>>(ctx, id, part) ?? {});
    const keys = ctx.db.raw<{ storage_key: string }>("SELECT storage_key FROM stored_file WHERE id IN (SELECT value FROM json_each(?))", ids(fileIds)).map((f) => f.storage_key);
    const objects = keys.flatMap((k) => [k, ...previewKeys(k)]).map((k) => objectKey(ctx, k));
    for (let i = 0; i < objects.length; i += 1000) await ctx.env.FILES.delete(objects.slice(i, i + 1000));
    ctx.db.tx(() => {
      ctx.db.run("DELETE FROM stored_file WHERE id IN (SELECT value FROM json_each(?))", ids(fileIds));
      dropWorkPart(ctx, id, part);
    });
    throw new Defer(0, { reason: "the next files of the undo" });
  }
  await dropStage(ctx, id);
  ctx.db.tx(() => {
    dropWork(ctx, id);
    const now = getRun(ctx, id);
    if (now) saveRun(ctx, { ...now, undone: true });
  });
}, { restartable: true });

afterHousekeeping(failStoppedRuns);

/** One step of the import. Returns whether there is more to do. */
async function slice(imp: Import): Promise<boolean> {
  switch (imp.work.phase) {
    case "schemas": await readSchemas(imp); return true;
    case "read": await read(imp); return true;
    case "plan": await planSlice(imp); return true;
    case "formulas": await readFormulas(imp); return true;
    case "structure": await structureSlice(imp); return true;
    case "rows": await rowsSlice(imp); return true;
    case "links": await linksSlice(imp); return true;
    case "comments": await commentsSlice(imp); return true;
    default: await finish(imp); return false;
  }
}

// ── reading ──

/** Phase `schemas`: what the boards are made of, the size check, and monday.com's people. */
async function readSchemas(imp: Import): Promise<void> {
  const { ctx, work } = imp;
  const wanted = work.wanted;
  const mc = await imp.client();
  const schemas = new Map((await mc.schemas(wanted)).map((b) => [String(b.id), b]));
  const missing = wanted.filter((i) => !schemas.has(i));
  if (missing.length) throw new Invalid(`${missing.length} of the chosen boards weren't found on monday.com`);
  const subIds = new Map<string, string>();
  const taken = new Set(wanted);
  for (const i of wanted) {
    for (const c of (schemas.get(i)!.columns as Dict[]) || []) {
      const board = SUBITEM_TYPES.includes(c.type) ? (settingsOf(c).boardIds || [null])[0] : null;
      if (board) {
        // A board has one state, so a subitems board comes in once.
        if (!taken.has(String(board))) subIds.set(i, String(board));
        taken.add(String(board));
        break;
      }
    }
  }
  const subSchemas = subIds.size ? new Map((await mc.schemas([...subIds.values()])).map((b) => [String(b.id), b])) : new Map<string, Dict>();
  let total = 0;
  for (const b of [...wanted.map((i) => schemas.get(i)!), ...subSchemas.values()]) total += Math.min(Math.trunc(Number(b.items_count || 0)) || 0, MAX_BOARD_ROWS);
  if (total > MAX_ITEMS) {
    throw new Invalid(`These boards hold ${num(total)} items and subitems; up to ${num(MAX_ITEMS)} can be imported at once. Choose fewer boards.`);
  }
  const users = (await mc.users()).map((u) => ({ id: String(u.id), name: u.name ?? null, email: u.email ?? null }));
  await stage(ctx, imp.id, "users.json", users);
  ctx.db.tx(() => {
    const order: string[] = [];
    for (const i of wanted) {
      const sid = subIds.get(i);
      const sub = sid ? subSchemas.get(sid) : undefined;
      for (const [schema, parent] of [[schemas.get(i)!, null], ...(sub ? [[sub, i]] : [])] as [Dict, string | null][]) {
        const made = makeSchema(schema, parent);
        setWorkPart(ctx, imp.id, `schema:${made.id}`, made);
        setWorkPart(ctx, imp.id, `src:${made.id}`, newState());
        order.push(made.id);
      }
    }
    Object.assign(work, { order, top: wanted, phase: "read", at: 0 });
    imp.progress("Reading the boards from monday.com");
    imp.save();
  });
}

function makeSchema(schema: Dict, parent: string | null): Schema {
  const position = (g: Dict): number => {
    const n = Number(g.position || 0);
    return Number.isFinite(n) ? n : 0;
  };
  const name = String(schema.name || "").trim().slice(0, NAME_MAX).trim() || "Untitled";
  const groups = [...((schema.groups as Dict[]) || [])].sort((a, b) => position(a) - position(b));
  const count = Math.trunc(Number(schema.items_count ?? NaN));
  return { id: String(schema.id), name, description: schema.description || null, groups, columns: schema.columns || [], parent,
    ...(Number.isFinite(count) && count >= 0 ? { expected: count } : {}) };
}

/** Phase `read`, for the board `work.at`: one page of items, or some files of the last page, or the updates. */
async function read(imp: Import): Promise<void> {
  const src = imp.all[imp.work.at];
  if (src.st.fileAt !== null) return copyFiles(imp, src);
  if (!src.st.readDone) return readPage(imp, src);
  return readUpdates(imp, src);
}

const fileColumns = (imp: Import, src: Src): Dict[] => (imp.work.includeFiles ? src.columns.filter((c) => kindOf(c.type || "").becomes === FILES) : []);

/** The next page of the board's items goes to storage. Subitems whose items did not come in are left out. A board
 *  holds MAX_BOARD_ROWS items: the read stops there. */
async function readPage(imp: Import, src: Src): Promise<void> {
  const { ctx } = imp;
  const st = src.st;
  const withFiles = fileColumns(imp, src).length > 0;
  const mc = await imp.client();
  const { items, cursor } = await mc.itemsPage(src.id, st.cursor, withFiles);
  let kept = items;
  if (src.parent) {
    const parents = new Set(workPart<string[]>(ctx, imp.id, `ids:${src.parent.id}`) ?? []);
    kept = items.filter((it) => parents.has(String(it.parent_item?.id)));
  }
  const raw = st.raw + items.length;
  const room = MAX_BOARD_ROWS - st.items;
  const truncated = kept.length > room;
  if (truncated) kept = kept.slice(0, room);
  if (kept.length) await stage(ctx, imp.id, pageName(src, st.pages), kept);
  ctx.db.tx(() => {
    if (kept.length) {
      if (src.sub) setWorkPart(ctx, imp.id, `ids:${src.id}`, [...(workPart<string[]>(ctx, imp.id, `ids:${src.id}`) ?? []), ...kept.map((it) => String(it.id))]);
      st.pages++;
      st.items += kept.length;
      if (withFiles) st.fileAt = 0;
    }
    Object.assign(st, { raw, cursor, readDone: truncated || !cursor || !items.length || raw > MAX_BOARD_ROWS, truncated: st.truncated || truncated });
    imp.progress(`Reading ${label(src)} from monday.com`, st.items, null);
    imp.save(src);
  });
}

/** The files of the last stored page, copied into storage while monday.com's links work. One file at a time: each is
 *  in memory until it is stored. A file over the size limit is left out and listed. A file that does not fit in the
 *  plan's storage stops the import (LimitReached). The slice saves the records and its position after FILES_PER_SAVE
 *  files, and ends after FILE_SLICE_MS. */
async function copyFiles(imp: Import, src: Src): Promise<void> {
  const { ctx } = imp;
  const st = src.st;
  const items = await imp.page(src, st.pages - 1);
  const cols = fileColumns(imp, src);
  const mc = await imp.client();
  const files = imp.loadFiles(src);
  const from = st.fileAt ?? 0;
  const started = Date.now();
  /** Files in storage whose records are not in the database yet. The storage check adds their bytes. */
  const pending: StoredFile[] = [];
  let pendingBytes = 0;
  const flush = (next: number | null): void => ctx.db.tx(() => {
    for (const f of pending.splice(0)) saveFile(ctx, f);
    pendingBytes = 0;
    st.fileAt = next;
    st.files = files.size;
    imp.saveFiles(src);
    imp.progress(`Copying files of ${label(src)}`, files.size, null);
    imp.save(src);
  });
  let n = 0;
  try {
    for (const it of items) {
      const assets = new Map(((it.assets as Dict[]) || []).map((a) => [String(a.id), a]));
      for (const col of cols) {
        for (const [assetId, name] of fileAssets(cv(it, String(col.id))) ?? []) {
          if (n++ < from) continue;
          const late = Date.now() - started > FILE_SLICE_MS;
          if (late || pending.length >= FILES_PER_SAVE) flush(n - 1);
          if (late) return;
          if (files.has(assetId)) continue;
          const asset = assets.get(assetId) ?? {};
          const title = String(col.title || "");
          if (!asset.public_url) {
            src.problem(it.name || "", title, `'${name}' couldn't be found on monday.com`);
            continue;
          }
          const declared = Number(asset.file_size);
          const size = asset.file_size !== null && asset.file_size !== undefined && Number.isFinite(declared) && declared >= 0 ? declared : null;
          try {
            if (size !== null && size > mc.maxBytes) throw new MondayError(`A file is larger than ${Math.floor(mc.maxBytes / (1024 * 1024))} MB, the most that an import copies`);
            // Before the download when monday.com gives the size, and with the true size before the file is stored.
            if (size !== null) checkStorage(ctx, pendingBytes + size);
            const data = await mc.download(String(asset.public_url));
            checkStorage(ctx, pendingBytes + data.length);
            const f = await putFile(ctx, imp.actor, imp.work.workspace, { name: String(asset.name || name), type: null, size: data.length, body: data });
            pending.push(f);
            pendingBytes += data.length;
            files.set(assetId, f.id);
          } catch (e) {
            if (!(e instanceof MondayError)) throw e;
            src.problem(it.name || "", title, `'${String(asset.name || name)}' wasn't copied: ${e.message}`);
          }
        }
      }
    }
    flush(null);
  } catch (e) {
    // Their records are not saved, so the undo cannot find them.
    await Promise.all(pending.map((f) => ctx.env.FILES.delete(objectKey(ctx, f.storage_key)).catch(() => undefined)));
    throw e;
  }
}

/** The board's updates go to storage, and the phase moves to the next board. */
async function readUpdates(imp: Import, src: Src): Promise<void> {
  const { ctx, work } = imp;
  let updates: Dict[] = [];
  // A board without items has no item to put a comment on.
  if (src.st.items) {
    updates = await (await imp.client()).updates(src.id, { limit: MAX_UPDATES + 1 });
    await stage(ctx, imp.id, updatesName(src), updates.slice(0, MAX_UPDATES));
  }
  ctx.db.tx(() => {
    Object.assign(src.st, { updates: Math.min(updates.length, MAX_UPDATES), moreUpdates: updates.length > MAX_UPDATES });
    work.at++;
    if (work.at >= imp.all.length) Object.assign(work, { phase: "plan", at: 0 });
    imp.progress(`Reading updates on ${label(src)}`);
    imp.save(src);
  });
}

function memberEmails(ctx: Ctx, workspaceId: string): Set<string> {
  return new Set(ctx.db.raw<{ email: string | null }>(
    'SELECT lower(u.email) AS email FROM "user" u JOIN workspace_member m ON m.user_id = u.id WHERE m.workspace_id = ?', workspaceId)
    .map((r) => r.email).filter((e): e is string => Boolean(e)));
}

// ── planning ──

/** Phase `plan`: one pass over the stored pages, a page in memory at a time, for what the plan needs from the items:
 *  which date columns hold a time, and which items each connection column links (for monday's two-way pairs). */
async function planSlice(imp: Import): Promise<void> {
  const { ctx, work } = imp;
  imp.progress("Looking at the columns");
  const timed = new Set<string>();
  const edges = new Map<string, Record<string, string[]>>();
  for (const src of imp.all) {
    const timedCols = src.columns.filter((c) => kindOf(c.type || "").timed);
    const linkCols = src.columns.filter((c) => kindOf(c.type || "").becomes === LINK).map((c) => String(c.id));
    for (const c of linkCols) edges.set(linkKey(src.id, c), {});
    if (!timedCols.length && !linkCols.length) continue;
    for (let p = 0; p < src.st.pages; p++) {
      for (const it of await imp.page(src, p)) {
        for (const c of timedCols) {
          const key = linkKey(src.id, String(c.id));
          if (!timed.has(key) && hasTime(kindOf(c.type).value(cv(it, String(c.id))))) timed.add(key);
        }
        for (const c of linkCols) edges.get(linkKey(src.id, c))![String(it.id)] = linkedIds(it, c);
      }
    }
  }
  planColumns(imp.all, imp.srcs, imp.users, work.includeFiles, timed);
  const links = new Map<string, [string, Record<string, string[]>]>();
  for (const src of imp.all) {
    for (const c of src.cols) if (c.becomes === LINK) links.set(linkKey(src.id, c.id), [c.target || "", edges.get(linkKey(src.id, c.id)) ?? {}]);
  }
  const pairs = [...pairTwoWay(links)];
  ctx.db.tx(() => {
    Object.assign(work, { timed: [...timed], pairs, phase: "formulas", at: 0 });
    imp.save();
  });
}

/** What every column becomes, first part: plain columns, and links (they need every board). */
function planColumns(all: Src[], srcs: Src[], users: Map<string, Dict>, includeFiles: boolean, timed: Set<string>): void {
  const top = new Map(srcs.map((s) => [s.id, s]));
  for (const src of all) {
    const taken = new Set<string>();
    for (const c of src.columns) {
      const col = planColumn(src, c, users, includeFiles, timed);
      if (!col) continue;
      col.name = freeName(cleanName(col.title, col.becomes === PRIMARY ? "Name" : "Column"), taken);
      src.cols.push(col);
      if (col.becomes === LINK) planLink(src, col, top);
    }
    if (!src.cols.some((c) => c.becomes === PRIMARY)) {
      const col = new Col("name", "Name", "name", {}, PRIMARY);
      col.name = freeName("Name", taken);
      col.read = itemName;
      src.cols.unshift(col);
    }
  }
}

/** Second part: two-way pairs, mirrors (they need links) and formulas (they need every column's name), then the
 *  columns that Plugboard refused (`changed`), then the formulas that come in as values. */
function finishPlan(all: Src[], srcs: Src[], pairs: [string, string][], changed: [string, string, string][]): void {
  const top = new Map(srcs.map((s) => [s.id, s]));
  const owners = new Map<Col, Src>();
  const byKey = new Map<string, Col>();
  for (const src of all) {
    for (const c of src.cols) {
      owners.set(c, src);
      byKey.set(linkKey(src.id, c.id), c);
    }
  }
  for (const [keep, other] of pairs) {
    const col = byKey.get(keep), partner = byKey.get(other);
    if (!col || !partner) continue;
    col.partner = partner;
    partner.becomes = INVERSE;
    partner.read = null;
  }
  for (const src of all) {
    const cols = new Map(src.cols.map((c) => [c.id, c]));
    for (const col of src.cols) if (col.becomes === MIRROR) planMirror(src, col, cols, top, owners);
    const names = new Map(src.cols.map((c) => [c.id, c.name]));
    for (const col of src.cols) {
      if (col.becomes !== FORMULA) continue;
      col.expression = translateFormula(String(col.settings.formula || ""), names);
      if (col.expression === null) {
        col.values = true;
        src.notes.push(`'${col.title}' (formula) came in as its values: its formula couldn't be translated`);
      }
    }
  }
  for (const [srcId, colId, why] of changed) {
    const col = byKey.get(linkKey(srcId, colId)), src = col ? owners.get(col)! : null;
    if (!col || !src) continue;
    if (col.becomes === FORMULA && !col.values) {
      col.expression = null;
      col.values = true;
      src.notes.push(`'${col.title}' (formula) came in as its values: Plugboard couldn't use its formula`);
    } else if (col.becomes === MIRROR) asText(src, col, why);
  }
  // A formula as the values monday showed: a number column when they're all numbers, else text.
  for (const src of all) {
    for (const col of src.cols) {
      if (!col.values) continue;
      const value = (it: Item): string | undefined => src.formulas.get(String(it.id))?.[col.id];
      col.becomes = src.st.statics[col.id] === "number" ? "number" : "text";
      col.config = {};
      col.read = col.becomes === "number" ? (it) => toNumber(value(it)) : (it) => value(it) || null;
    }
  }
}

function itemName(it: Item): unknown {
  return String(it.name || "").trim() || null;
}

function planColumn(src: Src, c: Dict, users: Map<string, Dict>, includeFiles: boolean, timed: Set<string>): Col | null {
  const source: string = c.type || "";
  const kind = kindOf(source);
  const col = new Col(String(c.id), c.title || "", source, settingsOf(c), kind.becomes);
  if (kind.becomes === SKIP) {
    if (!SUBITEM_TYPES.includes(source)) src.notes.push(`'${col.title}' (${source.replaceAll("_", " ")}) was left out: Plugboard has nothing like it`);
    return null;
  }
  if (kind.becomes === FILES) {
    if (!includeFiles) {
      src.notes.push(`'${col.title}' (files) was left out: files weren't included`);
      return null;
    }
    col.becomes = "file";
    col.read = (it) => {
      const ids = (fileAssets(cv(it, col.id)) ?? []).map(([a]) => src.files.get(a)).filter((x): x is string => Boolean(x));
      return ids.length ? ids : null;
    };
  } else if (kind.becomes === PRIMARY) col.read = itemName;
  else if ([LINK, MIRROR, FORMULA].includes(kind.becomes)) col.read = null;
  else if (source === "people") col.read = (it) => people(src, cv(it, col.id), users);
  else col.read = (it) => kind.value(cv(it, col.id));
  if (col.read && kind.becomes !== PRIMARY && kind.becomes !== FILES) {
    col.config = kind.config(col.settings, { time: timed.has(linkKey(src.id, col.id)) });
    const note = optionsNote(source, col.title, col.settings);
    if (note) src.notes.push(note);
  }
  return col;
}

/** A connection to the new board, when the board it connects to is imported too (connections point at top-level
 *  boards); otherwise text holding the linked items' names. */
function planLink(src: Src, col: Col, top: Map<string, Src>): void {
  const targets: string[] = col.source === "dependency" ? (src.parent === null ? [src.id] : []) : ((col.settings.boardIds as unknown[]) || []).map(String);
  col.target = targets.find((t) => top.has(t)) ?? null;
  if (col.target === null) {
    col.becomes = "text";
    col.read = shown(col.id);
    src.notes.push(`'${col.title}' connects to a board that wasn't imported, so it holds the linked items' names`);
    return;
  }
  col.multiple = col.settings.allowMultipleItems !== false;
}

/** A reference through the mirror's connection to the column it shows, when both came in; otherwise text. */
function planMirror(src: Src, col: Col, cols: Map<string, Col>, top: Map<string, Src>, owners: Map<Col, Src>): void {
  const rel = col.settings.relation_column || {};
  const isDict = (v: unknown): v is Dict => v !== null && typeof v === "object" && !Array.isArray(v);
  const linkId = isDict(rel) ? Object.keys(rel).find((k) => cols.has(k)) : undefined;
  const link = linkId ? cols.get(linkId)! : null;
  const displayed = col.settings.displayed_linked_columns || {};
  let pairs: [string, string[]][] = [];
  if (Array.isArray(displayed)) pairs = displayed.filter(isDict).map((d) => [String(d.board_id), ((d.column_ids as unknown[]) || []).map(String)]);
  else if (isDict(displayed)) pairs = Object.entries(displayed).map(([b, v]) => [String(b), ((v as unknown[]) || []).map(String)]);
  let other: Src | null = null;
  if (link && link.becomes === LINK) other = top.get(link.target || "") ?? null;
  else if (link && link.becomes === INVERSE) other = [...owners].find(([c]) => c.partner === link)?.[1] ?? null;
  if (other) {
    const byId = new Map(other.cols.map((c) => [c.id, c]));
    let looks: Col | null = null;
    for (const [b, cids] of pairs) {
      if (b !== other.id) continue;
      const hit = cids.find((cid) => byId.has(cid));
      if (hit) {
        looks = byId.get(hit)!;
        break;
      }
    }
    if (looks) {
      col.link = link;
      col.looks = looks;
      if (pairs.reduce((n, [, cids]) => n + cids.length, 0) > 1) {
        src.notes.push(`'${col.title}' mirrors several columns: its reference shows the first, '${looks.title}'`);
      }
      return;
    }
  }
  asText(src, col, "what it looks up wasn't imported");
}

function asText(src: Src, col: Col, why: string): void {
  col.becomes = "text";
  col.read = shown(col.id);
  src.notes.push(`'${col.title}' (mirror) holds what monday showed: ${why}`);
}

/** Workspace members by their monday email; anyone else is left out and listed. */
function people(src: Src, value: Dict, users: Map<string, Dict>): unknown {
  const out: string[] = [];
  for (const p of (value.persons_and_teams as Dict[]) || []) {
    if ((p.kind ?? "person") !== "person") continue;
    const u = users.get(String(p.id)) ?? {};
    const email = String(u.email || "").toLowerCase();
    if (src.members.has(email)) out.push(email);
    else src.unmatched.add(`${u.name || "a monday user"}` + (email ? ` <${email}>` : ""));
  }
  return out.length ? out : null;
}

/** Phase `formulas`: for the next board that has formulas that come in as values, what monday.com shows for them. */
async function readFormulas(imp: Import): Promise<void> {
  const { ctx, work } = imp;
  const fixed = (src: Src): string[] => src.cols.filter((c) => c.values).map((c) => c.id);
  while (work.at < imp.all.length && !fixed(imp.all[work.at]).length) work.at++;
  const src = imp.all[work.at];
  if (!src) {
    ctx.db.tx(() => {
      Object.assign(work, { phase: "structure", at: 0 });
      imp.save();
    });
    return;
  }
  const cols = fixed(src);
  const values = await (await imp.client()).formulaValues(src.id, cols, { limit: MAX_BOARD_ROWS });
  await stage(ctx, imp.id, formulasName(src.id), Object.fromEntries(values));
  ctx.db.tx(() => {
    for (const c of cols) src.st.statics[c] = staticKind([...values.values()].map((v) => v[c]));
    work.at++;
    imp.progress(`Reading formula results on ${label(src)}`);
    imp.save(src);
  });
}

// ── writing ──

/** Phase `structure`: the boards with their groups and columns, and no items, in one transaction. */
async function structureSlice(imp: Import): Promise<void> {
  const { ctx, work, run } = imp;
  const live = ctx.live.length;
  try {
    ctx.db.tx(() => {
      structure(ctx, imp.actor, work.workspace, imp.srcs, work.folderId, work.changed);
      run.boards = imp.all.map((s) => s.board!.id);
      Object.assign(work, { phase: "rows", at: 0 });
      imp.progress("Making the boards and their columns");
      imp.save(...imp.all);
    });
  } catch (e) {
    if (!(e instanceof Refused)) throw e;
    // Rolled back: forget what the attempt announced, and read the state as it is in the database. The column comes
    // in as values (a formula's are read from monday.com now), and the next slice makes the boards again.
    ctx.live.length = live;
    const saved = workPart<Work>(ctx, imp.id, "main")!;
    const st = workPart<SrcState>(ctx, imp.id, `src:${e.src.id}`)!;
    saved.changed.push([e.src.id, e.col.id, "its reference couldn't be made"]);
    if (e.col.becomes === FORMULA) {
      const values = await (await imp.client()).formulaValues(e.src.id, [e.col.id], { limit: MAX_BOARD_ROWS });
      const all = (await staged<Record<string, Record<string, string>>>(ctx, imp.id, formulasName(e.src.id))) ?? {};
      for (const [item, v] of values) all[item] = { ...(all[item] ?? {}), ...v };
      await stage(ctx, imp.id, formulasName(e.src.id), all);
      st.statics[e.col.id] = staticKind([...values.values()].map((v) => v[e.col.id]));
    }
    ctx.db.tx(() => {
      setWorkPart(ctx, imp.id, "main", saved);
      setWorkPart(ctx, imp.id, `src:${e.src.id}`, st);
    });
  }
}

/** Synchronous (one transaction). `changed` gets each column that could not be made as planned. */
function structure(ctx: Ctx, actor: Actor, workspaceId: string, srcs: Src[], folderId: string | null, changed: [string, string, string][]): void {
  const bs = new BoardService(ctx, actor), fs = new FieldService(ctx, actor);
  srcs.forEach((src, i) => {
    const name = src.name.slice(0, NAME_MAX - MARK.length).trim() + MARK;
    src.board = bs.create(workspaceId, name, { description: src.description, color: GROUP_COLORS[i % GROUP_COLORS.length], template: "blank", folderId });
    groups(ctx, bs, src);
    if (src.sub) {
      src.sub.board = bs.subitemsBoard(src.board, true)!;
      // The columns new subitem boards start with.
      for (const f of boardFields(ctx, src.sub.board.id)) if (!f.is_primary) fs.delete(f);
    }
  });
  const all = srcs.flatMap((s) => (s.sub ? [s, s.sub] : [s]));
  for (const src of all) plainColumns(ctx, fs, src);
  const top = new Map(srcs.map((s) => [s.id, s]));
  for (const src of all) for (const col of src.cols) if (col.becomes === LINK) connection(ctx, fs, src, col, top.get(col.target || "")!);
  computedColumns(fs, all, changed);
  for (const src of all) fs.reorder(src.board!, src.cols.filter((c) => c.field).map((c) => c.field!.id));
}

/** Phase `rows`: the items of one stored page become rows, in monday's order and groups (subitems under their
 *  parents). The transaction also saves the row ids and the position. */
async function rowsSlice(imp: Import): Promise<void> {
  const { ctx, work } = imp;
  while (work.at < imp.all.length && imp.all[work.at].st.rowsAt >= imp.all[work.at].st.pages) work.at++;
  const src = imp.all[work.at];
  if (!src) {
    ctx.db.tx(() => {
      Object.assign(work, { phase: "links", at: 0 });
      imp.save();
    });
    return;
  }
  const st = src.st;
  src.items = await imp.page(src, st.rowsAt);
  if (src.cols.some((c) => c.source === "people")) await imp.loadUsers();
  if (src.cols.some((c) => c.values)) src.formulas = new Map(Object.entries((await staged<Record<string, Record<string, string>>>(ctx, imp.id, formulasName(src.id))) ?? {}));
  ctx.db.tx(() => {
    imp.loadBoard(src);
    imp.loadFields(src);
    imp.loadRows(src);
    imp.loadFiles(src);
    if (src.parent) imp.loadRows(src.parent);
    src.members = memberEmails(ctx, work.workspace);
    rows(new RowService(ctx, imp.actor, { quiet: true, imported: true }), src);
    st.rowsAt++;
    st.rows = src.rows.size;
    imp.saveRows(src);
    imp.progress(`Adding ${src.parent ? "subitems" : "items"} to “${(src.parent ?? src).name}”`, st.rows, st.items);
    imp.save(src);
  });
}

/** The items of `src.items` as rows; values a column refuses are listed. */
function rows(rs: RowService, src: Src): void {
  const written = src.cols.filter((c) => c.read && c.field);
  const items: [Record<string, unknown>, string | null][] = [];
  const parents: string[] = [];
  const kept: Item[] = [];
  for (const it of src.items) {
    if (src.rows.has(String(it.id))) continue;
    if (src.parent) {
      const parent = src.parent.rows.get(String(it.parent_item?.id));
      if (!parent) continue;
      parents.push(parent);
    }
    const values: Record<string, unknown> = {};
    for (const c of written) {
      const v = c.read!(it);
      if (v !== null && v !== undefined && v !== "" && !(Array.isArray(v) && !v.length)) values[c.field!.id] = v;
    }
    items.push([values, src.parent ? null : src.groupIds.get(String(it.group?.id)) ?? null]);
    kept.push(it);
  }
  if (!items.length) return;
  const [made, problems] = rs.createMany(src.board!, items, src.parent ? parents : null);
  made.forEach((row, i) => src.rows.set(String(kept[i].id), row.id));
  for (const [i, column, message] of problems) src.problem(kept[i].name || "", column, message);
}

/** Phase `links`: the connections of one stored page's items, once every board's rows exist. A two-way connection's
 *  inverse fills itself in. */
async function linksSlice(imp: Import): Promise<void> {
  const { ctx, work } = imp;
  const linked = (src: Src): boolean => src.st.rows > 0 && src.st.linksAt < src.st.pages && src.cols.some((c) => c.becomes === LINK && src.st.fields[c.id]);
  while (work.at < imp.all.length && !linked(imp.all[work.at])) work.at++;
  const src = imp.all[work.at];
  if (!src) {
    ctx.db.tx(() => {
      Object.assign(work, { phase: "comments", at: 0 });
      imp.save();
    });
    return;
  }
  const st = src.st;
  src.items = await imp.page(src, st.linksAt);
  ctx.db.tx(() => {
    imp.loadFields(src);
    imp.loadRows(src);
    const cols = src.cols.filter((c) => c.becomes === LINK && c.field);
    for (const c of cols) imp.loadRows(imp.byId.get(c.target || "")!);
    links(ctx, new RowService(ctx, imp.actor, { quiet: true, imported: true }), src, cols, imp.byId);
    st.linksAt++;
    imp.progress(`Connecting ${label(src)} to the other boards`, Math.min(st.linksAt * PAGE, st.items), st.items);
    imp.save(src);
  });
}

function links(ctx: Ctx, rs: RowService, src: Src, cols: Col[], top: Map<string, Src>): void {
  // item → the values of its connection columns
  const todo: [string, Record<string, unknown>][] = [];
  for (const it of src.items) {
    const rowId = src.rows.get(String(it.id));
    const values: Record<string, unknown> = {};
    for (const c of cols) {
      const targets = top.get(c.target || "")!.rows;
      const found = linkedIds(it, c.id).map((i) => targets.get(i)).filter((x): x is string => Boolean(x));
      if (found.length) values[c.field!.id] = (c.field!.config ?? {}).multiple ?? true ? found : found.slice(0, 1);
    }
    if (rowId && Object.keys(values).length) todo.push([rowId, values]);
  }
  if (!todo.length) return;
  const found = rowsById(ctx, todo.map(([rowId]) => rowId));
  const graph = new DataGraph(ctx);
  graph.load([...found.values()]);
  for (const [rowId, values] of todo) {
    const row = found.get(rowId);
    if (row) rs.update(row, values, { graph });
  }
}

function rowsById(ctx: Ctx, rowIds: string[]): Map<string, Row> {
  const found = ctx.db.all<Row>("row", 'SELECT * FROM "row" WHERE id IN (SELECT value FROM json_each(?))', ids(new Set(rowIds)));
  return new Map(found.map((r) => [r.id, r]));
}

/** Phase `comments`: some of one board's updates become comments. Each transaction of THREADS threads saves the
 *  position with them. */
async function commentsSlice(imp: Import): Promise<void> {
  const { ctx, work } = imp;
  const waits = (src: Src): boolean => !src.st.commentsDone && (src.st.updates ?? 0) > 0 && src.st.rows > 0;
  while (work.at < imp.all.length && !waits(imp.all[work.at])) work.at++;
  const src = imp.all[work.at];
  if (!src) {
    ctx.db.tx(() => {
      Object.assign(work, { phase: "finish", at: 0 });
      imp.progress("Saving");
      imp.save();
    });
    return;
  }
  const st = src.st;
  src.updates = (await staged<Dict[]>(ctx, imp.id, updatesName(src))) ?? [];
  imp.loadRows(src);
  const all = threads(src);
  const cs = new CommentService(ctx, imp.actor);
  for (let n = 0; n < THREADS_PER_SLICE && !st.commentsDone; n += THREADS) {
    const part = all.slice(st.commentsAt, st.commentsAt + THREADS);
    ctx.db.tx(() => {
      const found = rowsById(ctx, part.map(([rowId]) => rowId));
      for (const [rowId, body, replies] of part) {
        const row = found.get(rowId);
        if (!row) continue;
        const thread = cs.create(row, body, null, { imported: true });
        for (const reply of replies) cs.create(row, reply, thread.id, { imported: true });
        st.comments += 1 + replies.length;
      }
      st.commentsAt += part.length;
      st.commentsDone = st.commentsAt >= all.length;
      imp.progress(`Adding updates as comments on ${label(src)}`, st.commentsAt, all.length);
      imp.save(src);
    });
  }
}

/** Phase `finish`: what the import read is deleted, the boards get their names, and the run gets its results. The
 *  working state goes, and the sealed API key with it. */
async function finish(imp: Import): Promise<void> {
  const { ctx, run } = imp;
  await dropStage(ctx, imp.id);
  ctx.db.tx(() => {
    const bs = new BoardService(ctx, imp.actor);
    for (const src of imp.all) imp.loadBoard(src);
    for (const src of imp.srcs) {
      bs.update(src.board!, { name: src.name });
      if (src.sub) {
        ctx.db.update("board", { name: subitemsName(src.name) }, "id = ?", src.sub.board!.id);
        src.sub.board!.name = subitemsName(src.name);
        forgetBoard(ctx, src.sub.board!.id);
      }
    }
    // One live message per board for all its new rows (the rows were written without one each).
    for (const src of imp.all) {
      if (src.st.rows) publish(ctx, domainEvent({ type: ROWS_BULK, workspace_id: run.workspace, board_id: src.board!.id, actor: imp.actor }));
    }
    saveRun(ctx, { ...run, status: "done", message: null, done: null, total: null, results: imp.srcs.map(result), finished_at: nowIso() });
    dropWork(ctx, imp.id);
  });
}

/** monday's groups in order, the new board's first group renamed to the first of them. */
function groups(ctx: Ctx, bs: BoardService, src: Src): void {
  const board = src.board!;
  const first = ctx.db.one<Group>("board_group", "SELECT * FROM board_group WHERE board_id = ? ORDER BY position LIMIT 1", board.id)!;
  (src.groups.length ? src.groups : [{ id: "", title: "Items" }]).forEach((g, i) => {
    const name = String(g.title || "").trim().slice(0, 200) || "Group";
    const color = colorOf(g.color) || GROUP_COLORS[i % GROUP_COLORS.length];
    if (i === 0) {
      bs.updateGroup(board, first, { name, color });
      src.groupIds.set(String(g.id), first.id);
    } else src.groupIds.set(String(g.id), bs.createGroup(board, name, color, i + 1).id);
  });
}

/** The primary column's name and every column holding its own values (formulas that come in as values among them). */
function plainColumns(ctx: Ctx, fs: FieldService, src: Src): void {
  const board = src.board!;
  for (const col of src.cols) {
    if (col.becomes === PRIMARY) {
      const primary = boardFields(ctx, board.id).find((f) => f.is_primary)!;
      col.field = primary.name !== col.name ? fs.update(primary, { name: col.name }) : primary;
    } else if (![LINK, MIRROR, FORMULA, INVERSE].includes(col.becomes)) col.field = fs.create(board, col.name, col.becomes, col.config, { emit: false });
  }
}

/** The connection, two-way when monday had a column on each side; its inverse takes the other column's name. */
function connection(ctx: Ctx, fs: FieldService, src: Src, col: Col, target: Src): void {
  const twoWay = col.partner !== null;
  col.field = fs.create(src.board!, col.name, "connection", {
    target_board_id: target.board!.id, two_way: twoWay, multiple: col.multiple || (twoWay && col.partner!.multiple),
  }, { emit: false });
  const inverseId = (col.field.config ?? {}).inverse_field_id;
  if (col.partner && inverseId) {
    const inverse = ctx.db.get<Field>("field", String(inverseId));
    if (inverse) col.partner.field = inverse.name !== col.partner.name ? fs.update(inverse, { name: col.partner.name }) : inverse;
  }
}

/** Formulas and references on every board, each once the columns it reads exist (they may be formulas or references
 *  themselves, on this board or another). One Plugboard refuses stops the write (`Refused`): it comes in as values in
 *  the next attempt. */
function computedColumns(fs: FieldService, all: Src[], changed: [string, string, string][]): void {
  const owner = new Map<Col, Src>();
  const byId = new Map<string, Col>();
  for (const src of all) {
    for (const c of src.cols) {
      owner.set(c, src);
      byId.set(linkKey(src.id, c.id), c);
    }
  }
  const pending = [...owner.keys()].filter((c) => (c.becomes === FORMULA && c.expression !== null) || c.becomes === MIRROR);
  const ready = (col: Col): boolean => {
    const deps = col.becomes === FORMULA
      ? [...formulaRefs(String(col.settings.formula || ""))].map((r) => byId.get(linkKey(owner.get(col)!.id, r)) ?? null)
      : [col.link, col.looks];
    return deps.every((d) => d !== null && (d.field !== null || !pending.includes(d)));
  };
  while (pending.length) {
    const ok = pending.filter(ready);
    // None ready: what's left reads a cycle; try them, falling back.
    for (const col of ok.length ? ok : [...pending]) {
      pending.splice(pending.indexOf(col), 1);
      const src = owner.get(col)!;
      let kind: string, config: Dict;
      if (col.becomes === FORMULA) [kind, config] = ["formula", { expression: col.expression }];
      else if (col.link?.field && col.looks?.field) {
        [kind, config] = ["reference", { connection_field_id: col.link.field.id, target_field_id: col.looks.field.id, aggregate: "list" }];
      } else {
        // Saved with the boards, so that the later slices read this column as text too.
        const why = "what it looks up couldn't be brought over";
        changed.push([src.id, col.id, why]);
        asText(src, col, why);
        col.field = fs.create(src.board!, col.name, "text", {}, { emit: false });
        continue;
      }
      try {
        col.field = fs.create(src.board!, col.name, kind, config, { emit: false });
      } catch (e) {
        if (e instanceof Invalid) throw new Refused(src, col);
        throw e;
      }
    }
  }
}

/** Updates as comments, oldest first, with their replies (oldest first): only those on items that came in, with text. */
function threads(src: Src): [rowId: string, body: string, replies: string[]][] {
  const at = (u: Dict): string => String(u.created_at || "");
  const byTime = (a: Dict, b: Dict): number => (at(a) < at(b) ? -1 : at(a) > at(b) ? 1 : 0);
  const out: [string, string, string[]][] = [];
  for (const u of [...src.updates].sort(byTime)) {
    const row = src.rows.get(String(u.item_id));
    const body = commentBody(u);
    if (!row || body === null) continue;
    out.push([row, body, [...((u.replies as Dict[]) || [])].sort(byTime).map(commentBody).filter((b): b is string => Boolean(b))]);
  }
  return out;
}

function commentBody(u: Dict): string | null {
  const text = String(u.text_body || "").trim();
  if (!text) return null;
  const who = String(u.creator?.name || "Someone").replaceAll("*", "");
  const when = String(u.created_at || "").slice(0, 10);
  return `**${who}**${when ? ` · ${when}` : ""} (from monday.com)\n\n${text}`;
}

function result(src: Src): Record<string, unknown> {
  const sub = src.sub;
  const notes = [...src.notes, ...(sub ? sub.notes.map((n) => `Subitems: ${n}`) : [])];
  if (src.st.truncated) notes.push(`A board holds up to ${num(MAX_BOARD_ROWS)} items, so only the first ones came in`);
  if (sub?.st.truncated) notes.push(`A board holds up to ${num(MAX_BOARD_ROWS)} subitems, so only the first ones came in`);
  // Fewer items read than monday.com counted, and the board was not cut at the limit: some may be missing (GAPE-5).
  for (const [s, what] of [[src, "items"], [sub, "subitems"]] as [Src | null, string][]) {
    if (s && s.expected !== null && !s.st.truncated && s.st.raw < s.expected) {
      notes.push(`monday.com counted ${num(s.expected)} ${what} on the board, and the import read ${num(s.st.raw)}: check the board, and import it again if ${what} are missing`);
    }
  }
  if (src.st.moreUpdates || sub?.st.moreUpdates) notes.push(`An import brings up to ${num(MAX_UPDATES)} updates of a board, so only the first ones monday.com gave came in`);
  const unmatched = [...new Set([...src.st.unmatched, ...(sub ? sub.st.unmatched : [])])].sort();
  if (unmatched.length) {
    notes.push("Not members of this workspace, so left out of People columns: " + unmatched.slice(0, 20).join(", ")
      + (unmatched.length > 20 ? ` and ${unmatched.length - 20} more` : ""));
  }
  return {
    monday_id: src.id, name: src.name, board_id: src.st.board, items: src.st.rows,
    subitems: sub ? sub.st.rows : 0, comments: src.st.comments + (sub ? sub.st.comments : 0),
    files: src.st.files + (sub ? sub.st.files : 0), notes,
    problem_count: src.st.problemCount + (sub ? sub.st.problemCount : 0),
    problems: [...src.st.problems, ...(sub ? sub.st.problems : [])].slice(0, MAX_PROBLEMS),
  };
}
