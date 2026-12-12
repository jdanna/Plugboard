/** Better Auth inside each TenantDO, on its own SQLite (the original's auth/server.mjs). One instance per Durable Object:
 *  its base URL is the customer's address, its secret the customer's own (made when the TenantDO is set up). */
import * as audit from "../services/audit";
import { passkey } from "@better-auth/passkey";
import { betterAuth } from "better-auth";
import { APIError } from "better-auth/api";
import { twoFactor } from "better-auth/plugins";
import type { Db } from "../db/sql";
import { DOSqliteDialect } from "../db/kysely";
import { edition } from "../edition";
import type { Env } from "../env";
import { trustedOrigin } from "../lan";
import { hitKept } from "../services/ratelimit";

/** A rule with at most this many requests in its window is a security limit (sign-in, password change, sign-in
 *  links): its count is kept in `_meta`. A rule with more is the general limit of every auth request: it stays in memory. */
const KEPT_RULE_MAX = 30;
const MEMORY_KEYS = 10_000;

/** Better Auth's rate-limit storage (`rateLimit.customStorage`: one atomic `consume`). The strict rules survive when
 *  the TenantDO leaves memory, so an attacker cannot reset the sign-in limit with a pause of some seconds. A kept
 *  count costs a row write for each request that is let through; a refused request writes nothing. */
export function rateLimitStorage(db: Db) {
  /** key → [count, start of the window in ms], for the general rule. */
  const memory = new Map<string, [number, number]>();
  return {
    consume: async (key: string, rule: { window: number; max: number }): Promise<{ allowed: boolean; retryAfter: number | null }> => {
      if (rule.max <= KEPT_RULE_MAX) {
        const wait = hitKept(db, `auth:${key}`, rule.max, rule.window);
        return wait === null ? { allowed: true, retryAfter: null } : { allowed: false, retryAfter: Math.max(1, Math.ceil(wait)) };
      }
      const now = Date.now();
      let [count, start] = memory.get(key) ?? [0, now];
      if (now - start >= rule.window * 1000) [count, start] = [0, now];
      memory.delete(key);
      if (count >= rule.max) {
        memory.set(key, [count, start]);
        return { allowed: false, retryAfter: Math.max(1, Math.ceil((start + rule.window * 1000 - now) / 1000)) };
      }
      memory.set(key, [count + 1, start]);
      while (memory.size > MEMORY_KEYS) memory.delete(memory.keys().next().value!);
      return { allowed: true, retryAfter: null };
    },
  };
}

export interface AuthDeps {
  db: Db;
  env: Env;
  origin: string;
  secret: string;
}

/** The issuer name that an authenticator app shows beside the person's email: "Plugboard", with the organization's
 *  name in the hosted service's address (`acme.plugboard.cc` → "Plugboard (acme)"), so two organizations differ. */
export function totpIssuer(env: Pick<Env, "APP_DOMAIN">, origin: string): string {
  const host = new URL(origin).hostname.toLowerCase();
  const domain = (env.APP_DOMAIN ?? "").toLowerCase();
  const slug = domain && host.endsWith(`.${domain}`) ? host.slice(0, -(domain.length + 1)) : "";
  return slug && !slug.includes(".") ? `Plugboard (${slug})` : "Plugboard";
}

/** Sign-in paths after which Better Auth's twoFactor plugin asks for the second step (its `signInPaths`). */
const PASSWORD_SIGN_IN = new Set(["/sign-in/email", "/sign-in/username", "/sign-in/phone-number"]);

export function makeAuth({ db, env, origin, secret }: AuthDeps) {
  const socialProviders: Record<string, { clientId: string; clientSecret: string }> = {};
  if (env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET) socialProviders.github = { clientId: env.GITHUB_CLIENT_ID, clientSecret: env.GITHUB_CLIENT_SECRET };
  if (env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET) socialProviders.google = { clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET };
  const deactivated = (userId: string) =>
    db.value("SELECT 1 FROM user_setting WHERE user_id = ? AND deactivated_at IS NOT NULL", userId) !== undefined;

  const auth = betterAuth({
    appName: "Plugboard",
    secret,
    baseURL: origin,
    basePath: "/api/auth",
    // Besides its own: local-network origins in development, TRUSTED_ORIGINS on a self-hosted server (src/lan.ts).
    trustedOrigins: env.MODE === "saas" ? [origin] : (req?: Request) => [origin, trustedOrigin(env, req?.headers.get("origin"))].filter((o): o is string => !!o),
    database: { dialect: new DOSqliteDialect(db), type: "sqlite", transaction: false },
    // No sign-ups: accounts come from an administrator (invites, Settings → Users), the platform, or the owner setup.
    emailAndPassword: { enabled: true, disableSignUp: true, minPasswordLength: 8 },
    socialProviders,
    plugins: [
      // Two-step verification with an authenticator app (TOTP) and backup codes. After a password sign-in, a person
      // with it on gets no session until a code is checked (`/two-factor/verify-totp` or `verify-backup-code`).
      // Every change asks for the password. A person without a password cannot turn it on: a sign-in link and a social
      // sign-in never ask for the code. The app refuses it before Better Auth too (`hasPassword`, api/app.ts
      // `authRequest`). Better Auth's defaults limit the attempts: 3 requests in 10 seconds, 5 codes for one sign-in,
      // and a lock of 15 minutes after 10 wrong codes.
      twoFactor({ issuer: totpIssuer(env, origin) }),
      // Passkeys (WebAuthn). The relying party is the organization's own address: its host name and origin. A passkey
      // made on one address does not work on another (a renamed hosted organization, another PUBLIC_URL). User
      // verification is required, so a passkey sign-in counts as two steps: it does not ask for a TOTP code.
      passkey({
        rpID: new URL(origin).hostname,
        rpName: "Plugboard",
        origin,
        authenticatorSelection: { userVerification: "required", residentKey: "required" },
      }),
      // The edition's plugins (src/edition.ts): the hosted service's sign-in links.
      ...edition.authPlugins,
    ],
    databaseHooks: {
      user: {
        create: {
          // An account made inside a Better Auth endpoint is a public sign-up (email, or a first social sign-in): refused.
          // Accounts made by the platform, owners and invites have no endpoint context.
          before: async (_user, context) => {
            if (context) throw new APIError("FORBIDDEN", { message: "Accounts are made by an administrator. Ask one for an invite." });
          },
        },
      },
      session: {
        create: {
          before: async (session) => {
            if (deactivated(session.userId)) throw new APIError("FORBIDDEN", { message: "This account has been deactivated. Ask an administrator." });
          },
          // Every way in makes a session: a password, a second step, a passkey, a social sign-in, a sign-in link.
          after: async (session, context) => {
            try {
              edition.onSession?.(db);
            } catch (e) {
              console.error("the session hook failed:", e);
            }
            const u = db.raw<{ name: string | null; email: string | null; twoFactorEnabled: number | null }>(
              'SELECT name, email, twoFactorEnabled FROM "user" WHERE id = ?', session.userId)[0];
            // The password of a person with two-step verification on: Better Auth deletes this session again at once
            // and asks for a code. The session of the second step is the sign-in.
            if (u?.twoFactorEnabled && PASSWORD_SIGN_IN.has(context?.path ?? "")) return;
            audit.record({ db }, audit.byUser({ id: session.userId, ...u }), "user.signed_in", audit.userTarget({ db }, session.userId));
          },
        },
      },
    },
    session: { expiresIn: 60 * 60 * 24 * 30, updateAge: 60 * 60 * 24 },
    // Every request of a customer goes through its one object. The strict rules are kept in `_meta`, the general rule
    // in memory (`rateLimitStorage`).
    rateLimit: {
      enabled: true,
      customStorage: rateLimitStorage(db),
      customRules: { "/sign-in/*": { window: 60, max: 10 }, "/sign-up/*": { window: 60, max: 5 } },
    },
    advanced: {
      // The client address comes from Cloudflare.
      ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] },
      // Cookies stay on the address they were set for (never a parent domain).
      crossSubDomainCookies: { enabled: false },
      // The hosted service is HTTPS only: its cookies are always `Secure` (and `__Secure-`), whatever the request.
      ...(env.MODE === "saas" ? { useSecureCookies: true } : {}),
    },
    telemetry: { enabled: false },
  });
  return auth;
}

export type Auth = ReturnType<typeof makeAuth>;

/** Create an account with a password, outside any sign-up (the original's /internal/users). */
export async function createUser(auth: Auth, email: string, name: string, password: string | null): Promise<{ id: string; email: string; name: string }> {
  const ctx = await auth.$context;
  const user = await ctx.internalAdapter.createUser({ email, name, emailVerified: true }, { method: "admin" } as never);
  if (password) await ctx.internalAdapter.linkAccount({ providerId: "credential", accountId: user.id, userId: user.id, password: await ctx.password.hash(password) });
  return { id: user.id, email: user.email, name: user.name };
}

/** Set (or add) a password (the original's /internal/password). Deleting sessions is the caller's choice. */
export async function setPassword(auth: Auth, userId: string, password: string): Promise<void> {
  const ctx = await auth.$context;
  const hash = await ctx.password.hash(password);
  const existing = (await ctx.internalAdapter.findAccounts(userId)).find((a) => a.providerId === "credential");
  if (existing) await ctx.internalAdapter.updatePassword(userId, hash);
  else await ctx.internalAdapter.linkAccount({ providerId: "credential", accountId: userId, userId, password: hash });
}

/** The code of a refusal because the person has no password (409): two-step verification and a new passkey need one. */
export const PASSWORD_REQUIRED = "password_required";
export const PASSWORD_REQUIRED_TOTP_TEXT = "Set a password before you turn on two-step verification.";

/** The person has a password: a credential account with a hash, the same rule as `verifyPassword`. A person without
 *  one signs in only with sign-in links or a social account. */
export function hasPassword(db: Db, userId: string): boolean {
  return db.value("SELECT 1 FROM account WHERE userId = ? AND providerId = 'credential' AND coalesce(password, '') <> '' LIMIT 1", userId) !== undefined;
}

/** Check a password (the original's /internal/verify). `none`: the account has no password (OAuth only). */
export async function verifyPassword(auth: Auth, userId: string, password: string): Promise<{ ok: boolean; none?: boolean }> {
  const ctx = await auth.$context;
  const account = (await ctx.internalAdapter.findAccounts(userId)).find((a) => a.providerId === "credential");
  if (!account?.password) return { ok: false, none: true };
  return { ok: await ctx.password.verify({ hash: account.password, password }) };
}
