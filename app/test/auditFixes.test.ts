/** The security rules of the 2026-12 audit, at the level a Node test reaches: limits that are kept, the session cookie's
 *  signature, the origin rule of cookie writes, body sizes, and what a member with restricted access may do. */
import { describe, expect, it } from "vitest";
// @ts-ignore: the module has no types at this path; it is how Better Auth signs a cookie value.
import { signCookieValue } from "../../node_modules/better-call/dist/crypto.mjs";
import { authRequest } from "../src/api/app";
import { ownWrite, sessionCookieValue, userFromCookie, verifiedToken } from "../src/api/deps";
import { MASK, fullAccess, maskSecrets } from "../src/api/routes/automations";
import { sendInvite } from "../src/api/routes/invites";
import { publicLinkedBoard, readColumns } from "../src/api/routes/publicLinks";
import { BodyTooLarge, limitedText } from "../src/api/validate";
import { rateLimitStorage } from "../src/auth/auth";
import { fieldType } from "../src/fields/base";
import type { ConnectionField } from "../src/fields/connection";
import type { Board, Field, Workspace } from "../src/models";
import { rowGate, visibleViews } from "../src/services/access";
import { deleteUser, deletionPlan } from "../src/services/accounts";
import { actor } from "../src/services/actor";
import { Forbidden, Invalid, RateLimited } from "../src/services/errors";
import { FieldService } from "../src/services/fields";
import { DataGraph } from "../src/services/graph";
import { MAX_PENDING_INVITES, ensureUserSetting, isSuperadmin, setSuperadmin } from "../src/services/instance";
import { INVITE_SEND, KEPT_MAX_KEYS, KEPT_META, checkKept, hitKept } from "../src/services/ratelimit";
import { ensureMembership } from "../src/services/workspaces";
import { T0, type World, ctx, db, seed, uid } from "./rowQueryWorld";

const person = (id: string) => actor({ type: "user", user_id: id, label: "P" });

function view(b: Board, filters: Record<string, unknown>[] = []): string {
  const id = uid();
  db.insert("board_view", { id, board_id: b.id, name: "V", type: "table", config: { filters }, position: 0, created_at: T0, updated_at: T0 });
  return id;
}

/** Limit `userId` to these pages: board id → view ids (null: every view). */
function restrict(w: World, userId: string, boards: Record<string, string[] | null>): void {
  const m = db.one<{ id: string }>("workspace_member", "SELECT * FROM workspace_member WHERE workspace_id = ? AND user_id = ?", w.ws, userId)!;
  db.run("UPDATE workspace_member SET restricted = 1 WHERE id = ?", m.id);
  for (const [page, views] of Object.entries(boards)) db.insert("member_access", { member_id: m.id, page_type: "board", page_id: page, view_ids: views });
  ctx.info.clear();
}

describe("kept rate limits (B15)", () => {
  it("hold the rate across a new object, write only for a token they give, and drop full buckets", () => {
    for (let i = 0; i < 3; i++) expect(hitKept(db, "k", 3, 60)).toBeNull();
    const writes = db.writes;
    const wait = hitKept(db, "k", 3, 60);
    expect(wait).toBeGreaterThan(0);
    expect(wait).toBeLessThanOrEqual(20);
    expect(db.writes).toBe(writes); // a refused request costs no row write
    // The state is in `_meta`, not in the module: it is there for the next instance of the object.
    expect(Object.keys(db.meta<Record<string, number>>(KEPT_META)!)).toEqual(["k"]);
    expect(() => checkKept(ctx, "k", 3, 60)).toThrow(RateLimited);
    // A bucket that is full again goes with the next write.
    db.setMeta(KEPT_META, { old: Date.now() / 1000 - 5, k: db.meta<Record<string, number>>(KEPT_META)!.k });
    expect(hitKept(db, "other", 3, 60)).toBeNull();
    expect(Object.keys(db.meta<Record<string, number>>(KEPT_META)!).sort()).toEqual(["k", "other"]);
  });

  it("keep at most KEPT_MAX_KEYS buckets", () => {
    for (let i = 0; i < KEPT_MAX_KEYS + 20; i++) hitKept(db, `ip:${i}`, 10, 60);
    expect(Object.keys(db.meta<Record<string, number>>(KEPT_META)!).length).toBeLessThanOrEqual(KEPT_MAX_KEYS);
  });

  it("back Better Auth's strict rules, and leave its general rule in memory", async () => {
    const store = rateLimitStorage(db);
    for (let i = 0; i < 3; i++) expect((await store.consume("1.2.3.4|/sign-in/email", { window: 10, max: 3 })).allowed).toBe(true);
    const refused = await store.consume("1.2.3.4|/sign-in/email", { window: 10, max: 3 });
    expect(refused.allowed).toBe(false);
    expect(refused.retryAfter).toBeGreaterThan(0);
    // A new storage (the object came back into memory) still refuses.
    expect((await rateLimitStorage(db).consume("1.2.3.4|/sign-in/email", { window: 10, max: 3 })).allowed).toBe(false);
    const writes = db.writes;
    for (let i = 0; i < 100; i++) expect((await store.consume("1.2.3.4|/get-session", { window: 10, max: 100 })).allowed).toBe(true);
    expect((await store.consume("1.2.3.4|/get-session", { window: 10, max: 100 })).allowed).toBe(false);
    expect(db.writes).toBe(writes);
  });
});

describe("the session cookie (B10)", () => {
  function session(w: World): string {
    db.setMeta("secret", "0123456789abcdef0123456789abcdef");
    db.insert("session", { id: uid(), token: "tok_abc123", userId: w.users[0], expiresAt: "2999-01-01T00:00:00.000Z", createdAt: T0, updatedAt: T0 });
    return "tok_abc123";
  }

  it("signs in only with the signature that Better Auth makes", async () => {
    const w = seed(1);
    const token = session(w);
    const signed: string = await signCookieValue(token, "0123456789abcdef0123456789abcdef");
    expect(sessionCookieValue(ctx, token)).toBe(signed);
    expect(verifiedToken("0123456789abcdef0123456789abcdef", signed)).toBe(token);
    const name = "better-auth.session_token";
    expect(userFromCookie(ctx, { [name]: signed })?.id).toBe(w.users[0]);
    expect(userFromCookie(ctx, { ["__Secure-" + name]: signed })?.id).toBe(w.users[0]);
    // The token alone, a made-up signature, another customer's signature, a changed token: all signed out.
    expect(userFromCookie(ctx, { [name]: token })).toBeUndefined();
    expect(userFromCookie(ctx, { [name]: `${token}.anything` })).toBeUndefined();
    expect(userFromCookie(ctx, { [name]: `${token}.${"A".repeat(43)}=` })).toBeUndefined();
    expect(userFromCookie(ctx, { [name]: await signCookieValue(token, "another-secret") })).toBeUndefined();
    expect(userFromCookie(ctx, { [name]: signed.replace("tok_abc123", "tok_abc124") })).toBeUndefined();
    db.run("DELETE FROM _meta WHERE key = 'secret'");
    expect(userFromCookie(ctx, { [name]: signed })).toBeUndefined();
  });
});

describe("the origin rule of a cookie write (B15)", () => {
  const origin = "https://acme.plugboard.cc";
  const ok = (h: Record<string, string>) => ownWrite(new Headers(h), origin);

  it("accepts the app's own origin and refuses another", () => {
    expect(ok({ origin })).toBe(true);
    expect(ok({ origin: "https://evil.example", "sec-fetch-site": "same-origin" })).toBe(false);
  });

  it("without Origin, needs Sec-Fetch-Site same-origin or none, or a client that is no browser", () => {
    expect(ok({ "sec-fetch-site": "same-origin", "user-agent": "Mozilla/5.0" })).toBe(true);
    expect(ok({ "sec-fetch-site": "none", "user-agent": "Mozilla/5.0" })).toBe(true);
    expect(ok({ "sec-fetch-site": "cross-site", "user-agent": "Mozilla/5.0" })).toBe(false);
    expect(ok({ "sec-fetch-site": "same-site", "user-agent": "Mozilla/5.0" })).toBe(false);
    expect(ok({ "sec-fetch-site": "cross-site" })).toBe(false);
    expect(ok({ "user-agent": "Mozilla/5.0 (old browser)" })).toBe(false);
    expect(ok({ "user-agent": "curl/8.5.0" })).toBe(true);
    expect(ok({})).toBe(true);
  });
});

describe("the size of a request body (A5)", () => {
  const post = (body: BodyInit, headers: Record<string, string> = {}) => new Request("https://x.test/api", { method: "POST", body, headers });

  it("reads a body within the limit", async () => {
    expect(await limitedText(post('{"a":"é"}'), 100)).toBe('{"a":"é"}');
    expect(await limitedText(new Request("https://x.test/api", { method: "POST" }), 100)).toBe("");
  });

  it("refuses by Content-Length, and by the bytes it reads when the header is absent", async () => {
    await expect(limitedText(post("x".repeat(2000)), 1000)).rejects.toBeInstanceOf(BodyTooLarge);
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        for (let i = 0; i < 4; i++) c.enqueue(new Uint8Array(400).fill(120));
        c.close();
      },
    });
    const chunked = new Request("https://x.test/api", { method: "POST", body: stream, duplex: "half" } as RequestInit);
    expect(chunked.headers.get("content-length")).toBeNull();
    const e = await limitedText(chunked, 1000).catch((x) => x);
    expect(e).toBeInstanceOf(BodyTooLarge);
    expect((e as BodyTooLarge).status).toBe(413);
  });
});

describe("Better Auth's account endpoints (B14)", () => {
  const post = (path: string, body: unknown, cookie = "") => new Request(`https://x.test/api/auth/${path}`, {
    method: "POST", headers: { "content-type": "application/json", cookie }, body: JSON.stringify(body) });

  it("signs the other devices out on every password change", async () => {
    const [req] = await authRequest(ctx, post("change-password", { currentPassword: "a", newPassword: "b", revokeOtherSessions: false }));
    expect(await req.json()).toEqual({ currentPassword: "a", newPassword: "b", revokeOtherSessions: true });
  });

  it("gives update-user the app's name rule and refuses a picture of another site", async () => {
    const w = seed(1);
    db.setMeta("secret", "s3cret");
    db.insert("session", { id: uid(), token: "t1", userId: w.users[0], expiresAt: "2999-01-01T00:00:00.000Z", createdAt: T0, updatedAt: T0 });
    const cookie = `better-auth.session_token=${sessionCookieValue(ctx, "t1")}`;
    const [req, after] = await authRequest(ctx, post("update-user", { name: `  ${"n".repeat(300)}   x `, role: "admin" }, cookie));
    const sent = (await req.json()) as Record<string, string>;
    expect(Object.keys(sent)).toEqual(["name"]);
    expect([...sent.name].length).toBe(100);
    // The new name shows in computed values: the boards of the person's workspaces are marked, as `PATCH /me` does.
    const before = db.value<number>("SELECT computed_version FROM board WHERE id = ?", w.main.id)!;
    after!();
    expect(db.value<number>("SELECT computed_version FROM board WHERE id = ?", w.main.id)).toBe(before + 1);

    await expect(authRequest(ctx, post("update-user", { image: "https://tracker.example/p.gif" }, cookie))).rejects.toBeInstanceOf(Forbidden);
    await expect(authRequest(ctx, post("update-user", { image: `/api/v1/users/${w.users[1]}/avatar?v=${"a".repeat(32)}.png` }, cookie))).rejects.toBeInstanceOf(Forbidden);
    await expect(authRequest(ctx, post("Update-User/", { image: "//tracker.example/p.gif" }, cookie))).rejects.toBeInstanceOf(Forbidden);
    await expect(authRequest(ctx, post("update-user", { name: "   " }, cookie))).rejects.toBeInstanceOf(Invalid);
    const own = `/api/v1/users/${w.users[0]}/avatar?v=${"a".repeat(32)}.png`;
    expect(await (await authRequest(ctx, post("update-user", { image: own }, cookie)))[0].json()).toEqual({ image: own });
    expect(await (await authRequest(ctx, post("update-user", { image: null }, cookie)))[0].json()).toEqual({ image: null });
  });

  it("lets every other request through as it is", async () => {
    const req = post("sign-in/email", { email: "a@x.test", password: "p" });
    expect((await authRequest(ctx, req))[0]).toBe(req);
  });
});

describe("a member with restricted access and automations (A2, B3)", () => {
  it("is refused, on a board granted whole or by view", () => {
    const w = seed(5);
    const v = view(w.main);
    restrict(w, w.users[2], { [w.main.id]: null });
    restrict(w, w.users[3], { [w.main.id]: [v] });
    expect(() => fullAccess(ctx, w.main, person(w.users[0]))).not.toThrow();
    expect(() => fullAccess(ctx, w.main, actor({ type: "automation", user_id: w.users[3] }))).not.toThrow();
    expect(() => fullAccess(ctx, w.main, person(w.users[2]))).toThrow(Forbidden);
    expect(visibleViews(ctx, w.main, person(w.users[3]))).toEqual(new Set([v]));
    expect(() => fullAccess(ctx, w.main, person(w.users[3]))).toThrow(Forbidden);
    expect(() => fullAccess(ctx, w.main, actor({ type: "api", user_id: w.users[3] }))).toThrow(Forbidden);
  });

  it("masks the secrets of webhook steps, in branches too", () => {
    const steps = [
      { type: "send_webhook", url: "https://hooks.example/in/{Name}?token=abc&x=1", method: "POST", headers: { Authorization: "Bearer s3cret", "X-Team": "a" }, body: "{}" },
      { type: "branch", paths: [{ steps: [{ type: "send_webhook", url: "https://plain.example/hook", headers: [["X-Key", "k"]] }] }] },
      { type: "set_field", field_id: "f", value: "https://a.example/?q=kept" },
    ];
    const masked = maskSecrets(steps) as Record<string, any>[];
    expect(masked[0]).toEqual({ type: "send_webhook", url: "https://hooks.example/…", method: "POST", headers: { Authorization: MASK, "X-Team": MASK }, body: "{}" });
    expect(masked[1].paths[0].steps[0]).toEqual({ type: "send_webhook", url: "https://plain.example/…", headers: [["X-Key", MASK]] });
    expect(masked[2]).toEqual(steps[2]);
    expect(JSON.stringify(masked)).not.toContain("s3cret");
    expect(JSON.stringify(masked)).not.toContain("token=abc");
    expect((steps[0].headers as Record<string, string>).Authorization).toBe("Bearer s3cret"); // the stored steps do not change
  });

  it("masks a secret in the path, in the user part and in a custom body", () => {
    const steps = [
      { type: "send_webhook", url: "https://hooks.slack.com/services/T000/B000/XXXXSECRET", body_mode: "row" },
      { type: "send_webhook", url: "https://user:pa55@host.example/x", body_mode: "custom", body: "{\"token\": \"t0ken\"}" },
      { type: "send_webhook", url: "https://host.example/", body_mode: "custom", body: "" },
      { type: "send_webhook", url: "{Hook address}" },
    ];
    const masked = maskSecrets(steps) as Record<string, any>[];
    expect(masked[0].url).toBe("https://hooks.slack.com/…");
    expect(masked[1].url).toBe(`https://${MASK}@host.example/…`);
    expect(masked[1].body).toBe(MASK);
    expect(masked[2]).toEqual(steps[2]);
    expect(masked[3].url).toBe(MASK);
    for (const secret of ["XXXXSECRET", "pa55", "t0ken", "user:"]) expect(JSON.stringify(masked)).not.toContain(secret);
  });
});

describe("connections and a member with restricted access (B2)", () => {
  it("does not connect a column to a board the member cannot see", () => {
    const w = seed(3);
    restrict(w, w.users[3], { [w.main.id]: null });
    const cfg = { target_board_id: w.clients.id, two_way: false };
    expect(() => new FieldService(ctx, person(w.users[3])).create(w.main, "Hidden clients", "connection", cfg)).toThrow(/Target board not found/);
    expect(new FieldService(ctx, person(w.users[0])).create(w.main, "Clients 2", "connection", cfg).type).toBe("connection");
    // The system (a board copy) is not asked.
    expect(new FieldService(ctx, actor({ type: "system" })).create(w.main, "Clients 3", "connection", cfg).type).toBe("connection");
  });

  it("links and names only the rows the member may see", () => {
    const w = seed(3);
    const software = w.opts.industry[0].id;
    const v = view(w.clients, [{ field_id: w.cf.industry, op: "eq", value: software }]);
    restrict(w, w.users[3], { [w.main.id]: null, [w.clients.id]: [v] });
    const dan = person(w.users[3]);
    const gate = rowGate(ctx, w.clients, dan)!;
    const clients = db.all<{ id: string; board_id: string; data: Record<string, any>; deleted_at: null }>("row", 'SELECT * FROM "row" WHERE board_id = ?', w.clients.id);
    const seen = gate.allows(ctx, clients as never);
    const open = clients.find((r) => seen.has(r.id))!, hidden = clients.find((r) => !seen.has(r.id))!;
    expect(open && hidden).toBeTruthy();
    const t = fieldType(db.get<Field>("field", w.f.client)!) as ConnectionField;
    const write = (who: ReturnType<typeof person> | null) => ({ ctx, graph: new DataGraph(ctx), workspaceId: w.ws, sideEffects: [], actor: who });

    expect(t.resolveTargets([open.id], write(dan))).toEqual([open.id]);
    expect(t.resolveTargets([open.data[w.cf.name]], write(dan))).toEqual([open.id]);
    // A hidden row answers like a row that does not exist, by id and by title.
    expect(() => t.resolveTargets([hidden.id], write(dan))).toThrow(/not found/);
    expect(() => t.resolveTargets([hidden.data[w.cf.name]], write(dan))).toThrow(/No row titled/);
    expect(() => t.resolveTargets(["no such title"], write(dan))).toThrow(/No row titled/);
    // An unrestricted member and the system reach both.
    expect(t.resolveTargets([hidden.id, hidden.data[w.cf.name]], write(person(w.users[0])))).toEqual([hidden.id]);
    expect(t.resolveTargets([hidden.data[w.cf.name]], write(null))).toEqual([hidden.id]);

    // No grant for the target board at all: no row.
    restrict(w, w.users[2], { [w.main.id]: null });
    expect(() => t.resolveTargets([open.id], write(person(w.users[2])))).toThrow(/not found/);
  });
});

describe("a connected board on a public page (B4)", () => {
  it("holds only the name column and the columns that the page's columns read", () => {
    const linked = {
      id: "b2", workspace_id: "w", name: "Clients", kind: "board", color: "blue", icon: null, description: "internal", created_by: "u1", visibility: "workspace",
      folder_id: "f", summary: { x: 1 },
      fields: [
        { id: "n", name: "Name", type: "text", is_primary: true, config: {}, description: "d" },
        { id: "size", name: "Size", type: "number", is_primary: false, config: { decimals: 1 }, description: null },
        { id: "secret", name: "Margin", type: "number", is_primary: false, config: {}, description: "do not share" },
        { id: "docs", name: "Docs", type: "files", is_primary: false, config: { storage: { connection_id: "c", folder: "/Finance" } }, description: null },
      ],
    };
    const page = [
      { id: "c", type: "connection", config: { target_board_id: "b2" } },
      { id: "r", type: "reference", config: { connection_field_id: "c", target_field_id: "size" } },
      { id: "d", type: "reference", config: { connection_field_id: "c", target_field_id: "docs" } },
    ];
    const need = readColumns(page, linked.fields);
    expect([...need].sort()).toEqual(["docs", "size"]);
    const out = publicLinkedBoard(linked, need);
    expect(Object.keys(out).sort()).toEqual(["color", "fields", "icon", "id", "kind", "name", "workspace_id"]);
    expect(out.fields.map((f: { id: string }) => f.id)).toEqual(["n", "size", "docs"]);
    expect(out.fields.find((f: { id: string }) => f.id === "docs").config).toEqual({});
    expect(JSON.stringify(out)).not.toMatch(/Margin|do not share|Finance|internal|u1/);
  });
});

describe("the first account (B7)", () => {
  const account = (name: string) => {
    const id = uid();
    db.insert("user", { id, name, email: `${name}@x.test`, emailVerified: 1, createdAt: T0, updatedAt: T0 });
    return { id, name };
  };

  it("gets a workspace and runs the installation; a later account without a workspace gets nothing", () => {
    const owner = account("owner");
    expect(db.tx(() => ensureMembership(ctx, owner))).toBe(true);
    expect(isSuperadmin(ctx, owner.id)).toBe(true);
    expect(db.value<number>("SELECT count(*) FROM workspace")).toBe(1);

    // The owner deletes the last workspace. An ordinary account whose settings row exists (not onboarded) opens the app.
    db.run("DELETE FROM workspace_member");
    db.run("DELETE FROM workspace");
    const member = account("member");
    ensureUserSetting(ctx, member.id);
    expect(db.tx(() => ensureMembership(ctx, member))).toBe(true);
    expect(isSuperadmin(ctx, member.id)).toBe(false);
    expect(db.value<number>("SELECT count(*) FROM workspace")).toBe(0);
    // The row existed, so the insert did nothing: the UPDATE marks it, and the rule does not run again.
    expect(db.value<number>("SELECT onboarded FROM user_setting WHERE user_id = ?", member.id)).toBe(1);
    expect(db.tx(() => ensureMembership(ctx, member))).toBe(false);
  });

  it("still makes the first account of an installation that has no superadmin", () => {
    const a = account("a");
    ensureUserSetting(ctx, a.id);
    db.tx(() => ensureMembership(ctx, a));
    expect(isSuperadmin(ctx, a.id)).toBe(true);
    expect(db.value<number>("SELECT onboarded FROM user_setting WHERE user_id = ?", a.id)).toBe(1);
  });
});

describe("public links of a deleted account (B8)", () => {
  it("go with a restricted member, and pass to the superadmin otherwise", () => {
    const w = seed(2);
    const v = view(w.main);
    setSuperadmin(ctx, w.users[0], true);
    restrict(w, w.users[3], { [w.main.id]: [v] });
    const link = (by: string) => {
      const id = uid();
      db.insert("public_link", { id, workspace_id: w.ws, token: `tok${id}`, kind: "view", board_id: w.main.id, view_id: v, created_by: by, created_at: T0, updated_at: T0 });
      return id;
    };
    const restricted = link(w.users[3]), plain = link(w.users[2]);
    const by = { id: w.users[0], name: "Ana", email: "ana0@x.test" };
    expect(deletionPlan(ctx, w.users[3], { by: by.id })[0]).toMatchObject({ links: 0, made_admin: false });
    expect(deletionPlan(ctx, w.users[2], { by: by.id })[0]).toMatchObject({ links: 1, made_admin: true });
    db.tx(() => deleteUser(ctx, w.users[3], by));
    db.tx(() => deleteUser(ctx, w.users[2], by));
    expect(db.value("SELECT 1 FROM public_link WHERE id = ?", restricted)).toBeUndefined();
    expect(db.value<string>("SELECT created_by FROM public_link WHERE id = ?", plain)).toBe(by.id);
  });
});

describe("invite emails (B6)", () => {
  const mailOn = () => Object.assign(ctx.env, { MAIL_FROM: "app@x.test", EMAIL: {} });
  const workspace = (w: World) => db.get<Workspace>("workspace", w.ws)!;
  const queued = () => db.value<number>("SELECT count(*) FROM job WHERE kind = 'send_email'")!;

  it("are limited per address, per inviter and per customer, and the limit is kept", async () => {
    const w = seed(1);
    mailOn();
    Object.assign(ctx.tenant, { origin: "https://acme.example" });
    const ana = { id: w.users[0], name: "Ana", email: "ana0@x.test" };
    for (let i = 0; i < INVITE_SEND.address[0]; i++) await sendInvite(ctx, workspace(w), "New@X.test", "member", ana);
    expect(queued()).toBe(INVITE_SEND.address[0]);
    await expect(sendInvite(ctx, workspace(w), "new@x.test", "member", ana)).rejects.toBeInstanceOf(RateLimited);
    expect(db.value<number>("SELECT count(*) FROM invite")).toBe(1);

    for (let i = INVITE_SEND.address[0]; i < INVITE_SEND.inviter[0]; i++) await sendInvite(ctx, workspace(w), `p${i}@x.test`, "member", ana);
    await expect(sendInvite(ctx, workspace(w), "one-more@x.test", "member", ana)).rejects.toBeInstanceOf(RateLimited);
    expect(queued()).toBe(INVITE_SEND.inviter[0]);
    // Another inviter still sends, until the customer's limit.
    const ben = { id: w.users[1], name: "Ben", email: "ben1@x.test" };
    await sendInvite(ctx, workspace(w), "from-ben@x.test", "member", ben);
    expect(queued()).toBe(INVITE_SEND.inviter[0] + 1);
    expect(Object.keys(db.meta<Record<string, number>>(KEPT_META)!)).toContain("invite-send:all");
  });

  it("stop at the cap of pending invites, but a pending address still gets a new link", async () => {
    const w = seed(1);
    mailOn();
    Object.assign(ctx.tenant, { origin: "https://acme.example" });
    for (let i = 0; i < MAX_PENDING_INVITES; i++) {
      db.insert("invite", { id: uid(), workspace_id: w.ws, email: `q${i}@x.test`, role: "member", no_access: false, token_hash: `h${i}`, invited_by: w.users[0],
        expires_at: "2999-01-01T00:00:00.000Z", accepted_at: null, created_at: T0, updated_at: T0 });
    }
    const ana = { id: w.users[0], name: "Ana", email: "ana0@x.test" };
    await expect(sendInvite(ctx, workspace(w), "extra@x.test", "member", ana)).rejects.toThrow(/invites that wait/);
    expect(queued()).toBe(0);
    expect((await sendInvite(ctx, workspace(w), "q5@x.test", "viewer", ana)).role).toBe("viewer");
    await expect(sendInvite(ctx, workspace(w), `${"a".repeat(260)}@x.test`, "member", ana)).rejects.toBeInstanceOf(Invalid);
  });
});
