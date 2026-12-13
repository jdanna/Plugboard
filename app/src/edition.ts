/** What one edition adds to the shared code: the hosted service (src/saas/, registered by src/saas/index.ts, which the
 *  SaaS entry src/index.ts loads first) or a self-hosted server (src/selfhost.ts, which adds nothing here).
 *
 *  Shared code never imports src/saas/: it calls these hooks, which do nothing by default. The open-source export leaves
 *  src/saas/ out (see export/selfhost.json), so a self-hosted server runs with the defaults. */
import type { BetterAuthPlugin } from "better-auth";
import type { Hono, MiddlewareHandler } from "hono";
import type { HonoEnv } from "./api/app";
import type { Auth } from "./api/deps";
import type { SnapshotSource } from "./backups/sources";
import type { Ctx } from "./ctx";
import type { Db } from "./db/sql";
import type { User } from "./models";
import type { PublicApp } from "./services/entitlements";
import type { WorkspaceSource } from "./services/workspaceImport/source";

/** The server's own OAuth apps, whose client secrets stay outside this customer's data (the hosted platform's apps).
 *  src/integrations/ uses them for a connection with `settings.app === "platform"`. */
export interface OAuthApps {
  /** The app of `provider` that this customer may use now. Null: none. */
  app(ctx: Ctx, provider: string): PublicApp | null;
  /** Spend a code or a refresh token. The answer is the provider's token answer (its status and JSON), or the server's
   *  own refusal (`{error: "app_unavailable"}`, `{error: "rate_limited"}`). Null: the server cannot be asked. */
  token(ctx: Ctx, provider: string, grant: { grant: "authorization_code"; code: string } | { grant: "refresh_token"; refresh_token: string }): Promise<Response | null>;
  /** Revoke a token (best effort, never throws). */
  revoke(ctx: Ctx, provider: string, token: string): Promise<void>;
  /** Tell the server that a connection is signed in to an account (`on`), or that the connection is gone. Runs after
   *  the request and never fails it. Safe to repeat. */
  account(ctx: Ctx, conn: { id: string; provider: string; account_id: string | null }, on: boolean): void;
  /** A provider whose tokens come from the app (`Provider.appTokens`: a GitHub App's installation token): make a new
   *  token for one installation. The answer is the provider's (its status and JSON), or the server's own refusal
   *  (`{error: "app_unavailable" | "installation_unknown" | "rate_limited" | "provider_unreachable" | "invalid_request"}`).
   *  Null: the server cannot be asked. */
  appToken?(ctx: Ctx, provider: string, request: AppTokenRequest): Promise<Response | null>;
  /** The installation as the app sees it (its account, its repository selection). The answer is as for `appToken`. */
  appInstallation?(ctx: Ctx, provider: string, installationId: string): Promise<Response | null>;
  /** The sign-in of an app installation came back to this customer (src/integrations/connections.ts `complete`, after
   *  its own checks of the state): confirm the server's routing row of the account with the one-time `grant` of the
   *  server's callback. Only then do `appToken` and `appInstallation` work for it. The answer is the server's:
   *  2xx, or `{error: "installation_unknown"}` (the grant expired or belongs to another sign-in), or another refusal. */
  claim?(ctx: Ctx, provider: string, claim: { account_id: string; connection_id: string; grant: string }): Promise<Response | null>;
  /** A person links their account of the provider on the server's app (src/integrations/github/identity.ts): the
   *  address of the app's user authorization for this `state`. The server keeps the PKCE verifier. The answer: 200
   *  `{authorize_url}`, or the server's refusal (`{error}`). */
  identityStart?(ctx: Ctx, provider: string, state: string): Promise<Response | null>;
  /** The browser came back from that authorization with the server's one-time `grant`: the account that the person
   *  proved, once. `state`: the state that the grant came back with (the server compares it with the hash it kept). The
   *  answer: 200 `{id, login}`, or `{error: "grant_unknown"}` (expired, spent, or another state), or another refusal. */
  identityClaim?(ctx: Ctx, provider: string, grant: string, state?: string): Promise<Response | null>;
}

/** What an app token is made for (`OAuthApps.appToken`, `Provider.appToken`): one installation, optionally narrowed to
 *  some repositories (ids) and some permissions (name → "read" | "write"). */
/** An own-keys GitHub app of a connection in another database, for a person's link (`edition.linkApps`). */
export interface RemoteLinkApp {
  /** The object that holds the connection. */
  object: string;
  connection_id: string;
  client_id: string;
  redirect_uri: string;
}

export interface RemoteLinkApps {
  /** A connected GitHub connection with its own app keys in a workspace of the person, in another database; or null. */
  find(userId: string): Promise<RemoteLinkApp | null>;
  /** A workspace of the person, in another database, has a connected GitHub connection (with any app). */
  connected(userId: string): Promise<boolean>;
  /** Spend the code in the database that holds the connection: the GitHub account's id and login. */
  account(app: Pick<RemoteLinkApp, "object" | "connection_id">, code: string, verifier: string): Promise<{ id: string; login: string | null }>;
}

export interface AppTokenRequest {
  installation_id: string;
  repository_ids?: number[];
  permissions?: Record<string, string>;
}

/** One more archive of a download: a storage key under `exports/` of the customer's prefix. */
export interface ExportPart {
  name: string;
  key: string;
  filename: string;
  bytes: number;
  /** Boards that this archive lacks, because they could not be written (`backups/export.ts` `failedBoardNames`). */
  failed_boards?: { id: string; name: string }[];
}

export interface Edition {
  /** Routes and middleware added to the API app when it is built, before the auth handler and the REST routes. */
  mount: ((api: Hono<HonoEnv>) => void)[];
  /** Runs around every /api/* request, after the request's Ctx is set (the hosted lifecycle gate and usage counters). */
  gate?: MiddlewareHandler<HonoEnv>;
  /** Who a request is from, when another object of the same customer has already checked it (the hosted edition: a
   *  workspace's own object gets the identity from the customer's first object). Undefined: this object checks the
   *  session cookie or the API key itself (src/api/deps.ts `authenticate`). It throws for a request that it must
   *  refuse. */
  identity?: (ctx: Ctx, req: Request) => Auth | undefined;
  /** A rule of the organization for people who sign in in a browser (the hosted rule "require two-step
   *  verification"). It runs when a session cookie has named the person (src/api/deps.ts `authenticate`), and for the
   *  live feed (`req` null; src/realtime.ts). It throws for a request that it stops. API keys do not come here. */
  sessionRule?: (ctx: Ctx, user: User, req: Request | null) => void;
  /** A session was made (any way in: a password, a passkey, a sign-in link). The hosted edition notes that the
   *  customer was used. It must not throw. */
  onSession?: (db: Db) => void;
  /** The live feed of an object that holds no sessions (a hosted workspace's cell). `liveKeep`: what a new socket keeps
   *  in place of the session cookies. `liveUser`: the account of what a socket kept, or null when it is no longer
   *  valid. Both give undefined in an object that checks the session cookie itself. */
  liveKeep?: (ctx: Ctx, req: Request) => Record<string, string> | undefined;
  liveUser?: (ctx: Ctx, kept: Record<string, string>) => User | null | undefined;
  /** What the customer's other objects use, for the limits of files and automation runs (the hosted service, when a
   *  customer has one object per workspace). Undefined: this object holds everything. */
  usageElsewhere?: (db: Db) => { storage_bytes: number; automation_runs: number; webhook_deliveries: number } | undefined;
  /** "Download everything" (src/backups/downloads.ts): the archives of the customer's other objects, written now (the
   *  hosted service, when a customer has one object per workspace). `name` says what this object's own archive holds.
   *  Undefined: this object holds everything. On a failure it deletes what it wrote, then throws. */
  exportParts?: (ctx: Ctx, opts: { includeFiles: boolean }) => Promise<{ name: string; parts: ExportPart[] } | undefined>;
  /** True when other databases write under this customer's prefix of the files bucket (the hosted service, when a
   *  customer has one object per workspace). A pass that deletes what "no row names" must then keep to its own. */
  sharedBucket?: (db: Db) => boolean;
  /** False when this database must not take data of the workspace: a hosted home holds copy rows of the workspaces its
   *  cells hold, and a write for one of them belongs in the cell. Absent: the database holds every workspace it has. */
  holdsWorkspace?: (db: Db, workspaceId: string) => boolean;
  /** Extra fields of GET /me (the hosted subscription state). */
  meExtras?: (ctx: Ctx, userId: string) => Record<string, unknown>;
  /** An automation run was refused because this month's allowance is used up (the hosted owners' email). */
  onRunLimit?: (ctx: Ctx) => void;
  /** A webhook delivery was dropped because this month's allowance is used up (the hosted owners' email). */
  onWebhookLimit?: (ctx: Ctx) => void;
  /** Where a board is restored from (api/routes/restores.ts): the hosted nightly exports, or a self-hosted server's own
   *  snapshots. None: nothing to restore from. */
  snapshotSources?: (ctx: Ctx) => SnapshotSource[];
  /** Import → Another workspace (src/services/workspaceImport/): the source workspace when another database holds it
   *  (the hosted service, when a customer has one object per workspace). Undefined: this database holds it. */
  workspaceSource?: (ctx: Ctx, workspaceId: string) => WorkspaceSource | undefined;
  /** "Link GitHub" with a connection's own app keys (integrations/github/identity.ts) when other databases hold
   *  connections (the hosted service, when a customer has one object per workspace). Undefined: this database holds
   *  every connection. */
  linkApps?: (ctx: Ctx) => RemoteLinkApps | undefined;
  /** OAuth apps that the server holds for every customer (the hosted platform's). None: each connection uses its own
   *  app keys, or the Worker's variables. */
  oauthApps?: OAuthApps;
  /** An object that holds no passwords (a hosted workspace's cell): the check of a password in the object that holds
   *  them (src/services/authAdmin.ts `confirmIdentity`). The answer is as `verifyPassword`'s: null when the account has
   *  no password. Null or undefined: this object holds the passwords. */
  passwordHolder?: (ctx: Ctx) => ((userId: string, password: string) => Promise<boolean | null>) | null;
  /** People whose sessions ended outside the auth routes (a new password, two-step verification removed, a
   *  deactivation, a deleted account): close their live sockets in the other objects of the organization (a hosted
   *  home's cells). This object's own sockets close in src/services/sockets.ts `closeLive`. */
  sessionsEnded?: (ctx: Ctx, userIds: string[], reason: string) => Promise<void>;
  /** Better Auth plugins (the hosted sign-in links). */
  authPlugins: BetterAuthPlugin[];
  /** The text of a limit that was reached (services/entitlements.ts). */
  limitText: {
    seats: (seats: number) => string;
    storage: (gb: string) => string;
    feature: (label: string) => string;
    workspaces: (n: number) => string;
    /** `resets`: the day the count starts again, as text. */
    apiRequests: (n: number, resets: string) => string;
    /** The most automations on one board. */
    automations: (n: number) => string;
    /** The most enabled scheduled automations on one board. */
    schedules: (n: number) => string;
  };
}

export const edition: Edition = {
  mount: [],
  authPlugins: [],
  limitText: {
    seats: (n) => `This server allows ${n} member${n === 1 ? "" : "s"}, and all are in use.`,
    storage: (gb) => `This server holds ${gb} GB of files, and this upload doesn't fit. Delete files first.`,
    feature: (label) => `${label} isn't turned on for this server.`,
    workspaces: (n) => `This server allows ${n} workspace${n === 1 ? "" : "s"}.`,
    apiRequests: (n, resets) => `This server allows ${n.toLocaleString("en-US")} API requests a month, and all are used. The count starts again on ${resets}.`,
    automations: (n) => `A board holds at most ${n} automations. Delete an automation first.`,
    schedules: (n) => `A board holds at most ${n} scheduled automations that are on. Turn one off first.`,
  },
};
