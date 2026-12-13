import type { TenantDO } from "./tenant";

/** Bindings and variables of the app Worker that both editions know. The hosted edition adds its own
 *  (src/saas/env.ts, by declaration merging), so shared code can't use them. */
export interface Env {
  TENANT: DurableObjectNamespace<TenantDO>;
  FILES: R2Bucket;
  ASSETS: Fetcher;
  EMAIL?: SendEmail;
  PREVIEWS?: DurableObjectNamespace;
  /** saas | selfhost | dev */
  MODE: string;
  /** The domain the workspaces live under (hosted: <slug>.<APP_DOMAIN>). The last fallback for a tenant's address. */
  APP_DOMAIN: string;
  /** From address for email ("Plugboard <plugboard@example.com>"). */
  MAIL_FROM?: string;
  /** Seals integration credentials when a tenant has no key of its own yet. */
  SECRETS_KEY?: string;
  // ── Self-hosted (MODE=selfhost: docker-compose.yml, INSTALL.md) ──
  /** The address people use (https://plugboard.example.com). */
  PUBLIC_URL?: string;
  /** More origins allowed to call the API and sign in, comma-separated. */
  TRUSTED_ORIGINS?: string;
  /** Allows POST /__setup/owner (scripts/create-owner.sh) while the server has no account. */
  SETUP_TOKEN?: string;
  /** The SMTP relay (docker/mailer) and its token; email is on when SMTP_HOST is set too. */
  SMTP_RELAY_URL?: string;
  SMTP_HOST?: string;
  MAILER_TOKEN?: string;
  /** "true": the self-hosted dev stack seeds the dev accounts (TenantDO.devSeed). */
  DEV_SEED?: string;
  /** The workerd network service that reaches only public addresses (docker/workerd/config.capnp.in `public-net`).
   *  Webhooks and the step "Send a webhook" go through it (`services/webhooks.ts` `outbound`). Not set under
   *  `wrangler dev`. */
  PUBLIC_NET?: Fetcher;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  /** Development only: with MODE=dev, the GitHub integration calls these in place of https://api.github.com and
   *  https://github.com (a fake GitHub for local tests; `integrations/github` `githubBases`). Every other mode ignores
   *  them. Not in a wrangler config: pass them with `--var` to `wrangler dev`. */
  GITHUB_API_BASE?: string;
  GITHUB_WEB_BASE?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  /** Integrations: an OAuth app per provider, used when a connection gives no client id and secret of its own. Unset:
   *  each connection must give its own. */
  QUICKBOOKS_CLIENT_ID?: string;
  QUICKBOOKS_CLIENT_SECRET?: string;
  DROPBOX_CLIENT_ID?: string;
  DROPBOX_CLIENT_SECRET?: string;
  GDRIVE_CLIENT_ID?: string;
  GDRIVE_CLIENT_SECRET?: string;
  /** Google's file picker for connections on `GDRIVE_CLIENT_ID`: the project number and a browser API key (no secret). */
  GDRIVE_APP_ID?: string;
  GDRIVE_API_KEY?: string;
}

/** What the Worker tells a TenantDO about the request's customer (headers set by the router, never by clients). */
export interface TenantInfo {
  id: string;
  slug: string;
  /** provisioning | trialing | active | past_due | suspended | cancelled */
  status: string;
  /** https://<slug>.<domain> */
  origin: string;
}

/** Headers that only the server sets. The Worker deletes every one of them from a client's request (src/worker.ts).
 *  The last six are for a customer whose workspaces each have their own TenantDO (the hosted edition): `identity`,
 *  `entity` and `accountVersion` go from the customer's first object to a workspace's object with a request;
 *  `notHere`, `membersVersion`, `itemsRead` and `itemsWritten` come back on the answer and never reach a client. A new header of this
 *  kind must be in this list. */
export const TENANT_HEADERS = {
  id: "x-tsaas-tenant", slug: "x-tsaas-slug", status: "x-tsaas-status", origin: "x-tsaas-origin", noBoardCache: "x-tsaas-no-board-cache",
  identity: "x-tsaas-identity", entity: "x-tsaas-entity", accountVersion: "x-tsaas-account-v",
  notHere: "x-tsaas-not-here", membersVersion: "x-tsaas-members-v", itemsRead: "x-tsaas-items-read", auditMark: "x-tsaas-audit",
  itemsWritten: "x-tsaas-items-written",
} as const;
