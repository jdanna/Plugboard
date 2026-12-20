# Installing and running Plugboard yourself

Plugboard is a hosted service at [plugboard.cc](https://plugboard.cc). This page covers running one Plugboard server
on your own machine with Docker. A self-hosted server is one installation: its own accounts, workspaces, files and
settings. It has no billing, no plan limits and no admin dashboard.

The server runs the same code as the hosted service, in Cloudflare's open-source runtime
([workerd](https://github.com/cloudflare/workerd)). Its database and settings live in a Docker volume on your machine.
Its files live in [Garage](https://garagehq.deuxfleurs.fr), an S3-compatible file store in its own container, or in an
S3-compatible store of your choice. Nothing is sent to Cloudflare.

## Install

Needs Docker with Compose, and `openssl` for the setup script. The images are tested on Linux on x86-64.

```bash
./scripts/setup.sh            # writes .env with fresh secrets (once)
docker compose up -d --build
./scripts/create-owner.sh     # the first account (see below)
open http://localhost:8080
```

The first build takes a few minutes. `docker compose logs -f app` shows the server starting. Later starts take a few
seconds.

## Accounts

Plugboard has no public sign-up page. An administrator adds every account.

### The first account

The first account owns the server (an *owner*) and gets a starter workspace with example boards.

1. Start the stack: `docker compose up -d`.
2. Run the script, and answer its questions (email, name, workspace name, password):
   ```bash
   ./scripts/create-owner.sh
   ```
   You can also give the first three on the command line: `./scripts/create-owner.sh you@example.com "Your Name" "Acme"`.
   The script always asks for the password, so it never appears in your shell history.
3. Sign in at `PUBLIC_URL`.

The script works only while the server has no account. A second run is refused. It talks to the app inside its
container with `SETUP_TOKEN` from `.env`, so it never goes through the public address.

### More people

Sign in as an owner, then do one of these:

- **Invite by email** (needs email, see `SMTP_HOST`): *Settings → Workspace → Members* or *Settings → Organization →
  Users*. The person gets a link, picks a name and a password, and joins the workspace with the role you chose.
- **Create the account yourself** (no email needed): *Settings → Organization → Users → Create account*. Give the
  person the email and password you set. They can change the password under *Settings → Security*.

To make someone else an owner, open their menu under *Settings → Organization → Users* and choose *Make owner*.

## Configuration

`scripts/setup.sh` writes `.env`. After a change, run `docker compose up -d`.

The server refuses to run with a weak secret: it answers every request with 503 and names the variable. A weak secret
is a value of `.env.example` (`change-me`) or of `dev/dev.env`, or a `SECRETS_KEY`, `MAILER_TOKEN` or `SETUP_TOKEN`
shorter than 16 characters. `DEV_SEED=true` is refused unless `PUBLIC_URL` is a local or LAN address. On a new, empty
server, run `./scripts/setup.sh --force --new-server`. On a server with data, replace the weak value in `.env` with the
output of `openssl rand -hex 32`. For `SECRETS_KEY`, keep the old value after a comma (`SECRETS_KEY=<new>,<old>`), so
that the values sealed with it still open.

| Variable | Default | |
|---|---|---|
| `PUBLIC_URL` | `http://localhost:8080` | The address people use. Links in email and sign-in use it. |
| `TRUSTED_ORIGINS` | | More addresses that may sign in and call the API, comma-separated (e.g. `http://192.168.1.20:8080`) |
| `SITE_ADDRESS` | `:80` | A domain enables HTTPS (see below) |
| `HTTP_PORT`, `HTTPS_PORT` | `8080`, `443` | Ports on this machine |
| `MAIL_FROM` | `Plugboard <plugboard@example.com>` | The sender of every email |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USERNAME`, `SMTP_PASSWORD`, `SMTP_SECURITY` | , `587`, , , `starttls` | Email: invites, password reset links, notifications. Empty `SMTP_HOST`: no email (create accounts yourself). `SMTP_SECURITY`: `starttls`, `ssl` or `none` |
| `GITHUB_*`, `GOOGLE_*` | | Sign-in with GitHub or Google for existing accounts; callback `$PUBLIC_URL/api/auth/callback/<provider>`. Not the GitHub integration (see "GitHub") |
| `QUICKBOOKS_*`, `DROPBOX_*`, `GDRIVE_*` | | OAuth apps for integrations; redirect `$PUBLIC_URL/integrations/callback`. Empty: each connection gives its own |
| `GDRIVE_APP_ID`, `GDRIVE_API_KEY` | | Google's file picker for connections on `GDRIVE_CLIENT_ID`: the project number and a browser API key (see "Google Drive"). Empty: no picker |
| `SECRETS_KEY` | generated | A spare key that can open sealed credentials. The server seals with its own secret, which is in the database. A restore does not need this key. |
| `MAILER_TOKEN` | generated | Between the app and its mailer container |
| `SETUP_TOKEN` | generated | Lets `scripts/create-owner.sh` make the first account |
| `FILES_S3_ACCESS_KEY_ID`, `FILES_S3_SECRET_ACCESS_KEY` | generated | The key of the file store's bucket (see "File storage") |
| `GARAGE_RPC_SECRET` | generated | Garage's internal secret |
| `FILES_S3_ENDPOINT`, `FILES_S3_BUCKET`, `FILES_S3_REGION` | `http://garage:3900`, `plugboard-files`, `garage` | The file store (see "File storage") |

## File storage

The server keeps uploaded files, preview pictures and export archives in an S3-compatible store. By default this is
Garage, in the `garage` container. Garage keeps the files in the `garage-data` volume, and its index of the files in
the `garage-meta` volume. It has no port on your machine: only the app reaches it. `scripts/setup.sh` makes its keys.

Do not change `FILES_S3_ACCESS_KEY_ID` or `FILES_S3_SECRET_ACCESS_KEY` after the first start. Garage creates the key
once, and the app then cannot read the files with a new key.

### Another S3-compatible store

You can keep the files in another store, for example Amazon S3, Backblaze B2, MinIO or Cloudflare R2:

1. Create a bucket that holds nothing else, and a key that can read, write, list and delete in it.
2. Set these values in `.env`:
   ```
   FILES_S3_ENDPOINT=https://s3.eu-central-1.amazonaws.com
   FILES_S3_BUCKET=my-plugboard-files
   FILES_S3_REGION=eu-central-1
   FILES_S3_ACCESS_KEY_ID=...
   FILES_S3_SECRET_ACCESS_KEY=...
   ```
   The server uses path-style addresses (`<endpoint>/<bucket>/<key>`). For Cloudflare R2, the endpoint is
   `https://<account id>.r2.cloudflarestorage.com` and the region is `auto`.
3. Run `docker compose up -d`.

The `garage` container still starts, because the app waits for it. It holds no files then. Move existing files to the
new store with a tool such as `rclone` before you change the values.

Do not use the file store as a backup destination. A backup must be on other storage (see "Backups").
### Google Drive

A Google Drive connection uses the scope `drive.file`. Plugboard reads and changes only the files it made in Drive and
the files a person chooses in Google's file picker ("Choose from Google Drive"). It does not see the other files and
folders. Plugboard makes its upload folder itself, also when Drive has a folder of that name already.

1. In the Google Cloud console, create a project. Enable the **Google Drive API** and the **Google Picker API**.
2. Set up the consent screen and add the scope `.../auth/drive.file`.
3. Create an OAuth client of type *Web application* with the redirect URI `$PUBLIC_URL/integrations/callback`.
4. Create an API key. Restrict it to the Google Picker API and to the websites `$PUBLIC_URL/*` and
   `https://docs.google.com/*`.
5. Copy the project number from the project's *Welcome* page.

Give these values to the server or to one connection:

- The server: set `GDRIVE_CLIENT_ID`, `GDRIVE_CLIENT_SECRET`, `GDRIVE_APP_ID` (the project number) and `GDRIVE_API_KEY`
  in `.env`. Then run `docker compose up -d`.
- One connection: enter the client ID and the client secret when you connect (Settings → Integrations). Then enter the
  project number and the API key in the connection's settings.

Without the project number and the API key, the connection works, but it has no file picker: it links only the files
that Plugboard uploaded. A connection made by an earlier version keeps its access to all of Drive, and has no picker,
until its next sign-in.

### GitHub

A GitHub connection uses a GitHub App that you own. The `GITHUB_*` variables in `.env` are for sign-in with GitHub
only: the integration does not use them. Each GitHub connection holds the keys of its app (Settings → Integrations).
The app writes comments and changes as `<app name>[bot]`.

Make the app in one of two ways:

- **Create the GitHub App for me** (in the connect dialog): Plugboard sends GitHub a manifest with the name, the
  permissions, the events, the webhook URL and the callback URL. You confirm on GitHub, and Plugboard stores the keys.
  Then you install the app on the repositories. This needs `PUBLIC_URL` (the callback is
  `$PUBLIC_URL/integrations/callback`). The manifest asks for every permission that Plugboard uses, also
  **Actions** and **Contents** for workflow runs and releases. It never asks for Workflows.
- **By hand**: follow the steps in the connect dialog. Set the callback URL to `$PUBLIC_URL/integrations/callback`
  and turn on **Request user authorization (OAuth) during installation**. Do not give the **Workflows** permission.
  Then enter the app ID, the app's name from its address (`github.com/apps/<name>`), the client ID, a client secret,
  the private key (the whole `.pem` file) and the webhook secret.

An owner of the GitHub account (or an admin of the organization) must install the app. Plugboard refuses an
installation that the person who connects does not own.

Changes reach Plugboard in two ways:

- **Webhooks**: GitHub sends each change to the connection's webhook URL (`$PUBLIC_URL/api/integrations/hooks/…`, on
  the connection's settings page). GitHub must reach `PUBLIC_URL` from the internet, and the app needs its webhook
  secret. A server with webhooks still checks GitHub at least every 30 minutes.
- **Without webhooks** (a server on a private network): Plugboard checks GitHub every few minutes (5 by default). It
  reads only the repositories that a board links or that an automation adds items from.

People link their GitHub account in Settings → My account → **Link GitHub**. A step then assigns them or asks them for
a review. The link uses the app of a GitHub connection in one of the person's workspaces. A person who signs in with
GitHub is linked already.

## HTTPS

Caddy (the `web` container) gets a certificate from Let's Encrypt when `SITE_ADDRESS` is a domain that points at this
machine, with ports 80 and 443 open:

```
SITE_ADDRESS=plugboard.example.com
PUBLIC_URL=https://plugboard.example.com
HTTP_PORT=80
HTTPS_PORT=443
```

Behind a proxy of your own, keep `SITE_ADDRESS=:80`, point the proxy at `HTTP_PORT`, and set `PUBLIC_URL` to the
address the proxy serves.

## Updating

```bash
git pull
./scripts/setup.sh            # adds the keys that a new version needs to .env, and keeps every other value
docker compose up -d --build
```

Database changes apply on their own when the server starts using the new version.

`./scripts/setup.sh --force` writes a new `.env` with new secrets. It first copies the old file to
`.env.bak-<time>`. It refuses a server whose data volumes exist, because new secrets cannot open its files, its stored
credentials or its encrypted backups. Use `--force --new-server` only for a new, empty server.

### From a version that ran in `wrangler dev`

Versions before December 2026 ran the server in `wrangler dev` and kept the files in the `plugboard-data` volume. The
current version runs plain workerd and keeps the files in Garage. The databases stay where they are. Move the files
one time:

1. Stop the old stack: `docker compose down`.
2. Get the new version: `git pull`.
3. Add the file store's keys to `.env`: `./scripts/setup.sh`.
4. Build the images: `docker compose --profile migrate build`.
5. Copy the files into Garage:
   ```bash
   docker compose --profile migrate run --rm migrate-files
   ```
   It prints the number of objects and bytes on both sides. When every file is in Garage, it writes the marker file
   `/data/state/v3/r2/MOVED`. If it stops before that, run it again: it continues where it stopped.
6. Start the server: `docker compose up -d`.

The server does not start before the move is done: its log says what to run, and it starts by itself when the move
ends. The move never deletes the old files. They stay in the `plugboard-data` volume (`/data/state/v3/r2`).

When you have checked the files in the new version (open a few, download an export), you can delete the old copy to
free the space:

```bash
docker compose run --rm --entrypoint rm app -r /data/state/v3/r2
```

To go back to the earlier version before you delete the old copy: stop the stack, check out the earlier version, and
start it with `docker compose up -d --build`. It opens the same databases and its own copy of the files. Files that
people uploaded in the new version are not in that copy.

Update when a release fixes a security problem. Its notes start with **Security**. To get an email for each one, open
the repository on GitHub and select **Watch**, **Custom**, then **Releases** and **Security alerts**. Only the latest
release gets security fixes (`SECURITY.md`).

The app container runs as the user `node`, not as root. A data volume that an older version made belongs to root.
If the app stops at start and names this command, run it one time, then start the server again:

```bash
docker compose run --rm --user root --entrypoint chown app -R node:node /data
docker compose up -d
```

## Containers and data

| Container | |
|---|---|
| `app` | The server: API, sign-in, automations, the live feed and the web app (workerd on port 8787 inside the network) |
| `garage` | The file store: uploaded files, preview pictures, export archives (S3 API on port 3900 inside the network) |
| `mailer` | Sends the app's email through your SMTP server |
| `web` | Caddy: the public address, HTTPS |

| Volume | |
|---|---|
| `plugboard-data` | The database and the settings |
| `garage-meta` | Garage's index of the files |
| `garage-data` | The files |
| `caddy-data` | Caddy's certificates |

To copy the volumes themselves, stop the stack first (`docker compose stop`): the database and Garage's index must
not change during the copy. The snapshots of "Backups" need no stop.

## Backups

The server backs itself up to storage that you add. Open Settings → Backups as an owner.

1. Select "Add destination". There are two kinds:
   - S3-compatible storage (Amazon S3, Cloudflare R2, Backblaze B2, Wasabi, MinIO): give the address, the bucket and
     the keys. Use a bucket that holds nothing else.
   - SFTP: a folder on another machine that you reach over SSH. Give the host, the user name, and a password or a
     private key. The server remembers the host's key at the first connection.

   Give an encryption passphrase (12 characters or more) to encrypt the snapshots before they leave the server.
   You cannot change the passphrase later. Without the passphrase, nobody can read the snapshots: keep it in a
   safe place that is not this server.
2. Select "Test". The server writes a small object, reads it and deletes it.
3. Set "Back up every night" to on, and set the time and the time zone.
4. Select "Back up now" to make the first snapshot.

A snapshot is one archive of the whole server: every table of the database, every workspace as JSON, and the files
(when "Include files" is on). After each snapshot the server removes the old ones. It keeps the newest snapshot of
each of the last 7 days, 4 weeks and 12 months (you can change these counts).

- A snapshot holds password hashes, sign-in sessions, sealed credentials and the server's secret, which opens those
  credentials. Without a passphrase it is stored as it is: a person who can read the snapshot can read every
  credential. Use a passphrase, or use a private bucket or folder that only you can read.
- With a passphrase, each object is encrypted with AES-256-GCM. The key comes from the passphrase (PBKDF2). The file
  `plugboard-key.json` at the destination holds the salt, not the key. Do not delete it.
- The server holds a snapshot's database in memory when it makes and restores one.
- Owners get an email when a backup fails (when email is set up).

### Restore a board

A workspace admin opens a board's menu and selects "Restore from a backup…". An owner can also open a snapshot on the
Backups page. The board comes back as a copy, or in place. Before a restore in place, the server keeps a copy of the
board as it is.

A snapshot without files cannot bring back a file that was deleted for good. The server deletes a file that no item
has used for longer than the file retention (Settings → Retention).

### Restore a workspace

An owner opens a snapshot on the Backups page and selects "Restore the workspace…".

- "In place": everything in the workspace goes back to the time of the snapshot. Other workspaces do not change.
- "As a copy": a new workspace with new ids. Its automations and webhooks start off. Public links, inbound hooks,
  API keys, invites and connections to other services are not copied.

A reference to an account that was deleted after the snapshot is emptied, or its row is left out.

### Restore the whole server

Open a snapshot on the Backups page and select "Restore the whole server…". Every workspace, account and setting goes
back to the time of the snapshot. Everyone is signed out. The backup destinations and the backup settings stay.
The database changes in one step: a restore that fails changes nothing. With "Back up first" on, the server first
makes a snapshot of its current state.

### Recover on a new server

1. Install Plugboard on the new machine (`scripts/setup.sh`). You do not need the `.env` of the old server.
2. Create the first account (`scripts/create-owner.sh`).
3. Add the same storage as a destination, with the same passphrase if the snapshots are encrypted. The Backups page
   lists the snapshots that are there.
4. Restore the whole server from a snapshot. Sign in with an account of the old server.

The snapshot holds the server's secret, so the integrations stay connected after the restore. To recover you need
the storage credentials and the passphrase. Keep both in a safe place that is not this server.

## Limits

- Webhooks and the automation step "Send a webhook" reach only the internet. To let them reach addresses of your own
  network (such as `192.168.1.20` or a name without a dot), an owner turns on "Allow webhooks to private addresses" in
  Settings → Retention. Some names stay blocked: the containers of the stack (`app`, `mailer`, `garage`, `web`,
  `caddy`, `migrate-files`), `localhost`, names that end in `.localhost`, `.internal` or `.local`, and loopback
  addresses such as `127.0.0.1`. For an answer from a private address, Plugboard can show only its status and hide
  its body.
- Preview pictures: the browser draws them for the pictures it shows (PNG, JPEG, GIF, WebP, AVIF) and for PDFs. HEIC, TIFF
  and Office files have none (they need Cloudflare Images). Files open as usual.
- One server, one machine: it does not scale out across several containers.
- An upload of up to 100 MB can be in memory at one time. The `app` container uses about 150 MB of memory when it is
  idle. Allow at least 512 MB for it.

## Development

Needs only Docker, with Compose 2.24 or later.

```bash
scripts/dev.sh                # build, start → http://localhost:5173 (dev@plugboard.local / plugboard-dev)
scripts/dev.sh logs app       # follow a container's logs
scripts/dev.sh down           # stop; `reset` removes the dev data
```

The dev stack runs the self-hosted server with seeded accounts. Vite serves the web app with hot reload, wrangler
rebuilds the server when `app/src` changes, and [Mailpit](http://localhost:8025) catches every email. It runs
`wrangler dev` and keeps the files in wrangler's local R2, not in Garage. To check a change in the server image itself,
build and start the normal stack (`docker compose up -d --build`) in a copy of the repository with its own `.env`.
[CLAUDE.md](CLAUDE.md) describes the code and its rules.
