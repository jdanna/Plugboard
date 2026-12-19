/** Product updates in the bell (src/services/updates.ts) and their place in the inbox (src/api/routes/inbox.ts). */
import { Hono } from "hono";
import { beforeEach, describe, expect, it } from "vitest";
import type { HonoEnv } from "../src/api/app";
import { router } from "../src/api/routes/inbox";
import { Ctx } from "../src/ctx";
import type { Db } from "../src/db/sql";
import type { Env, TenantInfo } from "../src/env";
import { actor } from "../src/services/actor";
import { ServiceError } from "../src/services/errors";
import { KEYS, TYPES, getPrefs, registerType, setPrefs } from "../src/services/notifications";
import { KEEP_DAYS, UPDATE_KIND, type UpdateEntry, deliverUpdates } from "../src/services/updates";
import type { TenantDO } from "../src/tenant";
import { memoryDb } from "./sqlite";

const T0 = "2026-01-01T00:00:00.000Z";
const NOW = Date.parse("2026-03-01T12:00:00.000Z");
let db: Db;
let ctx: Ctx;

function makeCtx(): Ctx {
  return new Ctx(db, {} as Env, { id: "t1", slug: "t", origin: "https://t.example", status: "active" } as TenantInfo, { background() {} } as unknown as TenantDO);
}

function person(id: string, createdAt = T0): void {
  db.insert("user", { id, name: id, email: `${id}@x.test`, emailVerified: 1, createdAt, updatedAt: createdAt });
}

const entry = (id: string, at = "2026-02-01T00:00:00.000Z", body = "Text"): UpdateEntry => ({ id, title: `Title ${id}`, body, at });

function app(userId: string, type = "user") {
  const api = new Hono<HonoEnv>();
  api.onError((err, c) => (err instanceof ServiceError ? c.json({ detail: err.message }, err.status as 400) : c.json({ detail: String(err) }, 500)));
  api.use("*", async (c, next) => {
    c.set("ctx", makeCtx());
    c.set("auth", { user: { id: userId, name: userId }, actor: actor({ type, user_id: userId, label: userId }) } as never);
    await next();
  });
  api.route("/api/v1", router);
  return api;
}

type Page = { unread: number; items: { id: string; kind: string; read: boolean; workspace: unknown; update: { title: string; body: string } | null }[]; next: string | null };
const get = async (userId: string, q = "", type = "user") => (await (await app(userId, type).request(`/api/v1/me/inbox${q}`)).json()) as Page;

beforeEach(() => {
  db = memoryDb();
  ctx = makeCtx();
});

describe("the type", () => {
  it("shows only after an edition registers it, in the bell only, and on by default", () => {
    registerType({ key: UPDATE_KIND, label: "Plugboard updates", hint: "h", channels: ["inapp"] });
    registerType({ key: UPDATE_KIND, label: "again", hint: "h", channels: ["inapp"] });
    expect(TYPES.filter((t) => t.key === UPDATE_KIND)).toHaveLength(1);
    expect(KEYS.inapp.has(UPDATE_KIND)).toBe(true);
    expect(KEYS.email.has(UPDATE_KIND)).toBe(false);
    person("ann");
    expect(getPrefs(ctx, "ann").inapp[UPDATE_KIND]).toBe(true);
    setPrefs(ctx, "ann", { inapp: { [UPDATE_KIND]: false } });
    expect(getPrefs(ctx, "ann").inapp[UPDATE_KIND]).toBe(false);
  });
});

describe("deliverUpdates", () => {
  beforeEach(() => registerType({ key: UPDATE_KIND, label: "Plugboard updates", hint: "h", channels: ["inapp"] }));

  it("gives each entry once to every active person with the switch on whose account is older", () => {
    person("ann");
    person("bob");
    person("cat");
    person("new", "2026-02-15T00:00:00.000Z");
    setPrefs(ctx, "bob", { inapp: { [UPDATE_KIND]: false } });
    db.update("user_setting", { deactivated_at: T0 }, "user_id = ?", "bob");
    setPrefs(ctx, "cat", {});
    db.update("user_setting", { deactivated_at: T0 }, "user_id = ?", "cat");
    expect(db.tx(() => deliverUpdates(ctx, [entry("e1")], NOW))).toBe(1);
    expect(db.raw("SELECT user_id, entry_id, title, created_at FROM update_notice")).toEqual([
      { user_id: "ann", entry_id: "e1", title: "Title e1", created_at: "2026-02-01T00:00:00.000Z" },
    ]);
    expect(ctx.live).toEqual([expect.objectContaining({ to: "ann" })]);
    // Again: nothing new, and nobody is told again.
    ctx = makeCtx();
    expect(db.tx(() => deliverUpdates(ctx, [entry("e1"), entry("e2", "2026-02-20T00:00:00.000Z")], NOW))).toBe(2);
    expect(db.raw<{ user_id: string; entry_id: string }>("SELECT user_id, entry_id FROM update_notice ORDER BY entry_id, user_id")
      .map((r) => `${r.user_id}:${r.entry_id}`)).toEqual(["ann:e1", "ann:e2", "new:e2"]);
  });

  it("deletes rows older than KEEP_DAYS", () => {
    person("ann", "2025-01-01T00:00:00.000Z");
    db.tx(() => deliverUpdates(ctx, [entry("old", new Date(NOW - (KEEP_DAYS + 1) * 86_400_000).toISOString()), entry("e1")], NOW - 86_400_000 * 10));
    expect(db.value("SELECT count(*) FROM update_notice")).toBe(2);
    db.tx(() => deliverUpdates(ctx, [], NOW));
    expect(db.raw("SELECT entry_id FROM update_notice")).toEqual([{ entry_id: "e1" }]);
  });
});

describe("the inbox", () => {
  beforeEach(() => {
    registerType({ key: UPDATE_KIND, label: "Plugboard updates", hint: "h", channels: ["inapp"] });
    person("ann");
    // Newer than every entry: bob gets none.
    person("bob", "2026-02-28T00:00:00.000Z");
  });

  it("lists the reader's own updates with no workspace, counts them, and marks them read", async () => {
    db.tx(() => deliverUpdates(ctx, [entry("e1"), entry("e2", "2026-02-02T00:00:00.000Z", "Line one\nLine two")], NOW));
    const page = await get("ann");
    expect(page.unread).toBe(2);
    expect(page.items.map((i) => [i.kind, i.update?.title, i.workspace])).toEqual([[UPDATE_KIND, "Title e2", null], [UPDATE_KIND, "Title e1", null]]);
    expect(page.items[0].update!.body).toBe("Line one\nLine two");
    const res = await app("bob").request("/api/v1/me/inbox/read", { method: "POST", body: JSON.stringify({ ids: [page.items[0].id] }), headers: { "content-type": "application/json" } });
    expect(((await res.json()) as Page).unread).toBe(0);
    expect((await get("ann")).unread).toBe(2);
    await app("ann").request("/api/v1/me/inbox/read", { method: "POST", body: JSON.stringify({ ids: [page.items[0].id] }), headers: { "content-type": "application/json" } });
    expect((await get("ann")).unread).toBe(1);
    await app("ann").request("/api/v1/me/inbox/read", { method: "POST", body: JSON.stringify({ all: true }), headers: { "content-type": "application/json" } });
    const after = await get("ann");
    expect(after.unread).toBe(0);
    expect(after.items.every((i) => i.read)).toBe(true);
  });

  it("leaves updates out for an API key: not listed, not counted, not marked read", async () => {
    db.tx(() => deliverUpdates(ctx, [entry("e1")], NOW));
    expect(await get("ann", "", "api")).toEqual({ unread: 0, items: [], next: null });
    const res = await app("ann", "api").request("/api/v1/me/inbox/read", { method: "POST", body: JSON.stringify({ all: true }), headers: { "content-type": "application/json" } });
    expect(((await res.json()) as Page).unread).toBe(0);
    const page = await get("ann");
    expect(page.unread).toBe(1);
    expect(page.items.map((i) => i.kind)).toEqual([UPDATE_KIND]);
  });

  it("pages through updates and notifications as one list, newest first", async () => {
    // A notebook mention: a notification that the reader can open.
    db.insert("workspace", { id: "w1", name: "W", created_at: T0, updated_at: T0 });
    db.insert("workspace_member", { id: "m1", workspace_id: "w1", user_id: "ann", role: "admin", created_at: T0 });
    db.insert("notebook", { id: "nb1", workspace_id: "w1", name: "Notes", body: "", created_at: T0, updated_at: T0 });
    for (let d = 1; d <= 5; d++) {
      db.insert("notification", { id: `00000000-0000-4000-8000-00000000000${d}`, user_id: "ann", workspace_id: "w1", notebook_id: "nb1", kind: "mention", created_at: `2026-02-0${d}T06:00:00.000Z` });
    }
    db.tx(() => deliverUpdates(ctx, [1, 2, 3, 4, 5].map((d) => entry(`e${d}`, `2026-02-0${d}T00:00:00.000Z`)), NOW));
    const seen: string[] = [];
    let q = "?limit=3";
    for (let i = 0; i < 10; i++) {
      const page = await get("ann", q);
      seen.push(...page.items.map((x) => (x.update ? x.update.title.slice(-2) : `n${x.id.slice(-1)}`)));
      if (!page.next) break;
      q = `?limit=3&before=${encodeURIComponent(page.next)}`;
    }
    expect(seen).toEqual(["n5", "e5", "n4", "e4", "n3", "e3", "n2", "e2", "n1", "e1"]);
    expect((await get("ann")).unread).toBe(10);
  });
});
