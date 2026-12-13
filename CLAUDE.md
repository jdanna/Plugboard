# Plugboard (self-hosted edition)

Plugboard is a work-management server. It runs as a Cloudflare Worker with one Durable Object (`TenantDO`) that holds
the database, auth, API, jobs and live feed. A self-hosted server runs it in plain workerd (`workerd serve`) in Docker,
with `MODE=selfhost`. Its files are in an S3-compatible store (Garage, in the `garage` container). The dev stack and
`npm run dev` run the same Worker in `wrangler dev`. `INSTALL.md` is the user guide. `ARCHITECTURE.md` describes the
parts.

This repository is generated from a private repository that also holds the hosted service. Accepted pull requests are
applied there by hand and come back with the next export (`CONTRIBUTING.md`).

A security problem is reported in private (`SECURITY.md`), never in a public issue, pull request or commit message.
Do not describe how to use a security bug in a public commit message: say what the fix does.

## Layout

| Path | Content |
| --- | --- |
| `app/` | The app Worker: entry `src/selfhost.ts`, request path `src/worker.ts`, `TenantDO` `src/tenant.ts` |
| `web/` | React 19 SPA (Vite). Builds into `web/dist`, which the app Worker serves as static files |
| `shared-cases/` | JSON cases that backend and frontend must both pass; `openapi.json` is the API contract |
| `docker/`, `Dockerfile`, `docker-compose*.yml`, `scripts/`, `dev/` | The Docker stack, its setup and the dev stack |
| `docker/workerd/` | The workerd config template (`config.capnp.in`), the `ASSETS` Worker (`assets.js`) and the build step that fills them (`prepare.mjs`) |
| `docker/garage/garage.toml`, `docker/migrate-files.mjs` | The file store's config; the one-time move of old files from wrangler's local R2 into the store |
| `brand/` | Logo sources |

### App Worker (`app/src/`)

| Path | Content |
| --- | --- |
| `selfhost.ts` | Entry (`wrangler.selfhost.jsonc`). Its `TenantDO` subclass puts the file store in place of `env.FILES` (`withFileStore`) |
| `selfhost/drain.ts` | `drainBodies`: reads each request body whole before the answer goes out |
| `selfhost/storage/s3Bucket.ts` | `S3Bucket`: the part of `R2Bucket` that shared code uses, over an S3-compatible store (aws4fetch) |
| `selfhost/router.ts` | Every host is the one tenant `selfhost`; `/__setup/owner` makes the first account |
| `selfhost/index.ts`, `selfhost/backups/`, `selfhost/routes/backups.ts` | The edition hooks; snapshots to the owner's storage, and the restore of the whole server |
| `backups/` | The export archive (`export.ts`), reading one entry (`archive.ts`, `sources.ts`), the board restore (`restore.ts`), every table as rows (`tables.ts`), runs (`runs.ts`) |
| `worker.ts` | Static files with security headers (also `GET /api/openapi.json`, the API description from the web build), and the proxy to the `TenantDO` |
| `tenant.ts` | `TenantDO`: schema, auth, alarm, live feed, `init`, `devSeed` |
| `edition.ts` | Hooks for other editions. Empty here |
| `ctx.ts` | `Ctx`: `db`, `env`, `tenant`, `live`, `memo`, `waitUntil`. Every service takes it first |
| `db/sql.ts` | `Db`: synchronous SQLite helper (`one`, `all`, `raw`, `value`, `run`, `insert`, `update`, `get`, `whereIn`, `tx`, `meta`) |
| `db/schema.ts` | `MIGRATIONS`, `JSON_COLUMNS`, `BOOL_COLUMNS` |
| `api/` | `app.ts` (the Hono app), `deps.ts` (auth helpers), `validate.ts` (zod), `serializers.ts`, `routes/` |
| `services/` | Business logic. `entitlements.ts`: limits, which do nothing without a record (always here) |
| `fields/`, `formula/` | Column types and the formula language |
| `automations/` | Triggers, conditions, actions, engine, schedule |
| `integrations/` | Providers: dropbox, gdrive, github, quickbooks, scope, slack, ssh |
| `jobs.ts` | `job` table runner: `registerJob`, `registerPass`, `runDue`, `nextWake` |
| `realtime.ts` | Hibernating WebSocket hub (`GET /api/ws`) |
| `storage.ts` | `r2Key`: every R2 key is `t/<tenant id>/<key>` |
| `boardCache/` | Whole-board loads from stored values and from a copy in the files bucket (see "Board cache") |

## Commands

| Task | Command |
| --- | --- |
| Install | `npm ci` (root), `npm ci` (in `web/`) |
| Run the dev stack | `scripts/dev.sh` (`down`, `reset`, `logs`) |
| Run without Docker | `npm run dev` (builds `web/`, then `wrangler dev` on port 8787 with the seeded accounts) |
| Typecheck and test the app | `npm run typecheck`, `npm test` |
| Typecheck and test the frontend | `cd web && npm run typecheck`, `cd web && npm test` |

The seeded accounts: `dev@`, `alex@`, `sam@`, `priya@plugboard.local`, password `plugboard-dev`.

## Self-hosted server

- `app/wrangler.selfhost.jsonc` is a local runtime config. Never deploy it. The image build bundles the Worker from it
  (`wrangler deploy --dry-run`). `docker/workerd/prepare.mjs` copies its compatibility date and flags into the workerd
  config.
- Runtimes: the server image (`Dockerfile` target `runtime`) runs plain workerd and has no Node. `npm run dev` and the
  dev stack (target `node`) run `wrangler dev`. The two differ in some behaviour (request bodies, bindings). Check a
  change that depends on the runtime in the Docker stack too (`docker compose up -d --build` in a copy of the
  repository with its own `.env`).
- Webhooks and the step "Send a webhook" go through the workerd network service `public-net` (binding `PUBLIC_NET`,
  `allow = ["public"]`, in `docker/workerd/config.capnp.in`): workerd refuses a private address after the name lookup.
  The guard (`checkUrl` with `outbound(ctx)`, `services/webhooks.ts`) also refuses the compose services (`COMPOSE_HOSTS`),
  names without a dot and private address literals. The owner setting `webhooks_private` ("Allow webhooks to private
  addresses", Settings → Retention) sends them through the default service `internet` and allows private addresses.
  The guard then still refuses, by name, the compose services (`app`, `mailer`, `garage`, `web`, `caddy`,
  `migrate-files`), the names of `BLOCKED_HOSTS` and `BLOCKED_SUFFIXES` (`localhost`, `.local` and others), and loopback
  and link-local addresses. Any other private name or address is allowed, and its answer counts as private (`public:
  false`), so its body is hidden as for a private literal (`HIDDEN`). The mailer, the file store and SSH keep the service
  `internet`.
  `wrangler dev` has no `PUBLIC_NET`: there only the guard applies. Check a change here in the Docker stack (see
  "Runtimes" above).
- `docker/entrypoint.sh` passes a fixed list of variables (`names`) to the Worker. Add a new variable in three places:
  `names`, `docker-compose.yml` (`x-app-env`), and a `fromEnvironment` binding in `docker/workerd/config.capnp.in`.
- Files: workerd has no R2. With `FILES_S3_ENDPOINT` set, `S3Bucket` takes the place of `env.FILES`. Keys stay
  `t/<tenant id>/<key>` (`r2Key`). A new `FILES` call in shared code must be one that `S3Bucket` implements. Check with
  `grep -rn "FILES\." app/src --include=*.ts | grep -v saas/`. Else add the call to the adapter and to
  `app/test/s3Bucket.test.ts`.
- The databases are in `plugboard-data` (`/data/state/v3/do/plugboard-TenantDO/*.sqlite`). With the `uniqueKey`
  `plugboard-TenantDO` in the workerd config, workerd opens the files that `wrangler dev` wrote. Do not change it.
- `publicOrigin` is `PUBLIC_URL`. Allowed origins: `TRUSTED_ORIGINS`, and the local network with `DEV_SEED`.
- Email: `mail.ts` posts to `docker/mailer` (`SMTP_RELAY_URL`, `MAILER_TOKEN`).
- First account: `POST /__setup/owner` (Bearer `SETUP_TOKEN`, only while there is no user), called by
  `scripts/create-owner.sh` inside the container. Caddy answers 404 for `/__setup/*` and `/__backup/*`.
- There are no public sign-ups. Accounts come from the owner setup, invites and Settings → Users.
- Two-step verification: Better Auth's `twoFactor` (TOTP, backup codes) and `@better-auth/passkey` plugins
  (`auth/auth.ts`, tables `twoFactor` and `passkey`). A passkey sign-in counts as both steps. A passkey is bound to the
  host of `PUBLIC_URL`: a new address makes the passkeys useless. A new passkey needs a grant of the session first
  (`POST /me/passkey-grant`: the password; 5 minutes, used once; `auth/passkeyGrant.ts`). An account without a password
  has no TOTP and no new passkey: 409 `password_required` (`api/app.ts` `authRequest`, `auth/auth.ts` `hasPassword`).
  While TOTP is on, the password cannot be unlinked (409 `totp_on`). A TOTP code works once (`auth/totp.ts`, `_meta.totp_steps`). An owner's reset
  (`DELETE /instance/users/:id/two-factor`) turns TOTP off and removes the person's passkeys. The person gets an email
  for a passkey added and for TOTP on or off (`auth/notices.ts`). A snapshot holds both tables, as it holds passwords.
- Backups: destinations (`s3.ts`, `sftp.ts`; `encrypt.ts` seals the objects when the owner gives a passphrase) are a list in
  `_meta.backup_destinations` (secrets sealed with the server's own secret, `_meta.secret`). `runner.ts` writes a
  full export with every table, copies it to each destination that is on, and removes what `settings.ts` `keep` no
  longer keeps. It also deletes what an earlier snapshot or a stopped download left in the local bucket. The pass `selfhost_backup` gives `due`. `server.ts` restores the whole server: `readDump` awaits,
  `applyDump` replaces the database in one transaction. A new `_meta` key that belongs to the server and not to its data
  must go into `keepMeta` there. `resealFor` seals the destinations' secrets with the dump's `_meta.secret` before
  `applyDump`, which writes them in its transaction.
- `encrypt.ts` writes the format `PBENC2` (each chunk bound to the object's key and marked when it is the last; the
  object's name in the HKDF info of its key; the destination's salt in each header) and still reads `PBENC1`. Keep both readable.
- `workspace.ts` restores one workspace from the snapshot's tables. A row belongs to a workspace when a chain of
  `ON DELETE CASCADE` references leads to it: give a new table that hangs off a workspace such a reference. A copy
  names nothing that it leaves out (`leaveOutOfCopy`): no connection, no file kept in a connected service.
- A Durable Object refuses `PRAGMA foreign_key_check` and any statement that names a runtime table (`_cf_…`). The Node
  tests do not show this: try such SQL under `wrangler dev` or in the Docker stack.
- A new table that holds a board's content must go into `boardExport` (`backups/export.ts`), into `backups/restore.ts` and into
  `services/workspaceImport/` (Import → Another workspace).
- An export runs in steps (`ExportWriter`). A job writes a long one in slices (`exportSlice`: the upload, its parts and
  the place are kept in the files bucket beside the archive; `Defer` between two slices). The part size follows the
  archive's size (`partSizeFor`), so an upload stays below 10,000 parts. A board that cannot be read is named in the
  manifest (`failed_boards`), and the export goes on. A download's run and a snapshot's run name such boards. The
  saved state names the bytes after the last part (a new key at each save) with their length and SHA-256: a mismatch
  starts the export again.
- `Db` sets the `_meta` key `data_changed` at each write to a data table and when a migration applies (`QUIET_TABLES` in `db/sql.ts` lists the
  tables that do not count; `QUIET_COLUMNS` the columns whose updates do not count, such as the file sweep's `needs_check`). A new table that holds no data of the customer (a counter, a cache, a log) goes into that
  list. An unknown table counts as data.

## Rules for code in `app/`

### Workspaces stay isolated

A feature never reads, writes or combines data of two workspaces.

- Workspace data: boards, items, views, panes, notebooks, automations, webhooks, connections, files, public links.
- Customer-wide data, the only exceptions: accounts and sign-in, members and invites, settings of the organization,
  limits, the audit log, the inbox, API keys, "Link GitHub", and usage counts.
- A list that shows several workspaces (the sidebar, the home dashboard, search) shows each workspace's data next to
  the others. It never computes one value from two workspaces.
- The one way to move data between workspaces is a copy that a person starts: Import → Another workspace.
- A new feature that needs data of two workspaces needs the user's decision first.

### Database

- Database calls are synchronous. Only network calls (fetch, R2, email, WebCrypto) are async.
- A `TenantDO` runs one request at a time between awaits. Do not add locks.
- Do every `await` first or last in a handler. Do the database work of a write request in one `ctx.db.tx(() => …)`.
- A statement accepts at most 100 bound parameters. Pass lists as `json_each(?)` with `ids(list)` or `db.whereIn`.
- Timestamps are ISO strings with `Z` (`nowIso()`). Ids are `uuid()`.
- JSON columns and boolean columns decode only if the table lists them in `JSON_COLUMNS` and `BOOL_COLUMNS`.
- A board holds at most 10,000 rows (`MAX_BOARD_ROWS`).
- An item's values take at most 1 MB as JSON (`MAX_ITEM_BYTES`, `checkItemSize` in `saveRow`: 413 `item_too_large`).
  A Durable Object stores at most 2 MB in one row, and the row also holds a search copy of the text. A new path that
  writes `row.data` calls `checkItemSize`.
- Row queries (`rowQuery`) work in SQL when SQL can read every value they ask about, else in a `DataGraph` in
  JavaScript. Both paths must give the same rows in the same order (`app/test/rowQueries.test.ts`, `rowQueryFilters.*.test.ts`).
- Rows keep computed values and search text (`services/computed.ts`). A new value that can change without a row, link
  or column write (the clock, names outside the row) must make its type `volatile`. A type that shows a person's name
  sets `showsNames` (`invalidateNames`).
- `RowService.update` notes the columns that it wrote (`noteWritten`): linked rows are recomputed only when the write
  changed what they can show. A level of more than 5,000 linked rows waits in `row_dirty` for the `kept_values` pass.
- The file bytes are the `_meta` counter `usage:storage` (triggers on `stored_file`). The file sweep checks a big
  workspace in slices (job `file_sweep`); a write that names a file clears its check (`markHeld`).
- A column that reads through more than 4 boards in a row (`MAX_CHAIN` in `fields/base.ts`, `FieldType.hops`) is
  volatile: a graph loads and a write marks only 4 boards far. A new type that reads another board must give `hops`.
- A new table name must not start with `_`. A new foreign key to the same table or to a later table must be nullable.
- A change of a column's type that deletes values asks first: `POST /fields/{id}/type-check` (a read, in `READ_POSTS`;
  `FieldService.typeChangeLoss`) counts the values that the change would delete (`lost`) and those it keeps only in
  part (`changed`: the new value, read back into the old type, is not the old one), with the checks of the change, in
  a transaction that it rolls back. The web app (`board/typeChange.ts`) shows the counts in a danger dialog; with
  neither it asks nothing.

### Schema changes

1. Append a new entry to `MIGRATIONS` in `app/src/db/schema.ts`. Never edit an existing entry.
2. Update `JSON_COLUMNS` and `BOOL_COLUMNS` if the new columns need them.
3. Update the types in `app/src/models.ts`.
4. Make each migration additive (a new table, or a new column that is nullable or has a default).

### Routes

- Use `app/src/api/routes/workspaces.ts` (the `/me` route) as the pattern.
- Each module exports `router` (and `publicRouter` for public routes). `routes/index.ts` mounts every module.
- Read UUID path parameters with `uuidParam(c, "board_id")`. Validate bodies and queries with `body(c, Schema)` and
  `query(c, Schema)`.
- Auth: `currentUser(c)`, `actorOf(c)`, `accountUser(c)` (`api/deps.ts`). Context: `c.get("ctx")`.
- Throw service errors (`services/errors.ts`). `api/app.ts` turns them into `{detail, errors?}`.
- An unexpected error gives 500 and one JSON log line (`logError`, `errorLog.ts`): the place, the method, the path
  without the query, the tenant, the error and the stack. Never put a query, a body, a token or a cell value in it.
  `redactPath` replaces a secret path segment with `:token`: a new route with a secret in its path goes into its list.
- Keep the JSON response shapes. `shared-cases/openapi.json` is the contract.

### Jobs and alarms

- Queue a job with `enqueue(ctx, kind, payload)` (`services/events.ts`). Register its handler with `registerJob`.
- A job that is done leaves no row: `execute` deletes it (a kept row costs billed row writes). A failed job stays.
  Do not read a job's row after its run to learn the result.
- Notification emails stop at 30 an hour for one person and 1,000 an hour for the object (`takeMail` in
  `services/notifications.ts`, `_meta` `notify_mail`). The next email that goes out names the held-back count. When none
  comes, the job `notify_digest` at the start of the next hour sends one email with the count (`sendDigests`).
- Register periodic work with `registerPass` in the module that owns it, and import that module in `tenant.ts`.
- Do not poll. A pass that runs more often than hourly must give `due`.
- A board holds at most 100 automations and 10 scheduled automations that are on (`boardAutomationLimits`; a
  self-hosted server has no record, so these defaults apply). A name has at most 200 characters, a text in a step at
  most 20,000. A saved automation over a limit keeps working: only a save that adds is refused.
- An automation run is not one transaction. Each step is its own `ctx.db.tx`. A step that uses the network sets
  `static network = true`.
- Another request can change a row while a network step awaits. `RowService.update` writes from the row as stored
  now, not from the caller's copy, so an edit, a trash or a move made meanwhile stays. A remote step reads its row
  again in its last `ctx.db.tx` (`RemoteAction.freshTarget`, `link`, `addFile`) and stops when the row is gone, in the
  trash or moved. A step that made a record then names it in the run log.

### Files, email, secrets

- Build every R2 key with `r2Key(ctx, key)`.
- Seal integration credentials with `integrations/crypto.ts`. Sealing is async, so keep it out of `ctx.db.tx`.
- Google Drive asks for the scope `drive.file`: Plugboard reads only files it made or files a person chose in
  Google's picker (`integrations/picker.ts`, `web/src/integrations/`). The picker needs a project number and an API
  key: the connection's fields, or `GDRIVE_APP_ID` and `GDRIVE_API_KEY`. The picker route gives the browser a token
  only for a `drive.file` connection.
- `edition.oauthApps` is a hook for a server that supplies the OAuth app. A self-hosted server leaves it empty.
  `edition.linkApps` (the GitHub link through another database) is empty here too.
- Every OAuth state carries `s`, the tag of the browser session that started it (`sessionTag` in `api/deps.ts`).
  `complete` refuses a state from another session (`checkStateSession` in `integrations/connections.ts`). A state
  without `s` passes only for providers without `appTokens`, until it expires.
- `edition.identity` is a hook for a server that passes a checked request from one object to another. A self-hosted
  server leaves it empty, and `authenticate` then checks the cookie or the API key as before. The hooks `liveKeep`,
  `liveUser` (the live feed's socket), `usageElsewhere` (the limits), `sharedBucket` (several databases under one
  prefix of the files store) and `exportParts` (more archives of one download, `result.parts`) are for the same kind
  of server and are also empty here. `GET /instance/database` can hold `databases` (one entry for each database of
  such a server); this server never sends it.
- The web app sends the shown workspace in the header `X-Plugboard-Workspace`. It is a hint for a server that keeps
  each workspace's data apart. It gives no access, and this server ignores it. `/me` can name workspaces with a live
  socket of their own in `feeds`; this server names none.
- The web app sends a file as the body of `PUT /api/v1/files/raw` (`storeStream`): it streams to the file store and is
  not held in memory. The form routes still read the upload into memory (up to 100 MB, also a memory limit of the
  Durable Object). One large body is in memory at a time (`LargeBodyGate`): a route that reads one takes the turn after it checked who
  asks (`largeBodyTurn` in `api/deps.ts`). A JSON body may take
  30 seconds; after that its average rate must stay at 16 KB a second or more (`BODY_PACE` in `limitedText`, else 408).
- Do not put secrets in the repository. `.env` is git-ignored.

### GitHub

`app/src/integrations/github/` is the provider. Its files: `index.ts` (connect, tokens, sync, poll, imports, writes),
`entities.ts`, `graphql.ts`, `status.ts`, `hints.ts` and `hintFilter.ts`, `keys.ts` and `namedItems.ts` (item keys),
`repos.ts`, `actions.ts`, `people.ts`, `actions3.ts`, `stage3.ts` (workflow runs, releases), `identity.ts` ("Link
GitHub"), `manifest.ts` and `jwt.ts`, `markdown.ts`, `isWrite.ts`, `applied.ts`.

- A server connects GitHub through a GitHub App of its own. Each connection holds the app's keys: `app_id`, `app_slug`,
  `client_id`, `client_secret`, `private_key`, `webhook_secret`. The provider signs the app JWT itself (`jwt.ts`,
  RS256; a PKCS#1 key becomes PKCS#8). Installation tokens last 1 hour; `http.ts` makes a new one after a 401.
- The `GITHUB_*` variables are for sign-in with GitHub (`auth/auth.ts`). The integration ignores them.
- "Create the GitHub App for me" (`manifest.ts`, `api/routes/githubApps.ts`) needs `PUBLIC_URL`. The form posts to
  GitHub's two manifest pages: the CSP `form-action` allows only these (`FORM_TARGETS` in `worker.ts`,
  `app/test/cspFormAction.test.ts`). The manifest asks for every permission the integration uses, with Actions and
  Contents, and never for Workflows. An app made by hand can lack Actions or Contents: the connection page then shows
  a notice until the owner approves them (`stage3Notice`).
- The claim check (`claimOwn`): the person who connects must be the account itself or an admin of the organization.
- Webhooks reach the connection's own address (`/api/integrations/hooks/<token>`, checked with `webhook_secret`) only
  when GitHub reaches `PUBLIC_URL`. `webhookHints` reads the hints. `app/src/integrations/github/hints.ts` must pass
  `shared-cases/github-webhooks.json`. `hintsWanted` drops a webhook that concerns no cached record and no automation.
- Without webhooks, the poll does the work: every 5 minutes, or `settings.poll_minutes`; with webhooks, at least every
  30 minutes. It reads only watched repositories (linked records, "add new" automations), at most 20 per sync.
- Records are keyed by the GraphQL `id` (an opaque string; requests send `X-Github-Next-Global-ID: 1`). Only a
  `NOT_FOUND` node whose id is in the cache and whose repository the installation still reaches (the list is read
  again first) is a deletion; a `FORBIDDEN` node is `UNREACHABLE`.
- Item keys (`<prefix>-<row number>`, `settings.item_prefix`; `RESERVED_PREFIXES` refused): a pull request of the
  repository's people names items, and the sync sends `record.named` to boards with a `github.record_named` automation.
  The sync never adds subitems: the step `github.named_subitem` does. Branch names follow
  `shared-cases/github-branch-names.json`.
- People: table `integration_identity` (migration 12), linked through "Link GitHub" (PKCE, the session tag, no token
  kept). Steps match people by GitHub account id only. Audit events `identity.linked`, `identity.unlinked`.
- Safety: board values in GitHub Markdown pass `escapeValue` (`markdown.ts`), also in the generic steps
  (`Provider.valueEscape`: not a milestone's title or a release's name, which GitHub shows as plain text). No step merges, pushes, publishes a
  release or deletes. A read-only connection refuses writes (`isWrite`: a GraphQL query is a read).
- `GITHUB_API_BASE` and `GITHUB_WEB_BASE` replace GitHub's addresses only with `MODE=dev` (pass them with `--var`).
- Tests use an in-memory GitHub (`app/test/fakeGithub.ts`, `fakeGithubStage3.ts`). The repository has no `graphql`
  dependency: check a changed GraphQL document by hand against GitHub's public schema
  (`https://docs.github.com/public/fpt/schema.docs.graphql`).

### Integrations framework

- The base class `Provider` (`integrations/base.ts`) holds every hook, with defaults that keep older providers as they
  were: `appTokens`, `readsHints`, `webhookHints`, `hintsWanted`, `syncMinutes`, `ImportSpec.extraFilters`,
  `ImportSpec.newStatuses`, `ImportChild.sameKind`, `waitWhere`, `listChoices` with a context, `isWrite` with a body, `searchLight` (a picker's search of names only: a hit outside the
  cache is `pending` and is read with `/records/pick`),
  `connectionDetails`, `connectionFields`, `connectionSettings`, `matchesFor`, `notApplied`, `mentions`, `resolveKey`,
  `mentionLabel`, `mentionNote`, `usableByHelp`.
- An import's day filter `since` comes with `since_at`, the reader's local midnight (`sinceAt` in `integrations/base.ts`).
  Providers that read times (Paddle, GitHub) start there; QuickBooks and Scope compare calendar days.
- The cursor's hints (`CursorHints`): the provider returns in its new cursor only the hints it did not read.
- `today(conn, now)`: the date that record statuses read (an invoice falls overdue). Default: the UTC date. QuickBooks
  reads the connection setting `timezone` (an IANA name; empty: UTC), because a due date is a day where the company is.
- `settle` runs in the sync and in `observed` (steps, refreshes). QuickBooks keeps an invoice voided when the cache holds
  it as voided and its total is still 0: a new internal note would else make it "Paid". A step that writes a note on a
  voided invoice keeps the word "Voided".
- Number values of remote steps go through `remoteNumber` (base.ts): a comma must group three digits ("1,250.00"); a
  decimal comma ("12,50") is refused. A server error (5xx) to a write gives `unsureWrite`: the change may exist.
- QuickBooks references (`findRef`): a name first; "Parent:Name" is the full name (`FullyQualifiedName`); "#1042" is an
  id. Text of digits alone is a name first, and an id only when no record has that name. With `create_items`, such
  text never makes a new service when an item has that id. Two records with one name are refused. A unit price keeps 5 decimal
  places (`UNIT_PRICE_DECIMALS`); an amount keeps 2. "Turn the estimate into an invoice" gives the invoice that the
  estimate links already (`LinkedTxn`; the run log says when it is voided), else makes one (also when the linked
  invoice no longer exists), copies every line but a subtotal, and names a total that differs.
- An import into a board again changes no automation whose steps a person changed, never turns one on, and writes
  `automation.created` and `automation.changed` audit events.
- Baseline tests pin the behaviour of the older providers. Never edit them to make a change pass:
  `app/test/automationMeta.test.ts`, `automationMetaSnapshot.ts`, `fixtures/automationMeta.baseline.json`,
  `automationDefinitions.test.ts`, `automationMatching.test.ts`, `automationGuards.test.ts`, `remoteActionRuns.test.ts`,
  `syncDispatchBaseline.test.ts`, `syncCache.test.ts`, `syncGuards.test.ts`, `integrationImportBaseline.test.ts`,
  `integrationImportCases.ts`, `integrationBaselineWorld.ts`.
- `checkAutomations` (`automations/check.ts`) runs the checks of a save on every saved automation, in a transaction it
  rolls back, and lists those that fail (ids, trigger keys, reasons; never a name). No route of this edition calls it:
  call it from a test on a copy of the database. No automation that passed on the old code may fail on the new code.

### Audit log

- `services/audit.ts` `record(ctx, by, action, target?, detail?)` writes one row of `audit_event`. Call it in the
  transaction of the change. It never throws. An event holds no secret, token, password or cell value.
- It covers accounts, members, workspaces, pages, public links, automations, webhooks, API keys, connections, exports,
  imports, restores and instance settings. Item edits stay in `row_activity`. A new action that changes access or
  settings must call `record`.
- `row_activity` keeps a text that equals its value only once: read an entry through `withTexts`
  (`services/activity.ts`). A value over 20,000 characters is cut (`meta.truncated`). Long-text history leaves after
  90 days (`pruneLongTexts`).
- Owners read it in Settings (`GET /instance/audit`, `/instance/audit.csv`). The retention kind `audit_events`
  (365 days) trims the table.

### Sessions, tokens and the hand-over

- API keys get 403 `code: "session_required"` (`browserUser` in `api/deps.ts`) on the routes that change a password,
  two-step verification, the owner role, a deactivation or an account's deletion, and on "Download everything".
- The second check before a restore and before "Download everything" is the person's password (`confirmIdentity` in
  `services/authAdmin.ts`, 10 wrong passwords an hour). An account without a password gets 409 `password_required`.
- A path that ends a person's sessions outside the auth routes calls `closeLive` (`services/sockets.ts`). A removal from
  a workspace and a change of a role or of grants call `closeLocal`. `edition.sessionsEnded` is empty here.
- A reset request by address never makes a valid link useless (`services/passwordResets.ts`: 10 minutes, at most 3
  links, at most 5 emails a day). The invite page sends its token in request bodies (`/invite#<token>`).
- When a person is deactivated or leaves a workspace, their public links, forms, calendar feeds, inbound hooks,
  webhooks, automations and running imports pass to an owner and keep working (`services/handOver.ts`). Nothing acts
  as a deactivated person: what such a person still holds passes at its first use or in the hourly retention pass.
  Of a member with restricted access, only the links that show the same to the owner pass (`keepsScope`); a public
  link never shows more than its creator could see. A deactivated member counts as a member who left (`presentIds`):
  admins see their private pages, so the links on them keep working. A workspace import passes only when the person
  had full access to the source; else it fails and its undo runs (`imports_stopped`).

### Database size

- `services/dbSize.ts` shows the owners how full the database is (Settings → Organization → Database size). The limit is
  `DB_LIMIT_BYTES` (10 GB, decimal: the limit of a SQLite Durable Object on Cloudflare). Files are not in the database.
- A scan (the job `db_size_scan`, in slices) estimates the bytes per board and per part of the organization. "Indexes
  and free space" is the real size less every estimate. The scan never uses `dbstat` or a page PRAGMA and never names a
  `_cf_…` table.
- `_meta` keys: `db_size:scan` (progress), `db_size:report` (the last report), `db_size:notified` (the highest
  milestone emailed). A scan starts on the page when the report is older than 24 hours, or with Refresh (not within 10
  minutes of the last one).
- The hourly retention pass emails the active owners at 50, 75, 90 and 95 % of the limit, once per upward crossing.
- From 95 % of the limit, `checkDbRoom` refuses new items, the start of an import and a restore as a copy (402
  `LimitReached`). Edits and deletes still work.
- A new table that holds a board's data must get a rule in `TABLE_RULES` in `services/dbSize.ts`.
- "Empty trash" (`DELETE /workspaces/{id}/trash`, workspace admins; `emptyTrash` in `services/retention.ts`): it deletes
  now what the trash shows the caller (private pages of other members stay), with the purge of the retention pass, and
  writes `trash.emptied` with the counts. One call deletes at most `EMPTY_LIMITS` (50 boards, 10,000 items, 200
  notebooks and 200 panes; the oldest first) and answers `more: true` when the trash holds more; the web app calls again
  until it is false. The Trash dialog and the Database size page offer it after a danger confirmation. A trashed board
  keeps its space until the trash is emptied or its time passes.

### Board cache

A whole-board load (`POST /boards/{id}/rows/query {}`, what the board page sends) of a big board costs the `TenantDO`
only the rows that changed since a copy (`app/src/boardCache/`).

- `lines.ts`: a whole board for a member with full access is built from stored and kept values, without computing a
  value (`wholeBoardRows`), when every column is stored or kept and the kept values are current. Its rows equal
  `rowsPayload`'s, byte for byte (`app/test/boardLines.test.ts`).
- A copy is one object in the files bucket, `board-cache/<board id>/<uuid>.ndjson`: one JSON line per live row, each
  starting with `{"id":"…"`. The table `board_cache` names a board's copy. Migration 9's triggers log in `board_change`
  each row of such a board whose answer can change: its columns, its kept values (`computed`), its comment count, its
  subitem count, a deleted group.
- `serveWholeBoard` answers with the copy's key in the header `x-tsaas-board-cache` and only the changed rows
  (`skip`, `rows`). The app Worker (`worker.ts`, `boardCache/merge.ts`) reads the copy, drops the skipped lines, adds the
  rows and streams a normal answer (`x-plugboard-rows: cache`). When the copy is missing, it asks again with
  `x-tsaas-no-board-cache`. Both headers are in `TENANT_HEADERS`, so a client cannot send them.
- A row query with `fields` (only those columns in `values`; the summary and chart widgets of a public page) never comes
  from the copy: a whole board for a member with full access builds only the asked columns from stored and kept values.
- `POST /boards/{id}/rows/tally` (`tallyRows` in `api/routes/rows.ts`; in both `READ_POSTS` lists) gives each distinct
  set of values of the asked columns (and `$group`) with its row count. It reads the columns in SQL when SQL can read
  them (`scanValues`), else the rows in pages of 1,000. The summary and chart widgets use it (about 40 ms and a few KB
  for 10,000 rows, in place of 290 ms and 4.5 MB). Its counts must equal the rows of `rows/query` (`app/test/rowTally.test.ts`).
- The Worker reads a `rows/query` body into memory only with a `Content-Length` of at most 1 MB (`mergeMode`,
  `MERGE_BODY_BYTES`). Any other body goes on as a stream with `x-tsaas-no-board-cache`, and the answer comes in full.
- A merged answer is not in board order: the changed rows come after the copy's lines. Every client gets the merge, so
  the contract (`shared-cases/openapi.json`, `GET /boards/{id}/rows` and `rows/query`) says that a whole-board list has
  no fixed order and how a client sorts it. The web app orders the rows itself (`isWholeList`).
- No copy: a board under `limits.minRows` (1,000) live rows, a subitems board, a board with a volatile column, kept
  values that are not current, a new `computed_version` or other columns than the copy's, or more than
  `limits.maxChanges` changed rows. These boards get the answer in full, and a big one queues a build.
- Jobs: `board_cache` builds a copy (the row goes in first, so writes during the upload stay in the log);
  `board_cache_cleanup` deletes a replaced copy 10 minutes later; the daily pass `board_cache_sweep` deletes objects
  that no row names, and the `board_change` rows of boards without a copy. A deleted or purged board and a deleted
  workspace drop their copies at once.
- A restore of the whole server forgets every copy (`forgetAllCopies`); a board or workspace restore drops the copies of
  its boards (`dropBoardCache`).
- The version of a public page reads the copy's key and `seq` and the highest `seq` of `board_change` of a board with a
  stored copy, not its rows (`CACHE_MARK` in `services/publicLinks.ts`). While a copy is the board's, its change number
  must only grow: delete entries only up to a new copy's `seq` in the step that names it, or with the cache row.
- Rule: a new part of a row's answer that reads outside the row must write `board_change` (a trigger), or keep the board
  out of the cache. `fuzz` (`app/test/boardCacheWorld.ts`) runs random writes and compares the merged answer with
  `rowsPayload`: add the new write there. Each seed is a test file of its own (`boardCache.random.*.test.ts`), so the
  seeds run at the same time.
- Self-hosted: on (no entitlements record). The Worker reads the copy through the S3 store (`selfhostRouter.files`).

### Formula tiles

A summary widget can hold formula tiles (`formulas` in the widget JSON, at most 12): a formula over all items of the
widget's boards, for example `SUM({Earnings}) / MAX(1, DAYS(LATEST({Date}), EARLIEST({Date})) + 1) * 7`. The server
computes the answer. Both editions have it.

- `formula/aggregate.ts` (pure) holds the language. A "total" function (`SUM`, `AVG`, `MEDIAN`, `MIN`, `MAX`,
  `EARLIEST`, `LATEST`, `COUNT`, `COUNTUNIQUE`, `COUNTROWS`, `SUMIF`, `COUNTIF`, `AVGIF`) runs its arguments for each
  item and reduces them. The outer formula then runs once. The total names live in `AGGREGATES`, never in `FUNCTIONS`:
  formula columns and automation text must not change. `/meta` gives them as `tile_functions`.
- The total is the first call of a total name, from the outside in, that holds a column outside any other call of a
  total name. A column outside a total is an error. An item in error is left out and counted (`skipped`).
- `services/tileCheck.ts` turns names into column ids and checks a save (`checkTiles`, called by `summaryWidget()` in
  `services/layouts.ts`). `services/tiles.ts` `evaluateTiles` reads each board once for all tiles of the widget.
- `services/layouts.ts` must not import `services/tiles.ts`: it imports a route module (`rowQuery`), and the bundled
  Worker then fails at start with an import cycle. The Node tests do not show this: start `npm run dev` after a change
  to these imports.
- Reads: `scanValues` (`api/routes/rows.ts`) reads only the named columns in SQL when SQL can read them. Else the rows
  load as in a row query. Both ways must give the same answer (`app/test/tiles.test.ts`).
- Limits are counts, never time: `TILE_MAX_STEPS` (3,000,000 evaluation steps for one request), 20 totals in a
  formula, 2,000 characters.
- Answers are kept in memory for each database while `Db.writes` does not change, at most 5 minutes (a filter or a
  formula can ask about "today").
- Routes: `POST /workspaces/:workspace_id/formulas/evaluate` (also the editor's preview; in both `READ_POSTS` lists)
  and `GET /public/:token/panes/:pane_id/widgets/:widget_id/formulas`. The public route reads the stored formulas,
  boards and filters, as the link's creator. A public page never gets a formula's text (`publicWidgets`), and an
  error there names no column.
- A formula reads only boards of the widget, and each must be a board of the request's workspace (else 404).
- A formula that calls `TODAY()` or `NOW()` makes the public page's version change every 5 minutes (`readsClock`).
- `TODATE(text, order='MDY')` (`formula/parseDate.ts`, in `FUNCTIONS`: columns, automation text and tiles) reads a
  date from text in the usual formats. It never reads the clock or a locale. A time without a zone is UTC. `DATE(text)`
  and `toDate` stay strict (ISO only): a change there would change kept values of formula columns.

### Live feed

One person has at most 20 live sockets in an object (`MAX_SOCKETS_PER_USER`; the next gets 429). A socket narrows its
subscription at most 10 times a minute (`MAX_SUBSCRIBE_PER_MINUTE`). Over that it hears every visible board until the
minute ends, so no event is lost. The same list again writes nothing.

Call `publish` to push a message to `ctx.live`. The `TenantDO` broadcasts after the request. The frontend's
`web/src/lib/realtime.ts` depends on the event registry from `/meta`.

A member whose grant on a board covers only some views hears a row's id only for a row that the views show
(`RowSight` in `realtime.ts`).

Background work (`app/src/tenant.ts`): `ctx.readInBackground(run)` keeps the object alive for work that only reads,
such as the build of a public page's search text. It does not count in `busy()`, and `run` gets a `stopped()` check
that turns true after `stopReads`. Work that writes must use `ctx.waitUntil`. `stopReads` also forgets the answers kept
in memory for the database (`src/kept.ts`: `registerKept`, `forgetKept`); a restore of the server or of a workspace
calls `forgetKept`. A new answer kept in memory per database must call `registerKept`.

The search text of a public page keeps at most 2,000 characters of each column (`SEARCH_TEXT_MAX`) and marks such rows
`cut`. A search that the kept start does not match reads the whole text of these rows. The store has limits of texts,
rows and characters (`searchLimits`).

## Frontend (`web/`)

Read `web/CLAUDE.md` for the structure, query keys, conventions and pitfalls.

## Tests

- `app/test/`: pure logic on the real schema through `test/sqlite.ts` (a `SqlStorage` on `node:sqlite`). Check route
  changes in the dev stack.
- `app/test/s3Bucket.test.ts` runs `S3Bucket` against a fake S3. Set `FILES_S3_TEST_ENDPOINT` and the other
  `FILES_S3_TEST_*` variables to also run it against a real store. `app/test/selfhostDrain.test.ts` tests `drainBodies`.
- Add a shared case in `shared-cases/` when backend and frontend must agree on the same logic.

## Writing style

Write prose, comments, commit messages and documentation in Simplified Technical English: short sentences, active
voice, one idea per sentence. Keep code identifiers and standard technical terms intact.
