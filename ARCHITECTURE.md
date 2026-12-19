# Architecture

This document describes the parts of a self-hosted Plugboard server: the containers, the request path, the server
modules, the background work, the data and the tools. [INSTALL.md](INSTALL.md) tells how to install and run the server.
[CLAUDE.md](CLAUDE.md) and [web/CLAUDE.md](web/CLAUDE.md) hold the rules for changing the code.

## Contents

- [System overview](#system-overview)
- [Containers](#containers)
- [Volumes](#volumes)
- [Request path](#request-path)
- [Authentication](#authentication)
- [The server (app Worker and TenantDO)](#the-server-app-worker-and-tenantdo)
- [Writes, events and live updates](#writes-events-and-live-updates)
- [Jobs and periodic passes](#jobs-and-periodic-passes)
- [Data model](#data-model)
- [File storage](#file-storage)
- [Email](#email)
- [Integrations](#integrations)
- [Frontend](#frontend)
- [External services](#external-services)
- [Development and tests](#development-and-tests)
- [Limits](#limits)

## System overview

```mermaid
flowchart LR
    browser([Browser])
    client([API clients:<br/>n8n, scripts, curl])
    crawler([Chat app crawlers])

    subgraph plugboard [Docker Compose project]
        web["web<br/>Caddy 2<br/>:80 / :443"]
        subgraph appc ["app (workerd) :8787"]
            worker["app Worker<br/>src/selfhost.ts"]
            tenant["TenantDO<br/>SQLite, auth, API,<br/>jobs, live feed"]
            files["FILES<br/>S3Bucket (S3 client)"]
        end
        garage["garage<br/>Garage, S3 API<br/>:3900"]
        mailer["mailer<br/>Node, nodemailer<br/>:8025"]
        volume[("plugboard-data<br/>volume")]
        gvolumes[("garage-meta,<br/>garage-data<br/>volumes")]
    end

    smtp([Your SMTP server])
    ext([Outside services:<br/>QuickBooks, Paddle, Scope,<br/>Dropbox, Google Drive, Slack,<br/>SSH hosts, webhook targets,<br/>monday.com])

    browser --> web
    client --> web
    crawler --> web
    web -- "everything but /__setup/*, /__backup/*" --> worker
    worker -- "static files" --> browser
    worker -- "/api/*" --> tenant
    tenant --> files
    files -- "S3 API" --> garage
    tenant -- "POST /send" --> mailer
    mailer --> smtp
    tenant --> ext
    ext -- "inbound webhooks" --> web
    tenant -.-> volume
    garage -.-> gvolumes
```

The server is one process: plain workerd, Cloudflare's open-source runtime, runs the app Worker (`workerd serve`).
workerd has no R2, so the `FILES` bucket is an S3 client (`S3Bucket`). It keeps the files in the `garage` container,
or in another S3-compatible store (`FILES_S3_*`). The Durable Object's SQLite database is a file on the
`plugboard-data` volume. The server needs no Cloudflare account and sends nothing to Cloudflare.

The state is in three volumes. `plugboard-data` holds the database and the settings. `garage-meta` and `garage-data`
hold the files. The `mailer` and `web` containers keep no data of their own, except Caddy's certificates.

## Containers

`docker-compose.yml` defines the stack (Compose project `plugboard`).

| Container | Image (built from) | Runs | Role |
|---|---|---|---|
| `app` | `plugboard-app` (`Dockerfile`, target `runtime`) | `tini` → `docker/entrypoint.sh` → `workerd serve` | The whole server: the web app's static files, the REST API, sign-in, automations and jobs, the live feed. Listens on 8787 inside the network only. |
| `garage` | `dxflrs/garage:v2.6.0` | `/garage server --single-node --default-bucket`, `docker/garage/garage.toml` | The file store: uploaded files, preview pictures, export archives. One node with one bucket. Its S3 API listens on 3900 inside the network only. |
| `mailer` | `plugboard-mailer` (`docker/mailer/Dockerfile`) | Node, `docker/mailer/server.mjs` | Sends the app's email through your SMTP server. workerd cannot speak SMTP, so the app posts each message here. |
| `web` | `caddy:2-alpine` | Caddy 2, `docker/Caddyfile` | The only container with published ports (`HTTP_PORT` 8080 → 80, `HTTPS_PORT` 443 → 443). Proxies to `app:8787`. Gets HTTPS certificates when `SITE_ADDRESS` is a domain. |

### The app image

`Dockerfile` has three stages:

1. **build**: installs the root and `app/` packages, then the `web/` packages, and builds the web app with
   `PLUGBOARD_EDITION=selfhost` into `web/dist`. Then it makes the files that workerd runs:
   - `wrangler deploy --dry-run --outdir` bundles the Worker into one module, `selfhost.js`.
   - `docker/workerd/prepare.mjs` writes the workerd config template with the compatibility date and flags of
     `app/wrangler.selfhost.jsonc`. It also writes `assets-manifest.json`, the list of the web app's files.
   - It copies the workerd binary from wrangler's own `workerd` package (version 2026-12-01).
2. **node**: `node:22-bookworm-slim` with Node, the packages and wrangler. The dev stack and the `migrate-files`
   service use this image.
3. **runtime** (the default, the last stage): `debian:bookworm-slim` (workerd needs glibc) with `ca-certificates`,
   `curl` and `tini`. It has no Node. It holds the workerd binary, the bundle, the config template and `web/dist`.
   `tini` starts `docker/entrypoint.sh` as uid 1000 (`node`). The health check is
   `curl -fsS http://127.0.0.1:8787/api/health`.

`docker/entrypoint.sh` passes a fixed list of variables (`names`) to the Worker. It never passes the whole
environment. It unsets each empty variable, so the Worker sees null. It writes the final config to
`/tmp/plugboard-workerd.capnp` and runs `workerd serve <config> --import-path=/`.

An idle `app` container uses about 100 to 150 MB of memory. Under `wrangler dev` it used about 780 MB. A restart
answers again in about 1.5 s.

### Start order

1. `garage` and `mailer` start.
2. `app` starts when the `garage` health check (`/garage status`) passes.
3. `web` starts when the `app` health check passes.
4. The `TenantDO` creates or migrates its schema on the first request or alarm (`ensureSchema`).

### Configuration

`scripts/setup.sh` writes `.env` with generated secrets: `SECRETS_KEY`, `MAILER_TOKEN`, `SETUP_TOKEN`,
`FILES_S3_ACCESS_KEY_ID` (`GK` and 24 hex digits), `FILES_S3_SECRET_ACCESS_KEY` (64 hex digits) and
`GARAGE_RPC_SECRET` (64 hex digits). On an existing `.env`, it adds the missing keys and changes no other value.
`docker-compose.yml` (`x-app-env`) lists every variable the app gets. [INSTALL.md](INSTALL.md) describes each one.

| Variable | Used by | Purpose |
|---|---|---|
| `PUBLIC_URL` | app | The address people use: links in email, sign-in, the allowed origin |
| `TRUSTED_ORIGINS` | app | More origins that may sign in and call the API |
| `SECRETS_KEY` | app | A spare key that can open sealed credentials. The server seals with its own secret (see [Integrations](#integrations)) |
| `SETUP_TOKEN` | app | Lets `scripts/create-owner.sh` make the first account |
| `MAIL_FROM`, `SMTP_RELAY_URL`, `SMTP_HOST`, `MAILER_TOKEN` | app | Email through the `mailer` container |
| `SMTP_*`, `MAILER_TOKEN` | mailer | The SMTP server and the token the app must send |
| `GITHUB_*`, `GOOGLE_*` | app | Sign-in with GitHub or Google for existing accounts |
| `QUICKBOOKS_*`, `DROPBOX_*`, `GDRIVE_*` | app | Server-wide OAuth apps for integrations |
| `FILES_S3_ENDPOINT`, `FILES_S3_BUCKET`, `FILES_S3_REGION` | app | The file store. Defaults: `http://garage:3900`, `plugboard-files`, `garage` |
| `FILES_S3_ACCESS_KEY_ID`, `FILES_S3_SECRET_ACCESS_KEY` | app, garage | The bucket's key. Garage gets it as `GARAGE_DEFAULT_ACCESS_KEY` and `GARAGE_DEFAULT_SECRET_KEY` |
| `GARAGE_RPC_SECRET` | garage | Garage's internal secret |
| `SITE_ADDRESS`, `HTTP_PORT`, `HTTPS_PORT` | web | Caddy's address and ports |

`docker/workerd/config.capnp.in` is the workerd config. Its services:

| Service | Is |
|---|---|
| `main` | The app Worker (`selfhost.js`). |
| `assets` | `docker/workerd/assets.js`, the Worker behind `env.ASSETS`. |
| `dist` | A read-only `disk` service on `/app/web/dist`. |
| `do-storage` | A writable `disk` service on `$DATA_DIR/state/v3/do`: the Durable Object's SQLite files. |
| `internet` | Outgoing connections to public and private addresses. It trusts the browsers' certificate authorities. |

Every variable reaches the Worker as a `fromEnvironment` binding. The config holds no secret. The Durable Object
namespace `TenantDO` has `uniqueKey = "plugboard-TenantDO"` and `enableSql = true`. workerd thus opens the same SQLite
files that `wrangler dev` wrote. workerd has no `FILES` binding: `src/selfhost.ts` puts an `S3Bucket` in its place (see
[File storage](#file-storage)). The entrypoint replaces `@DATA@` and `@APP@` in the template at each start.

`app/wrangler.selfhost.jsonc` sets `MODE=selfhost`, the `TENANT` Durable Object binding, the `FILES` R2 binding and the
`ASSETS` binding (`web/dist`). The image build bundles the Worker from it and copies its compatibility date and flags.
The dev stack and `npm run dev` run it in `wrangler dev`. It is a local runtime config. Never deploy it.

## Volumes

| Volume | Mounted in | Holds |
|---|---|---|
| `plugboard-data` | `app` (`/data`) | The Durable Object's SQLite database (every table) and the settings: `/data/state/v3/do/plugboard-TenantDO/*.sqlite`. An older install also has its old files in `/data/state/v3/r2` (see [File storage](#file-storage)). |
| `garage-meta` | `garage` (`/var/lib/garage/meta`) | Garage's index of the files (SQLite), and a snapshot of it every 6 hours. |
| `garage-data` | `garage` (`/var/lib/garage/data`) | The files: uploads, avatars, preview pictures, export archives. |
| `caddy-data` | `web` | Caddy's certificates and keys. |

## Request path

```mermaid
flowchart TB
    caddy["Caddy (web)"]
    w["app Worker: drainBodies(makeWorker(selfhostRouter))<br/>src/selfhost/drain.ts, src/worker.ts, src/selfhost/router.ts"]
    setup["/__setup/owner<br/>(first account)"]
    assets["ASSETS: web/dist<br/>security headers, CSP"]
    do["TenantDO.fetch<br/>src/tenant.ts"]
    hono["Hono app<br/>src/api/app.ts"]
    caddy --> w
    w --> setup
    w -- "not /api/*" --> assets
    w -- "/api/*, crawler page requests" --> do
    do --> hono
```

### Caddy

`docker/Caddyfile` compresses responses (zstd, gzip), answers 404 for `/__setup/*` and `/__backup/*`, and sends every
other request to `app:8787`. Only the setup script reaches `/__setup/*`, from inside the network.

Caddy also answers 404 for `/cdn-cgi/*` and `/__cf_local/*`, and sends the fixed `Host: plugboard.invalid` to the app.
`wrangler dev` keeps local tools at those paths and trusts `localhost` more. Plain workerd has no such tools. The rules
stay as defence in depth.

### The app Worker

`src/selfhost.ts` is the entry. It builds the Worker with `makeWorker(selfhostRouter)` (`src/worker.ts`), and wraps
it in `drainBodies` (`src/selfhost/drain.ts`).

`drainBodies` passes each request body through its own stream. When the answer is ready, it reads and drops the rest
of the body. Then it sends the answer. Plain workerd closes the connection when it answers before it reads the body.
Caddy then gives the client 502 in place of a 409, 413 or 422. `wrangler dev`'s proxy read every body first, so it
did not show this problem.

`makeWorker(selfhostRouter)` does these steps:

1. **Resolve.** `selfhostRouter` maps every host to the one tenant `selfhost`. The origin is `PUBLIC_URL`.
2. **Before.** `/__setup/owner` makes the first account (`Authorization: Bearer <SETUP_TOKEN>`, only while the server has
   no user). With `DEV_SEED=true`, the dev accounts are made once per isolate (`TenantDO.devSeed`).
3. **Static files.** A path that does not start with `/api/` is a static file from `ASSETS`, with these headers:

   | Path | Cache | Content Security Policy |
   |---|---|---|
   | `/assets/*` | one year, immutable | the SPA's policy (`script-src 'self'`) |
   | `/mdi/*`, `/integrations/<name>.svg` | one week | `default-src 'none'` |
   | `/pdfjs/*` | one year, immutable | its own, which allows WebAssembly |
   | `/p/<token>` | `no-cache` | the SPA's policy with `frame-ancestors *` (public links and forms embed) |
   | anything else | `no-cache` | the SPA's policy; the SPA's `index.html` for unknown paths |

   A missing file under `/assets/`, `/mdi/`, `/pdfjs/` or `/integrations/` is a 404, not the SPA. A tab open across an
   update can then detect the new build and reload. Every response gets `X-Content-Type-Options: nosniff` and
   `Referrer-Policy: strict-origin-when-cross-origin`, and all but `/p/…` get `X-Frame-Options: SAMEORIGIN`.

   In the server image, `ASSETS` is `docker/workerd/assets.js`. It acts like Workers Static Assets with the
   single-page-application fallback. A listed file gives 200 with its content type and ETag, or 304 for a matching
   `If-None-Match`. Any other path gives `index.html`. It serves only the files in `assets-manifest.json` (`web/dist`
   without the files that `.assetsignore` names). It never lists a folder.
4. **Link previews.** A chat app's crawler (Slackbot, Discordbot, …) that asks for `/rows/<id>`, `/boards/<id>`,
   `/notebooks/<id>`, `/panes/<id>` or `/p/<token>` goes to `/api/unfurl/…`: a small page with the name and the logo.
5. **The TenantDO.** Every other request goes to the one `TenantDO`. The Worker drops any tenant headers a client sent,
   and sets its own (`TENANT_HEADERS` in `src/env.ts`), which the `TenantDO` trusts.

### The TenantDO's routes

`TenantDO.fetch` makes sure the schema is current, then gives the request to the Hono app (`src/api/app.ts`):

| Prefix | What |
|---|---|
| `/api/auth/*` | Better Auth: sign-in, sign-out, sessions, password changes, GitHub and Google OAuth. |
| `/api/auth/providers` | The social sign-in providers that are set up. Sign-up is always off. |
| `/api/v1/…` | The REST API: the route modules in `src/api/routes/` (workspaces and `/me`, boards, rows, files, folders, notebooks, panes, presets, automations, integrations, connections, record files, inbox, invites, password reset, dashboard, trash, public links, import and export, instance settings). |
| `/api/v1/public/<token>/…` | Public links and forms, without an account. |
| `/api/hooks/<token>` | Incoming webhooks that create or update items. |
| `/api/integrations/hooks/<token>` | Webhooks from connected services. |
| `/api/ws` | The live feed (WebSocket). |
| `/api/unfurl/…` | Link previews for crawlers. |
| `/api/health` | Health check. |

`shared-cases/openapi.json` is the contract for the JSON shapes. Errors are `{detail, errors?}` (`ServiceError` and
`RequestInvalid` in `api/app.ts`).

## Authentication

```mermaid
sequenceDiagram
    participant B as Browser
    participant W as app Worker
    participant T as TenantDO
    B->>W: POST /api/auth/sign-in/email
    W->>T: proxy (tenant headers)
    T->>T: Better Auth: check account, insert session (SQLite)
    T-->>B: Set-Cookie better-auth.session_token
    B->>W: GET /api/v1/me (cookie)
    W->>T: proxy
    T->>T: look up session by token
    T-->>B: user, workspaces
```

- **Accounts and sessions.** Better Auth runs inside the `TenantDO` (`src/auth/auth.ts`), on the same SQLite database,
  through a Kysely dialect (`src/db/kysely.ts`). Its tables are `user`, `session`, `account` and `verification`. Its
  secret is the server's own, made at the first start and kept in the database.
- **No sign-up.** Email and password sign-in has `disableSignUp`. Accounts come from the owner setup
  (`/__setup/owner`), invites, and *Settings → Organization → Users*. GitHub and Google sign in existing accounts only.
- **The API reads sessions directly.** `src/api/deps.ts` reads the session cookie and looks up the `session` row. A
  deactivated account (`user_setting.deactivated_at`) cannot sign in or use a key.
- **API keys.** `Authorization: Bearer tsk_…` keys are stored as SHA-256 hashes (`api_key`). A key acts as its user,
  limited by its scopes (read-only, one workspace). Read-only keys may use the POSTs that only read (`READ_POSTS`).
- **Origins.** Cookie-authenticated writes must send an allowed `Origin`: the server's own, an origin in
  `TRUSTED_ORIGINS`, or with `DEV_SEED` any address on the local network (`src/lan.ts`). API keys skip this check.
- **Roles.** Owners (superadmins, `user_setting.superadmin`) run the server. In a workspace, admins manage it, members
  edit and viewers read (`services/access.ts`).
- **Actors.** Every write carries an `Actor`: `user`, `api`, `hook`, `automation`, `form` or `system`. History, events
  and webhooks record it.

## The server (app Worker and TenantDO)

TypeScript on workerd, Hono and zod. One Durable Object, `TenantDO`, holds everything: the database, auth, the API, the
jobs and the live feed. A `TenantDO` runs one request at a time between awaits. Database calls are synchronous, so the
code needs no locks. Only network calls (fetch, R2, email, WebCrypto) are async.

```mermaid
flowchart TB
    routes["api/routes/*.ts<br/>validate, authorize, call a service in ctx.db.tx"]
    deps["api/deps.ts<br/>session or API key → User, Actor"]
    services["services/*<br/>business logic"]
    access["services/access.ts<br/>roles, visibility, grants"]
    rows["services/rows.ts<br/>the only row writer"]
    datagraph["services/graph.ts<br/>DataGraph: computed values"]
    fields["fields/*<br/>column types"]
    formula["formula/*<br/>formula language"]
    events["services/events.ts<br/>publish → ctx.live + jobs"]
    db["db/sql.ts<br/>Db over the DO's SQLite"]
    routes --> deps
    routes --> services
    services --> access
    services --> rows
    rows --> fields
    rows --> datagraph
    datagraph --> formula
    rows --> events
    services --> db
```

### Modules

| Module | Holds |
|---|---|
| `selfhost.ts`, `selfhost/router.ts` | The entry, the one tenant, the owner setup and the dev seed. `selfhost.ts` exports a `TenantDO` subclass that uses the file store (`withFileStore`). |
| `selfhost/drain.ts` | `drainBodies`: reads each request body whole before the answer goes out. |
| `selfhost/storage/s3Bucket.ts` | `S3Bucket`: the part of `R2Bucket` that shared code uses, over an S3-compatible store. |
| `worker.ts` | Static files with security headers, link previews for crawlers, the proxy to the `TenantDO`. |
| `tenant.ts` | `TenantDO`: schema, auth instance, `init` (the first account and its starter workspace), `devSeed`, the alarm, the live feed's sockets. |
| `ctx.ts` | `Ctx`: `db`, `env`, `tenant`, `live`, `memo`, `waitUntil`. Every service takes it first. |
| `db/sql.ts`, `db/schema.ts`, `db/kysely.ts` | `Db`, the synchronous SQLite helper (`one`, `all`, `raw`, `value`, `run`, `insert`, `update`, `get`, `whereIn`, `tx`, `meta`); `MIGRATIONS`, `JSON_COLUMNS`, `BOOL_COLUMNS`; the Kysely dialect for Better Auth. |
| `env.ts`, `lan.ts` | The bindings and variables; the trusted origins. |
| `auth/` | Better Auth's setup. |
| `api/` | `app.ts` (the Hono app and its error handler), `deps.ts` (auth helpers), `validate.ts` (zod helpers `body`, `query`, `uuidParam`), `serializers.ts`, `routes/` (one module per area, mounted by `routes/index.ts`). |
| `services/` | Business logic. See the next table. |
| `fields/` | Column types: `basic.ts` (text, numbers, dates, links, email, phone, rating, checkbox, auto numbers, created and updated), `select.ts`, `people.ts` (people and files), `connection.ts` (links between boards), `computed.ts` (formulas, references, subitem math, buttons), `tracking.ts` (time tracking), `integration.ts` (record columns and their fields). |
| `formula/` | The formula language: `parser.ts`, `evaluator.ts`, `functions.ts`, `values.ts`, `template.ts` (`{Column}` tokens and `{= expr}` in automation text). |
| `automations/` | `triggers.ts`, `conditions.ts`, `actions.ts`, `engine.ts` (runs a flow with branches), `schedule.ts` (timed triggers), `tokens.ts`, `columns.ts`, `jobs.ts` (their job handlers and pass). |
| `integrations/` | The provider framework and one folder per service. See [Integrations](#integrations). |
| `jobs.ts` | The `job` table runner: `registerJob`, `registerPass`, `runDue`, `nextWake`. |
| `realtime.ts` | The live feed's hub, on hibernating WebSockets. |
| `storage.ts` | `r2Key`: every R2 key is `t/<tenant id>/<key>`. |
| `previews/` | Preview pictures (none on a self-hosted server, see [File storage](#file-storage)) and link previews (`unfurl.ts`). |
| `backups/` | `export.ts`: a full export of the data as one tar file in the `FILES` bucket. |
| `starter.ts` | The starter templates workspace of the first account. |
| `assets/` | The logo for emails. |

### Services

| Service | Does |
|---|---|
| `access.ts` | Workspace roles (viewer, member, admin), board visibility (shared or private), member grants, row-level access from view filters. |
| `rows.ts` | Create, update, delete, restore, duplicate and move rows, button clicks. Writes history and publishes events. |
| `boards.ts`, `fields.ts`, `boardDefaults.ts` | Boards, groups, views (`VIEW_TYPES`: table, Kanban, calendar, Gantt, files) and copies; column lifecycle and type changes; what new boards start with. |
| `graph.ts`, `computed.ts` | `DataGraph` loads rows and computes values through connections, references and formulas. `computed.ts` keeps computed values and search text in the row, so SQL can sort, filter and search them. |
| `filters.ts`, `search.ts` | View filters as JavaScript predicates and as SQL; search across a workspace. |
| `events.ts`, `webhooks.ts`, `notifications.ts`, `mail.ts` | The event registry and `publish`; outgoing webhooks (signing, delivery, a check for private addresses); the bell and email notifications; email through the relay. |
| `comments.ts`, `mentions.ts`, `activity.ts` | Threaded comments, `@` mentions, row history. |
| `notebooks.ts`, `panes.ts`, `layouts.ts`, `startPages.ts`, `nav.ts`, `widths.ts`, `refs.ts` | Notebooks (Markdown with tokens), panes and home layouts (widgets, tabs), start pages, each person's sidebar order and column widths, references to pages and rows. |
| `publicLinks.ts`, `forms.ts`, `ical.ts` | Public read-only links, public forms, calendar feeds. |
| `imports.ts`, `exports.ts`, `monday/` | CSV and Excel import and export; the monday.com importer. |
| `moves.ts`, `presets.ts`, `trash.ts`, `retention.ts` | Moving and merging items across boards; item presets; the trash; hourly pruning and the sweep of files no item holds. |
| `files.ts`, `fileStorage.ts`, `fileKinds.ts` | File access checks and uploads, files that a Files column keeps in Dropbox or Google Drive, file type families. |
| `workspaces.ts`, `memberships.ts`, `accounts.ts`, `authAdmin.ts`, `instance.ts`, `appearance.ts`, `onboarding.ts` | Workspaces, members, account deactivation and deletion, accounts and passwords set by owners (through Better Auth), server settings, each person's color schemes, the first account's first workspace. |
| `passwordResets.ts`, `ratelimit.ts`, `hooks.ts` | Password reset links by email; rate limits for public endpoints (Better Auth limits sign-in itself); late-bound calls between modules that would import each other in a cycle. |
| `limits.ts`, `entitlements.ts`, `errors.ts`, `validation.ts`, `positions.ts`, `actor.ts` | Hard limits (`MAX_BOARD_ROWS`); feature limits, which do nothing on a self-hosted server; error types; validators; fractional positions; the `Actor` type. |

## Writes, events and live updates

```mermaid
sequenceDiagram
    participant R as Route
    participant RS as services/rows.ts
    participant DB as SQLite (in the TenantDO)
    participant T as TenantDO
    participant F as Frontend
    R->>RS: update(row, values) in ctx.db.tx
    RS->>DB: write row data, row_activity
    RS->>DB: mark linked and parent rows for recompute
    RS->>DB: insert jobs (run_automations, fan_out_webhooks, notify)
    RS->>T: ctx.live.push(event)
    R-->>T: request done (transaction committed)
    T->>T: settle computed values, broadcast ctx.live
    T-->>F: WebSocket message (to clients that can see the board)
    F->>F: invalidate or refetch the affected queries
    T->>T: set the alarm to the next due job
    T->>T: alarm: run jobs (automations, webhooks, notifications)
```

1. **One writer.** `services/rows.ts` is the only code that writes rows. It applies values through the column types,
   logs history (`row_activity`) and keeps the title and the computed values current.
2. **One transaction.** A write request does its database work in one `ctx.db.tx(() => …)`. Awaits come first or last
   in a handler.
3. **Events and jobs together.** `publish` puts a live message in `ctx.live` and inserts the jobs in the same
   transaction as the write. A write that rolls back sends nothing and queues nothing.
4. **Live feed.** After a successful request, the `TenantDO` sends `ctx.live` to the sockets of clients that may see
   the board (`src/realtime.ts`). The frontend (`web/src/lib/realtime.ts`) invalidates or refetches only what the event
   touches. Events that can change who sees what (`"v": 1`) refresh the clients' visibility first.
5. **Hibernation.** The sockets use the Hibernation API. Each socket's attachment keeps who it is and what it
   subscribes to. The session and visibility are checked again every minute, before the next message.
6. **Event registry.** `EVENT_TYPES` in `services/events.ts` lists each event with its flags. `/meta` sends it to the
   frontend, so the live feed and the webhook pickers need no copy of the list.

## Jobs and periodic passes

The `job` table and one Durable Object alarm replace a worker process (`src/jobs.ts`). After each request that wrote or
queued something, the `TenantDO` sets the alarm to the earliest due job or pass (`nextWake`). The alarm
(`TenantDO.alarm`) runs `runDue`: housekeeping, then due jobs one at a time, then due passes, then it sets the next
alarm. A failed job retries with backoff until `max_attempts`.

### Jobs

| Job | Module | Does |
|---|---|---|
| `run_automations` | `automations/jobs.ts` | Runs the automations that match an event. Each step is its own transaction; steps that use the network set `static network = true`. |
| `run_schedule` | `automations/jobs.ts` | Runs a timed automation on the items its filter picks. |
| `fan_out_webhooks` | `automations/jobs.ts` | Queues one `deliver_webhook` per matching subscription. |
| `deliver_webhook` | `automations/jobs.ts` | Sends a signed HTTP POST to a subscriber, with retries. |
| `notify` | `services/notifications.ts` | Writes in-app notifications (the bell) and queues `send_email`. |
| `send_email` | `services/mail.ts` | Sends one email through the `mailer` container. |
| `integration_sync` | `integrations/index.ts` | Reads changes from a connected service and updates the linked rows. |
| `starter_templates` | `starter.ts` | Fills the first account's starter workspace. |
| `draw_previews` | `previews/index.ts` | Draws preview pictures. Without the Images binding it marks each file as having none. |
| `dispatch_event`, `refresh_rows` | `jobs.ts` | Old job kinds, kept so that old queued jobs finish. |

### Periodic passes

A pass without `due` runs about every `everySeconds`. A pass with `due` runs only when it has work. No pass polls.

| Pass | Module | Runs | Does |
|---|---|---|---|
| `schedules` | `automations/jobs.ts` | when a schedule is due | Queues timed automations. |
| `integrations` | `integrations/index.ts` | when a connection is due | Queues syncs. |
| `kept_values` | `services/computed.ts` | when values are stale | Recomputes kept values on boards whose columns changed. |
| `retention` | `services/retention.ts` | hourly | Prunes old history, runs and deliveries; empties the trash; deletes files no item holds. |

## Data model

One SQLite database in the `TenantDO`. `db/schema.ts` holds the tables as a list of migrations (`MIGRATIONS`). The
`TenantDO` applies new entries when it starts. Migrations are additive only.

| Area | Tables |
|---|---|
| Accounts (Better Auth) | `user`, `session`, `account`, `verification` |
| Accounts (Plugboard) | `user_setting` (owner flag, notifications, appearance), `api_key`, `password_reset`, `user_dashboard` (home layout) |
| Workspaces | `workspace`, `workspace_member`, `member_access` (grants), `invite`, `nav_position` |
| Boards | `board_folder`, `board`, `field` (columns), `field_width`, `board_group`, `board_view`, `board_preset` |
| Items | `row` (values in JSON `data`, keyed by column id), `row_link` (connections), `row_activity` (history), `row_comment` |
| Computed values and counters | `row_dirty`, `board_dirty` (what to recompute), `seq` (item numbers) |
| Pages | `notebook`, `pane`, `public_link` |
| Files | `stored_file` |
| Automations and hooks | `automation`, `automation_run`, `webhook_subscription`, `webhook_delivery`, `inbound_hook` |
| Notifications | `notification` |
| Integrations | `integration_connection` (sealed credentials), `external_record` (a cache of the service's records) |
| System | `job` (the queue), `instance_setting` (server settings) |

Rules:

- Values in `row.data` are keyed by column id. Ordering everywhere is a float `position`.
- Timestamps are ISO strings with `Z`. Ids are UUIDs.
- JSON and boolean columns decode only if the table is in `JSON_COLUMNS` and `BOOL_COLUMNS`.
- A statement takes at most 100 bound parameters, so lists go in as `json_each(?)`.
- Row queries (`rowQuery`) run in SQL when SQL can read every value they ask about, else in a `DataGraph`. Both paths
  must give the same rows in the same order.

## File storage

- **The bucket.** Shared code uses the `FILES` binding as an `R2Bucket`. Every key is `t/selfhost/<key>` (`r2Key`).
  Uploads, avatars and exports live there.
- **The S3 store.** workerd has no R2. When `MODE=selfhost` and `FILES_S3_ENDPOINT` is set, the `TenantDO` subclass in
  `src/selfhost.ts` replaces `env.FILES` with an `S3Bucket` (`withFileStore`, `src/selfhost/storage/s3Bucket.ts`).
  `S3Bucket` implements the part of `R2Bucket` that shared code uses: `get` (also a range), `head`, `put` of streams,
  `delete` of one key or many (DeleteObjects), `list` with cursors, and multipart uploads. It signs requests with
  aws4fetch, uses path-style addresses (`<endpoint>/<bucket>/<key>`) and sends bodies as `UNSIGNED-PAYLOAD`.
- **Garage.** The default store is the `garage` container: one node, one bucket (`--default-bucket`), replication 1.
  `docker/garage/garage.toml` sets SQLite metadata with fsync on, a metadata snapshot every 6 hours, RPC on
  `127.0.0.1:3901` and the S3 API on port 3900 (region `garage`). It has no published port. The image has no shell.
  `FILES_S3_*` can point at another S3-compatible store.
- **Files of an older install.** Versions that ran `wrangler dev` kept the files in its local R2
  (`/data/state/v3/r2`). `docker/migrate-files.mjs` (service `migrate-files`, profile `migrate`, image target `node`)
  opens that folder with wrangler's Miniflare. It copies each object to the store with its content type. It skips a
  key that the store holds with the same size. At the end it compares the counts and the bytes, and writes
  `/data/state/v3/r2/MOVED`. While the old folder exists without that marker, the entrypoint waits and logs the command
  to run. Nothing deletes the old copy.
- **Metadata** is in `stored_file`: name, size, type, owner, preview state, and the time no item holds it any more,
  for the retention sweep.
- **Access.** Downloads go through `/api/v1/files/<id>` after an access check. Public links serve only the files their
  pages show.
- **Uploads** are read into memory. The limit is 100 MB (`MAX_UPLOAD_MB`), and an owner may set it lower.
- **Previews.** A self-hosted server has no Cloudflare Images binding, so it draws no preview pictures of uploaded
  pictures, PDFs or documents. Their tiles show the file type. Files open in the viewer as usual.
- **Outside storage.** A Files column can keep its files in Dropbox or Google Drive (`config.storage`). Uploads then go
  to the service, and Plugboard keeps the `stored_file` row with a reference (`remote`). Record columns of Dropbox and
  Google Drive files show the service's thumbnails.

## Email

workerd cannot open SMTP connections, so the app posts each message to the `mailer` container:

1. A service queues a `send_email` job (`services/mail.ts`).
2. The job posts the message to `SMTP_RELAY_URL/send` with `Authorization: Bearer <MAILER_TOKEN>`.
3. `docker/mailer/server.mjs` sends it with nodemailer through `SMTP_HOST`. Without `SMTP_HOST` it answers 503, and the
   app has email off.

Email carries invites, password reset links and notifications.

## Integrations

`src/integrations/` connects workspaces to outside services. The framework is generic: no code outside a provider's
own folder checks which provider it is. The frontend reads the providers from `/meta`, so a new provider needs no
frontend change.

| Part | Does |
|---|---|
| `base.ts`, `registry.ts`, `providers.ts` | The `Provider` contract (credential fields, OAuth, kinds of record, search, fetch, changes, create, update, webhooks, imports, files) and the list of providers. |
| `connections.ts`, `crypto.ts` | Connections per workspace and OAuth sign-in; credentials sealed with AES-256-GCM. |
| `http.ts` | The HTTP client: tokens, refresh, retries, and the read-only gate (a read-only connection never sends a write). |
| `records.ts`, `sync.ts` | The record cache (`external_record`) and syncs (webhooks or polling). |
| `automations.ts`, `imports.ts`, `files.ts` | Automation steps on records; boards imported from a service's records; file bytes, thumbnails and uploads for storage services. |

Providers, one folder each:

| Folder | Service | What it offers |
|---|---|---|
| `quickbooks/` | QuickBooks Online | Customers, invoices, estimates, bills; create and send invoices. |
| `paddle/` | Paddle Billing | Customers, subscriptions, transactions, products; signed webhooks; subscription steps. |
| `scope/` | Scope | Proposals, schedules, payment milestones, contacts, invoices; draft proposals. |
| `dropbox/` | Dropbox | Files on items, Files columns kept there, folder imports. |
| `gdrive/` | Google Drive | The same as Dropbox. |
| `slack/` | Slack | A step that posts messages to channels. |
| `ssh/` | SSH servers | A step that runs commands (password or key; each host key pinned). |

- **Sealing.** Credentials and tokens are sealed under keys derived with HKDF from the server's own secret, then from
  `SECRETS_KEY`. The first key seals and every key opens. The server's own secret (`_meta.secret`) always exists and
  is always first, so `SECRETS_KEY` never seals. A snapshot holds `_meta.secret`: without a passphrase, it holds the
  key next to the sealed values. Sealing is async, so it stays out of `ctx.db.tx`.
- **OAuth.** Sign-ins return to the SPA at `/integrations/callback`, which completes them through
  `POST /api/v1/integrations/oauth/complete`. A connection uses its own OAuth app, or the server's
  (`QUICKBOOKS_*`, `DROPBOX_*`, `GDRIVE_*`).
- **Webhooks** from services arrive at `/api/integrations/hooks/<token>`. They need a server that the service can reach.

## Frontend

React 19, TypeScript, Vite, TanStack Query and TanStack Virtual, Radix UI, React Router 7. The image builds it with
`PLUGBOARD_EDITION=selfhost`, and the app Worker serves `web/dist`. [web/CLAUDE.md](web/CLAUDE.md) has the details.

| Folder | Holds |
|---|---|
| `src/lib/` | `api.ts` (fetch wrapper, errors, 401 → sign-in), `hooks.ts` (queries, cache patching, optimistic updates), `realtime.ts` (WebSocket → cache updates), `types.ts` (narrows the generated `api-types.ts`), files, mentions, storage. |
| `src/board/` | The table view: virtualized grid, groups, cells and editors, column menus, filters and sort, the item panel, bulk actions, move and merge dialogs, the phone table. |
| `src/fields/` | Per column type: editors, renderers, width measuring, grouping, sorting, dates, durations, uploads. |
| `src/views/` | View types: Kanban, calendar, Gantt, files and gallery, table settings. |
| `src/widgets/` | Panes and home: the 12-column widget grid, the widget frame, widget types (pages, board view, notebook, summary, chart, calendar, Gantt, correlate, combine), tabs. |
| `src/notebooks/` | The TipTap Markdown editor, tokens for rows, pages, files and people, saving and conflicts, long text cells. |
| `src/automations/` | The automation list and the flow editor (nodes, branches, step settings, token picker). |
| `src/layout/` | The app shell (sidebar, start page), page kinds, new page dialogs, search palette, inbox bell. |
| `src/settings/` | Settings: account (profile, appearance, notifications, security, API keys), workspace (members, integrations, webhooks), server (workspaces, users, retention). |
| `src/pages/` | Route pages: sign-in, password reset, invites, public links and forms (`/p/<token>`), import, export, token reference, OAuth callback. |
| `src/pdf/` | PDF export made in the browser. |
| `src/theme/` | Color math, built-in color schemes, the scheme engine (CSS variables). |
| `src/components/` | Shared UI (menus, dialogs, tab strip), file thumbnails, the file viewer, the PDF viewer. |
| `src/styles/` | Plain CSS with design tokens in `tokens.css`. |

`src/edition.selfhost.tsx` takes the place of `src/edition.tsx` in this build. Heavy parts (editors, viewers, PDF
export) load as separate chunks on first use.

## External services

| Service | Used by | When |
|---|---|---|
| SMTP server | `mailer` | Invites, password resets, email notifications. Optional. |
| GitHub, Google OAuth | `app` (Better Auth) | Sign-in for existing accounts. Optional. |
| QuickBooks, Paddle, Scope, Dropbox, Google Drive, Slack | `app` | Integrations that a workspace admin connects. |
| SSH hosts | `app` | SSH automation steps. |
| Webhook targets | `app` (`deliver_webhook`) | Outgoing webhooks. Private addresses are refused. |
| monday.com API | `app` | The monday.com importer (read-only). |
| ACME certificate authority (Let's Encrypt or ZeroSSL, through Caddy) | `web` | HTTPS certificates when `SITE_ADDRESS` is a domain. |

## Development and tests

`scripts/dev.sh` runs a separate Compose project (`plugboard-dev`) from `docker-compose.yml` and
`docker-compose.dev.yml`, with settings from `dev/dev.env` (and `dev/local.env`, if it exists).

| Dev container | Role |
|---|---|
| `app` | The `node` image target. `docker/entrypoint.sh --dev` runs `wrangler dev`: the repository mounted, packages reinstalled when `package-lock.json` changes, wrangler rebuilds when `app/src` changes. `DEV_SEED=true` makes the dev accounts. `FILES_S3_ENDPOINT` is empty, so the files stay in wrangler's local R2. |
| `vite` | The Vite dev server on port 5173, with hot reload. It proxies the API to `app:8787`. |
| `mailpit` | Catches every email; read it at `http://localhost:8025`. |

The dev stack does not start `garage` or `web` (profile `prod`). It resets the `depends_on` of `app` (`!reset`), which
needs Compose 2.24 or later. `dev/dev.env` holds fixed dummy keys for the file store, because `docker-compose.yml`
requires them.

The dev accounts are `dev@`, `alex@`, `sam@` and `priya@plugboard.local`, password `plugboard-dev`. `npm run dev` is the
other way to work: it builds `web/` and runs `wrangler dev` on port 8787 without Docker.

The server image runs plain workerd, but the dev stack and `npm run dev` run `wrangler dev`. The two runtimes differ in
some behaviour, for example request bodies and bindings. To check such a change, build and start the normal stack
(`docker compose up -d --build`) in a copy of the repository with its own `.env`.

| Command | Does |
|---|---|
| `scripts/setup.sh` | Writes `.env` with generated secrets. Adds the missing keys to an existing `.env`. |
| `scripts/create-owner.sh` | Makes the first account through `/__setup/owner`, from inside the `app` container. It uses `bash` and `curl` in the server image (the token goes to curl in a header file, never on a command line), and Node in the `node` image. |
| `scripts/dev.sh` | Dev stack: `up`, `down`, `reset`, `logs`, `ps`, `build`, or any `docker compose` command. |
| `npm run typecheck`, `npm test` | Typecheck and test the server. |
| `cd web && npm run typecheck`, `npm test` | Typecheck and test the frontend. |
| `cd web && npm run gen:api` | Writes `web/src/lib/api-types.ts` from `shared-cases/openapi.json`. |

Tests:

- **Server.** `app/test/` tests pure logic on the real schema, through `test/sqlite.ts` (a `SqlStorage` on
  `node:sqlite`). Check route changes in the dev stack.
- **Self-hosted runtime.** `app/test/s3Bucket.test.ts` tests `S3Bucket` against a fake S3. With
  `FILES_S3_TEST_ENDPOINT` and the other `FILES_S3_TEST_*` variables set, it also runs against a real store.
  `app/test/selfhostDrain.test.ts` tests `drainBodies`.
- **Frontend.** Vitest unit tests in `web/src/**/*.test.ts`.
- **Shared cases.** Rules that exist in both the server and the frontend (filters, durations, relative days, mentions,
  webhook signatures, palette, roles, file kinds, row metadata) keep their cases in `shared-cases/*.json`, and both test
  suites read them.

## Limits

- **One process.** The server is one `TenantDO` in one workerd process. It does not scale out across containers. One
  request runs at a time between awaits; jobs run one at a time.
- **One file store node.** Garage runs as one node with replication 1. It keeps one copy of each file.
- **Board size.** A board holds at most 10,000 rows (`MAX_BOARD_ROWS`).
- **Uploads.** At most 100 MB each, read into memory.
- **Memory.** The idle `app` container uses about 100 to 150 MB. [INSTALL.md](INSTALL.md) asks for at least 512 MB.
- **Previews.** No preview pictures of uploaded files (no Cloudflare Images binding).
