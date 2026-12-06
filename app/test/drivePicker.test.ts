/** Google Drive with the scope `drive.file`, and the file picker (src/integrations/gdrive, picker.ts, imports.ts,
 *  src/worker.ts): what a sign-in asks for, what a connection may write, the record of limited access, a folder the
 *  connection cannot see, who gets a token for the picker, records chosen by id, an import of chosen files, and the
 *  page's Content-Security-Policy. Google is a stubbed `fetch`. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Ctx } from "../src/ctx";
import type { Db } from "../src/db/sql";
import { type OAuthApps, edition } from "../src/edition";
import type { Env } from "../src/env";
import * as connections from "../src/integrations/connections";
import * as crypto from "../src/integrations/crypto";
import { FULL_READ_SCOPE, FULL_SCOPE, type GoogleDrive, LIMITED_HELP, SCOPE } from "../src/integrations/gdrive";
import { Api } from "../src/integrations/http";
import * as imports from "../src/integrations/imports";
import * as picker from "../src/integrations/picker";
import "../src/integrations/providers";
import { PROVIDERS } from "../src/integrations/registry";
import type { ExternalRecord, IntegrationConnection } from "../src/models";
import { actor } from "../src/services/actor";
import type { TenantDO } from "../src/tenant";
import { spaCsp } from "../src/worker";
import { memoryDb } from "./sqlite";

let db: Db;
let env: Partial<Env>;
const T0 = "2026-01-01T00:00:00.000Z";
const owner = { background: () => undefined, secret: () => "owner-secret-for-tests-0123456789" } as unknown as TenantDO;
const ctx = () => new Ctx(db, env as Env, { id: "t1", slug: "t", origin: "https://t.example", status: "active" }, owner);
const USER = "00000000-0000-4000-8000-000000000001";
const MEMBER = "00000000-0000-4000-8000-000000000005";
const WS = "00000000-0000-4000-8000-000000000002";
const CONN = "00000000-0000-4000-8000-000000000003";
const admin = actor({ type: "user", user_id: USER, label: "Ana" });
const member = actor({ type: "user", user_id: MEMBER, label: "Sam" });
const drive = () => PROVIDERS.get("gdrive") as GoogleDrive;
const conn = () => db.get<IntegrationConnection>("integration_connection", CONN)!;
const soon = () => Math.floor(Date.now() / 1000) + 3600;

async function addConnection(scope: string | null, values: Partial<IntegrationConnection> = {}): Promise<IntegrationConnection> {
  db.insert("integration_connection", { id: CONN, workspace_id: WS, provider: "gdrive", name: "Drive", status: "connected",
    credentials: await crypto.seal(ctx(), { client_secret: "shh" }),
    tokens: await crypto.seal(ctx(), { access_token: "at", refresh_token: "rt", expires_at: soon(), ...(scope ? { scope } : {}) }),
    account_id: "acct", account_name: "ana@example.com", settings: { client_id: "cid.apps.googleusercontent.com", usable_by: "members" }, cursor: { page: "1" },
    webhook_token: "ih_x", created_at: T0, updated_at: T0, ...values });
  return conn();
}

type Call = { url: URL; method: string; body: string };
let calls: Call[];

/** Stubs `fetch`: `answer(call)` gives Google's answer, as JSON (or a Response). */
function google(answer: (call: Call) => unknown): void {
  calls = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit = {}) => {
    const call = { url: new URL(String(url)), method: String(init.method ?? "GET"), body: typeof init.body === "string" ? init.body : "" };
    calls.push(call);
    const out = answer(call);
    return out instanceof Response ? out : Response.json(out);
  }));
}

const file = (id: string, name: string, extra: Record<string, unknown> = {}) => ({ id, name, mimeType: "application/pdf", size: "10",
  modifiedTime: "2026-01-02T00:00:00Z", parents: ["unseen-folder"], version: "1", ...extra });

/** Drive as a limited connection sees it: `visible` files by id, no folder but My Drive's own. */
function limitedDrive(visible: Record<string, unknown>[]): void {
  google(({ url, method }) => {
    const path = url.pathname.replace("/drive/v3", "");
    if (url.pathname.startsWith("/upload/")) return {}; // no upload session
    if (path === "/files/root") return { id: "root-id" };
    if (path === "/files" && method === "GET") {
      const q = url.searchParams.get("q") ?? "";
      if (q.includes("mimeType = 'application/vnd.google-apps.folder'")) return { files: [] };
      return { files: q.includes("in parents") ? [] : visible };
    }
    if (path === "/files" && method === "POST") return { id: "made-folder" };
    const found = visible.find((f) => path === `/files/${f.id}`);
    return found ?? Response.json({ error: { code: 404, errors: [{ reason: "notFound" }], message: "File not found" } }, { status: 404 });
  });
}

beforeEach(() => {
  db = memoryDb();
  env = {};
  db.insert("user", { id: USER, name: "Ana", email: "ana@x.test", emailVerified: 1, createdAt: T0, updatedAt: T0 });
  db.insert("user", { id: MEMBER, name: "Sam", email: "sam@x.test", emailVerified: 1, createdAt: T0, updatedAt: T0 });
  db.insert("workspace", { id: WS, name: "W", created_at: T0, updated_at: T0 });
  db.insert("workspace_member", { id: "00000000-0000-4000-8000-000000000004", workspace_id: WS, user_id: USER, role: "admin", created_at: T0 });
  db.insert("workspace_member", { id: "00000000-0000-4000-8000-000000000006", workspace_id: WS, user_id: MEMBER, role: "member", created_at: T0 });
});

afterEach(() => {
  edition.oauthApps = undefined;
  vi.unstubAllGlobals();
});

describe("a Google Drive sign-in", () => {
  it("asks for drive.file only, also for a read-only connection", async () => {
    for (const readOnly of [false, true]) {
      db.run("DELETE FROM integration_connection");
      const c = await addConnection(null, { status: "pending", tokens: "", settings: { client_id: "cid", read_only: readOnly } });
      const url = new URL((await connections.authorizeUrl(ctx(), c, admin))!);
      expect(url.searchParams.get("scope")).toBe("https://www.googleapis.com/auth/drive.file");
      expect(url.searchParams.get("include_granted_scopes")).toBe("false");
      expect(url.searchParams.get("access_type")).toBe("offline");
    }
    expect(SCOPE).toBe("https://www.googleapis.com/auth/drive.file");
  });

  it("writes with drive.file or with all of Drive, not with the read-only scope", async () => {
    const access = async (scope: string | null) => {
      db.run("DELETE FROM integration_connection");
      const api = await Api.open(ctx(), await addConnection(scope), drive());
      const got = await drive().writeAccess(api);
      return got && [...got];
    };
    expect(await access(SCOPE)).toEqual(["file"]);
    expect(await access(FULL_SCOPE)).toEqual(["file"]);
    expect(await access(`openid ${SCOPE}`)).toEqual(["file"]);
    expect(await access(FULL_READ_SCOPE)).toEqual([]);
    expect(await access(null)).toBeNull();
  });

  it("keeps on the connection whether the access is limited, and serializes it for every member", async () => {
    const c = await addConnection(null, { status: "pending", tokens: "", account_id: null, account_name: null, cursor: {}, settings: { client_id: "cid", usable_by: "members" } });
    const state = new URL((await connections.authorizeUrl(ctx(), c, admin))!).searchParams.get("state")!;
    google(({ url }) => {
      if (url.hostname === "oauth2.googleapis.com") return { access_token: "new", refresh_token: "r", expires_in: 3600, scope: SCOPE };
      if (url.pathname.endsWith("/about")) return { user: { permissionId: "p1", emailAddress: "ana@example.com" } };
      if (url.pathname.endsWith("/changes/startPageToken")) return { startPageToken: "9" };
      return {};
    });
    await connections.complete(ctx(), state, "code", {}, admin);
    expect(conn().settings).toMatchObject({ limited: true, writable: ["file"] });
    expect(await connections.serialize(ctx(), conn(), { admin: false })).toMatchObject({ limited: true, picker: false });
    // The token request carried the code, and the sign-in asked nothing else of Drive that a limited token cannot do.
    expect(calls.map((x) => x.url.pathname)).toEqual(["/token", "/drive/v3/about", "/drive/v3/changes/startPageToken"]);
  });

  it("tells an earlier connection's access from its stored tokens, and keeps what it was granted", async () => {
    const limited = async (scope: string | null, settings: Record<string, unknown> = {}) => {
      db.run("DELETE FROM integration_connection");
      return connections.limited(ctx(), await addConnection(scope, { settings: { client_id: "cid", ...settings } }));
    };
    expect(await limited(FULL_SCOPE)).toBe(false);
    expect(await limited(FULL_READ_SCOPE)).toBe(false);
    expect(await limited(SCOPE)).toBe(true);
    expect(await limited(`${SCOPE} ${FULL_SCOPE}`)).toBe(false);
    expect(await limited(null)).toBe(false); // tokens that name no scope: an old connection, not limited
    expect(await limited(FULL_SCOPE, { limited: true })).toBe(true); // the record of the sign-in wins
    expect(drive().limitedAccess({})).toBeNull();
    // Another provider has no such limit.
    expect(PROVIDERS.get("dropbox")!.limitedAccess({ scope: SCOPE })).toBeNull();
  });
});

describe("a folder on a limited connection", () => {
  it("that Plugboard cannot see gives a clear error, not an empty list", async () => {
    limitedDrive([]);
    const api = await Api.open(ctx(), await addConnection(SCOPE), drive());
    await expect(drive().listRecords(api, "file", { folder: "/Clients/Acme" })).rejects.toThrow(LIMITED_HELP);
    await expect(drive().listRecords(api, "file", { folder: "/Clients/Acme" })).rejects.toThrow(/can't see a folder \/Clients\/Acme/);
  });

  it("on a connection with all of Drive keeps the plain error", async () => {
    limitedDrive([]);
    const api = await Api.open(ctx(), await addConnection(FULL_SCOPE), drive());
    await expect(drive().listRecords(api, "file", { folder: "/Clients" })).rejects.toThrow("My Drive has no folder /Clients");
  });

  it("every folder: one list of all the files the connection can see, also those in folders it cannot see", async () => {
    limitedDrive([file("f1", "a.pdf"), file("f2", "b.pdf")]);
    const api = await Api.open(ctx(), await addConnection(SCOPE), drive());
    const [recs, next] = await drive().listRecords(api, "file", { folder: "", recursive: true });
    expect(recs.map((r) => r.id)).toEqual(["f1", "f2"]);
    expect(next).toBeNull();
    const lists = calls.filter((x) => x.url.pathname === "/drive/v3/files");
    expect(lists).toHaveLength(1);
    expect(lists[0].url.searchParams.get("q")).not.toContain("in parents");
    // The path stops at the folder it cannot read.
    expect(recs[0].fields.path).toBe("/a.pdf");
  });

  it("an upload makes its own folder path when it finds none", async () => {
    limitedDrive([]);
    const api = await Api.open(ctx(), await addConnection(SCOPE, { settings: { client_id: "cid", upload_folder: "Plugboard/Uploads" } }), drive());
    // The upload itself needs a resumable session: stop after the folders are made.
    await expect(drive().upload(api, "file", new Blob(["x"]), "x.txt", "text/plain", 1)).rejects.toThrow(/didn't say where/);
    const made = calls.filter((x) => x.method === "POST" && x.url.pathname === "/drive/v3/files").map((x) => JSON.parse(x.body).name);
    expect(made).toEqual(["Plugboard", "Uploads"]);
  });

  it("My Drive's own folder that cannot be read falls back to its alias", async () => {
    google(({ url }) => (url.pathname.endsWith("/files/root")
      ? Response.json({ error: { code: 403, errors: [{ reason: "forbidden" }], message: "no" } }, { status: 403 }) : { files: [] }));
    const api = await Api.open(ctx(), await addConnection(SCOPE), drive());
    const [recs] = await drive().listRecords(api, "file", { folder: "", recursive: false });
    expect(recs).toEqual([]);
    expect(calls.at(-1)!.url.searchParams.get("q")).toContain("'root' in parents");
  });
});

describe("the values of the file picker", () => {
  const app = { client_id: "platform-cid", redirect_uri: "https://api.example/oauth/gdrive/callback", app_id: "111", api_key: "AIza-platform" };
  const apps = (a: typeof app | null): void => {
    edition.oauthApps = { app: () => a, token: async () => null, revoke: async () => undefined, account: () => undefined } as OAuthApps;
  };

  it("come from the connection's own fields", () => {
    const own = { settings: { client_id: "own-cid", app_id: "222", api_key: "AIza-own" } };
    expect(drive().pickerConfig(ctx(), own)).toEqual({ client_id: "own-cid", app_id: "222", api_key: "AIza-own" });
    expect(drive().pickerConfig(ctx(), { settings: { client_id: "own-cid", app_id: "222" } })).toBeNull();
    expect(drive().pickerConfig(ctx(), { settings: { client_id: "own-cid", api_key: "AIza-own" } })).toBeNull();
    expect(drive().pickerConfig(ctx(), { settings: { client_id: "own-cid", app_id: "not-a-number", api_key: "k" } })).toBeNull();
  });

  it("come from the Worker's variables only for a connection on the Worker's client", () => {
    env = { GDRIVE_CLIENT_ID: "env-cid", GDRIVE_CLIENT_SECRET: "s", GDRIVE_APP_ID: "333", GDRIVE_API_KEY: "AIza-env" };
    expect(drive().pickerConfig(ctx(), { settings: {} })).toEqual({ client_id: "env-cid", app_id: "333", api_key: "AIza-env" });
    // An own client belongs to another project: the Worker's project number is not its own.
    expect(drive().pickerConfig(ctx(), { settings: { client_id: "own-cid" } })).toBeNull();
    env = { GDRIVE_CLIENT_ID: "env-cid", GDRIVE_CLIENT_SECRET: "s" };
    expect(drive().pickerConfig(ctx(), { settings: {} })).toBeNull();
  });

  it("come from the server's app for a connection on it, whatever the connection holds", () => {
    apps(app);
    const onApp = { settings: { app: "platform", app_id: "999", api_key: "ignored" } };
    expect(drive().pickerConfig(ctx(), onApp)).toEqual({ client_id: "platform-cid", app_id: "111", api_key: "AIza-platform" });
    apps({ ...app, app_id: "" });
    expect(drive().pickerConfig(ctx(), onApp)).toBeNull();
    apps(null);
    expect(drive().pickerConfig(ctx(), onApp)).toBeNull();
  });

  it("the catalog hides the picker's fields behind the server's app", () => {
    const required = (d: Record<string, unknown>) => (d.credential_fields as { key: string; required?: boolean }[]).filter((f) => f.required).map((f) => f.key);
    expect(required(drive().describe({} as Env))).toEqual(["client_id", "client_secret"]);
    expect(required(drive().describe({} as Env, app))).toEqual([]);
    expect(drive().platformFields).toEqual(expect.arrayContaining(["app_id", "api_key"]));
  });
});

describe("the token for the file picker", () => {
  const own = { client_id: "cid", app_id: "222", api_key: "AIza-own", usable_by: "members" };

  it("goes to a member who may use a limited connection, with the picker's values", async () => {
    const c = await addConnection(SCOPE, { settings: own });
    google(() => ({}));
    const grant = await picker.pickerGrant(ctx(), c, member);
    expect(grant).toMatchObject({ access_token: "at", app_id: "222", api_key: "AIza-own", client_id: "cid" });
    expect(grant.expires_at).toBeGreaterThan(Date.now() / 1000 + picker.PICKER_TOKEN_SECONDS);
    expect(Object.keys(grant).sort()).toEqual(["access_token", "api_key", "app_id", "client_id", "expires_at"]);
    expect(calls).toEqual([]);
    expect(await connections.serialize(ctx(), c, { admin: false })).toMatchObject({ limited: true, picker: true });
  });

  it("is refreshed first when it ends soon", async () => {
    const c = await addConnection(SCOPE, { settings: own,
      tokens: await crypto.seal(ctx(), { access_token: "old", refresh_token: "rt", expires_at: Math.floor(Date.now() / 1000) + 120, scope: SCOPE }) });
    google(() => ({ access_token: "fresh", expires_in: 3600 }));
    const grant = await picker.pickerGrant(ctx(), c, admin);
    expect(grant.access_token).toBe("fresh");
    expect(calls.map((x) => x.url.hostname)).toEqual(["oauth2.googleapis.com"]);
    // The refresh keeps the scope, so the connection stays limited.
    expect((await crypto.unseal(ctx(), conn().tokens)).scope).toBe(SCOPE);
  });

  it("is refused for a connection that reads all of Drive: no picker, and name search stays", async () => {
    for (const scope of [FULL_SCOPE, FULL_READ_SCOPE, null]) {
      db.run("DELETE FROM integration_connection");
      const c = await addConnection(scope, { settings: own });
      await expect(picker.pickerGrant(ctx(), c, admin)).rejects.toMatchObject({ status: 403 });
      expect(await connections.serialize(ctx(), c, { admin: true })).toMatchObject({ limited: false, picker: false });
    }
    // The settings' record does not open it either: the tokens decide.
    db.run("DELETE FROM integration_connection");
    const c = await addConnection(FULL_SCOPE, { settings: { ...own, limited: true } });
    await expect(picker.pickerGrant(ctx(), c, admin)).rejects.toThrow(/reads the whole account/);
  });

  it("is refused for an API key, an automation, a member who may not use it, and a connection that is not ready", async () => {
    const c = await addConnection(SCOPE, { settings: own });
    await expect(picker.pickerGrant(ctx(), c, actor({ type: "api", user_id: USER, label: "key" }))).rejects.toMatchObject({ status: 403 });
    await expect(picker.pickerGrant(ctx(), c, actor({ type: "automation", label: "a" }))).rejects.toMatchObject({ status: 403 });
    await expect(picker.pickerGrant(ctx(), c, actor({ type: "user", user_id: "00000000-0000-4000-8000-00000000000f", label: "x" }))).rejects.toThrow();
    db.run("DELETE FROM integration_connection");
    const admins = await addConnection(SCOPE, { settings: { ...own, usable_by: "admins" } });
    await expect(picker.pickerGrant(ctx(), admins, member)).rejects.toThrow(/Only workspace admins/);
    expect((await picker.pickerGrant(ctx(), admins, admin)).access_token).toBe("at");
    db.run("DELETE FROM integration_connection");
    const stale = await addConnection(SCOPE, { settings: own, status: "needs_reauth" });
    await expect(picker.pickerGrant(ctx(), stale, admin)).rejects.toThrow(/needs reconnecting/);
    expect(await connections.serialize(ctx(), stale, { admin: true })).toMatchObject({ limited: true, picker: false });
    db.run("DELETE FROM integration_connection");
    const bare = await addConnection(SCOPE, { settings: { client_id: "cid", usable_by: "members" } });
    await expect(picker.pickerGrant(ctx(), bare, admin)).rejects.toThrow(/no file picker/);
  });

  it("a provider without a picker has none", async () => {
    const c = await addConnection(SCOPE, { provider: "dropbox", settings: own });
    await expect(picker.pickerGrant(ctx(), c, admin)).rejects.toThrow(/no file picker/);
    expect(await connections.serialize(ctx(), c, { admin: true })).toMatchObject({ limited: false, picker: false });
  });
});

describe("records chosen by id", () => {
  const cached = () => db.all<ExternalRecord>("external_record", "SELECT * FROM external_record WHERE connection_id = ? ORDER BY external_id", CONN);

  it("are read from the service and cached, so a cell can link them; unknown ids are left out", async () => {
    const c = await addConnection(SCOPE);
    limitedDrive([file("f1", "a.pdf"), file("f2", "b.pdf"), file("dir", "Folder", { mimeType: "application/vnd.google-apps.folder" })]);
    const got = await picker.pick(ctx(), c, "file", ["f2", "f1", "f2", "gone", "dir", "bad id!"]);
    expect(got.map((r) => [r.external_id, r.display])).toEqual([["f2", "b.pdf"], ["f1", "a.pdf"]]);
    expect(cached().map((r) => r.external_id)).toEqual(["f1", "f2"]);
    // What `RecordField.coerce` asks the cache.
    expect(db.value("SELECT external_id FROM external_record WHERE connection_id = ? AND entity = 'file' AND deleted = 0 AND external_id = ?", CONN, "f1")).toBe("f1");
  });

  it("writes nothing when the connection is gone after the service answered", async () => {
    const c = await addConnection(SCOPE);
    google(({ url }) => {
      if (url.pathname.endsWith("/files/f1")) db.run("DELETE FROM integration_connection WHERE id = ?", CONN);
      return url.pathname.endsWith("/files/root") ? { id: "root-id" } : file("f1", "a.pdf");
    });
    expect(await picker.pick(ctx(), c, "file", ["f1"])).toEqual([]);
    expect(cached()).toEqual([]);
  });

  it("an import of chosen files reads them by id and skips the folder walk", async () => {
    const c = await addConnection(SCOPE);
    limitedDrive([file("f1", "a.pdf"), file("f2", "b.pdf")]);
    const choice = imports.choose(drive(), "files", { ids: ["f1", " f2 ", "f1", "gone"], folder: "/Clients", addNew: true, fields: ["size"] });
    expect(choice).toMatchObject({ ids: ["f1", "f2", "gone"], folder: null, addNew: false });
    expect(await imports.preview(ctx(), c, choice)).toMatchObject({ count: 2, sample: [{ id: "f1", name: "a.pdf" }, { id: "f2", name: "b.pdf" }] });
    const data = await imports.read(ctx(), c, choice);
    expect(data.main.map((r) => r.id)).toEqual(["f1", "f2"]);
    expect(calls.some((x) => x.url.pathname === "/drive/v3/files" && x.method === "GET")).toBe(false);
    // Files an item links already stay out, as in a folder import.
    expect((await imports.read(ctx(), c, choice, { skip: new Set(["f1"]) })).main.map((r) => r.id)).toEqual(["f2"]);
  });

  it("an import refuses an empty list, too many ids, and ids for an import without that filter", () => {
    expect(() => imports.choose(drive(), "files", { ids: [] })).toThrow(/at least one/);
    expect(() => imports.choose(drive(), "files", { ids: Array.from({ length: imports.MAX_IDS + 1 }, (_, i) => `f${i}`) })).toThrow(/up to/);
    const dropbox = PROVIDERS.get("dropbox")!;
    expect(() => imports.choose(dropbox, dropbox.imports[0].key, { ids: ["x"] })).toThrow(/one by one/);
    // Without ids the folder import is as before.
    expect(imports.choose(drive(), "files", { folder: "Clients", addNew: true })).toMatchObject({ ids: null, folder: "/Clients", addNew: true });
  });
});

describe("the page's Content-Security-Policy", () => {
  const part = (csp: string, name: string) => csp.split("; ").find((p) => p.startsWith(name + " "));

  it("allows Google's picker: its loader script and its frames, and no more", () => {
    const csp = spaCsp("'self'");
    expect(part(csp, "script-src")).toBe("script-src 'self' https://apis.google.com");
    expect(part(csp, "frame-src")).toBe("frame-src 'self' https://docs.google.com https://drive.google.com https://accounts.google.com");
    expect(part(csp, "connect-src")).toBe("connect-src 'self' ws: wss:");
    expect(part(csp, "default-src")).toBe("default-src 'self'");
    expect(part(csp, "object-src")).toBe("object-src 'none'");
    expect(part(csp, "frame-ancestors")).toBe("frame-ancestors 'self'");
    expect(csp).not.toMatch(/unsafe-eval|script-src[^;]*unsafe-inline/);
  });

  it("keeps the edition's own sources and the public page's frame rule", () => {
    const csp = spaCsp("*", { script: "https://static.cloudflareinsights.com", connect: "https://cloudflareinsights.com" });
    expect(part(csp, "script-src")).toBe("script-src 'self' https://apis.google.com https://static.cloudflareinsights.com");
    expect(part(csp, "connect-src")).toBe("connect-src 'self' ws: wss: https://cloudflareinsights.com");
    expect(part(csp, "frame-ancestors")).toBe("frame-ancestors *");
  });
});
