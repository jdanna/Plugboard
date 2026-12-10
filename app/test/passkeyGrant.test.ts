/** The rules around passkeys and TOTP codes that the app adds to Better Auth (both editions): the grant before a passkey
 *  is added (src/auth/passkeyGrant.ts, `POST /me/passkey-grant`), the one-time use of a TOTP code (src/auth/totp.ts),
 *  the password that two-step verification needs (src/api/app.ts `authRequest`), and an owner's reset that also removes the passkeys (`DELETE /instance/users/:id/two-factor`). */
import { createOTP } from "@better-auth/utils/otp";
import { symmetricEncrypt } from "better-auth/crypto";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type HonoEnv, authRequest } from "../src/api/app";
import { sessionCookieValue } from "../src/api/deps";
import * as instance from "../src/api/routes/instance";
import * as workspaces from "../src/api/routes/workspaces";
import { PASSWORD_REQUIRED, createUser, hasPassword, makeAuth, type Auth } from "../src/auth/auth";
import {
  GRANTS_KEY, GRANT_SECONDS, PASSKEY_GRANT_REQUIRED, giveGrant, grantOf, passkeyGate, registrationStep, restoreGrant, takeGrant,
} from "../src/auth/passkeyGrant";
import { TOTP_CODE_USED, TOTP_STEPS_KEY, hotp, matchStep, noteStep, stepAt, stepUsed } from "../src/auth/totp";
import { Ctx } from "../src/ctx";
import type { Db } from "../src/db/sql";
import type { Env, TenantInfo } from "../src/env";
import type { TenantDO } from "../src/tenant";
import { limiter } from "../src/services/ratelimit";
import { ServiceError } from "../src/services/errors";
import { memoryDb } from "./sqlite";

const ORIGIN = "https://acme.plugboard.cc";
const SECRET = "s".repeat(64);
const TOTP_SECRET = "abcdefghijklmnopqrstuvwxyz012345";
const T0 = Date.UTC(2026, 11, 10, 12, 0, 10);
const AT = new Date(T0).toISOString();

interface World { db: Db; auth: Auth; ctx: Ctx }

function world(): World {
  const db = memoryDb();
  db.setMeta("secret", SECRET);
  const env = { MODE: "dev", APP_DOMAIN: "plugboard.cc" } as Env;
  const auth = makeAuth({ db, env, origin: ORIGIN, secret: SECRET });
  const owner = { auth: () => auth, background: () => {} } as unknown as TenantDO;
  const ctx = new Ctx(db, env, { id: "t1", slug: "acme", status: "active", origin: ORIGIN } as TenantInfo, owner);
  return { db, auth, ctx };
}

/** A session of the person; returns its id and the cookie header. */
function session(w: World, userId: string): { id: string; cookie: string } {
  const id = `s-${Math.random().toString(36).slice(2)}`, token = `tok-${id}`;
  const now = new Date().toISOString(), later = new Date(Date.now() + 86_400_000).toISOString();
  w.db.run("INSERT INTO session (id, expiresAt, token, createdAt, updatedAt, userId) VALUES (?, ?, ?, ?, ?, ?)", id, later, token, now, now, userId);
  return { id, cookie: `better-auth.session_token=${sessionCookieValue(w.ctx, token)}` };
}

/** Turn TOTP on for the person, with TOTP_SECRET sealed as Better Auth seals it. */
async function totpOn(w: World, userId: string): Promise<void> {
  const sealed = await symmetricEncrypt({ key: (await w.auth.$context).secretConfig, data: TOTP_SECRET });
  w.db.run("INSERT INTO twoFactor (id, secret, backupCodes, userId, verified) VALUES (?, ?, 'x', ?, 1)", `tf-${userId}`, sealed, userId);
  w.db.run('UPDATE "user" SET twoFactorEnabled = 1 WHERE id = ?', userId);
}

/** A person without a password (sign-in links only). */
function linkOnly(w: World, id: string, opts: { owner?: boolean } = {}): string {
  const now = new Date().toISOString();
  w.db.run(`INSERT INTO "user" (id, name, email, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?)`, id, id, `${id}@example.com`, now, now);
  w.db.run("INSERT INTO user_setting (user_id, superadmin, updated_at) VALUES (?, ?, ?)", id, opts.owner ? 1 : 0, now);
  return id;
}

async function withPassword(w: World, email: string, opts: { owner?: boolean } = {}): Promise<string> {
  const u = await createUser(w.auth, email, email.split("@")[0], "correct horse");
  w.db.run("INSERT INTO user_setting (user_id, superadmin, updated_at) VALUES (?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET superadmin = excluded.superadmin",
    u.id, opts.owner ? 1 : 0, new Date().toISOString());
  return u.id;
}

/** The app's routes of the person's own account and of the owners, on the world's object. */
function app(w: World): Hono<HonoEnv> {
  const api = new Hono<HonoEnv>();
  api.onError((err, c) => {
    if (err instanceof ServiceError) return c.json({ detail: err.message, code: err.answerCode }, err.status as 400);
    if ((err as { status?: number }).status === 422) return c.json({ detail: err.message }, 422);
    throw err;
  });
  api.use("*", async (c, next) => {
    c.set("ctx", w.ctx);
    await next();
  });
  api.route("/api/v1", workspaces.router);
  api.route("/api/v1", instance.router);
  return api;
}

const post = (cookie: string, body: unknown) => ({
  method: "POST", headers: { cookie, origin: ORIGIN, "content-type": "application/json" }, body: JSON.stringify(body),
});
const grantCall = (w: World, cookie: string, body: unknown) => app(w).request(`${ORIGIN}/api/v1/me/passkey-grant`, post(cookie, body));

/** What `passkeyGate` does with a request: "pass", "refused", or (for a verification) the function that settles it. */
function gate(w: World, method: string, path: string, cookie: string): "pass" | "refused" | ((res: Response) => void) {
  try {
    return passkeyGate(w.ctx, new Request(`${ORIGIN}${path}`, { method, headers: { cookie } })) ?? "pass";
  } catch (e) {
    expect((e as ServiceError).status).toBe(403);
    expect((e as ServiceError).answerCode).toBe(PASSKEY_GRANT_REQUIRED);
    return "refused";
  }
}

beforeEach(() => limiter.reset());
afterEach(() => vi.useRealTimers());

describe("the grant to add a passkey", () => {
  it("is bound to one session, ends after 5 minutes, and is used once", () => {
    const { db } = world();
    const end = giveGrant(db, "s1", T0);
    expect(end).toBe(T0 + GRANT_SECONDS * 1000);
    expect(grantOf(db, "s1", T0 + 1000)).toBe(end);
    expect(grantOf(db, "s2", T0 + 1000)).toBeNull();
    expect(grantOf(db, "s1", end)).toBeNull();
    expect(takeGrant(db, "s1", T0 + 1000)).toBe(end);
    expect(takeGrant(db, "s1", T0 + 2000)).toBeNull();
    // A failed registration gives it back while it is still valid.
    restoreGrant(db, "s1", end, T0 + 3000);
    expect(grantOf(db, "s1", T0 + 4000)).toBe(end);
    restoreGrant(db, "s2", T0 + 10, T0 + 20);
    expect(grantOf(db, "s2", T0 + 5)).toBeNull();
  });

  it("forgets grants that ended when it keeps a new one", () => {
    const { db } = world();
    giveGrant(db, "old", T0);
    giveGrant(db, "new", T0 + GRANT_SECONDS * 1000 + 1);
    expect(Object.keys(db.meta<Record<string, number>>(GRANTS_KEY)!)).toEqual(["new"]);
    takeGrant(db, "new", T0 + GRANT_SECONDS * 1000 + 2);
    expect(db.meta(GRANTS_KEY)).toBeUndefined();
  });

  it("knows both steps of a registration in every form of the path", () => {
    for (const p of ["/api/auth/passkey/generate-register-options", "/api/auth/passkey/generate-register-options/", "/api/auth/PASSKEY/Generate-Register-Options",
      "/api/auth/passkey%2Fgenerate-register-options", "/api/auth/%70asskey/generate-register-options"]) {
      expect(registrationStep(p), p).toBe("options");
    }
    for (const p of ["/api/auth/passkey/verify-registration", "/api/auth/passkey/verify-registration//", "/api/auth/Passkey/Verify-Registration",
      "/api/auth/passkey/verify%2Dregistration"]) {
      expect(registrationStep(p), p).toBe("verify");
    }
    for (const p of ["/api/auth/passkey/generate-authenticate-options", "/api/auth/passkey/verify-authentication", "/api/auth/passkey/list-user-passkeys",
      "/api/auth/passkey/delete-passkey", "/api/auth/passkey/update-passkey"]) {
      expect(registrationStep(p), p).toBeNull();
    }
  });

  it("refuses a registration without a grant of the same session, and takes the grant once", async () => {
    const w = world();
    const id = await withPassword(w, "ann@example.com");
    const a = session(w, id), b = session(w, id);
    for (const [m, p] of [["GET", "/api/auth/passkey/generate-register-options"], ["GET", "/api/auth/PASSKEY/generate-register-options/"],
      ["POST", "/api/auth/passkey/verify-registration"], ["POST", "/api/auth/passkey%2Fverify-registration"], ["HEAD", "/api/auth/passkey/generate-register-options"]]) {
      expect(gate(w, m, p, a.cookie), `${m} ${p}`).toBe("refused");
    }
    expect(gate(w, "GET", "/api/auth/passkey/generate-register-options", "")).toBe("refused");
    giveGrant(w.db, a.id);
    // Another session of the same person has no grant.
    expect(gate(w, "GET", "/api/auth/passkey/generate-register-options", b.cookie)).toBe("refused");
    expect(gate(w, "GET", "/api/auth/passkey/generate-register-options", a.cookie)).toBe("pass");
    // Other passkey requests need no grant.
    expect(gate(w, "POST", "/api/auth/passkey/verify-authentication", "")).toBe("pass");
    // A refused registration gives the grant back; an accepted one uses it up.
    const failed = gate(w, "POST", "/api/auth/passkey/verify-registration", a.cookie) as (r: Response) => void;
    expect(typeof failed).toBe("function");
    failed(new Response(null, { status: 400 }));
    const accepted = gate(w, "POST", "/api/auth/passkey/verify-registration", a.cookie) as (r: Response) => void;
    accepted(new Response("{}", { status: 200 }));
    expect(gate(w, "POST", "/api/auth/passkey/verify-registration", a.cookie)).toBe("refused");
    expect(gate(w, "GET", "/api/auth/passkey/generate-register-options", a.cookie)).toBe("refused");
  });

  it("is given for the right password only, to the session that asked", async () => {
    // The clock is fixed from the start: the rate limit's bucket must not see the time go back.
    vi.useFakeTimers({ now: T0, toFake: ["Date"] });
    const w = world();
    const id = await withPassword(w, "ann@example.com");
    const a = session(w, id), b = session(w, id);
    const wrong = await grantCall(w, a.cookie, { password: "wrong password" });
    expect(wrong.status).toBe(422);
    expect(((await wrong.json()) as { code: string }).code).toBe("INVALID_PASSWORD");
    expect(grantOf(w.db, a.id)).toBeNull();
    // A TOTP code does not replace the password.
    await totpOn(w, id);
    const code = await createOTP(TOTP_SECRET).totp();
    expect((await grantCall(w, a.cookie, { code })).status).toBe(422);
    expect(grantOf(w.db, a.id)).toBeNull();
    const ok = await grantCall(w, a.cookie, { password: "correct horse" });
    expect(ok.status).toBe(200);
    expect(Object.keys((await ok.json()) as object)).toEqual(["expires_at"]);
    expect(grantOf(w.db, a.id)).not.toBeNull();
    expect(grantOf(w.db, b.id)).toBeNull();
  });

  it("refuses a person without a password, also one with TOTP on (an old setup), and counts no try", async () => {
    const w = world();
    const id = linkOnly(w, "lee");
    const s = session(w, id);
    const refused = async (body: unknown) => {
      const res = await grantCall(w, s.cookie, body);
      expect(res.status).toBe(409);
      expect(((await res.json()) as { code: string }).code).toBe(PASSWORD_REQUIRED);
    };
    await refused({ password: "anything" });
    await refused({});
    await totpOn(w, id);
    vi.useFakeTimers({ now: T0, toFake: ["Date"] });
    // A current TOTP code is no proof.
    const code = hotp(TOTP_SECRET, stepAt(T0));
    for (let i = 0; i < 6; i++) await refused({ code });
    expect(grantOf(w.db, s.id)).toBeNull();
    // The code was not used up: the refusal came before any check of it.
    expect(stepUsed(w.db, id, stepAt(T0))).toBe(false);
  });

  it("limits the tries of a person", async () => {
    const w = world();
    const id = await withPassword(w, "ann@example.com");
    const s = session(w, id);
    for (let i = 0; i < 5; i++) expect((await grantCall(w, s.cookie, { password: "wrong password" })).status).toBe(422);
    expect((await grantCall(w, s.cookie, { password: "correct horse" })).status).toBe(429);
  });

  it("refuses an API key", async () => {
    const w = world();
    const id = await withPassword(w, "ann@example.com");
    const res = await app(w).request(`${ORIGIN}/api/v1/me/passkey-grant`, {
      method: "POST", headers: { authorization: "Bearer nope", "content-type": "application/json" }, body: JSON.stringify({ password: "correct horse" }),
    });
    expect(res.status).toBe(401);
    expect(id).toBeTruthy();
  });
});

describe("two-step verification needs a password", () => {
  const authPost = (path: string, cookie: string, body: unknown) => new Request(`${ORIGIN}${path}`, {
    method: "POST", headers: { cookie, origin: ORIGIN, "content-type": "application/json" }, body: JSON.stringify(body),
  });

  it("refuses the setup of a person without a password in every form of the path", async () => {
    const w = world();
    const s = session(w, linkOnly(w, "lee"));
    for (const p of ["/api/auth/two-factor/enable", "/api/auth/two-factor/enable/", "/api/auth/Two-Factor/ENABLE", "/api/auth/two-factor%2Fenable",
      "/api/auth/two-factor/%65nable", "/api/auth/two-factor/enable//"]) {
      await expect(authRequest(w.ctx, authPost(p, s.cookie, {})), p).rejects.toMatchObject({ status: 409, answerCode: PASSWORD_REQUIRED });
    }
    // Other requests of the person go through.
    const [req] = await authRequest(w.ctx, authPost("/api/auth/two-factor/disable", s.cookie, {}));
    expect(req).toBeInstanceOf(Request);
  });

  it("lets a person with a password start the setup", async () => {
    const w = world();
    const s = session(w, await withPassword(w, "ann@example.com"));
    const [req] = await authRequest(w.ctx, authPost("/api/auth/two-factor/enable", s.cookie, { password: "correct horse" }));
    expect(req).toBeInstanceOf(Request);
    expect(hasPassword(w.db, (w.db.value<string>('SELECT id FROM "user" WHERE email = ?', "ann@example.com"))!)).toBe(true);
  });

  it("is refused by Better Auth too, without the app's check", async () => {
    const w = world();
    const s = session(w, linkOnly(w, "lee"));
    const res = await w.auth.handler(authPost("/api/auth/two-factor/enable", s.cookie, {}));
    expect(res.status).toBe(400);
    expect(w.db.value("SELECT count(*) FROM twoFactor")).toBe(0);
  });

  it("keeps the password while TOTP is on", async () => {
    const w = world();
    const id = await withPassword(w, "ann@example.com");
    w.db.run("INSERT INTO account (id, accountId, providerId, userId, createdAt, updatedAt) VALUES ('gh', '123', 'github', ?, ?, ?)", id, AT, AT);
    const credential = w.db.value<string>("SELECT id FROM account WHERE userId = ? AND providerId = 'credential'", id)!;
    const s = session(w, id);
    const unlink = (body: unknown) => authRequest(w.ctx, authPost("/api/auth/unlink-account", s.cookie, body));
    // TOTP off: the removal goes to Better Auth.
    expect((await unlink({ accountId: credential }))[0]).toBeInstanceOf(Request);
    await totpOn(w, id);
    for (const p of ["/api/auth/unlink-account", "/api/auth/Unlink-Account/"]) {
      await expect(authRequest(w.ctx, authPost(p, s.cookie, { accountId: credential })), p).rejects.toMatchObject({ status: 409, answerCode: "totp_on" });
    }
    await expect(unlink({ providerId: "credential" })).rejects.toMatchObject({ status: 409 });
    // The social account can go.
    const [req] = await unlink({ accountId: "gh" });
    expect(await req.json()).toEqual({ accountId: "gh" });
  });
});

describe("a TOTP code works once", () => {
  it("computes the codes as Better Auth does", async () => {
    vi.useFakeTimers({ now: T0, toFake: ["Date"] });
    const otp = createOTP(TOTP_SECRET);
    expect(hotp(TOTP_SECRET, stepAt(T0))).toBe(await otp.totp());
    for (const s of [0, 1, 59, 123456789]) expect(hotp(TOTP_SECRET, s)).toBe(await otp.hotp(s));
    const step = stepAt(T0);
    expect(matchStep(TOTP_SECRET, hotp(TOTP_SECRET, step - 1), T0)).toBe(step - 1);
    expect(matchStep(TOTP_SECRET, hotp(TOTP_SECRET, step + 1), T0)).toBe(step + 1);
    expect(matchStep(TOTP_SECRET, hotp(TOTP_SECRET, step - 2), T0)).toBeNull();
    expect(matchStep(TOTP_SECRET, "12345", T0)).toBeNull();
  });

  it("keeps the last step of each person and forgets old ones", () => {
    const { db } = world();
    const step = stepAt(T0);
    noteStep(db, "u1", step, T0);
    expect(stepUsed(db, "u1", step)).toBe(true);
    expect(stepUsed(db, "u1", step - 1)).toBe(true);
    expect(stepUsed(db, "u1", step + 1)).toBe(false);
    expect(stepUsed(db, "u2", step)).toBe(false);
    noteStep(db, "u2", step + 10, T0 + 300_000);
    expect(Object.keys(db.meta<Record<string, number>>(TOTP_STEPS_KEY)!)).toEqual(["u2"]);
  });

  it("refuses a sign-in code that was accepted before, and lets the next code through", async () => {
    const w = world();
    const id = await withPassword(w, "ann@example.com");
    await totpOn(w, id);
    vi.useFakeTimers({ now: T0, toFake: ["Date"] });
    // A password sign-in that waits for its second step: the signed `two_factor` cookie names a verification row.
    w.db.run("INSERT INTO verification (id, identifier, value, expiresAt, createdAt, updatedAt) VALUES ('v1', 'challenge-1', ?, ?, ?, ?)",
      id, new Date(T0 + 600_000).toISOString(), new Date(T0).toISOString(), new Date(T0).toISOString());
    const cookie = `better-auth.two_factor=${sessionCookieValue(w.ctx, "challenge-1")}`;
    const verify = (code: string) => authRequest(w.ctx, new Request(`${ORIGIN}/api/auth/two-factor/verify-totp`, {
      method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ code, trustDevice: true }),
    }));
    const code = hotp(TOTP_SECRET, stepAt(T0));
    const [req] = await verify(code);
    expect(await req.json()).toEqual({ code });
    // The step is kept before Better Auth runs, so a second request with the same code is refused.
    expect(stepUsed(w.db, id, stepAt(T0))).toBe(true);
    await expect(verify(code)).rejects.toMatchObject({ status: 401, answerCode: TOTP_CODE_USED });
    // The code of the step before is refused too; the code of the next step goes to Better Auth.
    await expect(verify(hotp(TOTP_SECRET, stepAt(T0) - 1))).rejects.toMatchObject({ answerCode: TOTP_CODE_USED });
    const [next] = await verify(hotp(TOTP_SECRET, stepAt(T0) + 1));
    expect(next).toBeInstanceOf(Request);
    expect(stepUsed(w.db, id, stepAt(T0) + 1)).toBe(true);
    // A wrong code is Better Auth's to refuse: nothing is kept for it.
    const before = w.db.meta(TOTP_STEPS_KEY);
    await verify("999999" === code ? "888888" : "999999");
    expect(w.db.meta(TOTP_STEPS_KEY)).toEqual(before);
  });

  it("checks the code of the person who is signed in during the setup too", async () => {
    const w = world();
    const id = await withPassword(w, "ann@example.com");
    await totpOn(w, id);
    vi.useFakeTimers({ now: T0, toFake: ["Date"] });
    const s = session(w, id);
    const code = hotp(TOTP_SECRET, stepAt(T0));
    const call = () => authRequest(w.ctx, new Request(`${ORIGIN}/api/auth/two-factor/verify-totp`, {
      method: "POST", headers: { cookie: s.cookie, "content-type": "application/json" }, body: JSON.stringify({ code }),
    }));
    await call();
    await expect(call()).rejects.toMatchObject({ answerCode: TOTP_CODE_USED });
  });
});

describe("an owner's reset of a person's second steps", () => {
  async function setUp() {
    const w = world();
    const owner = await withPassword(w, "owner@example.com", { owner: true });
    const ann = await withPassword(w, "ann@example.com");
    await totpOn(w, ann);
    for (const k of ["pk1", "pk2"]) {
      w.db.run(`INSERT INTO passkey (id, name, publicKey, userId, credentialID, counter, deviceType, backedUp) VALUES (?, ?, 'pub', ?, ?, 0, 'singleDevice', 0)`, k, k, ann, `c-${k}`);
    }
    return { w, owner, ann, s: session(w, owner), annSession: session(w, ann) };
  }

  it("turns TOTP off, removes the passkeys and signs the person out", async () => {
    const { w, ann, s } = await setUp();
    const list = await app(w).request(`${ORIGIN}/api/v1/instance/users`, { headers: { cookie: s.cookie } });
    const rows = (await list.json()) as { id: string; two_factor: boolean; passkeys: number }[];
    expect(rows.find((r) => r.id === ann)).toMatchObject({ two_factor: true, passkeys: 2 });
    const res = await app(w).request(`${ORIGIN}/api/v1/instance/users/${ann}/two-factor`, { method: "DELETE", headers: { cookie: s.cookie, origin: ORIGIN } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, passkeys_removed: 2 });
    expect(w.db.value("SELECT count(*) FROM passkey WHERE userId = ?", ann)).toBe(0);
    expect(w.db.value("SELECT count(*) FROM twoFactor WHERE userId = ?", ann)).toBe(0);
    expect(w.db.value("SELECT count(*) FROM session WHERE userId = ?", ann)).toBe(0);
    expect(w.db.value('SELECT twoFactorEnabled FROM "user" WHERE id = ?', ann)).toBe(0);
    const event = w.db.raw<{ action: string; detail: string }>("SELECT action, detail FROM audit_event WHERE action = 'user.totp_reset'")[0];
    expect(JSON.parse(event.detail)).toEqual({ passkeys_removed: 2 });
  });

  it("removes the passkeys of a person without TOTP, and refuses a person with neither", async () => {
    const { w, ann, s } = await setUp();
    w.db.run("DELETE FROM twoFactor");
    w.db.run('UPDATE "user" SET twoFactorEnabled = 0');
    const del = () => app(w).request(`${ORIGIN}/api/v1/instance/users/${ann}/two-factor`, { method: "DELETE", headers: { cookie: s.cookie, origin: ORIGIN } });
    expect(await (await del()).json()).toEqual({ ok: true, passkeys_removed: 2 });
    expect((await del()).status).toBe(422);
  });
});
