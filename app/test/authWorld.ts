/** A database with Better Auth on it, for the tests of passwords, sign-in links and the second check of an action
 *  (confirmIdentity.test.ts, passwordResets.test.ts). */
import { createUser, makeAuth, type Auth } from "../src/auth/auth";
import { Ctx } from "../src/ctx";
import type { Db } from "../src/db/sql";
import type { Env, TenantInfo } from "../src/env";
import type { TenantDO } from "../src/tenant";
import { memoryDb } from "./sqlite";

export const ORIGIN = "https://acme.plugboard.cc";
const SECRET = "s".repeat(64);

export interface AuthWorld { db: Db; auth: Auth; ctx: Ctx }

export function authWorld(env: Partial<Env> = {}): AuthWorld {
  const db = memoryDb();
  db.setMeta("secret", SECRET);
  const full = { MODE: "dev", APP_DOMAIN: "plugboard.cc", ...env } as Env;
  const auth = makeAuth({ db, env: full, origin: ORIGIN, secret: SECRET });
  const owner = { auth: () => auth, background: () => {} } as unknown as TenantDO;
  const ctx = new Ctx(db, full, { id: "t1", slug: "acme", status: "active", origin: ORIGIN } as TenantInfo, owner);
  return { db, auth, ctx };
}

/** A person without a password (sign-in links only). */
export function linkOnly(w: AuthWorld, id: string, opts: { owner?: boolean } = {}): string {
  const now = new Date().toISOString();
  w.db.run(`INSERT INTO "user" (id, name, email, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?)`, id, id, `${id}@example.com`, now, now);
  w.db.run("INSERT INTO user_setting (user_id, superadmin, updated_at) VALUES (?, ?, ?)", id, opts.owner ? 1 : 0, now);
  return id;
}

/** A person with the password "correct horse". */
export async function withPassword(w: AuthWorld, email: string, opts: { owner?: boolean } = {}): Promise<string> {
  const u = await createUser(w.auth, email, email.split("@")[0], "correct horse");
  w.db.run("INSERT INTO user_setting (user_id, superadmin, updated_at) VALUES (?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET superadmin = excluded.superadmin",
    u.id, opts.owner ? 1 : 0, new Date().toISOString());
  return u.id;
}
