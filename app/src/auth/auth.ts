/** Better Auth inside each TenantDO, on its own SQLite (the original's auth/server.mjs). One instance per Durable Object:
 *  its base URL is the customer's address, its secret the customer's own (made when the TenantDO is set up). */
import { betterAuth } from "better-auth";
import { APIError } from "better-auth/api";
import type { Db } from "../db/sql";
import { DOSqliteDialect } from "../db/kysely";
import { edition } from "../edition";
import type { Env } from "../env";
import { trustedOrigin } from "../lan";

export interface AuthDeps {
  db: Db;
  env: Env;
  origin: string;
  secret: string;
}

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
    database: { dialect: new DOSqliteDialect(db.sql), type: "sqlite", transaction: false },
    // No sign-ups: accounts come from an administrator (invites, Settings → Users), the platform, or the owner setup.
    emailAndPassword: { enabled: true, disableSignUp: true, minPasswordLength: 8 },
    socialProviders,
    // The edition's plugins (src/edition.ts): the hosted service's sign-in links.
    plugins: [...edition.authPlugins],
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
        },
      },
    },
    session: { expiresIn: 60 * 60 * 24 * 30, updateAge: 60 * 60 * 24 },
    // In memory per TenantDO: every request of a customer goes through its one object.
    rateLimit: {
      enabled: true,
      storage: "memory",
      customRules: { "/sign-in/*": { window: 60, max: 10 }, "/sign-up/*": { window: 60, max: 5 } },
    },
    advanced: {
      // The client address comes from Cloudflare.
      ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] },
      // Cookies stay on the address they were set for (never a parent domain).
      crossSubDomainCookies: { enabled: false },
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

/** Check a password (the original's /internal/verify). `none`: the account has no password (OAuth only). */
export async function verifyPassword(auth: Auth, userId: string, password: string): Promise<{ ok: boolean; none?: boolean }> {
  const ctx = await auth.$context;
  const account = (await ctx.internalAdapter.findAccounts(userId)).find((a) => a.providerId === "credential");
  if (!account?.password) return { ok: false, none: true };
  return { ok: await ctx.password.verify({ hash: account.password, password }) };
}
