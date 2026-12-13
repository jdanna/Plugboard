/** The bell's unread number (src/api/routes/inbox.ts `unread`) counts only what the reader can open now, as the list does. */
import { Hono } from "hono";
import { beforeEach, describe, expect, it } from "vitest";
import type { HonoEnv } from "../src/api/app";
import { UNREAD_CHECKED, router } from "../src/api/routes/inbox";
import { actor } from "../src/services/actor";
import { ServiceError } from "../src/services/errors";
import { Ctx } from "../src/ctx";
import type { TenantDO } from "../src/tenant";
import { T0, addRow, board, ctx, db, uid } from "./rowQueryWorld";

let ann: string;
let ws1: string;
let ws2: string;

function app() {
  const api = new Hono<HonoEnv>();
  api.onError((err, c) => (err instanceof ServiceError ? c.json({ detail: err.message }, err.status as 400) : c.json({ detail: String(err) }, 500)));
  api.use("*", async (c, next) => {
    c.set("ctx", new Ctx(db, ctx.env, ctx.tenant, {} as TenantDO));
    c.set("auth", { user: { id: ann, name: "Ann" }, actor: actor({ type: "user", user_id: ann, label: "Ann" }) } as never);
    await next();
  });
  api.route("/api/v1", router);
  return api;
}

let at = 0;
function notify(ws: string, rowId: string): string {
  const id = uid();
  at++;
  db.insert("notification", { id, user_id: ann, workspace_id: ws, row_id: rowId, kind: "mention", created_at: `2026-02-01T00:00:${String(at % 60).padStart(2, "0")}.${String(at).padStart(3, "0")}Z` });
  return id;
}

beforeEach(() => {
  at = 0;
  ann = uid();
  db.insert("user", { id: ann, name: "Ann", email: "ann@x.test", emailVerified: 1, createdAt: T0, updatedAt: T0 });
  ws1 = uid();
  ws2 = uid();
  for (const ws of [ws1, ws2]) {
    db.insert("workspace", { id: ws, name: ws === ws1 ? "One" : "Two", created_at: T0, updated_at: T0 });
    db.insert("workspace_member", { id: uid(), workspace_id: ws, user_id: ann, role: "member", created_at: T0 });
  }
});

describe("the unread number", () => {
  it("leaves out a notification on a board that the reader lost", async () => {
    const open = board(ws1, "Open");
    const lost = board(ws2, "Lost");
    notify(ws1, addRow(open, {}));
    notify(ws2, addRow(lost, {}));
    let res = (await (await app().request("/api/v1/me/inbox")).json()) as { unread: number; items: unknown[] };
    expect(res.unread).toBe(2);
    expect(res.items).toHaveLength(2);

    db.run("DELETE FROM workspace_member WHERE workspace_id = ? AND user_id = ?", ws2, ann);
    res = (await (await app().request("/api/v1/me/inbox")).json()) as { unread: number; items: unknown[] };
    expect(res.items).toHaveLength(1);
    expect(res.unread).toBe(1);

    const read = await app().request("/api/v1/me/inbox/read", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ids: [] }) });
    expect(((await read.json()) as { unread: number }).unread).toBe(1);
  });

  it("gives 0 when the only unread notification is on a lost board", async () => {
    const lost = board(ws2, "Lost");
    notify(ws2, addRow(lost, {}));
    db.run("DELETE FROM workspace_member WHERE workspace_id = ? AND user_id = ?", ws2, ann);
    const res = (await (await app().request("/api/v1/me/inbox")).json()) as { unread: number };
    expect(res.unread).toBe(0);
  });

  it("counts the older unread notifications past the checked ones without a check", async () => {
    const open = board(ws1, "Open");
    const lost = board(ws2, "Lost");
    const row = addRow(open, {});
    for (let i = 0; i < UNREAD_CHECKED + 5; i++) notify(ws1, row);
    for (let i = 0; i < 3; i++) notify(ws2, addRow(lost, {}));
    db.run("DELETE FROM workspace_member WHERE workspace_id = ? AND user_id = ?", ws2, ann);
    const res = (await (await app().request("/api/v1/me/inbox")).json()) as { unread: number };
    expect(res.unread).toBe(UNREAD_CHECKED + 5);
  });
});
