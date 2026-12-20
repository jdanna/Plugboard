/** Import → Another workspace: copy boards, notebooks and panes from a workspace into the workspace of the import page.
 *
 *  The person chooses a workspace that they are a member of, and the pages there that they can see (source.ts). The
 *  import is the job `workspace_import`. Each turn does one slice, saves where it is (runs.ts), and defers itself:
 *    read       the source writes a copy of one chosen board or page to storage (one per slice)
 *    files      the files that the copies use: each object is copied, and gets a new record in this workspace
 *    structure  in one transaction: the folders, the boards with their columns, groups, views, presets and automations,
 *               the notebooks and the panes. Their names end with MARK until the import finishes.
 *    rows       one stored page of items (PAGE_ROWS) per slice, with their comments
 *    links      the connections between the copied items, one board per slice
 *    finish     the names, the live feed, the result
 *
 *  Every new id comes from the run id and the source id (`derive`), so a slice that runs again writes the same rows,
 *  and the links of two boards find each other without a stored map.
 *
 *  What a copy keeps and drops:
 *  - A connection column keeps its links when the import copies the board it connects to. Else the column is left
 *    out, as a restore of a board as a copy does (src/backups/restore.ts). A column or automation that names something
 *    that the import does not copy (a column that was left out, a board, a connection to a service, a hook) is left out.
 *  - A record column keeps its records' ids but not its connection: it shows them again when someone connects the same
 *    account in this workspace (src/integrations/connections.ts `adopt`).
 *  - A People value keeps only the members of this workspace. "Created by" keeps an account that still exists.
 *  - Automations start off. Private pages become private to the person who imports.
 *  - Files are copied: two records never share one object, so the clean-up of one workspace cannot delete the file of
 *    the other.
 *  - Not copied: trashed items, item activity, public links and forms, webhooks, inbound hooks, connections to services,
 *    API keys, and what belongs to one person (column widths, the order of the sidebar, dashboards).
 *
 *  A failure deletes what the import made: `failRun` records the error and queues `workspace_import_undo`. */
import { createHash } from "node:crypto";
import { dropBoardCache } from "../../boardCache/index";
import type { Ctx } from "../../ctx";
import { ids, nowIso, uuid } from "../../db/sql";
import { fieldType, typesWith } from "../../fields";
import { adoptOnBoards, wakeBoards } from "../../integrations/wake";
import { Defer, afterHousekeeping, registerJob } from "../../jobs";
import type { Board, Field, Notebook, Pane, StoredFile } from "../../models";
import { PRIVATE, SHARED } from "../../models";
import { forgetBoard, memberIds, requireWorkspace } from "../access";
import { type Actor, actor as makeActor } from "../actor";
import * as audit from "../audit";
import { subitemsName } from "../boards";
import { invalidateBoards } from "../computed";
import { checkDbRoom, checkStorage } from "../entitlements";
import { Conflict, Invalid, NotFound, ServiceError } from "../errors";
import { BOARD_CREATED, BOARD_FOLDERS, NOTEBOOK_CREATED, PANE_CREATED, domainEvent, enqueue, publish, publishBoardEvent } from "../events";
import { markForCheck, objectKey, previewKeys, safeName } from "../files";
import { MAX_BOARD_ROWS } from "../limits";
import * as nav from "../nav";
import { nextNavPosition } from "../positions";
import {
  type ElementResult, IMPORT_JOB, type ImportRun, MARK, UNDO_JOB, allRuns, busy, dropStage, dropWork, failRun, failStoppedRuns, getRun, saveRun,
  setWorkPart, stagePrefix, staged, sweep, workPart,
} from "./runs";
import {
  type BoardStructure, type ItemsPage, type PageCopy, type SourceCaller, type SourceFolder, type SourcePages, type StageOpts, type StagedBoard,
  type StagedPage, requireActive, sourceFor, uuidsIn,
} from "./source";
import { takeOver } from "../handOver";

type Rec = Record<string, any>;

export { MARK } from "./runs";
/** Pages (boards, notebooks, panes) per import. */
export const MAX_PAGES = 100;
/** Files copied in one slice, and the time a slice may copy for. */
const FILES_PER_SLICE = 25;
const FILES_MS = 10_000;
const FAILED_MESSAGE = "The import failed. Try again in a moment.";

export interface ImportOptions {
  comments: boolean;
  files: boolean;
  automations: boolean;
}

interface Chosen {
  id: string;
  name: string;
  folder_id: string | null;
  private: boolean;
}

type Phase = "read" | "files" | "structure" | "rows" | "links" | "finish";

interface Work {
  target: string;
  who: SourceCaller;
  opts: ImportOptions;
  boards: Chosen[];
  notebooks: Chosen[];
  panes: Chosen[];
  folders: SourceFolder[];
  phase: Phase;
  /** The element of the phase (a board, a page, or a file list) and the place inside it. */
  at: number;
  part: number;
  /** The storage limit was checked for the files of the import. */
  checked: boolean;
}

/** Hooks for tests. */
export const testing: { before?: (phase: Phase) => void } = {};

/** The new id of a source id in this run: the same in every slice, and the same for both ends of a link. */
export function derive(run: string, id: string): string {
  const h = createHash("sha256").update(`${run}:${String(id).toLowerCase()}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${((parseInt(h[16], 16) & 3) | 8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/** A JSON value with each id that `known` accepts replaced by its new id. */
function remap<T>(run: string, value: T, known: (id: string) => boolean): T {
  return JSON.parse(JSON.stringify(value ?? null).replace(UUID, (m) => (known(m.toLowerCase()) ? derive(run, m) : m)));
}

const opts = (run: string, w: Work, element: string): StageOpts => ({ prefix: `${stagePrefix(run)}${element}/`, ...w.opts });

// ── the start ──

/** Start an import. Awaits the source's list of pages first: the person must see each chosen page. */
export async function startImport(ctx: Ctx, act: Actor, target: string, sourceId: string,
  chosen: { boards: string[]; notebooks: string[]; panes: string[] }, options: ImportOptions): Promise<ImportRun> {
  const who = callerOrRefuse(act);
  if (sourceId === target) throw new Invalid("Choose another workspace than this one");
  requireWorkspace(ctx, target, act, "member");
  const want = (list: string[]) => [...new Set(list.map((x) => String(x).toLowerCase()))];
  const boards = want(chosen.boards), notebooks = want(chosen.notebooks), panes = want(chosen.panes);
  const count = boards.length + notebooks.length + panes.length;
  if (!count) throw new Invalid("Choose at least one board, notebook or pane");
  if (count > MAX_PAGES) throw new Invalid(`Up to ${MAX_PAGES} pages can be imported at once`);
  checkDbRoom(ctx);
  const mine = (): ImportRun | undefined => allRuns(ctx).find((r) => r.user === act.user_id && busy(ctx, r));
  const refuse = (r: ImportRun): never => {
    throw new Conflict(r.status === "running" ? "An import is already running; wait for it to finish" : "Your last import failed and is still being removed; try again in a moment");
  };
  const before = mine();
  if (before) refuse(before);
  const list: SourcePages = await sourceFor(ctx, sourceId).pages(who);
  const pick = (ids: string[], from: SourcePages["boards"] | SourcePages["notebooks"]): Chosen[] => ids.map((id) => {
    const p = from.find((x) => x.id === id);
    if (!p) throw new NotFound("A chosen page was not found, or you can't see it");
    return { id: p.id, name: p.name, folder_id: p.folder_id, private: p.private };
  });
  const work: Work = {
    target, who, opts: options, boards: pick(boards, list.boards), notebooks: pick(notebooks, list.notebooks), panes: pick(panes, list.panes),
    folders: [], phase: "read", at: 0, part: 0, checked: false,
  };
  for (const b of list.boards) {
    if (boards.includes(b.id) && b.items > MAX_BOARD_ROWS) throw new Invalid(`'${b.name}' has more than ${MAX_BOARD_ROWS.toLocaleString("en-US")} items`);
  }
  const used = new Set([...work.boards, ...work.notebooks, ...work.panes].map((p) => p.folder_id).filter(Boolean));
  work.folders = list.folders.filter((f) => used.has(f.id));
  let left: string[] = [];
  const run = ctx.db.tx(() => {
    const now = mine();
    if (now) refuse(now);
    requireWorkspace(ctx, target, act, "member");
    left = sweep(ctx, act, target);
    const r: ImportRun = {
      id: uuid(), workspace: target, source: list.workspace, user: act.user_id, label: act.label, status: "running", message: "Starting", done: 0,
      total: count, made: { boards: [], notebooks: [], panes: [], folders: [] }, results: null, notes: [], error: null, undone: false, at: nowIso(),
      finished_at: null,
    };
    saveRun(ctx, r);
    setWorkPart(ctx, r.id, "main", work);
    enqueue(ctx, IMPORT_JOB, { run: r.id });
    audit.record(ctx, act, "import.started", { kind: "import", id: r.id, label: `Workspace “${list.workspace.name}”`, workspace_id: target },
      { source_workspace_id: sourceId, boards: boards.length, notebooks: notebooks.length, panes: panes.length, ...options });
    return r;
  });
  // What an import that nothing removed left in storage.
  for (const id of left) ctx.waitUntil(dropStage(ctx, id).catch(() => undefined));
  return run;
}

function callerOrRefuse(act: Actor): SourceCaller {
  if ((act.type !== "user" && act.type !== "api") || !act.user_id) throw new Invalid("Only a person or an API key can import");
  return { user_id: act.user_id, type: act.type, label: act.label, workspace_scope: act.workspace_scope ?? null };
}

// ── one import between two slices ──

class Import {
  readonly id: string;
  readonly work: Work;
  readonly actor: Actor;

  constructor(readonly ctx: Ctx, readonly run: ImportRun) {
    this.id = run.id;
    const work = workPart<Work>(ctx, this.id, "main");
    if (!work) throw new Error("Import from another workspace: the working state is gone");
    this.work = work;
    this.actor = makeActor({ type: work.who.type, user_id: work.who.user_id, label: work.who.label, workspace_scope: work.who.workspace_scope });
  }

  get pages(): { kind: "notebook" | "pane"; page: Chosen }[] {
    return [...this.work.notebooks.map((page) => ({ kind: "notebook" as const, page })), ...this.work.panes.map((page) => ({ kind: "pane" as const, page }))];
  }

  stagedBoard(id: string): StagedBoard {
    const s = workPart<StagedBoard>(this.ctx, this.id, `board:${id}`);
    if (!s) throw new Error("Import from another workspace: the state of a board is gone");
    return s;
  }

  stagedPage(id: string): StagedPage {
    const s = workPart<StagedPage>(this.ctx, this.id, `page:${id}`);
    if (!s) throw new Error("Import from another workspace: the state of a page is gone");
    return s;
  }

  /** The source ids that the import copies, as a set: the parts of the boards, the pages, the folders. */
  known(): Set<string> {
    return this.ctx.memo(`wsimport:known:${this.id}`, () => new Set(workPart<string[]>(this.ctx, this.id, "known") ?? []));
  }

  result(id: string): ElementResult {
    const r = workPart<ElementResult>(this.ctx, this.id, `result:${id}`);
    if (!r) throw new Error("Import from another workspace: the result of a page is gone");
    return r;
  }

  setResult(r: ElementResult): void {
    setWorkPart(this.ctx, this.id, `result:${r.source_id}`, r);
  }

  progress(message: string, done: number | null = null, total: number | null = null): void {
    Object.assign(this.run, { message, done, total });
  }

  save(): void {
    saveRun(this.ctx, this.run);
    setWorkPart(this.ctx, this.id, "main", this.work);
  }

  next(phase: Phase): void {
    Object.assign(this.work, { phase, at: 0, part: 0 });
  }
}

// ── the jobs ──

registerJob(IMPORT_JOB, async (ctx, payload, job) => {
  const id = String(payload.run);
  const run = getRun(ctx, id);
  if (!run || run.status !== "running") return;
  let more: boolean;
  try {
    // An import never runs as a deactivated person: it passes to an owner (services/handOver.ts), else it stops.
    const first = new Import(ctx, run);
    const imp = takeOver(ctx, first.work.who.user_id) !== first.work.who.user_id ? new Import(ctx, getRun(ctx, id)!) : first;
    // The person can lose the workspace, or be deactivated, while the import runs.
    requireActive(ctx, imp.work.who.user_id);
    requireWorkspace(ctx, run.workspace, imp.actor, "member");
    testing.before?.(imp.work.phase);
    more = await slice(imp);
  } catch (e) {
    // An error that is not a refusal can be a short fault of storage or of the runtime: the slice runs again.
    if (!(e instanceof ServiceError) && job.attempts < job.max_attempts) throw e;
    if (!(e instanceof ServiceError)) console.error("Import from another workspace failed", e);
    failRun(ctx, id, e instanceof ServiceError ? e.message : FAILED_MESSAGE);
    return;
  }
  if (more) throw new Defer(0, { reason: "the next slice of the import" });
}, { restartable: true });

/** Removes what a failed import made, a part per slice: the boards (the last one first, so a subitems board goes before
 *  its board), the notebooks, the panes and the folders, then the files, then the copies in storage. Each part is safe
 *  to run again. */
registerJob(UNDO_JOB, async (ctx, payload) => {
  const id = String(payload.run);
  const run = getRun(ctx, id);
  if (!run || run.status !== "failed" || run.undone) return;
  const made = run.made;
  if (made.boards.length) {
    const board = made.boards[made.boards.length - 1];
    ctx.db.tx(() => {
      ctx.db.run('DELETE FROM "row" WHERE board_id = ?', board);
      ctx.db.run("DELETE FROM board WHERE id = ?", board);
      forgetBoard(ctx, board);
      nav.forget(ctx, [board]);
      saveRun(ctx, { ...run, made: { ...made, boards: made.boards.slice(0, -1) } });
    });
    throw new Defer(0, { reason: "the next board of the undo" });
  }
  if (made.notebooks.length || made.panes.length || made.folders.length) {
    ctx.db.tx(() => {
      ctx.db.run("DELETE FROM notebook WHERE id IN (SELECT value FROM json_each(?))", ids(made.notebooks));
      ctx.db.run("DELETE FROM pane WHERE id IN (SELECT value FROM json_each(?))", ids(made.panes));
      ctx.db.run("DELETE FROM board_folder WHERE id IN (SELECT value FROM json_each(?))", ids(made.folders));
      nav.forget(ctx, [...made.notebooks, ...made.panes, ...made.folders]);
      saveRun(ctx, { ...run, made: { boards: [], notebooks: [], panes: [], folders: [] } });
    });
    throw new Defer(0, { reason: "the files of the undo" });
  }
  const key = ctx.db.value<string>("SELECT key FROM _meta WHERE key >= ? AND key < ? ORDER BY key LIMIT 1", `ws_import_work:${id}:files:`, `ws_import_work:${id}:files;`);
  if (key) {
    const list = ctx.db.meta<{ id: string; key: string }[]>(key) ?? [];
    const objects = list.flatMap((f) => [f.key, ...previewKeys(f.key)]).map((k) => objectKey(ctx, k));
    for (let i = 0; i < objects.length; i += 1000) await ctx.env.FILES.delete(objects.slice(i, i + 1000));
    ctx.db.tx(() => {
      ctx.db.run("DELETE FROM stored_file WHERE id IN (SELECT value FROM json_each(?))", ids(list.map((f) => f.id)));
      ctx.db.run("DELETE FROM _meta WHERE key = ?", key);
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
    case "read": await read(imp); return true;
    case "files": await files(imp); return true;
    case "structure": await structure(imp); return true;
    case "rows": await rows(imp); return true;
    case "links": await links(imp); return true;
    default: await finish(imp); return false;
  }
}

// ── read ──

/** Phase `read`: the source writes the copy of one board or page. After the last one: which parts the copy leaves out. */
async function read(imp: Import): Promise<void> {
  const { ctx, work } = imp;
  const source = sourceFor(ctx, imp.run.source.id);
  const pages = imp.pages;
  const total = work.boards.length + pages.length;
  if (work.at < work.boards.length) {
    const b = work.boards[work.at];
    const staged = await source.stageBoard(work.who, b.id, opts(imp.id, work, `b/${b.id}`));
    if (staged.items > MAX_BOARD_ROWS || staged.subitems > MAX_BOARD_ROWS) throw new Invalid(`'${staged.name}' has more than ${MAX_BOARD_ROWS.toLocaleString("en-US")} items`);
    ctx.db.tx(() => {
      setWorkPart(ctx, imp.id, `board:${b.id}`, staged);
      work.at++;
      imp.progress(`Reading ${staged.name}`, work.at, total);
      imp.save();
    });
    return;
  }
  const p = pages[work.at - work.boards.length];
  if (p) {
    const staged = await source.stagePage(work.who, p.kind, p.page.id, opts(imp.id, work, `p/${p.page.id}`));
    ctx.db.tx(() => {
      setWorkPart(ctx, imp.id, `page:${p.page.id}`, staged);
      work.at++;
      imp.progress(`Reading ${staged.name}`, work.at, total);
      imp.save();
    });
    return;
  }
  ctx.db.tx(() => {
    plan(imp);
    imp.next("files");
    imp.progress("Copying files");
    imp.save();
  });
}

/** Which source ids the copy has: the parts of the boards, the pages and the folders, without each column and
 *  automation that names something the copy does not have. A column that is left out can leave out more. */
function plan(imp: Import): void {
  const { ctx, work } = imp;
  const boards = work.boards.map((b) => imp.stagedBoard(b.id));
  const known = new Set<string>([...boards.flatMap((b) => b.ids), ...imp.pages.map((p) => p.page.id), ...work.folders.map((f) => f.id)]);
  const refs = boards.flatMap((b) => Object.entries(b.refs).map(([id, list]) => ({ id, list, board: b.id })));
  const dropped = new Map<string, string>();
  for (let changed = true; changed;) {
    changed = false;
    for (const r of refs) {
      if (!known.has(r.id) || r.list.every((x) => known.has(x))) continue;
      known.delete(r.id);
      dropped.set(r.id, r.board);
      changed = true;
    }
  }
  setWorkPart(ctx, imp.id, "known", [...known]);
  setWorkPart(ctx, imp.id, "dropped", Object.fromEntries(dropped));
}

// ── files ──

interface FileJob { element: string; files: StoredFile[] }

/** The elements whose copies hold files, in a fixed order. */
function fileElements(imp: Import): { element: string; prefix: string; staged: number }[] {
  return [
    ...imp.work.boards.map((b) => ({ element: b.id, prefix: `b/${b.id}/structure.json`, staged: imp.stagedBoard(b.id).files })),
    ...imp.pages.map((p) => ({ element: p.page.id, prefix: `p/${p.page.id}/page.json`, staged: imp.stagedPage(p.page.id).files })),
  ].filter((e) => e.staged > 0);
}

async function filesOf(imp: Import, key: string): Promise<FileJob> {
  const copy = await staged<BoardStructure | PageCopy>(imp.ctx, `${stagePrefix(imp.id)}${key}`);
  return { element: key, files: copy.files ?? [] };
}

/** Phase `files`: copy each file object (and its preview pictures) to a new key of this workspace, and make its record. */
async function files(imp: Import): Promise<void> {
  const { ctx, work } = imp;
  const list = fileElements(imp);
  if (!work.checked) {
    // The plan's storage, for every file of the import at once.
    checkStorage(ctx, work.boards.reduce((n, b) => n + imp.stagedBoard(b.id).file_bytes, 0) + imp.pages.reduce((n, p) => n + imp.stagedPage(p.page.id).file_bytes, 0));
    work.checked = true;
  }
  const el = list[work.at];
  if (!el) {
    ctx.db.tx(() => {
      imp.next("structure");
      imp.progress("Making the pages");
      imp.save();
    });
    return;
  }
  const { files: all } = await filesOf(imp, el.prefix);
  const batch = all.slice(work.part, work.part + FILES_PER_SLICE);
  const planned = batch.map((f) => {
    const id = derive(imp.id, f.id);
    const rest = f.storage_key.split("/").slice(2).join("/") || safeName(f.filename);
    return { f, id, key: `${work.target}/${id}/${rest}` };
  });
  // The keys go into the working state before the objects exist, so the undo finds every object.
  ctx.db.tx(() => {
    const before = workPart<{ id: string; key: string }[]>(ctx, imp.id, `files:${work.at}`) ?? [];
    const have = new Set(before.map((x) => x.id));
    setWorkPart(ctx, imp.id, `files:${work.at}`, [...before, ...planned.filter((p) => !have.has(p.id)).map((p) => ({ id: p.id, key: p.key }))]);
  });
  const until = Date.now() + FILES_MS;
  const copied: typeof planned = [];
  let missing = 0;
  let done = 0;
  for (const p of planned) {
    done++;
    if (ctx.db.value("SELECT 1 FROM stored_file WHERE id = ?", p.id)) continue;
    const ok = await copyObject(ctx, p.f.storage_key, p.key, p.f.content_type);
    if (!ok) {
      missing++;
      continue;
    }
    let preview = p.f.preview === "making" ? null : p.f.preview;
    if (preview === "ready") {
      const sizes = previewKeys(p.f.storage_key);
      const to = previewKeys(p.key);
      let any = false;
      for (let i = 0; i < sizes.length; i++) any = (await copyObject(ctx, sizes[i], to[i], "image/webp")) || any;
      if (!any) preview = null;
    }
    copied.push({ ...p, f: { ...p.f, preview } });
    if (Date.now() > until) break;
  }
  ctx.db.tx(() => {
    const users = userSet(ctx);
    const now = nowIso();
    for (const p of copied) {
      if (ctx.db.value("SELECT 1 FROM stored_file WHERE id = ?", p.id)) continue;
      ctx.db.insert("stored_file", fit(ctx, "stored_file", {
        ...p.f, id: p.id, workspace_id: work.target, storage_key: p.key, uploaded_by: p.f.uploaded_by && users.has(p.f.uploaded_by) ? p.f.uploaded_by : null,
        unreferenced_since: null, needs_check: false, remote: null, created_at: p.f.created_at || now, updated_at: now,
      }));
    }
    if (missing) {
      const r = workPart<number>(ctx, imp.id, `missing:${el.element}`) ?? 0;
      setWorkPart(ctx, imp.id, `missing:${el.element}`, r + missing);
    }
    work.part += done;
    if (work.part >= all.length) {
      work.at++;
      work.part = 0;
    }
    imp.progress("Copying files", work.at, list.length);
    imp.save();
  });
}

/** Copy one object of the bucket. False: the source object is gone. A stream of known length: a file is never whole
 *  in memory (files run to 100 MB). */
async function copyObject(ctx: Ctx, from: string, to: string, contentType: string | null): Promise<boolean> {
  const src = await ctx.env.FILES.get(objectKey(ctx, from));
  if (!src) return false;
  const meta = src.httpMetadata ?? (contentType ? { contentType } : undefined);
  if (typeof FixedLengthStream === "function") {
    const { readable, writable } = new FixedLengthStream(src.size);
    const piping = src.body.pipeTo(writable);
    await ctx.env.FILES.put(objectKey(ctx, to), readable, { httpMetadata: meta });
    await piping;
  } else {
    await ctx.env.FILES.put(objectKey(ctx, to), src.body, { httpMetadata: meta });
  }
  return true;
}

// ── structure ──

function columns(ctx: Ctx, table: string): Set<string> {
  return ctx.memo(`wsimport-cols:${table}`, () => new Set(ctx.db.raw<{ name: string }>(`PRAGMA table_info("${table}")`).map((c) => c.name)));
}

/** The record without the keys that the table does not have. */
function fit(ctx: Ctx, table: string, rec: Rec): Rec {
  const cols = columns(ctx, table);
  return Object.fromEntries(Object.entries(rec).filter(([k]) => cols.has(k)));
}

function userSet(ctx: Ctx): Set<string> {
  return ctx.memo("wsimport:users", () => new Set(ctx.db.raw<{ id: string }>('SELECT id FROM "user"').map((u) => u.id)));
}

/** Who sees a copied page: a private page (or a page in a private folder) is private to the person who imports. */
function scope(page: Chosen, folder: SourceFolder | undefined): { visibility: string; own_visibility: boolean } {
  if (folder) {
    if (folder.visibility === PRIVATE) return { visibility: PRIVATE, own_visibility: false };
    return page.private ? { visibility: PRIVATE, own_visibility: true } : { visibility: SHARED, own_visibility: false };
  }
  return { visibility: page.private ? PRIVATE : SHARED, own_visibility: false };
}

/** Phase `structure`: every folder, board (without its items), notebook and pane, in one transaction. */
async function structure(imp: Import): Promise<void> {
  const { ctx, work, id: run } = imp;
  const structures = new Map<string, BoardStructure>();
  for (const b of work.boards) structures.set(b.id, await staged<BoardStructure>(ctx, `${stagePrefix(run)}b/${b.id}/structure.json`));
  const copies = new Map<string, PageCopy>();
  for (const p of imp.pages) copies.set(p.page.id, await staged<PageCopy>(ctx, `${stagePrefix(run)}p/${p.page.id}/page.json`));
  ctx.db.tx(() => {
    const known = imp.known();
    const dropped = workPart<Record<string, string>>(ctx, run, "dropped") ?? {};
    const users = userSet(ctx);
    const user = (id: unknown) => (typeof id === "string" && users.has(id) ? id : null);
    const R = <T>(v: T) => remap(run, v, (x) => known.has(x));
    const now = nowIso();
    const me = imp.actor.user_id;
    const made = imp.run.made;
    const folders = new Map(work.folders.map((f) => [f.id, f]));
    let position = nextNavPosition(ctx, work.target);

    for (const f of work.folders) {
      const id = derive(run, f.id);
      ctx.db.insert("board_folder", { id, workspace_id: work.target, name: f.name, color: f.color || "slate", position: position++,
        visibility: f.visibility === PRIVATE ? PRIVATE : SHARED, created_by: me, created_at: now, updated_at: now });
      made.folders.push(id);
    }

    for (const chosen of work.boards) {
      const s = structures.get(chosen.id)!;
      const st = imp.stagedBoard(chosen.id);
      const folder = chosen.folder_id ? folders.get(chosen.folder_id) : undefined;
      const result: ElementResult = { kind: "board", source_id: chosen.id, id: derive(run, chosen.id), name: s.main.board.name, items: 0, subitems: 0,
        comments: 0, files: 0, links: 0, notes: [...st.notes] };
      const parts = [s.main, ...(s.sub ? [s.sub] : [])];
      let left = 0, leftAutomations = 0;
      parts.forEach((part, i) => {
        const b = part.board;
        const board = fit(ctx, "board", {
          ...R(b), id: derive(run, b.id), name: i ? subitemsName(s.main.board.name + MARK) : (b.name + MARK).slice(0, 255), workspace_id: work.target,
          folder_id: !i && folder ? derive(run, folder.id) : null, parent_board_id: i ? derive(run, s.main.board.id) : null,
          position: i ? b.position : position++, created_by: me, ...(i ? { visibility: SHARED, own_visibility: false } : scope(chosen, folder)),
          deleted_at: null, deleted_by: null, computed_version: 0, created_at: now, updated_at: now,
        });
        ctx.db.insert("board", board);
        made.boards.push(String(board.id));
        for (const f of part.fields) {
          if (dropped[f.id] !== undefined || !known.has(f.id)) {
            left++;
            continue;
          }
          const rec = R(f) as Field;
          const cfg = fieldType(rec).cls.linksBoards ? rec.config ?? {} : fieldType(rec).copyConfig(rec.config ?? {});
          ctx.db.insert("field", fit(ctx, "field", { ...rec, board_id: board.id, config: cfg, created_at: now, updated_at: now }));
        }
        for (const g of part.groups) ctx.db.insert("board_group", fit(ctx, "board_group", { ...R(g), board_id: board.id }));
        for (const v of part.views) ctx.db.insert("board_view", fit(ctx, "board_view", { ...R(v), board_id: board.id, created_by: user(v.created_by) }));
        for (const p of part.presets) ctx.db.insert("board_preset", fit(ctx, "board_preset", { ...R(p), board_id: board.id, created_by: user(p.created_by) }));
        // A copy's automations start off: two boards must not both act on the same events without someone deciding so.
        for (const a of part.automations) {
          if (dropped[String(a.id)] !== undefined || !known.has(String(a.id))) {
            leftAutomations++;
            continue;
          }
          ctx.db.insert("automation", fit(ctx, "automation", { ...R(a), board_id: board.id, enabled: false, next_run_at: null, run_count: 0,
            last_run_at: null, created_by: user(a.created_by), created_at: now, updated_at: now }));
        }
        forgetBoard(ctx, String(board.id));
      });
      // A record column of the copy links through this workspace's connection to the same account, if there is one
      // (the copy left its connection out: `copiedField`). Else a sign-in to that account takes it over (`adopt`).
      const copied = [derive(run, s.main.board.id)]; // with its subitems board
      if (adoptOnBoards(ctx, copied, typesWith("linksRecords")).length) wakeBoards(ctx, copied);
      if (left) result.notes.push(`${left} ${left === 1 ? "column was" : "columns were"} left out: ${left === 1 ? "it connects" : "they connect"} to a board or column that was not copied.`);
      if (leftAutomations) result.notes.push(`${leftAutomations} ${leftAutomations === 1 ? "automation was" : "automations were"} left out: ${leftAutomations === 1 ? "it names" : "they name"} something that was not copied, such as another board, a hook or a connected service.`);
      if (s.main.automations.length + (s.sub?.automations.length ?? 0) > leftAutomations) result.notes.push("Its automations are off. Turn them on when you are ready.");
      imp.setResult(result);
    }

    const fileIds = (list: string[]) => new Set(ctx.db.raw<{ id: string }>("SELECT id FROM stored_file WHERE workspace_id = ? AND id IN (SELECT value FROM json_each(?))",
      work.target, ids(list.map((f) => derive(run, f)))).map((r) => r.id));
    for (const { kind, page: chosen } of imp.pages) {
      const copy = copies.get(chosen.id)!;
      const st = imp.stagedPage(chosen.id);
      const folder = chosen.folder_id ? folders.get(chosen.folder_id) : undefined;
      const result: ElementResult = { kind, source_id: chosen.id, id: derive(run, chosen.id), name: copy.page.name, items: 0, subitems: 0, comments: 0,
        files: 0, links: 0, notes: [...st.notes] };
      const base = {
        id: result.id, workspace_id: work.target, name: (copy.page.name + MARK).slice(0, 255), color: copy.page.color, position: position++,
        folder_id: folder ? derive(run, folder.id) : null, ...scope(chosen, folder), created_by: me, updated_by: me, deleted_at: null, deleted_by: null,
        created_at: now, updated_at: now,
      };
      if (kind === "notebook") {
        const nb = copy.page as Notebook;
        const sourceFiles = (nb.file_ids ?? []).map((f) => String(f).toLowerCase());
        const have = fileIds(sourceFiles);
        const withFiles = <T>(v: T) => remap(run, v, (x) => known.has(x) || have.has(derive(run, x)));
        ctx.db.insert("notebook", fit(ctx, "notebook", { ...base, body: withFiles(nb.body ?? ""), version: 1,
          file_ids: sourceFiles.map((f) => derive(run, f)).filter((f) => have.has(f)) }));
        result.files = have.size;
        made.notebooks.push(result.id);
      } else {
        const pane = copy.page as Pane;
        const widgets = (pane.widgets ?? []).filter((w) => (copy.refs[String(w.id)] ?? []).every((x) => known.has(x)));
        const gone = (pane.widgets ?? []).length - widgets.length;
        if (gone) result.notes.push(`${gone} ${gone === 1 ? "widget was" : "widgets were"} left out: ${gone === 1 ? "it shows" : "they show"} a page that was not copied.`);
        ctx.db.insert("pane", fit(ctx, "pane", { ...base, widgets: R(widgets), tabs: R(pane.tabs ?? []), layout_locked: pane.layout_locked, fill_height: pane.fill_height }));
        made.panes.push(result.id);
      }
      const missing = workPart<number>(ctx, run, `missing:${chosen.id}`) ?? 0;
      if (missing) result.notes.push(`${missing} ${missing === 1 ? "file was" : "files were"} not found, so ${missing === 1 ? "it was" : "they were"} not copied.`);
      imp.setResult(result);
    }
    imp.next("rows");
    imp.progress("Copying items", 0, work.boards.reduce((n, b) => n + imp.stagedBoard(b.id).items + imp.stagedBoard(b.id).subitems, 0));
    imp.save();
  });
}

// ── rows ──

/** Phase `rows`: one stored page of a board's items, with their comments. */
async function rows(imp: Import): Promise<void> {
  const { ctx, work, id: run } = imp;
  const chosen = work.boards[work.at];
  if (!chosen) {
    ctx.db.tx(() => {
      imp.next("links");
      imp.progress("Linking items");
      imp.save();
    });
    return;
  }
  const st = imp.stagedBoard(chosen.id);
  if (work.part >= st.pages) {
    ctx.db.tx(() => {
      work.at++;
      work.part = 0;
      imp.save();
    });
    return;
  }
  const base = `${stagePrefix(run)}b/${chosen.id}/`;
  const s = await staged<BoardStructure>(ctx, `${base}structure.json`);
  const own = new Set(await staged<string[]>(ctx, `${base}rows.json`));
  const page = await staged<ItemsPage>(ctx, `${base}items-${work.part}.json`);
  ctx.db.tx(() => {
    const known = imp.known();
    const users = userSet(ctx);
    const user = (id: unknown) => (typeof id === "string" && users.has(id) ? id : null);
    const members = memberIds(ctx, work.target);
    const result = imp.result(chosen.id);
    const mainId = derive(run, s.main.board.id);
    const subId = s.sub ? derive(run, s.sub.board.id) : null;
    // The files that this page's items name and that the import copied.
    const named = new Set<string>();
    const kept = (f: Field) => known.has(f.id);
    const parts = { main: s.main.fields.filter(kept), sub: (s.sub?.fields ?? []).filter(kept) };
    const lists = (fs: Field[]) => fs.filter((f) => fieldType(f).cls.acceptsUploads);
    const texts = (fs: Field[]) => fs.filter((f) => fieldType(f).cls.markdown);
    const people = (fs: Field[]) => fs.filter((f) => fieldType(f).cls.namesUsers);
    for (const item of page.items) {
      const fs = item.sub ? parts.sub : parts.main;
      const values = (item.values ?? {}) as Rec;
      for (const f of lists(fs)) for (const ref of Array.isArray(values[f.id]) ? values[f.id] : []) if (ref?.id) named.add(String(ref.id).toLowerCase());
      for (const f of texts(fs)) if (typeof values[f.id] === "string") for (const u of uuidsIn(values[f.id])) named.add(u);
    }
    const copied = new Set(ctx.db.raw<{ id: string }>("SELECT id FROM stored_file WHERE workspace_id = ? AND id IN (SELECT value FROM json_each(?))",
      work.target, ids([...named].map((f) => derive(run, f)))).map((r) => r.id));
    const isFile = (x: string) => copied.has(derive(run, x));
    const R = <T>(v: T) => remap(run, v, (x) => known.has(x) || own.has(x) || isFile(x));
    let peopleDropped = 0, filesDropped = 0;
    const used = new Set<string>();
    for (const item of page.items) {
      const fs = item.sub ? parts.sub : parts.main;
      const allowed = new Set(fs.map((f) => f.id));
      const data: Rec = {};
      for (const [k, v] of Object.entries((item.values ?? {}) as Rec)) if (allowed.has(k)) data[k] = v;
      for (const f of people(fs)) {
        if (!Array.isArray(data[f.id])) continue;
        const keep = (data[f.id] as unknown[]).filter((u) => members.has(String(u)));
        peopleDropped += (data[f.id] as unknown[]).length - keep.length;
        if (keep.length) data[f.id] = keep;
        else delete data[f.id];
      }
      for (const f of lists(fs)) {
        if (!Array.isArray(data[f.id])) continue;
        const keep = (data[f.id] as Rec[]).filter((ref) => !ref || typeof ref.id !== "string" || isFile(ref.id.toLowerCase()));
        filesDropped += (data[f.id] as Rec[]).length - keep.length;
        for (const ref of keep) if (ref?.id) used.add(derive(run, ref.id));
        if (keep.length) data[f.id] = keep;
        else delete data[f.id];
      }
      const id = derive(run, item.id);
      if (ctx.db.value('SELECT 1 FROM "row" WHERE id = ?', id)) continue;
      ctx.db.insert("row", {
        ...fit(ctx, "row", {
          id, board_id: item.sub ? subId : mainId, group_id: item.group_id ? R(item.group_id) : null, parent_row_id: item.parent_row_id ? derive(run, item.parent_row_id) : null,
          position: item.position ?? 0, title: item.title ?? null, data: R(data), created_by: user(item.created_by), updated_by: user(item.updated_by),
          created_at: item.created_at, updated_at: item.updated_at, deleted_at: null, deleted_by: null,
        }),
        number: ctx.db.next("row_number"),
      });
      result[item.sub ? "subitems" : "items"]++;
    }
    // Comments: parents first, as a reply names its parent.
    const commentIds = new Set(page.comments.map((c) => String(c.id)));
    for (const c of [...page.comments].sort((a, b) => Number(Boolean(a.parent_id)) - Number(Boolean(b.parent_id)))) {
      const id = derive(run, c.id);
      if (ctx.db.value("SELECT 1 FROM row_comment WHERE id = ?", id)) continue;
      ctx.db.insert("row_comment", fit(ctx, "row_comment", {
        id, row_id: derive(run, c.row_id), parent_id: c.parent_id && commentIds.has(String(c.parent_id)) ? derive(run, c.parent_id) : null,
        author_id: user(c.author_id), author_label: c.author_label ?? null, body: R(c.body), created_at: c.created_at, updated_at: c.updated_at, deleted_at: null,
      }));
      result.comments++;
    }
    result.files += used.size;
    if (peopleDropped) result.notes.push(`${peopleDropped} ${peopleDropped === 1 ? "person was" : "people were"} left out of People columns: ${peopleDropped === 1 ? "they are" : "they are"} not members of this workspace.`);
    if (filesDropped) result.notes.push(`${filesDropped} ${filesDropped === 1 ? "file was" : "files were"} not copied (kept in a connected service, or not found).`);
    result.notes = mergeNotes(result.notes);
    imp.setResult(result);
    work.part++;
    imp.progress("Copying items", (imp.run.done ?? 0) + page.items.length, imp.run.total);
    imp.save();
  });
}

/** Notes of the same kind from several pages of items, as one note with the sum. */
function mergeNotes(notes: string[]): string[] {
  const sums = new Map<string, number>();
  const out: string[] = [];
  for (const n of notes) {
    const m = /^(\d+) (person was|people were|file was|files were) (.*)$/.exec(n);
    if (!m || !/People columns|not copied \(kept/.test(m[3])) {
      if (!out.includes(n)) out.push(n);
      continue;
    }
    const kind = m[2].startsWith("person") || m[2].startsWith("people") ? "people" : "files";
    sums.set(kind, (sums.get(kind) ?? 0) + Number(m[1]));
  }
  const people = sums.get("people"), filesN = sums.get("files");
  if (people) out.push(`${people} ${people === 1 ? "person was" : "people were"} left out of People columns: they are not members of this workspace.`);
  if (filesN) out.push(`${filesN} ${filesN === 1 ? "file was" : "files were"} not copied (kept in a connected service, or not found).`);
  return out;
}

// ── links ──

/** Phase `links`: the links of one board whose column and two items the import made. */
async function links(imp: Import): Promise<void> {
  const { ctx, work, id: run } = imp;
  const chosen = work.boards[work.at];
  if (!chosen) {
    ctx.db.tx(() => {
      imp.next("finish");
      imp.progress("Finishing");
      imp.save();
    });
    return;
  }
  const list = imp.stagedBoard(chosen.id).links ? await staged<Rec[]>(ctx, `${stagePrefix(run)}b/${chosen.id}/links.json`) : [];
  ctx.db.tx(() => {
    const result = imp.result(chosen.id);
    const now = nowIso();
    for (let i = 0; i < list.length; i += 500) {
      const batch = list.slice(i, i + 500).map((l) => ({
        id: derive(run, `${l.field_id}|${l.source_row_id}|${l.target_row_id}`), f: derive(run, l.field_id), s: derive(run, l.source_row_id),
        t: derive(run, l.target_row_id), p: Number(l.position ?? 0),
      }));
      ctx.db.run(
        `INSERT OR IGNORE INTO row_link (id, field_id, source_row_id, target_row_id, position, created_at)
         SELECT json_extract(j.value, '$.id'), json_extract(j.value, '$.f'), json_extract(j.value, '$.s'), json_extract(j.value, '$.t'),
                json_extract(j.value, '$.p'), ?
           FROM json_each(?) j
          WHERE EXISTS (SELECT 1 FROM field WHERE id = json_extract(j.value, '$.f'))
            AND EXISTS (SELECT 1 FROM "row" WHERE id = json_extract(j.value, '$.s'))
            AND EXISTS (SELECT 1 FROM "row" WHERE id = json_extract(j.value, '$.t'))`, now, JSON.stringify(batch));
      // The count of the statement holds the writes of the triggers too: count the links themselves.
      result.links += Number(ctx.db.value("SELECT COUNT(*) FROM row_link WHERE id IN (SELECT value FROM json_each(?))", ids(batch.map((l) => l.id))));
    }
    imp.setResult(result);
    work.at++;
    imp.save();
  });
}

// ── finish ──

async function finish(imp: Import): Promise<void> {
  const { ctx, work, id: run } = imp;
  ctx.db.tx(() => {
    const made = imp.run.made;
    const strip = (name: string) => (name.endsWith(MARK) ? name.slice(0, -MARK.length) : name);
    for (const id of made.boards) {
      const b = ctx.db.get<Board>("board", id);
      if (!b) continue;
      const name = b.kind === "subitems" ? b.name.replace(MARK, "") : strip(b.name);
      if (name !== b.name) ctx.db.update("board", { name }, "id = ?", id);
    }
    for (const table of ["notebook", "pane"] as const) {
      for (const id of made[table === "notebook" ? "notebooks" : "panes"]) {
        const p = ctx.db.get<Notebook | Pane>(table, id);
        if (p && p.name.endsWith(MARK)) ctx.db.update(table, { name: strip(p.name) }, "id = ?", id);
      }
    }
    const boards = made.boards.filter((id) => ctx.db.value("SELECT 1 FROM board WHERE id = ?", id));
    for (const id of boards) forgetBoard(ctx, id);
    invalidateBoards(ctx, boards);
    dropBoardCache(ctx, boards);
    // Files that the copies use: the clean-up looks at each of them again.
    const filesUsed = ctx.db.raw<{ key: string; value: string }>("SELECT key, value FROM _meta WHERE key >= ? AND key < ?", `ws_import_work:${run}:files:`, `ws_import_work:${run}:files;`)
      .flatMap((r) => (JSON.parse(r.value) as { id: string }[]).map((f) => f.id));
    markForCheck(ctx, filesUsed);
    const results = [...work.boards, ...imp.pages.map((p) => p.page)].map((c) => imp.result(c.id));
    for (const r of results) {
      if (r.kind === "board") {
        const b = ctx.db.get<Board>("board", r.id);
        if (b) publishBoardEvent(ctx, b, BOARD_CREATED, imp.actor, { visibility: true });
      } else {
        publish(ctx, domainEvent({ type: r.kind === "notebook" ? NOTEBOOK_CREATED : PANE_CREATED, workspace_id: work.target, board_id: r.id, actor: imp.actor, visibility: true }));
      }
    }
    if (made.folders.length) publish(ctx, domainEvent({ type: BOARD_FOLDERS, workspace_id: work.target, board_id: null, actor: imp.actor, visibility: true }));
    const counts = results.reduce((n, r) => ({ items: n.items + r.items + r.subitems, files: n.files + r.files }), { items: 0, files: 0 });
    audit.record(ctx, imp.actor, "import.finished", { kind: "import", id: run, label: `Workspace “${imp.run.source.name}”`, workspace_id: work.target },
      { source_workspace_id: imp.run.source.id, boards: work.boards.length, notebooks: work.notebooks.length, panes: work.panes.length, ...counts });
    saveRun(ctx, { ...imp.run, status: "done", message: null, done: null, total: null, results, finished_at: nowIso() });
    dropWork(ctx, run);
  });
  await dropStage(ctx, run);
}

/** The ids that `startImport` needs from a request body, for the route's validation. */
export function chosenOf(body: { board_ids?: string[]; notebook_ids?: string[]; pane_ids?: string[] }): { boards: string[]; notebooks: string[]; panes: string[] } {
  return { boards: body.board_ids ?? [], notebooks: body.notebook_ids ?? [], panes: body.pane_ids ?? [] };
}
