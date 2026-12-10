// The HTTP side of the load harness: the target, sign-in with a cookie cache, the API client, the seeded boards.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

export const BASE = (process.env.BASE ?? "http://localhost:8797").replace(/\/+$/, "");
export const ORIGIN = new URL(BASE).origin;
export const PASSWORD = process.env.PASSWORD ?? "plugboard-dev";
/** The accounts: the seeded ones (TenantDO.devSeed), or `USERS` (comma-separated, for a hosted test customer). The first
 *  one is the owner of the first workspace. One account is enough: the scenarios share the accounts they have. */
export const USERS = process.env.USERS ? process.env.USERS.split(",").map((u) => u.trim()).filter(Boolean)
  : ["dev@plugboard.local", "alex@plugboard.local", "sam@plugboard.local", "priya@plugboard.local"];

/** Generated files of one target: `state/<host>_<port>/` (git-ignored). */
const STATE = new URL(`./state/${new URL(BASE).host.replace(/[^a-zA-Z0-9.-]/g, "_")}/`, import.meta.url);
const COOKIES = new URL("./cookies.json", STATE);
const BOARDS = new URL("./boards.json", STATE);

function readState(file) {
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
}

function writeState(file, data) {
  mkdirSync(STATE, { recursive: true });
  writeFileSync(file, JSON.stringify(data, null, 1));
}

export function log(...args) {
  console.error(...args);
}

/** HTTP requests that ended (with any status) since the start. The CPU sampler divides thread time by this. */
export const counter = { requests: 0 };

export async function signIn(email) {
  const r = await fetch(`${BASE}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN },
    body: JSON.stringify({ email, password: PASSWORD }),
  });
  if (!r.ok) throw new Error(`sign-in ${email}: ${r.status} ${(await r.text()).slice(0, 300)}`);
  return r.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
}

/** An API client for one session: `api(method, path, body)` resolves to `{ms, bytes, status, json()}` or throws an
 *  error with `status` and `ms` for a status that is not 2xx. */
export function client(cookie) {
  return async function api(method, path, body) {
    const t0 = performance.now();
    let r, text;
    try {
      r = await fetch(`${BASE}/api/v1${path}`, {
        method,
        headers: { cookie, origin: ORIGIN, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      text = await r.text();
    } finally {
      counter.requests++;
    }
    const ms = performance.now() - t0;
    if (!r.ok) {
      const err = new Error(`${method} ${path}: ${r.status} ${text.slice(0, 300)}`);
      err.status = r.status;
      err.ms = ms;
      throw err;
    }
    return { ms, bytes: text.length, status: r.status, json: () => JSON.parse(text) };
  };
}

/** One cookie string per seeded account, in the order of USERS. Better Auth allows 10 sign-ins a minute, so the cookies
 *  are kept per target and reused. A cached session that the server refuses is signed in again. */
export async function sessions() {
  const cached = readState(COOKIES)?.cookies ?? {};
  const out = {};
  let changed = false;
  for (const email of USERS) {
    if (cached[email]) {
      const r = await fetch(`${BASE}/api/v1/me`, { headers: { cookie: cached[email], origin: ORIGIN } });
      await r.arrayBuffer();
      if (r.ok) {
        out[email] = cached[email];
        continue;
      }
    }
    out[email] = await signIn(email);
    changed = true;
  }
  if (changed) writeState(COOKIES, { base: BASE, cookies: out });
  return USERS.map((u) => out[u]);
}

export function readBoardsState() {
  return readState(BOARDS);
}

export function saveBoards(data) {
  writeState(BOARDS, { base: BASE, ...data });
}

/** The seeded boards of this target, by size: `{id, rowIds, count, textField}`. `textField` is the "Text 1" column,
 *  which the edits write. */
export async function loadBoards(api) {
  const data = readState(BOARDS);
  if (!data?.boards || !Object.keys(data.boards).length) throw new Error(`no seeded boards for ${BASE}: run \`run.mjs seed\` first`);
  for (const [n, b] of Object.entries(data.boards)) {
    let d;
    try {
      d = (await api("GET", `/boards/${b.id}`)).json();
    } catch (e) {
      throw new Error(`the board "Load ${n}" of state/ is gone (${e.status ?? e.message}): run \`run.mjs seed\` again`);
    }
    b.textField = d.fields.find((f) => f.name === "Text 1")?.id;
    if (!b.textField) throw new Error(`the board "Load ${n}" has no column "Text 1": run \`run.mjs seed --fresh\``);
  }
  return data.boards;
}
