/** The size of the organization's database (src/services/dbSize.ts): the report per board and per part of the
 *  organization, the scan in slices, when a scan starts, the milestone emails, and the owner-only routes. The size is
 *  the real size of the Node database (its pages), or a fixed number where a test sets one. */
// @ts-ignore: this Workers project has no Node types; vitest runs the file in Node, which has node:sqlite.
import { DatabaseSync } from "node:sqlite";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HonoEnv } from "../src/api/app";
import { router as databaseRouter } from "../src/api/routes/database";
import { Ctx } from "../src/ctx";
import { Db, nowIso } from "../src/db/sql";
import type { Env, TenantInfo } from "../src/env";
import { PASSES, runDue } from "../src/jobs";
import { actor } from "../src/services/actor";
import {
  DB_LIMIT_BYTES, NOTIFIED_KEY, REFRESH_GAP_MS, REPORT_KEY, SCAN_JOB, SCAN_KEY, type DbSizeReport, type DbSizeStatus,
  checkMilestones, dbSizeNow, milestoneOf, notifiedMilestone, ownerRefresh, ownerStatus, scanSlice, scanning, startScan,
} from "../src/services/dbSize";
import { Forbidden, RateLimited, ServiceError } from "../src/services/errors";
import { run as retentionPass } from "../src/services/retention";
import type { TenantDO } from "../src/tenant";
import { sqlStorage } from "./sqlite";

const T0 = "2026-01-01T00:00:00.000Z";
let n = 0;
const uid = () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;

/** A fixed size, or null for the real one: page_count × page_size of the Node database. */
let fakeSize: number | null = null;
let raw: DatabaseSync;
let db: Db;
let env: Env;

function realSize(): number {
  const pages = Number((raw.prepare("PRAGMA page_count").get() as { page_count: number }).page_count);
  const size = Number((raw.prepare("PRAGMA page_size").get() as { page_size: number }).page_size);
  return pages * size;
}

const mailOn = () => ({ MODE: "dev", MAIL_FROM: "Plugboard <no-reply@plugboard.test>", EMAIL: { send: async () => undefined } }) as unknown as Env;
const mailOff = () => ({ MODE: "dev" }) as unknown as Env;
const ctx = () => new Ctx(db, env, { id: "t", slug: "acme", origin: "https://acme.example/", status: "active" } as unknown as TenantInfo,
  { background() {} } as unknown as TenantDO);

beforeEach(() => {
  raw = new DatabaseSync(":memory:", { enableForeignKeyConstraints: false });
  const sql = sqlStorage(raw);
  Object.defineProperty(sql, "databaseSize", { get: () => fakeSize ?? realSize(), configurable: true });
  db = new Db(sql);
  db.migrate();
  fakeSize = null;
  env = mailOn();
});

afterEach(() => {
  vi.useRealTimers();
});

// ── the world ──

interface World {
  owner: string; formerOwner: string; member: string;
  wsA: string; wsB: string;
  big: string; small: string; trashed: string; sub: string; bigRows: string[]; smallRows: string[];
}

function user(name: string, opts: { superadmin?: boolean; deactivated?: boolean } = {}): string {
  const id = uid();
  db.insert("user", { id, name, email: `${name.toLowerCase()}@acme.example`, emailVerified: true, createdAt: T0, updatedAt: T0 });
  db.insert("user_setting", { user_id: id, email_notifications: {}, inapp_notifications: {}, appearance: {}, superadmin: !!opts.superadmin,
    onboarded: true, deactivated_at: opts.deactivated ? T0 : null, updated_at: T0 });
  return id;
}

function workspace(name: string): string {
  const id = uid();
  db.insert("workspace", { id, name, created_at: T0, updated_at: T0 });
  return id;
}

function board(ws: string, name: string, opts: { kind?: string; parent?: string; deleted?: boolean } = {}): string {
  const id = uid();
  db.insert("board", { id, workspace_id: ws, name, kind: opts.kind ?? "board", parent_board_id: opts.parent ?? null,
    deleted_at: opts.deleted ? T0 : null, created_at: T0, updated_at: T0 });
  return id;
}

let number = 0;
function item(boardId: string, title: string, opts: { text?: string; parent?: string; deleted?: boolean } = {}): string {
  const id = uid();
  db.insert("row", { id, number: ++number, board_id: boardId, parent_row_id: opts.parent ?? null, title, data: { note: opts.text ?? "" },
    search_text: `${title} ${opts.text ?? ""}`, deleted_at: opts.deleted ? T0 : null, created_at: T0, updated_at: T0 });
  return id;
}

function seed(): World {
  const owner = user("Ana", { superadmin: true });
  const formerOwner = user("Ben", { superadmin: true, deactivated: true });
  const member = user("Cy");
  const wsA = workspace("Sales");
  const wsB = workspace("Support");
  const big = board(wsA, "Deals");
  const small = board(wsB, "Tickets");
  const trashed = board(wsA, "Old deals", { deleted: true });
  const sub = board(wsA, "Deals subitems", { kind: "subitems", parent: big });
  const linkField = uid();
  db.insert("field", { id: linkField, board_id: big, name: "Related", type: "connect", config: {}, created_at: T0, updated_at: T0 });
  const bigRows = Array.from({ length: 40 }, (_, i) => item(big, `Deal ${i}`, { text: "x".repeat(400) }));
  // Two live items in the trash of a live board: their bytes count, they are not live items.
  item(big, "Lost deal 1", { text: "y".repeat(200), deleted: true });
  item(big, "Lost deal 2", { text: "y".repeat(200), deleted: true });
  for (let i = 0; i < 5; i++) item(sub, `Step ${i}`, { parent: bigRows[i], text: "s".repeat(50) });
  const smallRows = Array.from({ length: 5 }, (_, i) => item(small, `Ticket ${i}`, { text: "t".repeat(20) }));
  for (let i = 0; i < 10; i++) item(trashed, `Old ${i}`, { text: "o".repeat(100) });
  for (const r of bigRows.slice(0, 20)) {
    db.insert("row_activity", { row_id: r, board_id: big, actor_type: "user", actor_id: owner, action: "update", field_id: linkField,
      old_value: "a".repeat(100), new_value: "b".repeat(100), meta: {}, created_at: T0 });
  }
  for (const r of smallRows) {
    db.insert("row_comment", { id: uid(), row_id: r, author_id: member, body: "c".repeat(300), created_at: T0, updated_at: T0 });
  }
  for (let i = 1; i < 10; i++) {
    db.insert("row_link", { id: uid(), field_id: linkField, source_row_id: bigRows[0], target_row_id: bigRows[i], position: i, created_at: T0 });
  }
  db.insert("notification", { id: uid(), user_id: member, workspace_id: wsB, row_id: smallRows[0], kind: "mention", excerpt: "n".repeat(500), created_at: T0 });
  db.insert("audit_event", { at: T0, actor_type: "user", actor_id: owner, workspace_id: wsA, action: "board.created", detail: { note: "d".repeat(200) } });
  db.insert("notebook", { id: uid(), workspace_id: wsA, name: "Plan", body: "p".repeat(1000), created_at: T0, updated_at: T0 });
  return { owner, formerOwner, member, wsA, wsB, big, small, trashed, sub, bigRows, smallRows };
}

/** A whole scan, slice by slice, with no job runner. Forgets the last scan first, so the 10-minute rule does not apply. */
function scan(budget: { rows?: number; ms?: number } = {}): DbSizeReport {
  forget();
  const c = ctx();
  expect(startScan(c)).toBe(true);
  let slices = 0;
  while (scanSlice(c, budget)) slices++;
  expect(slices).toBeLessThan(100_000);
  db.run("DELETE FROM job WHERE kind = ?", SCAN_JOB);
  return db.meta<DbSizeReport>(REPORT_KEY)!;
}

function forget(): void {
  db.run("DELETE FROM _meta WHERE key IN (?, ?)", SCAN_KEY, REPORT_KEY);
  db.run("DELETE FROM job WHERE kind = ?", SCAN_JOB);
}

function sum(r: DbSizeReport): number {
  return r.boards.reduce((a, b) => a + b.total, 0) + r.categories.reduce((a, c) => a + c.bytes, 0) + r.remainder_bytes;
}

const boardOf = (r: DbSizeReport, id: string) => r.boards.find((b) => b.id === id)!;
const category = (r: DbSizeReport, key: string) => r.categories.find((c) => c.key === key)!.bytes;

// ── the report ──

describe("the size now", () => {
  it("reads the database's own size against the 10 GB limit", () => {
    fakeSize = 2_500_000_000;
    expect(dbSizeNow(ctx())).toEqual({ size_bytes: 2_500_000_000, limit_bytes: DB_LIMIT_BYTES, free_bytes: 7_500_000_000, used_fraction: 0.25 });
    expect(DB_LIMIT_BYTES).toBe(10_000_000_000);
  });
});

describe("the report", () => {
  it("measures every board, largest first, with its parts, its items and its subitems", () => {
    const w = seed();
    const r = scan();
    expect(r.boards.map((b) => b.id)).toEqual([w.big, w.trashed, w.small]); // the subitems board is part of Deals
    const big = boardOf(r, w.big), small = boardOf(r, w.small), trashed = boardOf(r, w.trashed);
    expect(big).toMatchObject({ name: "Deals", workspace_id: w.wsA, workspace_name: "Sales", trashed: false, rows: 40, subitems: 5 });
    expect(trashed).toMatchObject({ trashed: true, rows: 10, subitems: 0, history: 0, comments: 0 });
    expect(small).toMatchObject({ workspace_name: "Support", trashed: false, rows: 5, history: 0 });
    for (const b of [big, small, trashed]) {
      expect(b.items).toBeGreaterThan(0);
      expect(b.other).toBeGreaterThan(0); // the board's own row at least
      expect(b.total).toBe(b.items + b.history + b.comments + b.other);
    }
    expect(big.history).toBeGreaterThan(20 * 200);
    expect(big.comments).toBe(0);
    expect(small.comments).toBeGreaterThan(5 * 300);
    // Items of Deals: 40 × 400 + 2 × 200 + the subitems (5 × 50) at least, twice (data and search text).
    expect(big.items).toBeGreaterThan(2 * (40 * 400 + 2 * 200 + 5 * 50));
    expect(big.total).toBeGreaterThan(trashed.total);
    expect(trashed.total).toBeGreaterThan(small.total);
  });

  it("puts the rest of the organization in named parts, and the parts add up to the real size exactly", () => {
    seed();
    const r = scan();
    expect(r.size_bytes).toBe(realSize());
    expect(r.limit_bytes).toBe(DB_LIMIT_BYTES);
    expect(sum(r)).toBe(r.size_bytes);
    expect(r.remainder_bytes).toBeGreaterThan(0);
    expect(r.remainder_label).toBe("Indexes and reusable space");
    expect(category(r, "notifications")).toBeGreaterThan(500);
    expect(category(r, "audit_log")).toBeGreaterThan(200);
    expect(category(r, "notebooks")).toBeGreaterThan(1000);
    expect(category(r, "accounts")).toBeGreaterThan(0);
    expect(category(r, "workspaces")).toBeGreaterThan(0);
    expect(category(r, "other")).toBeGreaterThan(0); // _schema, _meta, seq
    expect(r.categories.map((c) => c.bytes)).toEqual([...r.categories.map((c) => c.bytes)].sort((a, b) => b - a));
    expect(Date.parse(r.computed_at)).not.toBeNaN();
  });

  it("scales every part down when the estimate is over the real size, and still adds up", () => {
    seed();
    fakeSize = 10_000;
    const r = scan();
    expect(r.size_bytes).toBe(10_000);
    expect(sum(r)).toBe(10_000);
    expect(r.remainder_bytes).toBeGreaterThanOrEqual(0);
    expect(r.remainder_bytes).toBeLessThan(100); // only what rounding down leaves
    for (const b of r.boards) expect(b.total).toBe(b.items + b.history + b.comments + b.other);
  });

  it("grows a board's numbers when items are added to it, and only that board's", () => {
    const w = seed();
    fakeSize = 50_000_000;
    const before = scan();
    for (let i = 0; i < 30; i++) item(w.small, `More ${i}`, { text: "m".repeat(200) });
    const after = scan();
    expect(boardOf(after, w.small).rows).toBe(35);
    expect(boardOf(after, w.small).items).toBeGreaterThan(boardOf(before, w.small).items + 30 * 400);
    expect(boardOf(after, w.big)).toEqual(boardOf(before, w.big));
    expect(after.boards[1].id).toBe(w.small); // now larger than the trashed board
  });

  it("gives the same report with a slice of one row as in one slice", () => {
    seed();
    fakeSize = 50_000_000;
    const strip = (r: DbSizeReport) => ({ ...r, started_at: "", computed_at: "" });
    const whole = scan({ rows: 1_000_000, ms: 1_000_000 });
    const tiny = scan({ rows: 1 });
    const few = scan({ rows: 7 });
    expect(strip(tiny)).toEqual(strip(whole));
    expect(strip(few)).toEqual(strip(whole));
    expect(whole.rows_scanned).toBeGreaterThan(100);
  });

  it("counts a board deleted during the scan as Other, and leaves out nothing", () => {
    const w = seed();
    fakeSize = 50_000_000;
    forget();
    const c = ctx();
    startScan(c);
    // Read the first tables (board and row come early), then delete the small board for good.
    while (db.meta<{ at: number }>(SCAN_KEY)!.at < 20 && scanSlice(c, { rows: 50, ms: 60_000 }));
    db.run('DELETE FROM "row" WHERE board_id = ?', w.small);
    db.run("DELETE FROM board WHERE id = ?", w.small);
    while (scanSlice(c, { rows: 50, ms: 60_000 }));
    const r = db.meta<DbSizeReport>(REPORT_KEY)!;
    expect(r.boards.map((b) => b.id)).not.toContain(w.small);
    expect(sum(r)).toBe(50_000_000);
  });
});

describe("the scan job", () => {
  const saved = new Map(PASSES);
  beforeEach(() => PASSES.clear());
  afterEach(() => {
    PASSES.clear();
    for (const [k, v] of saved) PASSES.set(k, v);
  });

  it("runs in slices through the job runner and leaves no job behind", async () => {
    seed();
    fakeSize = 50_000_000;
    const c = ctx();
    expect(startScan(c)).toBe(true);
    expect(c.jobsQueued).toBe(true); // a request moves the alarm for it
    expect(scanning(c)).toBe(true);
    for (let i = 0; i < 50 && scanning(ctx()); i++) await runDue({ ctx, after: () => undefined });
    expect(scanning(ctx())).toBe(false);
    expect(db.value("SELECT COUNT(*) FROM job WHERE kind = ?", SCAN_JOB)).toBe(0);
    expect(db.meta(SCAN_KEY)).toBeUndefined();
    expect(sum(db.meta<DbSizeReport>(REPORT_KEY)!)).toBe(50_000_000);
  });

  it("ignores a second request while a scan runs", () => {
    const w = seed();
    const c = ctx();
    expect(startScan(c)).toBe(true);
    const id = db.meta<{ id: string }>(SCAN_KEY)!.id;
    expect(startScan(c)).toBe(false);
    expect(ownerRefresh(c, w.owner).scanning).toBe(true);
    expect(ownerStatus(c, w.owner).scanning).toBe(true);
    expect(db.meta<{ id: string }>(SCAN_KEY)!.id).toBe(id);
    expect(db.value("SELECT COUNT(*) FROM job WHERE kind = ?", SCAN_JOB)).toBe(1);
  });

  it("reports its progress while it runs", () => {
    const w = seed();
    const c = ctx();
    startScan(c);
    scanSlice(c, { rows: 30, ms: 60_000 });
    const s = ownerStatus(c, w.owner);
    expect(s.progress).toMatchObject({ rows_scanned: 30 });
    expect(s.progress!.tables_total).toBeGreaterThan(30);
    expect(s.next_scan_at).toBeNull();
  });

  it("counts progress without a job as a failed scan: not running, and a new one may start after 10 minutes", () => {
    const w = seed();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-06-01T12:00:00Z"));
    const c = ctx();
    startScan(c);
    db.run("UPDATE job SET status = 'failed' WHERE kind = ?", SCAN_JOB);
    expect(scanning(c)).toBe(false);
    expect(() => ownerRefresh(c, w.owner)).toThrow(RateLimited);
    vi.setSystemTime(new Date("2026-06-01T12:11:00Z"));
    expect(ownerRefresh(c, w.owner).scanning).toBe(true);
  });
});

describe("when a scan starts", () => {
  it("refuses Refresh within 10 minutes of the last start, with the time it works again", () => {
    const w = seed();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-06-01T12:00:00Z"));
    const c = ctx();
    expect(ownerStatus(c, w.owner).scanning).toBe(true); // no report: opening the page starts one
    while (scanSlice(c));
    db.run("DELETE FROM job WHERE kind = ?", SCAN_JOB);
    vi.setSystemTime(new Date("2026-06-01T12:09:00Z"));
    let err: unknown;
    try {
      ownerRefresh(c, w.owner);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(RateLimited);
    expect((err as ServiceError).status).toBe(429);
    expect((err as ServiceError).headers?.["Retry-After"]).toBe("60");
    const s = ownerStatus(c, w.owner);
    expect(s.scanning).toBe(false);
    expect(s.next_scan_at).toBe(new Date(Date.parse("2026-06-01T12:00:00Z") + REFRESH_GAP_MS).toISOString());
    vi.setSystemTime(new Date("2026-06-01T12:10:01Z"));
    expect(ownerRefresh(c, w.owner).scanning).toBe(true);
  });

  it("starts by itself on the page only when the report is missing or older than 24 hours", () => {
    const w = seed();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-06-01T12:00:00Z"));
    const c = ctx();
    ownerStatus(c, w.owner);
    while (scanSlice(c));
    db.run("DELETE FROM job WHERE kind = ?", SCAN_JOB);
    // An hour later: the report is fresh.
    vi.setSystemTime(new Date("2026-06-01T13:00:00Z"));
    expect(ownerStatus(c, w.owner)).toMatchObject({ scanning: false });
    expect(ownerStatus(c, w.owner).report).not.toBeNull();
    // 23 hours 59 minutes after it: still fresh.
    vi.setSystemTime(new Date("2026-06-02T11:59:00Z"));
    expect(ownerStatus(c, w.owner).scanning).toBe(false);
    // Over 24 hours: the page starts a new scan, and still shows the old report meanwhile.
    vi.setSystemTime(new Date("2026-06-02T12:01:00Z"));
    const s = ownerStatus(c, w.owner);
    expect(s.scanning).toBe(true);
    expect(s.report).not.toBeNull();
  });

  it("is for owners only", () => {
    const w = seed();
    const c = ctx();
    expect(() => ownerStatus(c, w.member)).toThrow(Forbidden);
    expect(() => ownerRefresh(c, w.member)).toThrow(Forbidden);
    expect(() => ownerStatus(c, null)).toThrow(Forbidden);
    expect(db.meta(SCAN_KEY)).toBeUndefined();
  });
});

// ── the routes ──

describe("the routes", () => {
  function app(userId: string, scope: string | null = null) {
    const api = new Hono<HonoEnv>();
    api.onError((err, c) => (err instanceof ServiceError ? c.json({ detail: err.message }, err.status as 400, err.headers) : c.json({ detail: String(err) }, 500)));
    api.use("*", async (c, next) => {
      c.set("ctx", ctx());
      const u = db.one<{ id: string; name: string; email: string }>("user", 'SELECT * FROM "user" WHERE id = ?', userId)!;
      c.set("auth", { user: u, actor: actor({ type: "user", user_id: u.id, label: u.name, workspace_scope: scope }) } as never);
      await next();
    });
    api.route("/api/v1", databaseRouter);
    return api;
  }

  it("answers an owner, and refuses a member and a key limited to one workspace with 403", async () => {
    const w = seed();
    fakeSize = 1_234_000_000;
    const ok = await app(w.owner).request("/api/v1/instance/database");
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as DbSizeStatus;
    expect(body).toMatchObject({ size_bytes: 1_234_000_000, limit_bytes: DB_LIMIT_BYTES, free_bytes: 8_766_000_000, milestones: [0.5, 0.75, 0.9, 0.95],
      report: null, scanning: true });
    expect((await app(w.member).request("/api/v1/instance/database")).status).toBe(403);
    expect((await app(w.member).request("/api/v1/instance/database/scan", { method: "POST" })).status).toBe(403);
    expect((await app(w.owner, w.wsA).request("/api/v1/instance/database")).status).toBe(403);
  });

  it("starts a scan on POST, and answers 429 within 10 minutes of the last one", async () => {
    const w = seed();
    const first = await app(w.owner).request("/api/v1/instance/database/scan", { method: "POST" });
    expect(first.status).toBe(202);
    expect(((await first.json()) as DbSizeStatus).scanning).toBe(true);
    // While it runs, a second POST changes nothing.
    expect((await app(w.owner).request("/api/v1/instance/database/scan", { method: "POST" })).status).toBe(202);
    while (scanSlice(ctx()));
    db.run("DELETE FROM job WHERE kind = ?", SCAN_JOB);
    const again = await app(w.owner).request("/api/v1/instance/database/scan", { method: "POST" });
    expect(again.status).toBe(429);
    expect(again.headers.get("Retry-After")).toBeTruthy();
  });
});

// ── milestones ──

describe("milestone emails", () => {
  const subject = (percent: number) => `Your organization uses ${percent}% of its database space`;
  const emails = () => db.all<{ payload: { to: string; subject: string; text: string; html: string } }>("job", "SELECT payload FROM job WHERE kind = 'send_email' ORDER BY id")
    .map((j) => j.payload);
  const at = (fraction: number) => Math.round(fraction * DB_LIMIT_BYTES);

  it("maps a fraction to the highest milestone under it", () => {
    expect([0, 0.49, 0.5, 0.74, 0.75, 0.9, 0.94, 0.95, 1.2].map(milestoneOf)).toEqual([0, 0, 0.5, 0.5, 0.75, 0.9, 0.9, 0.95, 0.95]);
  });

  it("sends nothing under 50 %", () => {
    seed();
    expect(checkMilestones(ctx(), at(0.49))).toBeNull();
    expect(emails()).toEqual([]);
    expect(notifiedMilestone(ctx())).toBe(0);
  });

  it("sends one email to each active owner at 50 %, and says what to do", () => {
    seed();
    expect(checkMilestones(ctx(), at(0.51))).toBe(0.5);
    const sent = emails();
    expect(sent.map((m) => m.to)).toEqual(["ana@acme.example"]); // not the deactivated owner, not the member
    expect(sent[0].subject).toBe(subject(50));
    expect(sent[0].text).toContain("DATABASE SIZE");
    expect(sent[0].text).toContain("uses 5.1 GB of 10.0 GB. 4.9 GB is still available.");
    expect(sent[0].text).toContain("You do not need to do anything now.");
    expect(sent[0].text).not.toContain("cannot save");
    expect(sent[0].text).toContain("empty the trash");
    expect(sent[0].text).toContain("Settings → Organization → Retention");
    expect(sent[0].text).toContain("do not use this space");
    expect(sent[0].text).toContain("https://acme.example/settings/server/database");
    expect(sent[0].text).toContain("You get this email because you're an owner of this organization.");
    expect(sent[0].html).toContain("Your organization uses 50% of its database space");
    expect(notifiedMilestone(ctx())).toBe(0.5);
  });

  it("sends only the highest milestone when the size jumps from 40 % to 92 %, and says what happens when it is full", () => {
    seed();
    checkMilestones(ctx(), at(0.4));
    expect(checkMilestones(ctx(), at(0.92))).toBe(0.9);
    const sent = emails();
    expect(sent.map((m) => m.subject)).toEqual([subject(90)]);
    expect(sent[0].text).toContain("When the database is full, Plugboard cannot save new items or edits. Make room soon:");
    expect(sent[0].text).not.toContain("You do not need to do anything now.");
  });

  it("does not repeat at the same level, and warns again at the next milestone", () => {
    seed();
    checkMilestones(ctx(), at(0.76));
    expect(checkMilestones(ctx(), at(0.77))).toBeNull();
    expect(checkMilestones(ctx(), at(0.8))).toBeNull();
    expect(checkMilestones(ctx(), at(0.96))).toBe(0.95);
    expect(checkMilestones(ctx(), at(0.99))).toBeNull();
    expect(emails().map((m) => m.subject)).toEqual([subject(75), subject(95)]);
  });

  it("arms again after a drop of 5 points under the milestone, and not after a smaller drop", () => {
    seed();
    checkMilestones(ctx(), at(0.91));
    // 86 %: less than 5 points under 90 %. The mark stays, and a rise does not warn again.
    checkMilestones(ctx(), at(0.86));
    expect(notifiedMilestone(ctx())).toBe(0.9);
    expect(checkMilestones(ctx(), at(0.92))).toBeNull();
    // 84 %: more than 5 points under 90 %, not under 75 % less 5. The mark falls to 75 %.
    checkMilestones(ctx(), at(0.84));
    expect(notifiedMilestone(ctx())).toBe(0.75);
    expect(checkMilestones(ctx(), at(0.91))).toBe(0.9);
    // Far down: everything arms again.
    checkMilestones(ctx(), at(0.2));
    expect(notifiedMilestone(ctx())).toBe(0);
    expect(checkMilestones(ctx(), at(0.55))).toBe(0.5);
    expect(emails().map((m) => m.subject)).toEqual([
      subject(90), subject(90), subject(50)]);
  });

  it("sends nothing and keeps no mark without email, then sends one email once email works", () => {
    seed();
    env = mailOff();
    expect(checkMilestones(ctx(), at(0.6))).toBeNull();
    expect(checkMilestones(ctx(), at(0.8))).toBeNull();
    expect(notifiedMilestone(ctx())).toBe(0);
    expect(db.meta(NOTIFIED_KEY)).toBeUndefined();
    env = mailOn();
    expect(checkMilestones(ctx(), at(0.8))).toBe(0.75);
    expect(emails().map((m) => m.subject)).toEqual([subject(75)]);
  });

  it("sends nothing and keeps no mark without an active owner", () => {
    const w = seed();
    db.run("UPDATE user_setting SET deactivated_at = ? WHERE user_id = ?", nowIso(), w.owner);
    expect(checkMilestones(ctx(), at(0.6))).toBeNull();
    expect(emails()).toEqual([]);
    expect(notifiedMilestone(ctx())).toBe(0);
  });

  it("runs in the hourly retention pass, with no pass of its own", async () => {
    seed();
    fakeSize = at(0.77);
    await retentionPass(ctx());
    expect(emails().map((m) => m.subject)).toEqual([subject(75)]);
    expect([...PASSES.keys()].filter((k) => k.includes("db_size"))).toEqual([]);
  });
});
