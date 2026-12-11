/** "Refresh from the service" of a record column (integrations/refresh.ts), and the time of a GitHub workflow run from
 *  its jobs (github/stage3.ts `jobMinutes`). */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Ctx } from "../src/ctx";
import type { Db } from "../src/db/sql";
import type { Env } from "../src/env";
import { EntitySpec, IntegrationError, Provider, type RecordData, recordData } from "../src/integrations/base";
import { jobMinutes } from "../src/integrations/github/stage3";
import type { Api } from "../src/integrations/http";
import "../src/integrations";
import * as refresh from "../src/integrations/refresh";
import { PROVIDERS } from "../src/integrations/registry";
import * as sync from "../src/integrations/sync";
import type { ExternalRecord, Field, IntegrationConnection } from "../src/models";
import type { TenantDO } from "../src/tenant";
import { memoryDb } from "./sqlite";

let db: Db;
const T0 = "2026-01-01T00:00:00.000Z";
const owner = { background: () => undefined, secret: () => "owner-secret-for-tests-0123456789" } as unknown as TenantDO;
const ctx = () => new Ctx(db, {} as Env, { id: "t1", slug: "t", origin: "https://t.example", status: "active" }, owner);
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const USER = id(1), WS = id(2), CONN = id(3), BOARD = id(5), COL = id(6);

class Fake extends Provider {
  remote = new Map<string, RecordData>();
  calls: string[][] = [];
  fail = false;
  constructor() {
    super();
    this.key = "fakerefresh";
    this.label = "Fake";
    this.entities = { run: new EntitySpec("run", "Run") };
  }
  async authHeaders(): Promise<Record<string, string>> {
    return {};
  }
  async fetch(_api: Api, _entity: string, ids: string[]): Promise<RecordData[]> {
    if (this.fail) throw new IntegrationError("Fake: no");
    this.calls.push(ids);
    return ids.flatMap((i) => this.remote.get(i) ?? []);
  }
}

let fake: Fake;
let n = 100;
const field = () => db.get<Field>("field", COL)!;
const conn = () => db.get<IntegrationConnection>("integration_connection", CONN)!;
const cached = (rid: string) => db.one<ExternalRecord>("external_record", "SELECT * FROM external_record WHERE connection_id = ? AND external_id = ?", CONN, rid);
const link = (rid: string, deleted = false) => db.insert("row", { id: id(n++), number: db.next("row_number"), board_id: BOARD, position: n,
  data: { [COL]: rid }, created_at: T0, updated_at: T0, ...(deleted ? { deleted_at: T0 } : {}) });

/** Runs the queued slices at once; gives the delays they asked for. */
async function runAll(): Promise<number[]> {
  const queue: Record<string, unknown>[] = [];
  const delays: number[] = [];
  const push = (p: Record<string, unknown>, d: number) => { queue.push(p); delays.push(d); };
  const st = db.tx(() => refresh.start(ctx(), field(), push));
  expect(st.started).toBe(true);
  while (queue.length) await refresh.slice(ctx(), queue.shift()!, push);
  return delays;
}

beforeEach(() => {
  db = memoryDb();
  db.insert("user", { id: USER, name: "Ana", email: "ana@x.test", emailVerified: 1, createdAt: T0, updatedAt: T0 });
  db.insert("workspace", { id: WS, name: "W", created_at: T0, updated_at: T0 });
  fake = new Fake();
  PROVIDERS.set(fake.key, fake);
  db.insert("integration_connection", { id: CONN, workspace_id: WS, provider: fake.key, name: "C", status: "connected", credentials: "",
    tokens: "", account_id: "acct", account_name: "Acct", settings: {}, cursor: {}, webhook_token: "ih_x", created_at: T0, updated_at: T0 });
  db.insert("board", { id: BOARD, workspace_id: WS, name: "Runs", kind: "board", position: 1, created_at: T0, updated_at: T0 });
  db.insert("field", { id: COL, board_id: BOARD, name: "Run", type: "record", config: { connection_id: CONN, provider: fake.key, entity: "run" },
    position: 1, is_primary: false, created_at: T0, updated_at: T0 });
});

afterEach(() => {
  PROVIDERS.delete("fakerefresh");
});

describe("the refresh of a record column", () => {
  it("reads every linked record again and stores what changed", async () => {
    db.tx(() => sync.observed(ctx(), conn(), "run", [recordData("r1", "Run 1", { fields: { minutes: 218091.2 } }), recordData("r2", "Run 2", { fields: { minutes: 4 } })]));
    link("r1"); link("r2"); link("r2"); link("gone", true);
    fake.remote.set("r1", recordData("r1", "Run 1", { fields: { minutes: 3 } }));
    fake.remote.set("r2", recordData("r2", "Run 2", { fields: { minutes: 4 } }));
    await runAll();
    expect(fake.calls).toEqual([["r1", "r2"]]); // each id once; the item in the trash does not count
    expect(cached("r1")!.fields).toMatchObject({ minutes: 3 });
    expect(refresh.state(ctx(), COL)).toMatchObject({ total: 2, done: 2, changed: 1 });
    expect(refresh.state(ctx(), COL)!.finished_at).toBeTruthy();
  });

  it("works in slices with a pause between them", async () => {
    for (let i = 0; i < refresh.REFRESH_BATCH + 5; i++) {
      const rid = `r${String(i).padStart(4, "0")}`;
      link(rid);
      fake.remote.set(rid, recordData(rid, rid));
    }
    const delays = await runAll();
    expect(fake.calls.map((c) => c.length)).toEqual([refresh.REFRESH_BATCH, 5]);
    expect(new Set(fake.calls.flat()).size).toBe(refresh.REFRESH_BATCH + 5);
    expect(delays).toEqual([0, refresh.REFRESH_GAP]);
    expect(refresh.state(ctx(), COL)).toMatchObject({ total: refresh.REFRESH_BATCH + 5, done: refresh.REFRESH_BATCH + 5 });
  });

  it("starts once while one runs, and ends at once without links", () => {
    const none = db.tx(() => refresh.start(ctx(), field(), () => { throw new Error("no job"); }));
    expect(none).toMatchObject({ started: true, total: 0 });
    expect(none.finished_at).toBeTruthy();
    link("r1");
    const queued: unknown[] = [];
    expect(db.tx(() => refresh.start(ctx(), field(), (p) => queued.push(p))).started).toBe(true);
    expect(db.tx(() => refresh.start(ctx(), field(), (p) => queued.push(p))).started).toBe(false);
    expect(queued.length).toBe(1);
  });

  it("ends with the service's message when the read fails, and a new refresh can start", async () => {
    link("r1");
    fake.fail = true;
    const queue: Record<string, unknown>[] = [];
    db.tx(() => refresh.start(ctx(), field(), (p) => queue.push(p)));
    await refresh.slice(ctx(), queue[0], () => undefined);
    expect(refresh.state(ctx(), COL)).toMatchObject({ error: "Fake: no", done: 0 });
    expect(db.tx(() => refresh.start(ctx(), field(), () => undefined)).started).toBe(true);
  });

  it("ignores a slice of an earlier refresh", async () => {
    link("r1");
    fake.remote.set("r1", recordData("r1", "Run 1"));
    await refresh.slice(ctx(), { field_id: COL, after: "", run: "2020-01-01T00:00:00.000Z" }, () => undefined);
    expect(fake.calls).toEqual([]);
  });
});

describe("the time of a workflow run from its jobs", () => {
  const job = (created: string, done: string | null, attempt = 1) => ({ created_at: created, started_at: created, completed_at: done, run_attempt: attempt });

  it("is the time from the first job's creation to the last job's end", () => {
    expect(jobMinutes([job("2026-07-11T10:00:00Z", "2026-07-11T10:02:00Z"), job("2026-07-11T10:00:30Z", "2026-07-11T10:03:00Z")], 1)).toBe(3);
    expect(jobMinutes([job("2026-07-11T10:00:00Z", "2026-07-11T10:00:45Z")], 1)).toBe(0.8);
  });

  it("counts only the jobs of the run's attempt", () => {
    const jobs = [job("2026-07-11T10:00:00Z", "2026-07-11T10:02:00Z", 1), job("2026-12-09T16:00:00Z", "2026-12-09T16:03:00Z", 2)];
    expect(jobMinutes(jobs, 2)).toBe(3);
    expect(jobMinutes(jobs, 3)).toBeNull();
  });

  it("gives null without a job that has both times, and for a time that is not possible", () => {
    expect(jobMinutes([], 1)).toBeNull();
    expect(jobMinutes([job("2026-07-11T10:00:00Z", null)], 1)).toBeNull();
    expect(jobMinutes([job("2026-07-11T10:00:00Z", "2026-12-09T16:03:00Z")], 1)).toBeNull();
  });
});
