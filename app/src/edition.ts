/** What one edition adds to the shared code: the hosted service (src/saas/, registered by src/saas/index.ts, which the
 *  SaaS entry src/index.ts loads first) or a self-hosted server (src/selfhost.ts, which adds nothing here).
 *
 *  Shared code never imports src/saas/: it calls these hooks, which do nothing by default. The open-source export leaves
 *  src/saas/ out (see export/selfhost.json), so a self-hosted server runs with the defaults. */
import type { BetterAuthPlugin } from "better-auth";
import type { Hono, MiddlewareHandler } from "hono";
import type { HonoEnv } from "./api/app";
import type { SnapshotSource } from "./backups/sources";
import type { Ctx } from "./ctx";

export interface Edition {
  /** Routes and middleware added to the API app when it is built, before the auth handler and the REST routes. */
  mount: ((api: Hono<HonoEnv>) => void)[];
  /** Runs around every /api/* request, after the request's Ctx is set (the hosted lifecycle gate and usage counters). */
  gate?: MiddlewareHandler<HonoEnv>;
  /** Extra fields of GET /me (the hosted subscription state). */
  meExtras?: (ctx: Ctx, userId: string) => Record<string, unknown>;
  /** An automation run was refused because this month's allowance is used up (the hosted owners' email). */
  onRunLimit?: (ctx: Ctx) => void;
  /** Where a board is restored from (api/routes/restores.ts): the hosted nightly exports, or a self-hosted server's own
   *  snapshots. None: nothing to restore from. */
  snapshotSources?: (ctx: Ctx) => SnapshotSource[];
  /** Better Auth plugins (the hosted sign-in links). */
  authPlugins: BetterAuthPlugin[];
  /** The text of a limit that was reached (services/entitlements.ts). */
  limitText: {
    seats: (seats: number) => string;
    storage: (gb: string) => string;
    feature: (label: string) => string;
  };
}

export const edition: Edition = {
  mount: [],
  authPlugins: [],
  limitText: {
    seats: (n) => `This server allows ${n} member${n === 1 ? "" : "s"}, and all are in use.`,
    storage: (gb) => `This server holds ${gb} GB of files, and this upload doesn't fit. Delete files first.`,
    feature: (label) => `${label} isn't turned on for this server.`,
  },
};
